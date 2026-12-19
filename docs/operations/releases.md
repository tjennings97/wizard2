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

None.

## release-2026-12-19: Tutorial, rules and fixes

**Deployed:** 2026-12-19 · commit `0f93a04` (merge of #51) · tag `release-2026-12-19`

The changes merged in #41–#51 since release-2026-12-12. #51 is docs only: this record and the Postgres memory settings.

**Contents**
- **Tutorial (#44):** "Play the tutorial" in the lobby's account menu opens `/demo`: you and three computer players, three fixed deals with coaching above the table, about two minutes. It runs entirely in the browser; nothing is sent to the server or saved, and it does not count towards stats.
- **Rules and headers (#43):** a short rules summary opens from the lobby, the room and the game (in a room or game it names that game's bid rule). The game header on a phone keeps only the round and bid total; the bid rule, Watching n, Rules and Leave game / Stop watching move into a ⋯ menu. The lobby's account actions (Profile, Rules, Admin, Log out) move into a menu on the avatar. **Regular players will notice where Leave game went.**
- **Round-by-round table (#44):** on phones each cell shows the running total with bid/won and the round's change beneath it, so four players fit at 375px; with more players the Round column stays put and an edge shadow shows hidden columns.
- **Current turn in azure (#50):** the seat and scoreboard row whose turn it is are marked in azure instead of gold, so they stand apart from your own gold seat. Hover fills in light mode now show on parchment.
- **Profile and admin (#47, #49):** profile and admin sections collapse to their heading (remembered per device); Appearance sits under Avatar; account menu items have icons. In profile History, each opponent's avatar shows their name on hover, tap or focus.
- **Fixes:** a new round no longer shows the previous round's bids, trump and round number until bidding ends (#45). A tab whose connection the server closed (30 s ping watchdog) now reconnects by itself, 1 s doubling to 30 s, so it is no longer stuck on the game-over screen with "You are not in this room" (#48). The fanned hand no longer paints over the trump sheet from the 10th card on (#42). Admins on the admin panel no longer show as "In the lobby" (#46).
- **Server and protocol (#46):** one new client→server event, `set_presence` (`visible: boolean`), honoured for admins only; `presence_updated` leaves out admins on the admin panel. No other event changes. The rule-based bot strategy (`server/src/bots/strategy.ts`) is added for the tutorial only; real rooms still have no bots.
- **Docs:** ui-ux-flows.md (tutorial, rules, menus), ui-foundation.md (round-by-round table), websocket-events.md (`set_presence`, client reconnect after a server-closed socket), getting-started.md. Postgres memory settings (#51): deployment-infrastructure.md and backup-recovery.md record `shared_buffers` 32MB and `max_connections` 30 on `wizard-db`, and that a restore into a new Postgres service needs them set again.

**Migrations:** none.

**Deploy notes:**
- No app variables or service settings change.
- Browsers that loaded the old client before the deploy keep working against the new server (the only protocol change is a new, optional client event) until they reload. A rollback to release-2026-12-12 is safe: no schema or data change, and the old server ignores `set_presence` (admins would show in the lobby again).
- **Postgres settings (#51):** `shared_buffers` 32MB and `max_connections` 30 were set by hand on `wizard-db` with `ALTER SYSTEM` before this release, not by the deploy; there is nothing to do for them at deploy time. `max_connections` 30 leaves room for the old and new instances' pools (10 each) overlapping during the deploy.
- Verified after deploy: the active deployment is `0f93a04`, the log shows `server listening`, and signing in and opening a room work.
- Deployed before this record's #51 update was merged, so the deployed `master` carried the entry for #41–#50 only; the code is the same.
- Before release: typecheck, server unit (381) and integration (154) tests, the API suite (283) and the build passed on `master` at `4664d05`.

## release-2026-12-12: Player feedback

**Deployed:** 2026-12-12 · commit `55c59f7` (merge of #40) · tag `release-2026-12-12`

The first release after launch: the changes players asked for since launch, merged in #30–#39.

**Contents**
- **Hand (#37):** the hand is laid out as stacked fans: rows of 7, filled in order (20 cards: 7, 7, 6), cards overlapping so each row shows the full rank of the row above. One tap still plays a card.
- **Bid timer (#38):** each bidding turn lasts 2 minutes, counted down on the bidder's seat for everyone and under their bid buttons. When it runs out the server bids 0 for them (1 for a dealer who may not bid 0). It runs while the player is away; the banner then says when their bid will be placed instead of "Game paused". The first bidder after a round summary gets 5 s more. Declaring trump and playing have no timer.
- **Trick play (#34):** the card currently winning the trick has a thin gold ring. A player's last card is played for them after 1.5 s ("Playing your last card… Tap it to play now."), even while away.
- **Spectators (#35):** "Watching n" in the game header lists who is watching. Their avatar heads float around the table (switch "Show on table" in that list, on by default, per device); hover or tap a head for the name. A spectator whose connection drops during a game is removed from the room after 2 minutes, like a player.
- **Rooms (#33, #39):** the round selector never offers more than 20 (it offered up to 60 before a third player joined). **New rooms default to uneven bidding**; the host can still choose open. Regular players will notice this.
- **Avatars (#36):** a hair color choice: Black (everyone's color until now, and the default), Dark brown, Brown, Auburn, Blonde, Grey.
- **Smaller fixes:** the Jester is a blue E, no longer a red J that looked like the Jack of hearts (#32). Someone who joins or reconnects after a player went away now sees that player's reconnect countdown, not just "Away" (#31). Action errors name players instead of showing user ids ("Not yet: it's Sam's turn to play.") (#39). Countdowns follow the server's clock, so a phone with a wrong clock still shows the right time left (#38).
- **Server and protocol:** all additions to existing events, no new event names: `card_played` (`current_winner_id`, `auto_played`), `trump_revealed` and `bid_placed` (`bid_turn`), `bid_placed` (`auto_bid`), `bid_request` (`deadline`), `game_started` (`spectators`), `state_snapshot` (`reconnectDeadline` per player, `spectators`, `bidTurn`, `currentWinnerUserId` per trick). The event log marks automatic plays and bids (`autoPlayed`, `autoBid`) so they can be left out of bot training. `avatarConfig` accepts an optional `hairColor`.
- **Docs (#30):** manual releases (automatic deploys off), this releases file, weekly manual backups on the Hobby plan; the specs updated with each change above.

**Migrations:** none. `avatar_config` rows without `hairColor` are drawn as before; nothing is rewritten.

**Deploy notes:**
- No variables or settings change.
- **Rollback floor (from #36):** this is the earliest release a rollback may go to without breaking avatar saves. Code from before it rejects the new `hairColor` key, so after a rollback past it, players who chose a hair color get `400 VALIDATION_ERROR` ("Unknown key: hairColor") when saving their avatar, until this release is deployed again. Avatars still display. No data is changed either way.
- Browsers that loaded the old client before the deploy keep working against the new server (every protocol change is an added field) until they reload.
- Verified after deploy: the active deployment is `55c59f7`, the log shows `server listening`, and signing in and opening a room work.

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
