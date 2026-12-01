import type { Knex } from 'knex';

/**
 * Initial schema: every table in docs/architecture/data-model.md, as of the first production
 * deploy. It replaces the development-era migrations 001–011, which were squashed into this one
 * file before production had any data. Later schema changes go in new numbered files (002_…).
 *
 * Column order matches what those migrations left behind, so a database built from this file
 * dumps identically to one built from them.
 */

const DROP_REASONS = ['player_quit', 'player_timeout', 'mutual_end', 'server_restart', 'time_limit'];

/**
 * game_events.event_type. The first six are the training classifications; the rest are room
 * broadcasts logged (and numbered) so a reconnect can replay them.
 */
const GAME_EVENT_TYPES = [
  'bid_placed',
  'card_played',
  'trump_declared',
  'trick_completed',
  'round_completed',
  'game_completed',
  'game_starting',
  'game_started',
  'round_started',
  'trump_revealed',
  'all_bids_placed',
  'user_joined',
  'user_left',
  'player_disconnected',
  'player_reconnected',
  'continue_or_end_request',
  'game_time_warning',
  'game_abandoned',
];

export async function up(knex: Knex): Promise<void> {
  // ── Identity & access ────────────────────────────────────────────────────────

  await knex.schema.createTable('users', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('username', 32).notNullable().unique({ indexName: 'users_username_idx' });
    t.string('display_name', 64).notNullable();
    t.string('password_hash', 255).notNullable();
    t.string('recovery_hash', 255).notNullable();
    t.string('role', 16)
      .notNullable()
      .defaultTo('player')
      .checkIn(['player', 'admin'], 'users_role_check');
    // Exactly {"head","skin","face","hair"}, each a slug from server/src/shared/avatar.ts.
    // Validated on every write; no SVG is stored.
    t.jsonb('avatar_config').notNullable();
    // Set by admin credential reset; client forces change-password flow on next login.
    t.boolean('requires_credential_change').notNullable().defaultTo(false);
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    // When the user last chose each secret themselves. An admin reset sets both back to NULL;
    // requires_credential_change clears once both have been set again.
    t.timestamp('password_changed_at', { useTz: true }).nullable();
    t.timestamp('recovery_changed_at', { useTz: true }).nullable();
  });

  // One active session per user is enforced at the application layer (a new login sets
  // invalidated_at on any prior session). Intentionally NO unique constraint on user_id —
  // invalidated/expired rows are retained.
  await knex.schema.createTable('sessions', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('user_id').notNullable().references('id').inTable('users');
    // SHA-256 of the session token. Raw token lives only in the HTTP-only cookie.
    t.string('token_hash', 255).notNullable().unique({ indexName: 'sessions_token_hash_idx' });
    t.uuid('trace_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('expires_at', { useTz: true }).notNullable();
    t.timestamp('invalidated_at', { useTz: true }).nullable();
    // Why the session ended (InvalidationReason in server/src/auth/sessionEvents.ts), so a REST
    // 401 SESSION_INVALIDATED can say why.
    t.string('invalidated_reason', 32).nullable();

    t.index(['user_id'], 'sessions_user_id_idx');
  });

  await knex.schema.createTable('invites', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    // SHA-256 of the invite code. Raw code shown to admin once only.
    t.string('code_hash', 255).notNullable().unique({ indexName: 'invites_code_hash_idx' });
    t.string('label', 128).nullable();
    t.uuid('created_by').notNullable().references('id').inTable('users');
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('expires_at', { useTz: true }).notNullable();
    t.timestamp('redeemed_at', { useTz: true }).nullable();
    t.uuid('redeemed_by').nullable().references('id').inTable('users');
    t.string('status', 16)
      .notNullable()
      .defaultTo('pending')
      .checkIn(['pending', 'accepted', 'expired', 'revoked'], 'invites_status_check');
  });

  // ── Rooms ────────────────────────────────────────────────────────────────────

  await knex.schema.createTable('rooms', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('state', 16)
      .notNullable()
      .defaultTo('open')
      .checkIn(['open', 'in_progress', 'completing', 'closed'], 'rooms_state_check');
    t.uuid('host_user_id').notNullable().references('id').inTable('users');
    // {"round_count": 10, "bid_rule": "open", "deck_type": "standard"} — locked on game start.
    t.jsonb('config').notNullable().defaultTo(knex.raw(`'{}'::jsonb`));
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('closed_at', { useTz: true }).nullable();

    t.index(['state'], 'rooms_state_idx');
  });

  await knex.schema.createTable('room_members', (t) => {
    t.uuid('room_id').notNullable().references('id').inTable('rooms');
    t.uuid('user_id').notNullable().references('id').inTable('users');
    t.string('role', 16)
      .notNullable()
      .checkIn(['player', 'spectator'], 'room_members_role_check');
    // Sequential join position (1 = first). Used for host transfer ordering.
    t.integer('join_order').notNullable();
    t.timestamp('joined_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('left_at', { useTz: true }).nullable();

    t.primary(['room_id', 'user_id'], { constraintName: 'room_members_pkey' });
    t.index(['user_id'], 'room_members_user_idx');
  });

  // ── Games ────────────────────────────────────────────────────────────────────

  await knex.schema.createTable('games', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('room_id').notNullable().references('id').inTable('rooms');
    // Latest GameState snapshot, checkpointed after each round. Null before first round completes.
    t.jsonb('state').nullable();
    t.timestamp('started_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('ended_at', { useTz: true }).nullable();
    t.string('status', 16)
      .notNullable()
      .defaultTo('in_progress')
      .checkIn(['in_progress', 'complete', 'incomplete'], 'games_status_check');
    // Populated only when status = 'incomplete'. server_restart is written by the startup
    // cleanup (docs/operations/backup-recovery.md); time_limit at the 3-hour game limit.
    t.string('drop_reason', 32).nullable().checkIn(DROP_REASONS, 'games_drop_reason_check');
    t.smallint('player_count_at_drop').nullable();

    t.index(['room_id'], 'games_room_id_idx');
  });

  // No unique (game_id, round_number): a voided round (player drop) is re-dealt
  // under the same round number.
  await knex.schema.createTable('rounds', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('game_id').notNullable().references('id').inTable('games');
    t.smallint('round_number').notNullable();
    t.uuid('dealer_user_id').notNullable().references('id').inTable('users');
    // Null = no trump (Jester flipped, or final round with deck fully dealt).
    t.string('trump_suit', 16)
      .nullable()
      .checkIn(['hearts', 'diamonds', 'spades', 'clubs'], 'rounds_trump_suit_check');
    t.string('trump_source', 16)
      .nullable()
      .checkIn(['flip', 'declaration'], 'rounds_trump_source_check');
    t.timestamp('started_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('ended_at', { useTz: true }).nullable();

    t.index(['game_id'], 'rounds_game_id_idx');
  });

  await knex.schema.createTable('round_players', (t) => {
    t.uuid('round_id').notNullable().references('id').inTable('rounds');
    t.uuid('user_id').notNullable().references('id').inTable('users');
    t.smallint('bid').notNullable();
    t.smallint('tricks_won').notNullable();
    // May be negative per scoring rules.
    t.smallint('score_delta').notNullable();
    t.smallint('bid_position').notNullable();

    t.primary(['round_id', 'user_id'], { constraintName: 'round_players_pkey' });
    t.index(['user_id'], 'round_players_user_idx');
  });

  await knex.schema.createTable('game_results', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('game_id').notNullable().references('id').inTable('games');
    t.uuid('user_id').notNullable().references('id').inTable('users');
    // Denormalised sum of round_players.score_delta for this player.
    t.integer('final_score').notNullable();
    t.string('outcome', 16)
      .notNullable()
      .checkIn(['win', 'loss', 'incomplete'], 'game_results_outcome_check');
    t.string('drop_reason', 32).nullable().checkIn(DROP_REASONS, 'game_results_drop_reason_check');
    t.smallint('rounds_played').notNullable();

    t.unique(['game_id', 'user_id'], { indexName: 'game_results_game_user_idx' });
    t.index(['user_id'], 'game_results_user_idx');
  });

  /**
   * game_events — APPEND-ONLY event log, and the replay log for reconnects.
   *
   * Rows are NEVER updated or deleted. Application code only INSERTs; there is no UPDATE or
   * DELETE path. This table is the audit trail and the primary source of bot training data, so
   * every row must remain exactly as written. (Not enforced by a DB trigger.)
   *
   * - payload: full-context snapshot whose schema varies by event_type (may contain hands) — see
   *   "JSONB Payload Schemas" in docs/architecture/data-model.md.
   * - seq: the game's sequence number for the event, which is also the envelope seq the clients
   *   saw. Unique per game.
   * - event: the socket event name that was broadcast (event_type is the log classification,
   *   which differs for some events: a Wizard-flip declaration is logged as trump_declared but
   *   broadcast as trump_revealed).
   * - sent_payload: the payload exactly as broadcast. Replay sends this, never `payload`.
   */
  await knex.schema.createTable('game_events', (t) => {
    t.comment('Append-only event log. Never UPDATE or DELETE rows.');

    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('game_id').notNullable().references('id').inTable('games');
    t.smallint('round_number').notNullable();
    // Null for round-level and game-level events.
    t.smallint('trick_number').nullable();
    t.string('event_type', 32).notNullable().checkIn(GAME_EVENT_TYPES, 'game_events_event_type_check');
    // Null for system events (round/game completion).
    t.uuid('actor_user_id').nullable().references('id').inTable('users');
    t.jsonb('payload').notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.integer('seq').notNullable();
    t.string('event', 32).notNullable();
    t.jsonb('sent_payload').notNullable();

    t.index(['game_id'], 'game_events_game_id_idx');
    t.index(['game_id', 'round_number'], 'game_events_game_round_idx');
    t.unique(['game_id', 'seq'], { indexName: 'game_events_game_seq_idx' });
  });

  // ── Bug reports ──────────────────────────────────────────────────────────────

  // trace_id correlates the report with server log entries. A report is open while
  // `resolution` is null; an admin dismissing it sets resolution, resolved_at and resolved_by,
  // and reopening clears all three.
  await knex.schema.createTable('bug_reports', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('user_id').nullable().references('id').inTable('users');
    t.uuid('room_id').nullable().references('id').inTable('rooms');
    t.uuid('game_id').nullable().references('id').inTable('games');
    t.uuid('trace_id').notNullable();
    t.text('description').notNullable();
    t.string('severity', 8)
      .nullable()
      .checkIn(['low', 'medium', 'high'], 'bug_reports_severity_check');
    // {"url","page","round_number","trick_number","game_state_summary","user_agent","client_timestamp"}
    t.jsonb('context').notNullable().defaultTo(knex.raw(`'{}'::jsonb`));
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.string('resolution', 16)
      .nullable()
      .checkIn(['resolved', 'not_a_bug', 'cannot_reproduce', 'wont_fix'], 'bug_reports_resolution_check');
    t.timestamp('resolved_at', { useTz: true }).nullable();
    t.uuid('resolved_by').nullable().references('id').inTable('users');

    t.index(['trace_id'], 'bug_reports_trace_id_idx');
  });
  await knex.raw(`
    ALTER TABLE bug_reports ADD CONSTRAINT bug_reports_resolution_set_check CHECK (
      (resolution IS NULL AND resolved_at IS NULL AND resolved_by IS NULL)
      OR (resolution IS NOT NULL AND resolved_at IS NOT NULL)
    )
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable('bug_reports');
  await knex.schema.dropTable('game_events');
  await knex.schema.dropTable('game_results');
  await knex.schema.dropTable('round_players');
  await knex.schema.dropTable('rounds');
  await knex.schema.dropTable('games');
  await knex.schema.dropTable('room_members');
  await knex.schema.dropTable('rooms');
  await knex.schema.dropTable('invites');
  await knex.schema.dropTable('sessions');
  await knex.schema.dropTable('users');
}
