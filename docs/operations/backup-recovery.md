# Wizard — Backup and Recovery Runbook

2026-10-24 · TJ

## Overview

This runbook covers operational backup and recovery procedures for the Wizard card game production environment. It is intended for the operator and any future team members with production access.

The production environment runs on Railway's Hobby plan with a single Express/Node.js service and a collocated managed Postgres database. All persistent state lives in the database. In-memory state — active game sessions and reconnection timers — does not survive a process restart.

**Scope.** This runbook addresses manual backups with pg\_dump and how to restore them; recovery from specific failure scenarios (accidental data deletion, failed migration, and unexpected server restart); and what state is and is not recoverable in each scenario.

**Related documents.** Deployment and Infrastructure Plan (backup configuration, rollback procedure), System Architecture Document (persistence architecture, GameState checkpointing), PRD (data retention requirements).

**Audience.** The operator and any future team members with Railway dashboard and production database access.

## Backup Strategy

### No Automated Backups on Hobby

Railway's scheduled Postgres backups (the `wizard-db` → Backups tab) need the Pro plan; the Hobby plan does not have them. Production is backed up by hand with `pg_dump` (decided at launch, 2026-12-01; see Database Backups in the Deployment and Infrastructure Plan). If the project moves to Pro, enable the daily and weekly schedules there and keep this manual procedure for dumps before risky migrations.

### Manual Backup (pg\_dump)

**When:**

- Weekly, on a fixed day.
- Before a release that includes a migration which rewrites or deletes data.
- Before a manual data fix or bulk update in production.

**One-time setup.**

- `pg_dump` must be the same major version as the server or newer. Check the server's version once (`SELECT version();` in `railway connect wizard-db`). Homebrew's `libpq` has the current client tools: `brew install libpq`, then use `$(brew --prefix libpq)/bin/pg_dump` and `pg_restore`. An older local `pg_dump` (for example the Postgres 14 used for local development) refuses with `server version mismatch`.
- The dump runs from a laptop, so it needs the database's public address. `wizard-db` → **Variables** has `DATABASE_PUBLIC_URL` when its TCP proxy is on (`wizard-db` → Settings → Networking). Never use the app's `DATABASE_URL`: its internal hostname only resolves inside Railway.

**Procedure:**

1. Copy `DATABASE_PUBLIC_URL` from `wizard-db` → Variables. Paste it into the command only; do not save it in a file or the repository.
2. Run:

   ```bash
   PG=$(brew --prefix libpq)/bin
   $PG/pg_dump "<DATABASE_PUBLIC_URL>" -Fc -f ~/wizard-backups/wizard_$(date +%Y%m%d).dump
   ```

3. Check it: `$PG/pg_restore --list ~/wizard-backups/wizard_<date>.dump | grep -c "TABLE DATA"` prints the number of tables with data sections: 13 (the 11 app tables plus `knex_migrations` and `knex_migrations_lock`; more if later migrations add tables).
4. Keep the file outside Railway (local disk plus a cloud drive). Never commit it: it holds password hashes and every user's data. Keep the last few weekly dumps and delete older ones.

This procedure had not yet been run against production when it was written (2026-12-05). Correct it after the first real dump if anything differs.

### What Is and Is Not Backed Up

All tables defined in the system schema are included in a `pg_dump`: `users`, `sessions`, `invites`, `rooms`, `room_members`, `games`, `rounds`, `round_players`, `game_results`, `game_events`, `bug_reports`.

The following are **not** in the database and are therefore not covered by database backups:

- In-memory game state (mid-trick state that has not yet been checkpointed). The last committed checkpoint is the `games.state` JSONB column, written after each round ends.
- Active Socket.io connections and reconnection timers.
- Railway environment variables (secrets). These must be documented separately and are not recoverable from a database backup alone.
- Postgres server settings set with `ALTER SYSTEM` (`shared_buffers`, `max_connections`; see Postgres settings in the Deployment and Infrastructure Plan). A restore over the existing `wizard-db` keeps them; a restore into a new Postgres service starts at the defaults, so set them again and restart that service.
- The deployed application build. This is recoverable from GitHub via Railway's deploy history.

## Recovery Scenarios

