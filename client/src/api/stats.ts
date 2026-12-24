import type { GameOutcome, HistoryPage, PlayerMetrics } from '../../../server/src/shared/stats';
import { apiFetch } from './http';
import type { BidRule } from './types';

export type { GameOutcome, GameResultEntry, HistoryPage, PlayerMetrics } from '../../../server/src/shared/stats';

/** GET /users/me/metrics: the signed-in user's totals (PlayerMetrics), optionally for one bid rule's games. */
export const fetchMyMetrics = (bidRule?: BidRule) =>
  apiFetch<PlayerMetrics>(bidRule ? `/users/me/metrics?${new URLSearchParams({ bid_rule: bidRule })}` : '/users/me/metrics');

/** GET /users/me/history: the signed-in user's games, newest first. */
export function fetchMyHistory({
  page = 1,
  limit = 20,
  outcome,
  bidRule,
}: { page?: number; limit?: number; outcome?: GameOutcome; bidRule?: BidRule } = {}) {
  const query = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (outcome) query.set('outcome', outcome);
  if (bidRule) query.set('bid_rule', bidRule);
  return apiFetch<HistoryPage>(`/users/me/history?${query}`);
}
