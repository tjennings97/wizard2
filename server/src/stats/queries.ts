import type { Knex } from 'knex';
import { db } from '../db/knex';
import { DEFAULT_BID_RULE, STANDARD_DECK_SIZE } from '../rooms/rules';
import type { BidRule } from '../engine/rules';
import type { AvatarConfig } from '../shared/avatar';
import {
  isPerfect,
  summarize,
  type DropReason,
  type GameOutcome,
  type GameResultEntry,
  type GameTally,
  type HistoryPage,
  type PlayerMetrics,
} from '../shared/stats';

/**
 * Player stats and game history (docs/api/openapi-spec.md, GET /users/me/metrics and
 * GET /users/me/history; calculation rules in docs/product/prd.md, "How the metrics are
 * calculated").
 *
 * Everything starts from the player's game_results rows, so only games that have ended count: the
 * rounds of a game still in progress are left out until its results are written. A scored round
 * is a round_players row; voided rounds are never written.
 */

interface GameRow {
  game_id: string;
  outcome: GameOutcome;
  drop_reason: DropReason | null;
  final_score: number;
  started_at: Date;
  player_count: number;
  round_count: number;
  bid_rule: BidRule;
  placement: number | null;
  placement_of: number | null;
  left_early: boolean;
  everyone_finished: boolean;
  exact: number;
  overbid: number;
  underbid: number;
  score_sum: number;
  tricks_won: number;
  bid_error_sum: number;
}

/** Which of the user's games to include. Both filters are optional; together they must both match. */
export interface GameFilter {
  outcome?: GameOutcome;
  bidRule?: BidRule;
}

/**
 * The game's bid rule: from its game_started event, else the games.state checkpoint, else the
 * room's stored config. A game with none of them (seeded data) gets what such a room would have
 * played: the room default (rooms/rules.ts, defaultConfig), uneven.
 */
const BID_RULE_SQL = `coalesce(st.payload ->> 'bid_rule', g.state -> 'config' ->> 'bidRule', rm.config ->> 'bid_rule', '${DEFAULT_BID_RULE}')`;

/**
 * One row per game the user has a result in, newest first, with their placement and their scored
 * rounds totalled.
 * - playerCount and roundCount: from the game's game_started event, written when the game starts.
 *   Fallbacks for a game without one (seeded data): the game's game_results rows (every player
 *   seated at the start gets one) and the round count from the games.state checkpoint, the room's
 *   stored round_count, or the default for the player count.
 * - placement: rank by final score among the players who finished (win or loss); ties share a
 *   place and the next is skipped. Null for an incomplete result.
 */
function gameRows(conn: Knex | Knex.Transaction, userId: string, { outcome, bidRule }: GameFilter = {}): Knex.QueryBuilder {
  const q = conn
    .from('game_results as gr')
    .join('games as g', 'g.id', 'gr.game_id')
    .join('rooms as rm', 'rm.id', 'g.room_id')
    .joinRaw(
      `LEFT JOIN LATERAL (
         SELECT e.sent_payload AS payload FROM game_events e
          WHERE e.game_id = gr.game_id AND e.event_type = 'game_started'
          ORDER BY e.seq LIMIT 1
       ) st ON true`,
    )
    .joinRaw(
      `CROSS JOIN LATERAL (
         SELECT coalesce(
                  jsonb_array_length(st.payload -> 'players'),
                  (SELECT count(*)::int FROM game_results x WHERE x.game_id = gr.game_id)
                ) AS player_count
       ) pc`,
    )
    .joinRaw(
      `LEFT JOIN LATERAL (
         SELECT ranked.placement, ranked.placement_of FROM (
           SELECT x.user_id,
                  rank() OVER (ORDER BY x.final_score DESC)::int AS placement,
                  count(*) OVER ()::int AS placement_of
             FROM game_results x
            WHERE x.game_id = gr.game_id AND x.outcome IN ('win', 'loss')
         ) ranked
         WHERE ranked.user_id = gr.user_id AND gr.outcome <> 'incomplete'
       ) pl ON true`,
    )
    .joinRaw(
      `CROSS JOIN LATERAL (
         SELECT count(*) FILTER (WHERE rp.bid = rp.tricks_won)::int AS exact,
                count(*) FILTER (WHERE rp.bid > rp.tricks_won)::int AS overbid,
                count(*) FILTER (WHERE rp.bid < rp.tricks_won)::int AS underbid,
                coalesce(sum(rp.score_delta), 0)::int AS score_sum,
                coalesce(sum(rp.tricks_won), 0)::int AS tricks_won,
                coalesce(sum(abs(rp.bid - rp.tricks_won)), 0)::int AS bid_error_sum
           FROM rounds ro
           JOIN round_players rp ON rp.round_id = ro.id AND rp.user_id = gr.user_id
          WHERE ro.game_id = gr.game_id
       ) rs`,
    )
    .where('gr.user_id', userId)
    .select(
      'gr.game_id',
      'gr.outcome',
      'gr.drop_reason',
      'gr.final_score',
      'g.started_at',
      'pc.player_count',
      conn.raw(
        `coalesce((st.payload ->> 'round_count')::int,
                  (g.state -> 'config' ->> 'roundCount')::int,
                  (rm.config ->> 'round_count')::int,
                  floor(?::numeric / greatest(pc.player_count, 1))::int) AS round_count`,
        [STANDARD_DECK_SIZE],
      ),
      conn.raw(`${BID_RULE_SQL} AS bid_rule`),
      'pl.placement',
      'pl.placement_of',
      // This player quit or timed out. Their drop_reason alone can't tell: when a drop leaves one
      // player, that player's row carries the leaver's reason too. The leavers are the ones in
      // the final checkpoint's droppedPlayers; the restart cleanup gives the seated players
      // server_restart, so a quit/timeout row that differs from the game's reason is a leaver.
      conn.raw(
        `(gr.drop_reason IN ('player_quit', 'player_timeout')
          AND (g.drop_reason IS DISTINCT FROM gr.drop_reason
               OR coalesce(g.state -> 'droppedPlayers', '[]'::jsonb)
                    @> jsonb_build_array(jsonb_build_object('userId', gr.user_id::text)))) AS left_early`,
      ),
      // Nobody quit or timed out: at a game's end everyone still seated gets win or loss, and each
      // player who left gets incomplete (and in an incomplete game everyone does).
      conn.raw(
        `NOT EXISTS (SELECT 1 FROM game_results x WHERE x.game_id = gr.game_id AND x.outcome = 'incomplete') AS everyone_finished`,
      ),
      'rs.exact',
      'rs.overbid',
      'rs.underbid',
      'rs.score_sum',
      'rs.tricks_won',
      'rs.bid_error_sum',
    )
    .orderBy('g.started_at', 'desc')
    .orderBy('gr.game_id', 'asc');
  if (outcome !== undefined) q.andWhere('gr.outcome', outcome);
  if (bidRule !== undefined) q.andWhereRaw(`${BID_RULE_SQL} = ?`, [bidRule]);
  return q;
}