The scenarios below cover the most likely recovery situations. Each defines: what happened, what state is recoverable, and the step-by-step procedure.

### Scenario 1 — Accidental Data Deletion

**What happened.** A row or set of rows has been deleted from a production table (e.g. a user record, game history, or invite) via a manual query or a bug in application code.

**What is recoverable.** Any data present in the most recent dump that predates the deletion. Data written between that dump and the deletion is lost.

**Procedure.**

1. Identify what was deleted and when (Railway log viewer, filtering by `userId` or `gameId` via the trace ID).
2. Find the most recent dump that predates the deletion.
3. **Prefer a targeted recovery.** Restore that dump into a temporary local database (`createdb wizard_recovery`, then `pg_restore --no-owner -d wizard_recovery <file>.dump`), find the affected rows there, and re-insert only those into production.
4. If the loss is limited to non-critical rows (e.g. a single bug report) and there is no dump, document the loss and move on.
5. If a full restore is required (large-scale deletion or critical data loss), follow Full Restore from a Dump below.
6. After recovery, run the production smoke tests to confirm application health.
7. Open a post-mortem issue in the repository documenting what was deleted, when, how it was detected, and what was recovered.

### Scenario 2 — Failed Database Migration

**What happened.** The pre-deploy `migrate:latest` applied a migration that left the database in a broken state, or a migration caused application errors in production. (A migration that fails outright stops the deploy: Railway does not proceed, and the previous deployment keeps running against the schema as Knex left it.)

**What is recoverable.** The database state as of the last dump before the migration ran. Application code can be rolled back independently via Railway's deploy history. Migrations are forward-only (Database Migrations in the Deployment and Infrastructure Plan): production never runs `migrate:rollback`.

**Procedure.**

1. Immediately roll back the application code: Railway dashboard → production environment → Deployments → locate the last known-good deployment → Redeploy. This stops the broken code from running against the broken schema, but it does not undo the migration.
2. If the schema is wrong but the data is intact, fix it forward: write a new migration that corrects it, and merge it like any other change.
3. If the migration damaged data, a restore is required. First take a `pg_dump` of the current (broken) state, to keep anything written since the last dump.
4. Follow Full Restore from a Dump below, using the dump taken before the migration.
5. Re-apply any data written between that dump and the migration by hand if it can be identified from logs; otherwise document the data loss.
6. Run the production smoke tests to confirm application health after the code rollback and schema restoration.
7. Open a post-mortem issue documenting the migration failure, what was restored, and any unrecoverable data.

**Pre-migration precaution.** Before merging any migration that rewrites or deletes data, take a manual dump. It is the only backup there is on Hobby, and it allows targeted row-level recovery without a full restore.

### Full Restore from a Dump

This procedure applies to both Scenario 1 and Scenario 2 when a full restore is required. It replaces every table's contents with the dump's, so anything written after the dump is lost: take a dump of the current state first.

1. Pick a time when no one is playing.
2. Restore over the production database:

   ```bash
   $(brew --prefix libpq)/bin/pg_restore --clean --if-exists --no-owner \
     -d "<DATABASE_PUBLIC_URL>" ~/wizard-backups/wizard_<date>.dump
   ```

   `--clean --if-exists` drops each object before recreating it, so the schema and `knex_migrations` match the dump.
3. Restart the app (`wizard-app` → Deployments → latest → **Restart**) so no in-memory state from before the restore survives; startup cleanup closes any game the dump caught in progress.
4. Confirm the application is reachable: `GET /health` returns `{ "status": "ok" }` with HTTP 200, and you can sign in.
5. Run the production smoke tests (`ci-smoke.yml` once it exists, or by hand: sign in, open a room).
6. If anything fails, do not invite players back in until it is understood.

If the deployed code expects migrations newer than the dump, the next deploy's pre-deploy step applies them; to apply them at once, redeploy the current deployment.

## Server Restart Recovery

### What Happens on Restart

When the Railway service restarts — whether due to a crash, a deployment, or a Railway infrastructure event — the following occurs:

**Lost immediately (in-memory only):**

