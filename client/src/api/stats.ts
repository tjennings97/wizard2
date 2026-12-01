import type { GameOutcome, HistoryPage, PlayerMetrics } from '../../../server/src/shared/stats';
import { apiFetch } from './http';

export type { GameOutcome, GameResultEntry, HistoryPage, PlayerMetrics } from '../../../server/src/shared/stats';

/** GET /users/me/metrics: the signed-in user's totals (PlayerMetrics). */
export const fetchMyMetrics = () => apiFetch<PlayerMetrics>('/users/me/metrics');

/** GET /users/me/history: the signed-in user's games, newest first. */
export function fetchMyHistory({ page = 1, limit = 20, outcome }: { page?: number; limit?: number; outcome?: GameOutcome } = {}) {
  const query = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (outcome) query.set('outcome', outcome);
  return apiFetch<HistoryPage>(`/users/me/history?${query}`);
}
