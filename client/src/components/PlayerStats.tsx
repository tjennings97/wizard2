import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { fetchMyHistory, fetchMyMetrics, type GameResultEntry, type PlayerMetrics } from '../api/stats';
import { AVATAR_SIZE, Avatar } from './Avatar';
import { InfoTip } from './InfoTip';
import { STAT_EXPLANATIONS as EXPLAIN } from './statExplanations';
import { useAction } from '../hooks/useAction';

/**
 * The profile's Stats and History sections (docs/product/ui-ux-flows.md, "Profile — Stats and
 * history"). Figures come straight from GET /users/me/metrics and GET /users/me/history; the
 * client only formats them.
 */

const HISTORY_PAGE = 20;
const NONE = '—';

const percent = (rate: number | null) => (rate === null ? NONE : `${Math.round(rate * 100)}%`);
const decimal = (n: number | null, digits = 1) =>
  n === null ? NONE : n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
const signed = (n: number | null) => (n === null ? NONE : `${n > 0 ? '+' : n < 0 ? '−' : ''}${decimal(Math.abs(n))}`);
const scoreText = (n: number) => (n < 0 ? `−${Math.abs(n)}` : String(n));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

const DROP_REASON_TEXT: Record<string, string> = {
  player_quit: 'Ended: you left',
  player_timeout: 'Ended: you lost connection',
  mutual_end: 'Ended early by agreement',
  server_restart: 'Ended: server restart',
  time_limit: 'Ended: 3-hour limit',
};

const OUTCOME_TEXT = { win: 'Win', loss: 'Loss', incomplete: 'Ended early' } as const;

/** Loads both endpoints once. The history list pages on from there with "Load more". */
export function PlayerStats() {
  const [metrics, setMetrics] = useState<PlayerMetrics | null>(null);
  const [games, setGames] = useState<GameResultEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const load = useAction();
  const more = useAction();

  const loadFirst = useCallback(
    () =>
      load.run(async () => {
        const [m, h] = await Promise.all([fetchMyMetrics(), fetchMyHistory({ limit: HISTORY_PAGE })]);
        setMetrics(m);
        setGames(h.data);
        setTotal(h.total);
        setPage(1);
      }),
    [load.run],
  );
  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  const loadMore = () =>
    more.run(async () => {
      const h = await fetchMyHistory({ page: page + 1, limit: HISTORY_PAGE });
      // A game that ended since the first page shifts the pages by one; skip anything already shown.
      setGames((shown) => {
        const seen = new Set(shown.map((g) => g.gameId));
        return [...shown, ...h.data.filter((g) => !seen.has(g.gameId))];
      });
      setTotal(h.total);
      setPage(page + 1);
    });

  if (!metrics) {
    return (
      <section className="panel" aria-busy={load.busy}>
        <h2>Stats</h2>
        {load.error ? (
          <>
            <p className="error" role="alert">
              {load.error}
            </p>
            <button type="button" onClick={() => void loadFirst()} disabled={load.busy}>
              Retry
            </button>
          </>
        ) : (
          <p className="muted">Loading your stats…</p>
        )}
      </section>
    );
  }

  if (metrics.totalGames === 0) {
    return (
      <section className="panel">
        <h2>Stats</h2>
        <p className="muted">No games yet. Your stats appear here after your first game.</p>
      </section>
    );
  }

  return (
    <>
      <StatsPanel m={metrics} />
      <section className="panel">
        <h2>
          History <span className="count">{total}</span>
        </h2>
        <ul className="history">
          {games.map((g) => (
            <HistoryRow key={g.gameId} game={g} />
          ))}
        </ul>
        {more.error && (
          <p className="error" role="alert">
            {more.error}
          </p>
        )}
        {games.length < total && (
          <p className="actions spaced">
            <button type="button" onClick={() => void loadMore()} disabled={more.busy}>
              {more.busy ? 'Loading…' : 'Load more'}
            </button>
          </p>
        )}
        <p className="hint spaced">{EXPLAIN.historyFootnote}</p>
      </section>
    </>
  );
}

function Tile({ label, value, sub, explain }: { label: string; value: string; sub?: string; explain: ReactNode }) {
  return (
    <li className="stat-tile">
      <div className="stat-head">
        <span className="stat-label">{label}</span>
        <InfoTip label={label.toLowerCase()}>{explain}</InfoTip>
      </div>
      <span className="stat-value">{value}</span>
      {sub && <span className="stat-sub">{sub}</span>}
    </li>
  );
}