- All active Socket.io connections are dropped. Connected clients will experience a disconnect event.
- All in-memory reconnection timers (`setTimeout` keyed by `userId`) are lost.
- Any mid-trick game state that has not been checkpointed is lost. The last checkpoint written to `games.state` is after the previous round ended; mid-trick play for the current round is not recoverable.

**Preserved (in Postgres):**

- All user accounts, sessions, and invite records.
- Completed game records, round results, and the full `game_events` event log.
- The last-committed `GameState` snapshot in `games.state` for each in-progress game (state as of the end of the last completed round).
- All `bug_reports`.

### How In-Progress Games Are Handled on Restart

Upon server startup, the application must query for any games with `status = 'in_progress'` and close them as abandoned. These are games that were active at the time of the restart and can no longer be continued.

**Startup cleanup procedure (application code responsibility):**

1. Query `games` where `status = 'in_progress'`.
2. For each such game, set `status = 'incomplete'`, `drop_reason = 'server_restart'`, `player_count_at_drop` (the players still seated) and `ended_at = now()`.
3. For each player still seated in that game, insert a row into `game_results` with `outcome = 'incomplete'`, `drop_reason = 'server_restart'`, their score at the last checkpoint (`games.state`, else 0) and the number of rounds scored. For each player who started the game (its `game_started` event) but had already quit or timed out, insert the row a normal game end would have written: `outcome = 'incomplete'`, `drop_reason` `player_timeout` if their `user_left` event says `timeout`, else `player_quit`, their score when they left (the checkpoint's `droppedPlayers`, else the sum of their scored rounds) and the number of rounds scored with them.
4. Close the game's room: `rooms.state = 'closed'`, `closed_at = now()`, and `left_at = now()` for every member still in it.
5. Partial per-round stats up to the last committed checkpoint are retained in `rounds` and `round_players` and are not modified.
6. Log each closed game at INFO level with the `gameId` and `drop_reason`, then `startup cleanup done` with the count.

All of this runs in one transaction (`abandonInProgressGames` in `server/src/games/queries.ts`, called from `server/src/index.ts`). It needs the `server_restart` value in the `drop_reason` check constraints (migration `001_initial_schema`); if it fails, the error is logged as `startup cleanup of games in progress failed` and the server starts anyway, leaving those games `in_progress` until the next successful run. Rooms that were COMPLETING (a game-over countdown) are closed by the room timer restore that follows.

This cleanup runs before the application begins accepting traffic. It is idempotent: if the server restarts twice in quick succession, the second run finds no `in_progress` games and does nothing.

### Client Behaviour After Restart

Clients whose sockets disconnected during the restart will attempt to reconnect using Socket.io's built-in retry. On reconnect, the server validates their session token. Since sessions are stored in Postgres (not in memory), they survive the restart and remain valid for their configured 24-hour expiry.

However, because all in-progress games have been marked incomplete by the startup cleanup, reconnecting clients whose game was in progress will not be restored to a game: the server places them in the lobby. A client that was showing the game sends `join_game` when it reconnects (or a game action, if one was pending), and the server answers with `game_abandoned` (`reason: "server_restart"`), so the client can tell the player why the game ended.

### Recovery Checklist — After an Unexpected Restart

1. Confirm the service is healthy: `GET /health` returns HTTP 200 with `{ status: "ok" }`.
2. Check the Railway log viewer for the startup cleanup log entries — confirm which games (if any) were closed and that the cleanup completed without errors.
3. Check Grafana (once set up): confirm that `games_active` and `rooms_active` metrics have reset to 0 or their correct post-restart values.
4. If the restart was caused by an application crash (not a deployment), open a post-mortem issue in the repository and review the crash logs via the Railway log viewer, filtering by the relevant `traceId` where possible.
5. If the restart was caused by a failed deployment, follow the rollback procedure in the Deployment and Infrastructure Plan.

## Decisions

| # | Decision | Notes |
| --- | --- | --- |
| OD-2 | Database migration strategy | **Decided 2026-12-01:** pre-deploy command, forward-only. See Database Migrations in the Deployment and Infrastructure Plan. |
| — | Backups on the Hobby plan | **Decided 2026-12-01:** manual `pg_dump` (Railway's scheduled backups are Pro-only). Revisit if the data becomes more valuable. |
