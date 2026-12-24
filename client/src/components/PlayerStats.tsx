import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { HistoryOpponent } from '../../../server/src/shared/stats';
import { fetchMyHistory, fetchMyMetrics, type GameResultEntry, type PlayerMetrics } from '../api/stats';
import { BID_RULE_NAMES, type BidRule } from '../api/types';
import { AVATAR_SIZE, Avatar } from './Avatar';
import { CollapsiblePanel } from './CollapsiblePanel';
import { InfoTip } from './InfoTip';
import { STAT_EXPLANATIONS as EXPLAIN } from './statExplanations';
import { useAction } from '../hooks/useAction';

/**
 * The profile's Stats and History sections (docs/product/ui-ux-flows.md, "Profile — Stats and
 * history"). Figures come straight from GET /users/me/metrics and GET /users/me/history; the
 * client only formats them. A filter at the top of Stats narrows both to one bid rule's games.
 */

const HISTORY_PAGE = 20;
/** An opponent's name shown by a tap hides itself after this long (as in the stands). */
const NAME_MS = 3000;
/** One id for the Stats panel in every state (loading, empty, loaded), so it stays as the player left it. */
const STATS_PANEL = 'profile-stats';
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

/** Why an incomplete game ended, from the viewer's side: a quit or timeout is theirs only if they left. */
function endedText({ dropReason, leftEarly }: GameResultEntry): string {
  switch (dropReason) {
    case 'player_quit':
      return leftEarly ? 'Ended: you left' : 'Ended: the other players left';
    case 'player_timeout':
      return leftEarly ? 'Ended: you lost connection' : 'Ended: the other players left';
    case 'mutual_end':
      return 'Ended early by agreement';
    case 'server_restart':
      return 'Ended: server restart';
    case 'time_limit':
      return 'Ended: 3-hour limit';
    default:
      return 'Ended early';
  }
}

const OUTCOME_TEXT = { win: 'Win', loss: 'Loss', incomplete: 'Ended early' } as const;

/** The filter's choices: every game, or one bid rule's. */
const RULE_FILTERS: (BidRule | null)[] = [null, 'uneven', 'open', 'blind'];

/**
 * Loads both endpoints for the chosen bid rule (all games at first), again whenever it changes.
 * The history list pages on from there with "Load more".
 *
 * Only the latest load counts: an older one still in flight when the filter changes neither shows
 * its data nor touches the busy state or error. If loading a filter fails, the filter goes back to
 * the rule whose figures are still on screen, so the toggle, the stats and History always agree.
 */
export function PlayerStats() {
  const [metrics, setMetrics] = useState<PlayerMetrics | null>(null);
  const [games, setGames] = useState<GameResultEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  // Null: every game. `rule` is the filter chosen; `shown` is the one the figures on screen are for
  // (they differ only while the chosen one loads).
  const [rule, setRule] = useState<BidRule | null>(null);
  const [shown, setShown] = useState<BidRule | null>(null);
  const shownRef = useRef<BidRule | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const more = useAction();
  const latest = useRef(0);

  const loadFor = useCallback(async (next: BidRule | null) => {
    const id = ++latest.current;
    const bidRule = next ?? undefined;
    setRule(next);
    setBusy(true);
    setError(null);
    try {
      const [m, h] = await Promise.all([fetchMyMetrics(bidRule), fetchMyHistory({ limit: HISTORY_PAGE, bidRule })]);
      if (id !== latest.current) return;
      setMetrics(m);
      setGames(h.data);
      setTotal(h.total);
      setPage(1);
      setShown(next);
      shownRef.current = next;
    } catch (err) {
      if (id !== latest.current) return;
      setError(err instanceof Error ? err.message : 'Something went wrong.');
      setRule(shownRef.current);
    } finally {
      if (id === latest.current) setBusy(false);
    }
  }, []);
  useEffect(() => {
    void loadFor(null);
  }, [loadFor]);

  // Pages on through the games already on screen (`shown`), never a filter still loading.
  const loadMore = () =>
    more.run(async () => {
      const id = latest.current;
      const bidRule = shown ?? undefined;
      const stale = () => id !== latest.current;
      try {
        const next = page + 1;
        const h = await fetchMyHistory({ page: next, limit: HISTORY_PAGE, bidRule });
        if (stale()) return;
        if (h.total === total) {
          setGames((list) => [...list, ...h.data]);
          setPage(next);
          return;
        }
        // A game ended since the list loaded, so every page has shifted. Re-read the pages shown so
        // far plus the next one (and the stats, which are out of date too) rather than append rows
        // from a shifted page, which would repeat one game and never reach the new one.
        const [m, ...pages] = await Promise.all([
          fetchMyMetrics(bidRule),
          ...Array.from({ length: next }, (_, i) => fetchMyHistory({ page: i + 1, limit: HISTORY_PAGE, bidRule })),
        ]);
        if (stale()) return;
        const seen = new Set<string>();
        setGames(pages.flatMap((p) => p.data).filter((g) => !seen.has(g.gameId) && seen.add(g.gameId)));
        setTotal(pages[pages.length - 1].total);
        setMetrics(m);
        setPage(next);
      } catch (err) {
        // The list it was for has been replaced: nothing to report.
        if (!stale()) throw err;
      }
    });

  if (!metrics) {
    return (
      <CollapsiblePanel storageId={STATS_PANEL} title="Stats">
        {error ? (
          <>
            <p className="error" role="alert">
              {error}
            </p>
            <button type="button" onClick={() => void loadFor(rule)} disabled={busy}>
              Retry
            </button>
          </>
        ) : (
          <p className="muted" aria-busy={busy}>
            Loading your stats…
          </p>
        )}
      </CollapsiblePanel>
    );
  }

  if (metrics.totalGames === 0 && shown === null) {
    return (
      <CollapsiblePanel storageId={STATS_PANEL} title="Stats">
        <p className="muted">No games yet. Your stats appear here after your first game.</p>
      </CollapsiblePanel>
    );
  }

  const filter = <RuleFilter value={rule} onChange={(r) => {
        if (r !== rule) void loadFor(r);
      }} busy={busy} error={error} />;
  if (metrics.totalGames === 0) {
    return (
      <CollapsiblePanel storageId={STATS_PANEL} title="Stats">
        {filter}
        <p className="muted">No {BID_RULE_NAMES[shown!].toLowerCase()} bidding games yet.</p>
      </CollapsiblePanel>
    );
  }

  return (
    <>
      <StatsPanel m={metrics} filter={filter} />
      <CollapsiblePanel
        storageId="profile-history"
        title={shown ? `History: ${BID_RULE_NAMES[shown].toLowerCase()} bidding` : 'History'}
        extra={<span className="count">{total}</span>}
      >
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
            <button type="button" onClick={() => void loadMore()} disabled={more.busy || rule !== shown}>
              {more.busy ? 'Loading…' : 'Load more'}
            </button>
          </p>
        )}
        <p className="hint spaced">{EXPLAIN.historyFootnote}</p>
      </CollapsiblePanel>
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

