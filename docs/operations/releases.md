# Wizard — Releases

The record of what has been deployed to production, newest first.

## How releases work

Merging to `master` does **not** deploy. Railway's automatic deploys are off (decided 2026-12-05); production changes only when someone deploys on purpose, with **Deploy Latest Commit** in the Railway dashboard. That deploys the whole of `master` as it is at that moment. A **release** is one such deploy. It is named by its date, `release-YYYY-MM-DD` (add `-2`, `-3` for a second or third release on the same day), and the deployed commit carries a git tag of the same name.

**Which release is live?** Railway → `wizard-app` → **Deployments** shows the active deployment's commit. `git tag --points-at <commit>` (or the headings below) names the release. Anything merged to `master` after that commit is not live yet: `git log <live tag>..origin/master --merges --first-parent --oneline` lists it.

**Writing a release entry.** Entries are written at release time, not in each PR. Two commands give what goes in it, from the previous release's tag:

```bash
git log release-<previous>..origin/master --merges --first-parent --format='%s%n  %b'   # merged PRs
git diff --stat release-<previous>..origin/master -- server/migrations                    # new migrations
```

Each entry has:

- **Contents:** what changed, by PR, written for someone deciding whether this release caused a problem: user-visible changes first, then server, infrastructure and docs.
- **Migrations:** the new files in `server/migrations/`, or "none". Say whether a migration rewrites or deletes data, because that needs a dump before the release (`docs/operations/backup-recovery.md`, Manual Backup).
- **Deploy notes:** what was done outside the code (variables added, manual steps), and anything notable about the deploy. Say "none" if there was nothing.

**Pending deploy steps.** The one thing a PR records here itself: if it needs something done at deploy time that the commands above would not show (a Railway variable to add, a setting to change, a manual step before or after), it adds a line under Pending Deploy Steps below, naming the PR. Most PRs never touch this file. At release time the pending steps are done, moved into the release's deploy notes, and cleared.

**Releasing.** The procedure is in the Deployment and Infrastructure Plan, Releasing. In short: check `master`, write the release entry and clear the pending steps (a small PR; merging it does not deploy), deploy the latest commit when no one is playing, check it, and tag it.

**Rollbacks.** Redeploying an older deployment from Railway's dashboard is recorded under the release it rolled back (what, to which release, when, why), in the PR that fixes the problem. The fix must be on `master` before the next deploy: Deploy Latest Commit ships `master` as it is, including the change that was rolled back.

## Pending Deploy Steps

Steps a merged PR needs at the next release. Add a line per step, naming the PR; the release clears them.

- **Hair color (`hair-colour` branch):** in the release entry's deploy notes, record that this release is the earliest a rollback may go to without breaking avatar saves: code from before it rejects the new `hairColor` key, so after a rollback past it, players who chose a hair color get `400 VALIDATION_ERROR` ("Unknown key: hairColor") when saving their avatar until this release is redeployed. Avatars still display. No migration, no data change.

## release-2026-12-01: Launch

**Deployed:** 2026-12-01 · commit `f36f56f` (merge of #29) · tag `release-2026-12-01`

The first deploy to production, on Railway's Hobby plan at `https://wizard-app-production.up.railway.app`, while automatic deploys were still on. It contains everything merged in #1–#29.

**Contents**
- Accounts: invite-only registration, sign-in with HTTP-only session cookies (one session per user, sliding 24-hour idle timeout, 30-day cap), password reset with a recovery passphrase, forced credential change after an admin reset, profile with avatar (head, skin, face, hair) and display name.
- Lobby and rooms: live room list and presence, rooms for 3–10 players and up to 5 spectators, host controls (round count, bid rule), 10-minute room timeout, host transfer.
- Game: the standard 60-card Wizard deck; trump from the flip or declared by the dealer on a Wizard; open or uneven bidding (round 1 exempt from the uneven rule); trick play and scoring; round summaries and game over.
- Game board: round table with seats around an oval felt, one-tap bidding and card play, the dealer's trump sheet, card travel and trick sweep animations, the hand sorted by suit with the follow-suit hint beneath it, light and dark themes in the Wizard box colours.
- Connection handling: a 2-minute seat hold for dropped connections with replay on reconnect, quitting, player drops (round re-dealt; continue-or-end at two players), the 3-hour game time limit, and games abandoned on server restart.
- Player stats and game history on the profile.
- Admin panel: invites, users (roles, credential resets), bug reports with dismissal. Bug reporting from any page.
- Server: security headers and CSP, HSTS, an app-level HTTPS redirect, JSON-only state-changing requests (CSRF), rate limits on auth endpoints and bug reports, structured logging with trace IDs, and Prometheus metrics at `/api/v1/metrics`.

**Migrations:** `001_initial_schema.ts` creates the whole schema. The development-era migrations were squashed into it in #26, before production had any data.

**Deploy notes:**
- Railway project set up as described in the Deployment and Infrastructure Plan, First Launch: Step by Step. Variables: `DATABASE_URL`, `SESSION_SECRET`, `PROMETHEUS_TOKEN`, `NODE_ENV=production`, `APP_ORIGIN`, `RAILPACK_NODE_VERSION=20`. Pre-deploy command `npm run migrate:latest -w server`; healthcheck `/health`.
- First admin created with `create-admin` in the app container.
- Railway's scheduled backups are not available on Hobby; manual `pg_dump` decided instead (procedure documented in #30).
- Verified after deploy: health, the HTTPS redirect, and a full game played. The proxy-trust check (Verify After Deploy, step 3) had not been run.
- The tag was added afterwards, when the release process was set up (2026-12-05).
