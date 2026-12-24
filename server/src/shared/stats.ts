/**
 * Player stats and game history: the response shapes of GET /users/me/metrics and
 * GET /users/me/history (docs/api/openapi-spec.md, PlayerMetrics and GameResultEntry) and the pure
 * calculation behind PlayerMetrics ("How the metrics are calculated" in docs/product/prd.md).
 *
 * Shared by the server and the client: the client imports this file directly, so it must stay
 * pure TypeScript with only type imports and no Node or DOM APIs.
 */
import type { AvatarConfig } from './avatar';
import type { BidRule } from '../engine/rules';

export const GAME_OUTCOMES = ['win', 'loss', 'incomplete'] as const;
export type GameOutcome = (typeof GAME_OUTCOMES)[number];

export type DropReason = 'player_quit' | 'player_timeout' | 'mutual_end' | 'server_restart' | 'time_limit';

/** One scored-round tally for a player in one game: exact, overbid (bid > won), underbid (bid < won). */
export interface BidRecord {
  exact: number;
  overbid: number;
  underbid: number;
}

export interface HistoryOpponent {
  userId: string;
  displayName: string;
  avatarConfig: AvatarConfig;
  outcome: GameOutcome;
}

export interface GameResultEntry {
  gameId: string;
  outcome: GameOutcome;
  dropReason: DropReason | null;
  /** This player quit or timed out before the game ended (dropReason is then their own). */
  leftEarly: boolean;
  finalScore: number;
  placement: number | null;
  placementOf: number | null;
  perfect: boolean;
  bidRecord: BidRecord;
  opponents: HistoryOpponent[];
  roundsPlayed: number;
  playerCount: number;
  roundCount: number;
  /** The game's bid rule: open, uneven or blind. */
  bidRule: BidRule;
  playedAt: string;
}

export interface HistoryPage {
  data: GameResultEntry[];
  total: number;
  page: number;
  limit: number;
}

export interface PlayerMetrics {
  totalGames: number;
  wins: number;
  losses: number;
  incomplete: number;
  winRate: number | null;
  averageScore: number | null;
  roundsPlayed: number;
  averageScorePerRound: number | null;
  totalTricksWon: number;
  bidAccuracyRate: number | null;
  averageBidError: number | null;
  overbidRate: number | null;
  underbidRate: number | null;
  perfectGames: number;
  perfectGamesByRounds: Record<string, number>;
  winRateByPlayerCount: Record<string, number>;
  /** Completed games per starting player count: the base of each winRateByPlayerCount entry. */
  completedGamesByPlayerCount: Record<string, number>;
}

/**
 * One of the player's finished games, with their scored rounds in it already totalled. A scored
 * round is a round_players row; voided, re-dealt rounds are never written.
 */
export interface GameTally {
  outcome: GameOutcome;
  finalScore: number;
  /** Players seated when the game started. */
  playerCount: number;
  /** Rounds the game was set to last. */
  roundCount: number;
  /** The most rounds the deck allows for the players seated at the start. */
  maxRoundCount: number;
  /** No player quit or timed out: every game_results row of the game is a win or a loss. */
  everyoneFinished: boolean;
  bidRecord: BidRecord;
  /** Sum of the player's score deltas over their scored rounds in this game. */
  scoreSum: number;
  tricksWon: number;
  /** Sum of |bid − tricks won| over the player's scored rounds in this game. */
  bidErrorSum: number;
}

export const roundsIn = (r: BidRecord): number => r.exact + r.overbid + r.underbid;

export const isCompleted = (outcome: GameOutcome): boolean => outcome !== 'incomplete';

/**
 * A perfect game: completed at full length (the most rounds for the players at the start), with
 * nobody dropping out along the way, and every one of the player's bids exact. A shortened game,
 * or one where someone quit or timed out, never counts, however the bids went.
 */
export const isPerfect = (g: Pick<GameTally, 'outcome' | 'bidRecord' | 'roundCount' | 'maxRoundCount' | 'everyoneFinished'>): boolean =>
  isCompleted(g.outcome) &&
  g.roundCount === g.maxRoundCount &&
  g.everyoneFinished &&
  roundsIn(g.bidRecord) > 0 &&
  g.bidRecord.overbid === 0 &&
  g.bidRecord.underbid === 0;

const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);

/**
 * PlayerMetrics from the player's finished games. Win rate, average score and perfect games use
 * completed games only (win or loss); round-based figures use every scored round, including rounds
 * from games that ended incomplete. Rates are fractions from 0 to 1, null when there is no data.
 */
export function summarize(games: readonly GameTally[]): PlayerMetrics {
  let wins = 0;
  let losses = 0;
  let completedScore = 0;
  let rounds = 0;
  let exact = 0;
  let overbid = 0;
  let underbid = 0;
  let scoreSum = 0;
  let tricks = 0;
  let bidErrorSum = 0;
  let perfectGames = 0;
  const perfectByRounds: Record<string, number> = {};
  const byCount: Record<string, { wins: number; completed: number }> = {};

  for (const g of games) {
    rounds += roundsIn(g.bidRecord);
    exact += g.bidRecord.exact;
    overbid += g.bidRecord.overbid;
    underbid += g.bidRecord.underbid;
    scoreSum += g.scoreSum;
    tricks += g.tricksWon;
    bidErrorSum += g.bidErrorSum;
    if (!isCompleted(g.outcome)) continue;

    if (g.outcome === 'win') wins++;
    else losses++;
    completedScore += g.finalScore;
    const bucket = (byCount[String(g.playerCount)] ??= { wins: 0, completed: 0 });
    bucket.completed++;
    if (g.outcome === 'win') bucket.wins++;
    if (isPerfect(g)) {
      perfectGames++;
      const key = String(g.roundCount);
      perfectByRounds[key] = (perfectByRounds[key] ?? 0) + 1;
    }
  }

  const completed = wins + losses;
  const winRateByPlayerCount: Record<string, number> = {};
  const completedGamesByPlayerCount: Record<string, number> = {};
  for (const key of Object.keys(byCount).sort((a, b) => Number(a) - Number(b))) {
    winRateByPlayerCount[key] = byCount[key].wins / byCount[key].completed;
    completedGamesByPlayerCount[key] = byCount[key].completed;
  }

  return {
    totalGames: games.length,
    wins,
    losses,
    incomplete: games.length - completed,
    winRate: ratio(wins, completed),
    averageScore: ratio(completedScore, completed),
    roundsPlayed: rounds,
    averageScorePerRound: ratio(scoreSum, rounds),
    totalTricksWon: tricks,
    bidAccuracyRate: ratio(exact, rounds),
    averageBidError: ratio(bidErrorSum, rounds),
    overbidRate: ratio(overbid, rounds),
    underbidRate: ratio(underbid, rounds),
    perfectGames,
    perfectGamesByRounds: perfectByRounds,
    winRateByPlayerCount,
    completedGamesByPlayerCount,
  };
}