/** Which games the stats and history cover: all, or one bid rule's. */
function RuleFilter({
  value,
  onChange,
  busy,
  error,
}: {
  value: BidRule | null;
  onChange(rule: BidRule | null): void;
  busy: boolean;
  error: string | null;
}) {
  return (
    <>
      <fieldset className="toggle stat-filter" aria-busy={busy}>
        <legend>Games</legend>
        {RULE_FILTERS.map((r) => (
          <button
            key={r ?? 'all'}
            type="button"
            aria-pressed={value === r}
            className={value === r ? 'selected' : undefined}
            onClick={() => onChange(r)}
          >
            {r ? BID_RULE_NAMES[r] : 'All'}
          </button>
        ))}
      </fieldset>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function StatsPanel({ m, filter }: { m: PlayerMetrics; filter: ReactNode }) {
  const perfectBreakdown = Object.entries(m.perfectGamesByRounds)
    .sort(([a], [b]) => Number(b) - Number(a))
    .map(([rounds, n]) => `${rounds} rounds ×${n}`)
    .join(' · ');
  const counts = Object.keys(m.winRateByPlayerCount).sort((a, b) => Number(a) - Number(b));

  return (
    <CollapsiblePanel storageId={STATS_PANEL} title="Stats">
      {filter}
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
    </CollapsiblePanel>
  );
}

function HistoryRow({ game: g }: { game: GameResultEntry }) {
  const standing =
    g.placement !== null && g.placementOf !== null
      ? `${ordinal(g.placement)} of ${g.placementOf}`
      : endedText(g);
  const played = new Date(g.playedAt).toLocaleDateString(undefined, { dateStyle: 'medium' });
  const { exact, overbid, underbid } = g.bidRecord;

  return (
    <li className="card history-row">
      <div className="card-head">
        <span className="history-standing">
          <span className={`badge ${g.outcome}`}>{OUTCOME_TEXT[g.outcome]}</span>
          {g.perfect && <span className="badge perfect">Perfect</span>}
          <span>{standing}</span>
        </span>
        <span className="history-score">
          <span className="visually-hidden">Final score </span>
          {scoreText(g.finalScore)}
        </span>
      </div>
      <p className="muted history-meta">
        {plural(g.playerCount, 'player')} · {g.roundsPlayed} of {plural(g.roundCount, 'round')} · {BID_RULE_NAMES[g.bidRule]} ·{' '}
        {played}
      </p>
      <p className="history-bids">
        {exact} exact · {overbid} overbid · {underbid} underbid
      </p>
      {g.opponents.length > 0 && <Opponents opponents={g.opponents} />}
    </li>
  );
}

/**
 * The row's opponents as avatars. Hovering one (with a mouse), tapping it or focusing it shows the
 * opponent's name in a small tag above it, like a spectator's head in the stands; a tapped name
 * hides after 3 seconds, on a second tap or on a tap anywhere else.
 */
function Opponents({ opponents }: { opponents: HistoryOpponent[] }) {
  const [shown, setShown] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!shown) return;
    const hide = () => setShown(null);
    const timer = setTimeout(hide, NAME_MS);
    const away = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target.closest('[data-opponent]') : null;
      if (!target || !list.current?.contains(target) || target.getAttribute('data-opponent') !== shown) hide();
    };
    document.addEventListener('pointerdown', away);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('pointerdown', away);
    };
  }, [shown]);

  return (
    <ul className="history-opponents" aria-label="Opponents" ref={list}>
      {opponents.map((o) => (
        <li key={o.userId}>
          <button
            type="button"
            className={shown === o.userId ? 'history-opponent show-name' : 'history-opponent'}
            data-opponent={o.userId}
            aria-label={o.displayName}
            onClick={() => setShown((was) => (was === o.userId ? null : o.userId))}
          >
            <Avatar config={o.avatarConfig} size={AVATAR_SIZE.scoreboard} />
            <span className="opponent-name" aria-hidden="true">
              {o.displayName}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
