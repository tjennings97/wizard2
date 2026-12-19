# Wizard — Deployment and Infrastructure Plan

Oct 22, 2026 · @TJ

This plan governs how the Wizard card game is built, tested, and shipped to production on Railway.

## Overview

This document defines how the Wizard card game is built, verified, and shipped. It covers the Railway project structure, the environment model (local dev and production), the GitHub Actions CI pipeline, test automation execution gates, rollback procedure, secret management, database backup strategy, and the production smoke test account.

Related documents: PRD (requirements and NFRs), System Architecture Document (component design), and Test Plan (test suites and pass criteria). Where this document references those specs it does not restate them — it defines the operational steps that implement them.

## Environments

Two environments are defined, matching the Test Plan. There is no staging environment: Railway's deploy history and rollback UI cover recovery from a bad deploy, and pre-release tests run in CI (see CI — GitHub Actions).

| Environment | Purpose | Railway environment name | Deploys |
| --- | --- | --- | --- |
| Dev | Day-to-day development and local testing | `development` | Never (local only; not hosted) |
| Prod | Live application | `production` | `master` (the repository's default branch), on demand (see Releasing) |

**Dev** runs locally. Developers use a `.env` file (never committed to source control) and a local Postgres instance. No Railway service is provisioned for dev.

**Prod** is the live environment. It runs a commit of `master`, deployed on purpose when a release is ready (see Releasing); merging to `master` does not deploy. A change reaches `master` only through a pull request whose CI checks pass (see Deploy Pipeline).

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

**Private networking.** The application connects to Postgres over Railway's private network (`DATABASE_URL` resolves to the internal hostname). Railway's Postgres service can also have a public TCP proxy (`wizard-db` → Settings → Networking), which the manual backups in Database Backups use; while it is on, the database is reachable from the internet and protected only by its generated password.

**Service settings (`wizard-app`).** Entered in the Railway dashboard (service → Settings). They are not kept in a `railway.json`: Railway has deprecated config-as-code files (existing ones stop working on 2027-01-01).

| Setting | Value | Why |
| --- | --- | --- |
| Source branch | `master` | The branch that **Deploy Latest Commit** deploys |
| Automatic deploys | **Disabled** (decided 2026-12-05) | Merging to `master` does not deploy; releases are deliberate (see Releasing). Re-enabling makes every merge a deploy again |
| Builder | Railpack (default) | Detects the npm workspaces from the root `package.json` |
| Build command | `npm run build` (default from the root `package.json`) | Builds `client/dist`, then `server/dist` |
| Start command | `npm start` (default) | `node server/dist/index.js`; serves the client, the API and Socket.io on Railway's `PORT` |
| Pre-deploy command | `npm run migrate:latest -w server` | Applies pending migrations before the new version goes live (see Database Migrations) |
| Pre-deploy timeout | `300` seconds | Without one, a hung migration holds the deploy in progress forever instead of failing it |
| Healthcheck path | `/health` | Railway makes the new deployment live only after this returns 2xx. It is checked at deploy time only, not monitored afterwards |
| Variable `RAILPACK_NODE_VERSION` | `20` | Runs production on the Node major that `.nvmrc` and CI use. Without it Railpack resolves `engines.node` (`>=20`) itself |

**Postgres settings (`wizard-db`).** Two server settings are lowered from Postgres's defaults to keep the database's memory down (set 2026-12-19). The database is small (56 MB then, 47 MB of it `game_events`), and the default 128 MB cache let Postgres keep all of it in memory and never release it.

| Setting | Value | Default | Why |
| --- | --- | --- | --- |
| `shared_buffers` | `32MB` | `128MB` | The data in regular use (live games, sessions, users) is a few MB; old `game_events` rows are rarely read |
| `max_connections` | `30` | `100` | The app's pool holds at most 10; during a deploy the old and new instances can overlap (20), plus a console session |

They are server configuration, not schema, so they are not in a migration: `ALTER SYSTEM` cannot run inside the transaction Knex wraps each migration in, and both settings only take effect when Postgres restarts. They are set by hand in `psql` (`wizard-db` → Console, then `psql`), and saved in the database's data directory, so they survive restarts and redeploys of `wizard-db`:

```sql
ALTER SYSTEM SET shared_buffers = '32MB';
ALTER SYSTEM SET max_connections = 30;
```

Then restart `wizard-db` when no game is in progress (the app's queries fail for those few seconds). Check with `SHOW shared_buffers;` and `SHOW max_connections;`. A `pg_dump` does not carry them: a new Postgres service (a restore into a fresh database) starts at the defaults and needs them set again. If `game_events` grows into the hundreds of MB, revisit `shared_buffers` and whether old events should stay in the live database.

**HTTP to HTTPS.** TLS ends at Railway's edge, which itself answers plain-HTTP requests with `301` to the `https://` URL (observed at launch, 2026-12-01: the response carries none of the app's headers, so it never reaches the app). As a backstop, the app also redirects any request that reaches it with `X-Forwarded-Proto: http` to the same path on `APP_ORIGIN` (`308`, `httpsRedirect` in `server/src/http/security.ts`), and HSTS (production only) keeps browsers on HTTPS after the first visit. Requests without that header, such as Railway's healthcheck, pass through.

## Deploy Pipeline

Merging and deploying are separate steps. Pull requests merge into `master` after their checks pass; production is updated only when someone deploys `master` on purpose (see Releasing). GitHub Actions (see CI section) runs the test gate before a pull request may merge.

**Branch strategy.**

| Branch | Deploys to | Who merges |
| --- | --- | --- |
| `master` | Production, when released | Merge from feature branches only after all PR checks pass. Keep it deployable: merge only finished work |
| Feature branches | Nowhere (CI only) | Developer opens PR targeting `master` |

**Merge gate.** Defined in the Test Plan and enforced by the CI pipeline: all unit, integration, API, WebSocket, and E2E tests must pass on the PR, run against the app and a throwaway Postgres started in the CI job, before merge to `master` is permitted.

**Performance.** k6 tests run on a schedule rather than on each PR. A threshold breach must be resolved or explicitly overridden before the next release.

**Rollback.** See Rollback section.

## Releasing

Railway's automatic deploys are off (decided 2026-12-05), because every deploy restarts the server and abandons games in progress. A release deploys the whole of `master` as it is at that moment, with **Deploy Latest Commit**. Each release gets an entry in `docs/operations/releases.md`, written at release time, and is named `release-YYYY-MM-DD` (`-2`, `-3` for further releases the same day).

**Procedure.**

1. **Check `master`.** Everything merged since the last release tag ships together: list it with `git log release-<previous>..origin/master --merges --first-parent --oneline`. Run the full suite on an up-to-date `master` (`docs/development/getting-started.md`) until CI does it for you.
2. **Prepare.** Do the Pending Deploy Steps in `docs/operations/releases.md` that come before a deploy. If a new migration (`git diff --stat release-<previous>..origin/master -- server/migrations`) rewrites or deletes data, take a dump first (`docs/operations/backup-recovery.md`, Manual Backup). For a variable those steps add, Railway may stage the change and ask you to deploy it; any deploy restarts the server, so apply it at the quiet moment of step 4, together with step 5, and check afterwards that the variable is in place.
3. **Write the release record.** On a branch, add the `release-YYYY-MM-DD` entry to `docs/operations/releases.md` from the commands in its "Writing a release entry", move the pending deploy steps into its deploy notes and clear them, then open a PR and merge it. Merging does not deploy.
4. **Pick a quiet moment.** Check the lobby: no game in progress.
5. **Deploy.** Railway dashboard: `Cmd+K` (Command Palette) → **Deploy Latest Commit**. Confirm the new deployment's commit is the merge from step 3.
6. **Watch it.** The deploy log shows the build, the pre-deploy stage (`migrations applied`; empty `files` when there is no new migration), then `server listening`, and the deployment goes active after the healthcheck. Then sign in and open a room.
7. **Tag it.** Tag the deployed commit with the release name, so the history shows what went out:

   ```bash
   git fetch origin
   git tag release-YYYY-MM-DD <deployed commit>
   git push origin release-YYYY-MM-DD
   ```

   Tags are labels only; pushing one does not deploy.

If the deploy fails (build, pre-deploy or healthcheck), Railway keeps the previous deployment running. Fix on `master` and deploy again; the release keeps its name, and its record notes what happened.

## Database Migrations

Decided 2026-12-01 (was OD-2).

**How they run.** Railway's pre-deploy command, `npm run migrate:latest -w server`, runs after each build and before the new deployment goes live. It runs in its own container with the service's variables and private network, so it reaches `wizard-db` through `DATABASE_URL`. If it exits non-zero, Railway does not proceed with the deploy; the failure is in the deploy log. Migrations are TypeScript files in `server/migrations/`, run through `tsx`, which is therefore a runtime dependency of the server rather than a dev dependency. Knex records applied files in `knex_migrations`, so a deploy with no new migration applies nothing.

**Forward-only.** Production never runs `migrate:rollback`. A migration that turns out wrong is fixed by a new migration. Write each migration so that the code of the previous deployment still works against the new schema (add tables, nullable columns and new allowed values first; remove or tighten them in a later deploy once no running code needs the old shape). That keeps a Railway rollback of the code safe after a migration has run. Before a migration that rewrites or deletes data, take a manual backup (see Database Backups); restoring a backup is the last resort. `down()` functions are kept for local development only.

**The schema starts at `001_initial_schema.ts`.** The development-era migrations were squashed into it before the first production deploy. Add new migrations as `002_…`, `003_…` (see `docs/development/getting-started.md` §9).

## CI — GitHub Actions

GitHub Actions is the CI platform. No Railway-specific CI is required; deploys are started by hand in Railway (see Releasing). GitHub Actions runs test suites and enforces the merge gate on pull requests.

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
| Smoke | Playwright | Prod | After each production release | All 8 smoke tests pass |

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
6. Revert or fix the change on `master` before the next release: Deploy Latest Commit ships `master` as it is, including the change that was rolled back. Record the rollback under that release in `docs/operations/releases.md`, in the PR that fixes it.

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

The project runs on Railway's **Hobby plan**. Railway's scheduled Postgres backups (the `wizard-db` → Backups tab) are **not available on Hobby**; they need the Pro plan. Production is therefore backed up by hand with `pg_dump`, as decided at launch (2026-12-01). The full procedure, including restore, is in `docs/operations/backup-recovery.md`.

**When to take a dump.**

- Weekly, on a fixed day.
- Before a release that includes a migration which rewrites or deletes data (see Releasing).
- Before any manual data fix in production.

**What is at stake.** Accounts, invites, game history and bug reports written since the last dump. Games in progress are never restorable (see `docs/operations/backup-recovery.md`, Server Restart Recovery).

**Moving to automatic backups.** Upgrading to Pro enables the Backups tab, where daily (kept 6 days) and weekly (kept 27 days) schedules can be turned on. Pro has a higher monthly minimum than Hobby, above this project's $10–20 budget target, so it is worth it only if the data becomes more valuable. If you upgrade, update this section and the runbook.

**Volume storage limit.** The Hobby plan includes up to 5 GB of volume storage. If the database grows beyond this, the volume must be resized, which requires the Pro plan.

## First Admin Account

Registration needs an invite, invites are created by an admin in the admin panel, and `invites.created_by` must name an existing user. A fresh database therefore has no way in through the app, so the first admin is inserted by hand, once, before anyone else can be invited. Every later account (including `smoke_test` below) is created with an invite from that admin.

The first admin is created with **temporary** credentials and `requires_credential_change = true`, the same state as an admin credential reset. At first sign-in the app forces them to choose their own password and recovery passphrase before it allows anything else, so the temporary values are never used past that one sign-in.

**In the app container (used at launch).** The deployed container has the code, the production variables and the private network, so the script can insert the user directly:

1. Open a shell in the running `wizard-app` container with the Railway CLI (`brew install railway`, `railway login`, `railway link`, then `railway ssh`).
2. Node is not on the shell's `PATH` there (Railpack installs it under `/mise`). Add it, then run the script with the owner's username (3–32 lowercase letters, digits or underscores) and display name:

   ```bash
   ls -d /mise/installs/node/*/bin          # e.g. /mise/installs/node/20.20.2/bin
   export PATH="/mise/installs/node/20.20.2/bin:$PATH"
   cd /app
   npm run create-admin -w server -- owner "Owner Name"
   ```

   It prints `Created admin "owner".`, then the temporary password and recovery passphrase. It refuses a username that already exists.
3. Sign in at the production URL with the username and the temporary password. The app goes straight to the forced change screen: set a new password and recovery passphrase, and keep both in a password manager. The admin panel (`/admin`) is then available.
4. Clear the terminal scrollback that showed the temporary credentials.

**From a laptop, as SQL (alternative).**

1. On a machine with the repository checked out and dependencies installed (`npm ci`), generate the account from the repository root. Pass the owner's username (3–32 lowercase letters, digits or underscores) and display name. `--sql` makes the script connect to nothing and need no environment variables: it prints the `INSERT` (bcrypt hashes only, work factor 12) on stdout, and the temporary password and recovery passphrase on the terminal (stderr):

   ```bash
   npm run -s create-admin -w server -- owner "Owner Name" --sql > first-admin.sql
   ```

2. Apply the SQL to the production database: `railway connect wizard-db` opens `psql` on it; run `\i first-admin.sql`. The pre-deploy command has already applied the migrations (see Database Migrations).
3. Sign in and change the credentials as above.
4. Delete `first-admin.sql`, and clear the terminal scrollback that showed the temporary credentials.

Without `--sql`, the script inserts the user straight into `DATABASE_URL` (from the environment or `.env`). The code is `server/src/db/createAdmin.ts` and `server/src/auth/firstAdmin.ts`.

Further admins are promoted from the admin panel (Users → Make admin), never by SQL. Keep at least two admins once there are other trusted users: if the only admin loses both their password and recovery passphrase, no one in the app can reset them. The fix is then to repeat this procedure with a new username.

**Local development.** To promote an existing local user, `UPDATE users SET role = 'admin' WHERE username = '<username>';` is enough. On an empty local database, run `npm run create-admin -w server -- <username> "<display name>"` (see `docs/development/getting-started.md`).

## First Launch: Step by Step

How production was first set up (2026-12-01), in order. Railway renames parts of its dashboard from time to time; the section names below were current at launch. Every value comes from Railway Project Setup above.

**1. Project and database**

1. On railway.com: **New Project** → **Deploy PostgreSQL**. The account must be on the Hobby plan or higher.
2. Open the Postgres service → **Settings** → rename it to `wizard-db`. The name matters: the app's `DATABASE_URL` references it.
3. No tables or database need creating by hand: the pre-deploy command builds the schema on the first deploy.
4. Lower the Postgres memory settings and restart `wizard-db` (Postgres settings under Railway Project Setup above). Added after launch (2026-12-19); a new database needs it too.

**2. App service**

1. In the same project: **+ Create** → **GitHub Repo** → `tjennings97/wizard2` (authorise Railway's GitHub app if asked). If it starts building straight away, let that build fail; it has no variables yet.
2. **Settings** → rename the service to `wizard-app`.
3. Still in **Settings**, enter the service settings table above: **Source** → branch `master`; **Deploy** → pre-deploy command `npm run migrate:latest -w server` and pre-deploy timeout `300`; healthcheck path `/health`. Leave the build and start commands empty: Railpack takes `npm run build` and `npm start` from the root `package.json`.

**3. Variables (first pass)**

1. Generate two secrets in a terminal, each with `openssl rand -hex 32`. Paste them straight into Railway; do not save them in the repository or send them anywhere. `SESSION_SECRET` lives only in Railway (replacing it just signs everyone out). `PROMETHEUS_TOKEN` can be copied from Railway later when Grafana needs it.
2. `wizard-app` → **Variables** → **Raw Editor**, paste, and save:

   ```
   DATABASE_URL=${{wizard-db.DATABASE_URL}}
   SESSION_SECRET=<first secret>
   PROMETHEUS_TOKEN=<second secret>
   NODE_ENV=production
   RAILPACK_NODE_VERSION=20
   ```

   `APP_ORIGIN` is not known yet: Railway assigns the domain after the service first deploys (Networking shows "Public domain will be generated" until then).

**4. First deploy (expected to stop at start-up)**

Saving the variables triggers a deploy (otherwise click **Deploy**). The log has three stages:

- **Build:** npm install, the Vite build, `tsc`. If it stops with `vite: not found` or `tsc: not found`, add `NPM_CONFIG_PRODUCTION=false` and redeploy.
- **Pre-deploy:** `migrations applied` listing `001_initial_schema.ts`. A connection error here means `wizard-db` is misnamed or `DATABASE_URL` did not resolve (the Variables tab shows the resolved value).
- **Deploy:** stops with `Missing required environment variable APP_ORIGIN (required when NODE_ENV=production)`. That is expected on this pass.

**5. Domain and `APP_ORIGIN`**

1. `wizard-app` → **Settings** → **Networking**: the generated domain is now listed (if a **Generate Domain** button shows instead, click it and keep the suggested port). Production's is `https://wizard-app-production.up.railway.app`.
2. Add the variable `APP_ORIGIN=https://<that domain>`: `https://`, no trailing slash. Railway redeploys. The pre-deploy stage now applies nothing (the schema is already there), and the deploy log shows `database connection ok`, `startup cleanup done`, `server listening`; the healthcheck passes and the deployment goes live.
3. A custom domain can be added later in the same Networking section; change `APP_ORIGIN` to match when you do.

**6. After it is live**

1. Run Verify After Deploy (below).
2. Create the first admin (see First Admin Account), then invites from `/admin`.
3. Take the first manual backup (`docs/operations/backup-recovery.md`, Manual Backup).
4. Later, when the smoke-test workflow exists: register the `smoke_test` account with an invite (see Smoke Test Account).
5. Turn off automatic deploys (`wizard-app` → Settings → **Disable**), so merges stop deploying; from then on, releases follow Releasing. Production launched with them on; they were disabled on 2026-12-05.

## Verify After Deploy

After the first deploy, and after any change to the domain or Railway networking. Status at launch (2026-12-01): checks 1, 2 and 4 passed (a full game was played); check 3 not yet run.

1. **Health.** `curl https://<domain>/health` returns `{"status":"ok"}`.
2. **HTTPS redirect.** `curl -sI http://<domain>/` returns a redirect whose `Location` starts with `https://` (at launch: Railway's edge, `301`). `curl -sI https://<domain>/` includes `strict-transport-security`.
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