function StatsPanel({ m }: { m: PlayerMetrics }) {
  const perfectBreakdown = Object.entries(m.perfectGamesByRounds)
    .sort(([a], [b]) => Number(b) - Number(a))
    .map(([rounds, n]) => `${rounds} rounds ×${n}`)
    .join(' · ');
  const counts = Object.keys(m.winRateByPlayerCount).sort((a, b) => Number(a) - Number(b));

  return (
    <section className="panel">
      <h2>Stats</h2>
      <ul className="stat-grid">
        <Tile
          label="Games played"
          value={String(m.totalGames)}
          sub={m.incomplete > 0 ? `${m.incomplete} ended early` : undefined}
          explain={EXPLAIN.gamesPlayed}
        />
        <Tile
          label="Win rate"
          value={percent(m.winRate)}
          sub={`${plural(m.wins, 'win')} · ${plural(m.losses, 'loss', 'losses')}`}
          explain={EXPLAIN.winRate}
        />
        <Tile
          label="Bid accuracy"
          value={percent(m.bidAccuracyRate)}
          sub={m.roundsPlayed > 0 ? `Overbid ${percent(m.overbidRate)} · Underbid ${percent(m.underbidRate)}` : undefined}
          explain={
            <>
              <p>{EXPLAIN.bidAccuracy}</p>
              <p>{EXPLAIN.overUnder}</p>
            </>
          }
        />
        <Tile
          label="Average bid error"
          value={m.averageBidError === null ? NONE : `${decimal(m.averageBidError)} tricks`}
          explain={EXPLAIN.averageBidError}
        />
        <Tile
          label="Average score per round"
          value={signed(m.averageScorePerRound)}
          sub={`${plural(m.roundsPlayed, 'round')} played`}
          explain={EXPLAIN.averageScorePerRound}
        />
        <Tile
          label="Perfect games"
          value={String(m.perfectGames)}
          sub={perfectBreakdown || undefined}
          explain={EXPLAIN.perfectGames}
        />
      </ul>

      {counts.length > 0 && (
        <div className="spaced">
          <div className="stat-head">
            <h3 className="stat-table-title">Win rate by player count</h3>
            <InfoTip label="win rate by player count">{EXPLAIN.winRateByPlayers}</InfoTip>
          </div>
          <table className="stat-table">
            <thead>
              <tr>
                <th scope="col">Players</th>
                <th scope="col">Completed games</th>
                <th scope="col">Win rate</th>
              </tr>
            </thead>
            <tbody>
              {counts.map((n) => (
                <tr key={n}>
                  <th scope="row">{n}</th>
                  <td>{m.completedGamesByPlayerCount[n] ?? 0}</td>
                  <td>{percent(m.winRateByPlayerCount[n])}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function HistoryRow({ game: g }: { game: GameResultEntry }) {
  const standing =
    g.placement !== null && g.placementOf !== null
      ? `${ordinal(g.placement)} of ${g.placementOf}`
      : (g.dropReason && DROP_REASON_TEXT[g.dropReason]) || 'Ended early';
  const played = new Date(g.playedAt).toLocaleDateString(undefined, { dateStyle: 'medium' });
  const names = g.opponents.map((o) => o.displayName).join(', ');
  const { exact, overbid, underbid } = g.bidRecord;

  return (
    <li className="card history-row">
      <div className="card-head">
        <span className="history-standing">
          <span className={`badge ${g.outcome}`}>{OUTCOME_TEXT[g.outcome]}</span>
          {g.perfect && <span className="badge perfect">Perfect</span>}
          <span>{standing}</span>
        </span>
        <span className="history-score" aria-label={`Final score ${scoreText(g.finalScore)}`}>
          {scoreText(g.finalScore)}
        </span>
      </div>
      <p className="muted history-meta">
        {plural(g.playerCount, 'player')} · {g.roundsPlayed} of {plural(g.roundCount, 'round')} · {played}
      </p>
      <p className="history-bids">
        {exact} exact · {overbid} overbid · {underbid} underbid
      </p>
      {g.opponents.length > 0 && (
        <div className="history-opponents">
          <span className="visually-hidden">Opponents: {names}</span>
          {g.opponents.map((o) => (
            <Avatar key={o.userId} config={o.avatarConfig} size={AVATAR_SIZE.scoreboard} />
          ))}
        </div>
      )}
    </li>
  );
}
