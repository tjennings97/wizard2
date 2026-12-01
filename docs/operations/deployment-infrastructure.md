# Wizard — Deployment and Infrastructure Plan

Oct 22, 2026 · @TJ

This plan governs how the Wizard card game is built, tested, and shipped to production on Railway.

## Overview

This document defines how the Wizard card game is built, verified, and shipped. It covers the Railway project structure, the environment model (local dev and production), the GitHub Actions CI pipeline, test automation execution gates, rollback procedure, secret management, database backup strategy, and the production smoke test account.

Related documents: PRD (requirements and NFRs), System Architecture Document (component design), and Test Plan (test suites and pass criteria). Where this document references those specs it does not restate them — it defines the operational steps that implement them.

## Environments

Two environments are defined, matching the Test Plan. There is no staging environment: Railway's deploy history and rollback UI cover recovery from a bad deploy, and pre-release tests run in CI (see CI — GitHub Actions).

| Environment | Purpose | Railway environment name | Auto-deploy branch |
| --- | --- | --- | --- |
| Dev | Day-to-day development and local testing | `development` | None (local only; not hosted) |
| Prod | Live application | `production` | `master` (the repository's default branch) |

**Dev** runs locally. Developers use a `.env` file (never committed to source control) and a local Postgres instance. No Railway service is provisioned for dev.

**Prod** is the live environment. It deploys automatically when changes are pushed to `master`. A change reaches `master` only through a pull request whose CI checks pass (see Deploy Pipeline).

## Railway Project Setup

One Railway project contains the production environment, which provisions two services: the Express application and a managed Postgres database.

| Service | Type | Notes |
| --- | --- | --- |
| `wizard-app` | Web service | Serves React build, REST API, and WebSocket traffic on a single port behind TLS |
| `wizard-db` | Postgres | Managed by Railway; reachable only from within the Railway project's private network |

**Custom domain.** A custom domain is attached to the `wizard-app` service in the production environment. SSL is provisioned automatically via Let's Encrypt.

**Environment variables.** All configuration is stored as Railway environment variables, scoped per environment. Variables are never committed to source control. The application validates all required variables on startup and fails loudly if any are missing. Variable categories:

- `DATABASE_URL`: set to the reference `${{wizard-db.DATABASE_URL}}`, which resolves to the private internal hostname
- `SESSION_SECRET`: a long random string (`openssl rand -hex 32`)
- `PROMETHEUS_TOKEN`: the bearer token for `/api/v1/metrics` (`openssl rand -hex 32`); Grafana Cloud uses the same value
- `NODE_ENV`: `production`
- `APP_ORIGIN`: the public origin the app is served from, for example `https://wizard.example.com` (scheme and host, no path or trailing slash). It is required when `NODE_ENV=production` and must be `https://`: the server refuses to start without it or with an `http://` value. Use the custom domain once attached; until then, the Railway-generated domain (`https://<name>.up.railway.app`). Update it if the domain changes.
- `TRUST_PROXY_HOPS` (optional): proxy hops to trust for the client IP. It defaults to `1` in production, which matches Railway's single edge proxy. Confirm this after the first deploy (see Verify After Deploy).
- `RATE_LIMIT_LOGIN`, `RATE_LIMIT_REGISTER`, `RATE_LIMIT_RESET_PASSWORD`, `RATE_LIMIT_BUG_REPORTS`, `RATE_LIMIT_CURRENT_PASSWORD` (optional): raise a REST rate limit's request count. Leave them unset in production; the defaults are the minimums in `docs/architecture/security.md` §6, and the server refuses to start on a lower value.

**Private networking.** The Postgres service is not exposed to the public internet. The application connects via Railway's internal hostname.

**Service settings (`wizard-app`).** Entered in the Railway dashboard (service → Settings). They are not kept in a `railway.json`: Railway has deprecated config-as-code files (existing ones stop working on 2027-01-01).

| Setting | Value | Why |
| --- | --- | --- |
| Source branch | `master` | Auto-deploys every push to `master` |
| Builder | Railpack (default) | Detects the npm workspaces from the root `package.json` |
| Build command | `npm run build` (default from the root `package.json`) | Builds `client/dist`, then `server/dist` |
| Start command | `npm start` (default) | `node server/dist/index.js`; serves the client, the API and Socket.io on Railway's `PORT` |
| Pre-deploy command | `npm run migrate:latest -w server` | Applies pending migrations before the new version goes live (see Database Migrations) |
| Pre-deploy timeout | `300` seconds | Without one, a hung migration holds the deploy in progress forever instead of failing it |
| Healthcheck path | `/health` | Railway makes the new deployment live only after this returns 2xx. It is checked at deploy time only, not monitored afterwards |
| Variable `RAILPACK_NODE_VERSION` | `20` | Runs production on the Node major that `.nvmrc` and CI use. Without it Railpack resolves `engines.node` (`>=20`) itself |

**HTTP to HTTPS.** TLS ends at Railway's edge. The app also redirects any request that reaches it with `X-Forwarded-Proto: http` to the same path on `APP_ORIGIN` (`308`, `httpsRedirect` in `server/src/http/security.ts`), and HSTS (production only) keeps browsers on HTTPS after the first visit. Requests without that header, such as Railway's healthcheck, pass through.

## Deploy Pipeline

Deployment is triggered by Git branch pushes. Railway autodeploy handles the actual deploy; GitHub Actions (see CI section) runs the test gate before a pull request may merge.

**Branch strategy.**

| Branch | Deploys to | Who merges |
| --- | --- | --- |
| `master` | Production | Merge from feature branches only after all PR checks pass |
| Feature branches | Nowhere (CI only) | Developer opens PR targeting `master` |

**Merge gate.** Defined in the Test Plan and enforced by the CI pipeline: all unit, integration, API, WebSocket, and E2E tests must pass on the PR, run against the app and a throwaway Postgres started in the CI job, before merge to `master` is permitted.

**Performance.** k6 tests run on a schedule rather than on each PR. A threshold breach must be resolved or explicitly overridden before the next release.

**Rollback.** See Rollback section.

## Database Migrations

Decided 2026-12-01 (was OD-2).

**How they run.** Railway's pre-deploy command, `npm run migrate:latest -w server`, runs after each build and before the new deployment goes live. It runs in its own container with the service's variables and private network, so it reaches `wizard-db` through `DATABASE_URL`. If it exits non-zero, Railway does not proceed with the deploy; the failure is in the deploy log. Migrations are TypeScript files in `server/migrations/`, run through `tsx`, which is therefore a runtime dependency of the server rather than a dev dependency. Knex records applied files in `knex_migrations`, so a deploy with no new migration applies nothing.

**Forward-only.** Production never runs `migrate:rollback`. A migration that turns out wrong is fixed by a new migration. Write each migration so that the code of the previous deployment still works against the new schema (add tables, nullable columns and new allowed values first; remove or tighten them in a later deploy once no running code needs the old shape). That keeps a Railway rollback of the code safe after a migration has run. Before a migration that rewrites or deletes data, take a manual backup (see Database Backups); restoring a backup is the last resort. `down()` functions are kept for local development only.

**The schema starts at `001_initial_schema.ts`.** The development-era migrations were squashed into it before the first production deploy. Add new migrations as `002_…`, `003_…` (see `docs/development/getting-started.md` §9).

## CI — GitHub Actions

GitHub Actions is the CI platform. No Railway-specific CI is required; Railway handles autodeploy from branch pushes independently. GitHub Actions runs test suites and enforces the merge gate on pull requests.

**Workflows.**

| Workflow | Trigger | What it does |
| --- | --- | --- |
| `ci-pr.yml` | PR opened or updated targeting `master` | Runs unit, integration, API, WebSocket, and E2E tests against the app and a throwaway Postgres started in the CI job. PR is blocked from merge if any test fails. |
| `ci-perf.yml` | Scheduled | Runs k6 performance tests against the app and a throwaway Postgres started in the CI job. Results are stored as CI artifacts and pushed to Grafana Cloud. |
| `ci-smoke.yml` | Post-deploy to prod | Runs production smoke tests against the live environment using the `smoke_test` account. |

**`npm audit`.** Dependency audit runs as part of `ci-pr.yml`. Known vulnerabilities in direct dependencies block merge.

**Secrets.** The `RAILWAY_TOKEN` and any other CI-required secrets are stored as GitHub Actions secrets, not in the repository.

## Test Automation Execution

Test suites, environments, tools, and pass criteria are defined in the Test Plan. This section defines when and how each suite is executed in the pipeline.

| Suite | Tool | Runs in | Triggered by | Pass criteria |
| --- | --- | --- | --- | --- |
| Unit | Jest | Dev (local) + CI | PR to `master` | All tests green |
| API | pytest + requests | Dev (local) + CI | PR to `master` | All tests green |
| WebSocket | socket.io-client (Node.js) | Dev (local) + CI | PR to `master` | All tests green |
| E2E | Playwright | Dev (local) + CI | PR to `master` | All tests green |
| Performance | k6 | CI | Scheduled | All NFR thresholds met (per Test Plan) |
| Smoke | Playwright | Prod | Post-deploy to `master` | All 8 smoke tests pass |

**Test data.** Each test run provisions its own data and cleans up after itself, as defined in the Test Plan. No shared state between runs.

**Failure behaviour.**

- A failure in `ci-pr.yml` blocks merge. The developer must fix and push again.
- A performance test failure must be resolved or explicitly overridden before the next release.
- A smoke test failure after a prod deploy pages the on-call engineer and blocks the next release until resolved.

**Performance test results.** k6 captures p50, p95, and p99 latency per scenario. Results are stored as CI artifacts and pushed to Grafana Cloud, where a dashboard visualises trends across runs. If the PRD NFR section is updated, the k6 load profiles must be updated to match before the next performance run.

## Rollback

Railway retains a deploy history for each environment. A previous deployment can be reactivated from the Railway dashboard without requiring a code change or a new Git push.

**Procedure.**

1. Identify the bad deploy via smoke test failure or monitoring alert.
2. Open the Railway dashboard → select the `production` environment → Deployments.
3. Locate the last known-good deployment and select **Redeploy**.
4. Confirm the smoke tests pass against the restored deployment.
5. Open a post-mortem issue in the repository to track root cause and fix.

**Database migrations.** Migrations are forward-only and written so the previous code still works with the new schema (see Database Migrations), so redeploying an earlier deployment does not need a schema rollback. If a migration itself is wrong, ship a new migration that corrects it; if it damaged data, restore from backup (`docs/operations/backup-recovery.md`).

**In-progress games.** Every deploy and every rollback restarts the server, which abandons games in progress (`docs/operations/backup-recovery.md`). Deploy when no one is playing.

## Secret Management

All secrets and configuration are stored as environment variables. No secret is ever committed to source control.

**Runtime secrets (Railway).** Set for the production environment in the Railway dashboard.

| Variable category | Examples |
| --- | --- |
| Database | `DATABASE_URL` |
| Session | `SESSION_SECRET` |
| Observability | `PROMETHEUS_TOKEN` |
| App config | `NODE_ENV`, environment name, `APP_ORIGIN`, `TRUST_PROXY_HOPS` (optional), `RATE_LIMIT_*` (optional) |

**Local development.** Developers use a `.env` file at the project root. A `.env.example` file with placeholder values is committed to source control. The `.env` file itself is listed in `.gitignore`.

**CI secrets.** The `RAILWAY_TOKEN` and any other secrets needed by GitHub Actions workflows are stored as GitHub Actions repository secrets.

**Startup validation.** The application validates all required environment variables on startup and fails loudly with a descriptive error if any are missing. This prevents silent misconfiguration in any environment.

## Database Backups

The project runs on Railway's **Hobby plan** ($5/month). Railway provides automated volume backups on all paid plans, including Hobby. The Postgres database is stored on a Railway volume and backed up using Railway's built-in backup scheduler.

**Backup principles.** Regardless of plan, the backup strategy must satisfy the following:

- Production data must be backed up automatically with no manual intervention required.
- A minimum of one backup must be retained and restorable without Railway support involvement.
- The backup must be sufficient to recover from accidental data deletion or a failed migration.

**Manual export.** As a secondary safety measure, `pg_dump` can be used to export the production database manually at any time. This is not a substitute for automated backups but provides an additional recovery option, particularly before major migrations.

**Backup configuration.** The following schedules are enabled on the production Postgres volume via the Railway dashboard (Backups tab):

- **Daily** — every 24 hours, retained for 6 days
- **Weekly** — every 7 days, retained for 27 days

Both schedules run concurrently. Manual backups may be triggered at any time, capped at 50% of the volume's total size. Backup storage is billed incrementally at the same rate as volume storage ($0.15/GB/month).

**Restoration.** To restore a backup: open the Railway dashboard → select the `production` environment → locate the Postgres service → Backups tab → select the backup by date stamp → click Restore. Railway stages the change for review before applying it. Restoration replaces the current volume; the previous volume remains unmounted in the project. Once confirmed, click Deploy.

**Volume storage limit.** The Hobby plan includes up to 5 GB of volume storage. If the database grows beyond this, the volume must be resized (which requires upgrading to the Pro plan for self-serve resizing up to 1 TB).

**Note on point-in-time recovery.** Railway offers point-in-time recovery as a separate feature. Its availability on the Hobby plan should be verified in the Railway dashboard on first setup.

## First Admin Account

Registration needs an invite, invites are created by an admin in the admin panel, and `invites.created_by` must name an existing user. A fresh database therefore has no way in through the app, so the first admin is inserted by hand, once, before anyone else can be invited. Every later account (including `smoke_test` below) is created with an invite from that admin.

The first admin is created with **temporary** credentials and `requires_credential_change = true`, the same state as an admin credential reset. At first sign-in the app forces them to choose their own password and recovery passphrase before it allows anything else, so the temporary values are never used past that one sign-in.

1. On a machine with the repository checked out and dependencies installed (`npm ci`), generate the account from the repository root. Pass the owner's username (3–32 lowercase letters, digits or underscores) and display name. `--sql` makes the script connect to nothing and need no environment variables: it prints the `INSERT` (bcrypt hashes only, work factor 12) on stdout, and the temporary password and recovery passphrase on the terminal (stderr):

   ```bash
   npm run -s create-admin -w server -- owner "Owner Name" --sql > first-admin.sql
   ```

2. Apply the SQL to the production database. It is reachable only on Railway's private network, so open a shell to it through the Railway CLI (`railway connect wizard-db`) and run `\i first-admin.sql`. The pre-deploy command has already applied the migrations (see Database Migrations).
3. Sign in at the production URL with the username and the temporary password. The app goes straight to the forced change screen: set a new password and recovery passphrase. The admin panel (`/admin`) is then available.
4. Delete `first-admin.sql`, and clear the terminal scrollback that showed the temporary credentials.

Without `--sql`, the script inserts the user straight into `DATABASE_URL` (from the environment or `.env`), which is the simpler path for a local or other directly reachable database. It refuses a username that already exists. The code is `server/src/db/createAdmin.ts` and `server/src/auth/firstAdmin.ts`.

Further admins are promoted from the admin panel (Users → Make admin), never by SQL. Keep at least two admins once there are other trusted users: if the only admin loses both their password and recovery passphrase, no one in the app can reset them. The fix is then to repeat this procedure with a new username.

**Local development.** To promote an existing local user, `UPDATE users SET role = 'admin' WHERE username = '<username>';` is enough. On an empty local database, run `npm run create-admin -w server -- <username> "<display name>"` (see `docs/development/getting-started.md`).

## First Launch Checklist

In order, once, for the first production deploy:

1. Create the Railway project (Hobby plan) with a Postgres service named `wizard-db`. In its Backups tab, enable the daily and weekly schedules (see Database Backups).
2. Create the `wizard-app` service from the GitHub repository and enter the service settings above.
3. Generate a domain (service → Networking), or attach the custom domain, so the origin for `APP_ORIGIN` is known.
4. Set the variables: `DATABASE_URL`, `SESSION_SECRET`, `PROMETHEUS_TOKEN`, `NODE_ENV=production`, `APP_ORIGIN`, `RAILPACK_NODE_VERSION=20`. Leave `TRUST_PROXY_HOPS` and `RATE_LIMIT_*` unset.
5. Deploy. The deploy log shows the build, then `migrations applied` listing `001_initial_schema.ts`, then `server listening`.
6. Run the checks in Verify After Deploy.
7. Create the first admin (see First Admin Account), then invites from `/admin`.
8. Register the `smoke_test` account with an invite (see Smoke Test Account).

If the build stops with `vite: not found` or `tsc: not found`, dev dependencies were not installed for the build. Add the variable `NPM_CONFIG_PRODUCTION=false` and redeploy.

## Verify After Deploy

After the first deploy, and after any change to the domain or Railway networking:

1. **Health.** `curl https://<domain>/health` returns `{"status":"ok"}`.
2. **HTTPS redirect.** `curl -sI http://<domain>/` returns a redirect (from Railway's edge or the app's `308`) whose `Location` starts with `https://`. `curl -sI https://<domain>/` includes `strict-transport-security`.
3. **Client IP (proxy trust).** Rate limits key on `req.ip`, which is only the real client IP when `TRUST_PROXY_HOPS` matches the number of proxies in front of the app.
   - Find your public IP (`curl https://ifconfig.me`).
   - From that machine, send failed logins for a username that does not exist until one returns `429` (the login limit is 10 per 15 minutes; this locks that IP out of logging in for 15 minutes).
   - In the Railway logs, the `auth rate limit hit` line's `ip` must be your public IP. If it is a private address (`10.x`, `100.64.x`, `172.16–31.x`), Railway's edge added another hop: set `TRUST_PROXY_HOPS=2` and repeat.
   - From another network (a phone on mobile data), log in normally. It must succeed: limits are per client, not shared by everyone behind the proxy.
4. **Socket.** Sign in on a phone and a laptop, open a room, and check that both see each other join (WebSocket upgrade over `wss://`, allowed by the CSP).

## Smoke Test Account

A dedicated account exists in the production environment for smoke test execution. It is a standard registered user account.

| Property | Value |
| --- | --- |
| Username | `smoke_test` |
| Role | Standard registered user |
| Environment | Production only |

**Purpose.** The account is used exclusively by the `ci-smoke.yml` workflow to execute the post-deploy smoke test suite. It performs only read-only or non-destructive actions as defined in the Test Plan.

**Provisioning.** The `smoke_test` account must be created manually in the production environment before the first production deployment, by registering it with an invite from the first admin (see First Admin Account). Its credentials are stored as GitHub Actions secrets and injected into the smoke test workflow at runtime. The account must never be used for any purpose other than automated smoke tests.

## Observability

Observability requirements are defined in the PRD. This section describes how they are operational in the deployed environments.

**Structured logging.** All server-side logs are emitted as structured JSON using `pino`. Logs are written to stdout and captured by Railway's log aggregation. Each entry includes: timestamp, level, trace/correlation ID, user ID (if authenticated), room ID and game ID (if applicable), and message.

**Metrics.** The Express app exposes a `GET /api/v1/metrics` endpoint via `prom-client`. The endpoint requires a bearer token (`PROMETHEUS_TOKEN`). Grafana Cloud (free tier) scrapes this endpoint over HTTPS.

**Dashboards.** Grafana Cloud hosts the production dashboards and a dashboard of k6 performance test trends across runs.

**Health endpoint.** The server exposes `GET /health` (no authentication required) returning `{ status: "ok" }` with HTTP 200. This endpoint is used by Railway for health checks and can be used by external uptime monitors.

**Trace IDs.** A correlation ID is attached to every request and propagated through logs. It is the correlation key between stored bug reports and server logs.

**Availability.** Best-effort for a personal project. Railway SLA applies. No formal uptime SLA is defined for this version.

## Open Decisions

| # | Decision | Blocking | Notes |
| --- | --- | --- | --- |
| OD-2 | Database migration strategy | — | **Decided 2026-12-01:** pre-deploy command, forward-only. See Database Migrations. |