const toTally = (r: GameRow): GameTally => ({
  outcome: r.outcome,
  finalScore: r.final_score,
  playerCount: r.player_count,
  roundCount: r.round_count,
  // Only the standard deck is built (Camelot will need the game's deck size here).
  maxRoundCount: Math.floor(STANDARD_DECK_SIZE / Math.max(r.player_count, 1)),
  everyoneFinished: r.everyone_finished,
  bidRecord: { exact: r.exact, overbid: r.overbid, underbid: r.underbid },
  scoreSum: r.score_sum,
  tricksWon: r.tricks_won,
  bidErrorSum: r.bid_error_sum,
});

/** The user's totals, over every finished game or only those played under one bid rule. */
export async function getPlayerMetrics(userId: string, { bidRule }: { bidRule?: BidRule } = {}): Promise<PlayerMetrics> {
  const rows: GameRow[] = await gameRows(db, userId, { bidRule });
  return summarize(rows.map(toTally));
}

interface OpponentRow {
  game_id: string;
  user_id: string;
  display_name: string;
  avatar_config: AvatarConfig;
  outcome: GameOutcome;
}

export interface HistoryQuery extends GameFilter {
  page: number;
  limit: number;
}

export async function getHistory(userId: string, { page, limit, outcome, bidRule }: HistoryQuery): Promise<HistoryPage> {
  // One repeatable-read snapshot, so the total matches the rows even if a game ends meanwhile.
  return db.transaction(
    async (trx) => {
      // The bid rule is worked out per game (BID_RULE_SQL), so a filtered count goes through gameRows.
      const countQuery: Knex.QueryBuilder =
        bidRule === undefined
          ? trx('game_results').where({ user_id: userId })
          : trx.from(gameRows(trx, userId, { outcome, bidRule }).clearOrder().as('filtered'));
      if (bidRule === undefined && outcome !== undefined) countQuery.andWhere({ outcome });
      const [{ count }] = await countQuery.count<{ count: string }[]>({ count: '*' });

      const rows: GameRow[] = await gameRows(trx, userId, { outcome, bidRule })
        .limit(limit)
        .offset((page - 1) * limit);

      // Everyone else seated in these games, highest final score first. Current name and avatar.
      const opponents: OpponentRow[] =
        rows.length === 0
          ? []
          : await trx('game_results as gr')
              .join('users as u', 'u.id', 'gr.user_id')
              .whereIn(
                'gr.game_id',
                rows.map((r) => r.game_id),
              )
              .andWhereNot('gr.user_id', userId)
              .select('gr.game_id', 'gr.user_id', 'u.display_name', 'u.avatar_config', 'gr.outcome')
              .orderBy([
                { column: 'gr.final_score', order: 'desc' },
                { column: 'u.display_name', order: 'asc' },
                { column: 'gr.user_id', order: 'asc' },
              ]);
      const byGame = new Map<string, OpponentRow[]>();
      for (const o of opponents) {
        const list = byGame.get(o.game_id) ?? [];
        list.push(o);
        byGame.set(o.game_id, list);
      }

      return {
        data: rows.map((r) => toEntry(r, byGame.get(r.game_id) ?? [])),
        total: Number(count),
        page,
        limit,
      };
    },
    { isolationLevel: 'repeatable read' },
  );
}

function toEntry(r: GameRow, opponents: OpponentRow[]): GameResultEntry {
  const tally = toTally(r);
  return {
    gameId: r.game_id,
    outcome: r.outcome,
    dropReason: r.outcome === 'incomplete' ? r.drop_reason : null,
    leftEarly: r.left_early,
    finalScore: r.final_score,
    placement: r.placement,
    placementOf: r.placement === null ? null : r.placement_of,
    perfect: isPerfect(tally),
    bidRecord: tally.bidRecord,
    opponents: opponents.map((o) => ({
      userId: o.user_id,
      displayName: o.display_name,
      avatarConfig: o.avatar_config,
      outcome: o.outcome,
    })),
    roundsPlayed: tally.bidRecord.exact + tally.bidRecord.overbid + tally.bidRecord.underbid,
    playerCount: r.player_count,
    roundCount: r.round_count,
    bidRule: r.bid_rule,
    playedAt: new Date(r.started_at).toISOString(),
  };
}
