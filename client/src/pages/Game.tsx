import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Link, useParams } from 'react-router';
import { leaveRoom } from '../api/rooms';
import { SUITS, type Card as CardData, type PlayEntry, type Suit } from '../api/types';
import { Card, CardBack, SUIT_NAMES, SUIT_SYMBOLS, cardKey, cardLabel } from '../components/Card';
import { useToast } from '../components/Toast';
import { MotionContext, useCountUp, useEnter, usePresence } from '../hooks/motion';
import { useAuth } from '../context/AuthContext';
import { ABANDON_MESSAGES, currentTurnId, isLegal, sameCard, useGame, type GameView, type RoundResult, type SeatView } from '../context/GameContext';
import { useRealtime } from '../context/SocketContext';
import { AVATAR_SIZE, Avatar } from '../components/Avatar';
import { RECONNECT_WINDOW_MS } from '../../../server/src/shared/reconnect';

/** How long the round summary stays up before the next round shows (docs/design/ui-foundation.md). */
const ROUND_SUMMARY_MS = 3000;

/** "1:05" for 65 seconds. */
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** "1 minute 5 seconds" for 65, for screen readers. */
function spokenDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  const part = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (m === 0) return part(s, 'second');
  return s === 0 ? part(m, 'minute') : `${part(m, 'minute')} ${part(s, 'second')}`;
}

/**
 * The game board: everyone seated around an oval table, you at the bottom, trump in the middle and
 * each played card in front of its player. Your actions and hand sit under the table, then the
 * scoreboard (beside the table on wide screens). The round summary is an overlay; the game-over
 * screen replaces the board.
 */
export function GamePage() {
  const { id } = useParams<{ id: string }>();
  const { game } = useGame();
  const { connected } = useRealtime();

  if (!game || game.gameId !== id) {
    return (
      <main className="page">
        <p className="muted">{connected ? 'You are not in this game.' : 'Connecting…'}</p>
        <Link to="/">Back to lobby</Link>
      </main>
    );
  }
  return <MotionContext.Provider value={!game.restored}>{screen(game, connected)}</MotionContext.Provider>;
}

function screen(game: GameView, connected: boolean) {
  if (game.abandoned) return <Abandoned game={game} />;
  if (game.gameOver) return <GameOver game={game} />;
  return (
    <>
      {!connected && (
        <p className="banner warn" role="status">
          {/* Spectators have no seat to hold. */}
          Connection lost. Reconnecting…
          {!game.isSpectator && ` Your seat is held for ${spokenDuration(RECONNECT_WINDOW_MS / 1000)}.`}
        </p>
      )}
      <Board game={game} />
      <TrumpSheet game={game} />
      {game.roundSummary && <RoundSummary key={game.roundSummary.roundNumber} game={game} result={game.roundSummary} />}
      {!game.roundSummary && game.decision && <ContinueOrEnd game={game} />}
    </>
  );
}

/** Leaves the room (POST /rooms/{roomId}/leave). The server then moves the socket to the lobby. */
function useLeave(roomId: string) {
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const leave = async () => {
    setLeaving(true);
    setError(null);
    try {
      await leaveRoom(roomId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not leave the room.');
      setLeaving(false);
    }
  };
  return { leave, leaving, error };
}

/** "Leave game": a quit. The player cannot come back as a player, so confirm first. */
function LeaveGame({ game }: { game: GameView }) {
  const { leave, leaving, error } = useLeave(game.roomId);
  const label = game.isSpectator ? 'Stop watching' : 'Leave game';
  const onClick = () => {
    if (game.isSpectator || window.confirm('Leave this game? You cannot rejoin it as a player (you may watch it as a spectator).')) {
      void leave();
    }
  };
  return (
    <>
      <button type="button" className="link" onClick={onClick} disabled={leaving}>
        {label}
      </button>
      {error && (
        <span className="error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}

const nameOf = (game: GameView, id: string | null, me: string) =>
  id === me ? 'You' : ((id && game.names[id]) ?? 'Someone');

/** A point on the table's oval: `--x`/`--y` in -1..1, read by the seat and trick-card CSS. */
type TablePos = CSSProperties & { '--x': number; '--y': number };

/**
 * Where each player sits. You sit at the bottom; the rest follow in seat order, clockwise, so the
 * next player (the one on your left) is on the left of the screen. Spectators see seat 1 at the
 * bottom. Returns the seats in that order with their position on the oval.
 *
 * Seats are spaced evenly by distance around the rim, not by angle: on a tall phone oval, equal
 * angles bunch the seats at the top and bottom, where the curve is tight. `aspect` is the felt's
 * height / width (1 until it has been measured).
 */
function tableOrder(game: GameView, me: string, aspect: number): { seat: SeatView; pos: TablePos }[] {
  const n = game.seats.length;
  const mine = game.isSpectator ? -1 : game.seats.findIndex((s) => s.userId === me);
  const start = mine < 0 ? 0 : mine;
  const angles = evenAngles(n, aspect);
  return Array.from({ length: n }, (_, i) => {
    const seat = game.seats[(start + i) % n];
    const pos = { '--x': round3(Math.cos(angles[i])), '--y': round3(Math.sin(angles[i])) } as TablePos;
    return { seat, pos };
  });
}
const round3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * `n` parameter angles t on the ellipse (cos t, aspect·sin t), equally spaced by arc length,
 * starting at the bottom (t = 90°; screen y points down) and running bottom → left → top → right.
 */
function evenAngles(n: number, aspect: number): number[] {
  const steps = 720;
  const dt = (2 * Math.PI) / steps;
  const at = (k: number) => Math.PI / 2 + k * dt;
  // Cumulative arc length at each sample.
  const cum = [0];
  for (let k = 1; k <= steps; k++) {
    const t = at(k - 0.5);
    cum.push(cum[k - 1] + Math.hypot(Math.sin(t), aspect * Math.cos(t)) * dt);
  }
  const total = cum[steps];
  const out: number[] = [];
  let k = 0;
  for (let i = 0; i < n; i++) {
    const target = (i * total) / n;
    while (cum[k + 1] < target) k++;
    const frac = cum[k + 1] === cum[k] ? 0 : (target - cum[k]) / (cum[k + 1] - cum[k]);
    out.push(at(k + frac));
  }
  return out;
}

/**
 * Height / width of the oval the seats sit on, kept current as the table resizes. Seat centres are
 * inset (--rim − --seat-out) from the table box (see .seat in global.css). Measured before paint so
 * the seats never show at their unmeasured places first.
 */
function useAspect(): [(el: HTMLElement | null) => void, number] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [aspect, setAspect] = useState(1);
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => {
      const css = getComputedStyle(el);
      const inset = 2 * ((parseFloat(css.getPropertyValue('--rim')) || 0) - (parseFloat(css.getPropertyValue('--seat-out')) || 0));
      const w = el.clientWidth - inset;
      const h = el.clientHeight - inset;
      if (w > 0 && h > 0) setAspect(h / w);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, aspect];
}

function Board({ game }: { game: GameView }) {
  const { user } = useAuth();
  const { playCard } = useGame();
  const { toast } = useToast();
  const me = user?.id ?? '';
  const turnId = currentTurnId(game);
  const [tableRef, aspect] = useAspect();
  const order = tableOrder(game, me, aspect);
  const positions = new Map(order.map(({ seat, pos }) => [seat.userId, pos]));
  const mySeat = game.isSpectator ? null : (game.seats.find((s) => s.userId === me) ?? null);
  const bidTotal = game.seats.reduce((sum, s) => sum + (s.bid ?? 0), 0);
  // Two taps to play (animation-transitions.md, "Card selected state"): the first picks a card,
  // the second (or the Play button) sends it.
  const [selected, setSelected] = useState<CardData | null>(null);
  // The card just sent, until the server answers (a new prompt, or an error re-enabling the hand).
  const [sent, setSent] = useState<CardData | null>(null);
  // A rejected card flashes red; `n` restarts the flash if the same card is rejected again.
  const [flash, setFlash] = useState<{ card: CardData; n: number } | null>(null);
  const pending = useRef<CardData | null>(null);
  // Declared before the reset below: an invalid_play_error also replaces playRequest.
  useEffect(() => {
    if (!game.error || !pending.current) return;
    toast(game.error, 'error');
    const card = pending.current;
    pending.current = null;
    setFlash((f) => ({ card, n: (f?.n ?? 0) + 1 }));
  }, [game.error, toast]);
  useEffect(() => {
    setSent(null);
    setSelected(null);
  }, [game.playRequest, game.error]);
  useEffect(() => {
    if (!game.playRequest) pending.current = null;
  }, [game.playRequest]);
  const play = (card: CardData) => {
    setSelected(null);
    setSent(card);
    pending.current = card;
    playCard(card);
  };

  const status = sent ? 'Playing your card…' : statusLine(game, me, turnId);
  const myMove = !sent && !!(game.trumpRequest || game.bidRequest || game.playRequest);
  const stalled = turnId ? game.seats.find((s) => s.userId === turnId && !s.connected) : undefined;
  const wonBy = game.lastTrick && !(game.trick && game.trick.cards.length > 0) ? game.lastTrick.winnerId : null;

  return (
    <main className={game.isSpectator ? 'game watching' : 'game'}>
      <div className="game-head">
        <header className="game-bar">
          <span>
            Round <strong>{game.roundNumber}</strong> of {game.roundCount}
          </span>
          <span>
            Bids <strong>{bidTotal}</strong> / {game.roundNumber} trick{game.roundNumber === 1 ? '' : 's'}
          </span>
          <span className="muted">{game.bidRule === 'uneven' ? 'Uneven bidding' : 'Open bidding'}</span>
          {game.isSpectator && <span className="badge">Spectating</span>}
          <LeaveGame game={game} />
        </header>
        {game.timeWarning && <TimeWarning endsAt={game.timeWarning.endsAt} />}
        {stalled && (
          <p className="banner warn" role="status">
            Game paused: waiting for {stalled.userId === me ? 'you' : stalled.displayName} to reconnect.
          </p>
        )}
        {game.notice && <GameNotice text={game.notice} />}
      </div>

      <section className={order.length >= 7 ? 'round-table crowded' : 'round-table'} aria-label="Table" ref={tableRef}>
        <div className="felt" aria-hidden="true" />
        <Trump game={game} />
        <TrickArea game={game} me={me} positions={positions} />
        <ol className="seats" aria-label="Players, clockwise">
          {order.map(({ seat, pos }) => (
            <Seat
              key={seat.userId}
              seat={seat}
              pos={pos}
              isMe={seat.userId === me}
              isDealer={seat.userId === game.dealerId}
              isTurn={seat.userId === turnId}
              wonTrick={seat.userId === wonBy}
            />
          ))}
        </ol>
      </section>

      <TableKey anyAway={game.seats.some((s) => !s.connected)} />

      <p className={myMove ? 'status mine' : 'status'} role="status">
        {status}
      </p>

      {mySeat && (
        <section className="me" aria-label="Your hand">
          <div className="me-head">
            <span className="grow muted">Your hand</span>
            <span>{bidProgress(mySeat)}</span>
          </div>
          <Actions game={game} />
          <Hand game={game} sent={sent} selected={selected} flash={flash} onSelect={setSelected} onPlay={play} />
          {game.playRequest && !sent && <PlayBar selected={selected} onPlay={play} />}
        </section>
      )}

      <Scoreboard game={game} turnId={turnId} />
    </main>
  );
}

/** "Bid 3 · Won 1 · Need 2 more", the over/under status from docs/product/prd.md. */
function bidProgress(seat: SeatView): string {
  if (seat.bid === null) return 'No bid yet';
  const base = `Bid ${seat.bid} · Won ${seat.tricksWon}`;
  const need = seat.bid - seat.tricksWon;
  if (need > 0) return `${base} · Need ${need} more`;
  if (need < 0) return `${base} · ${-need} over`;
  return `${base} · On target`;
}

function TimeWarning({ endsAt }: { endsAt: string }) {
  const left = useSecondsLeft(endsAt, 0);
  const at = new Date(endsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return (
    <p className="banner warn" role="status">
      Time limit: this game stops at {at} ({Math.ceil(left / 60)} min left) and will not be scored.
    </p>
  );
}

function GameNotice({ text }: { text: string }) {
  const { clearNotice } = useGame();
  return (
    <p className="banner" role="status">
      {text}{' '}
      <button type="button" className="link" onClick={clearNotice}>
        Dismiss
      </button>
    </p>
  );
}

/** "Reconnecting · 1:23" on a player whose seat is held for them. */
function Disconnected({ deadline, compact = false }: { deadline: string | null; compact?: boolean }) {
  const left = useSecondsLeft(deadline, RECONNECT_WINDOW_MS);
  const time = deadline ? clock(left) : null;
  if (compact) {
    // Short enough for a seat on a full phone table; the full wording is for screen readers.
    return (
      <span className="badge away" title="Reconnecting">
        <span aria-hidden="true">Away{time ? ` ${time}` : ''}</span>
        <span className="visually-hidden">Reconnecting{time ? `, ${spokenDuration(left)} left` : ''}</span>
      </span>
    );
  }
  return <span className="badge away">Reconnecting{time ? ` · ${time}` : '…'}</span>;
}

/** One player's place at the table: avatar, name, bid and tricks, cards left, dealer button. */
function Seat({
  seat,
  pos,
  isMe,
  isDealer,
  isTurn,
  wonTrick,
}: {
  seat: SeatView;
  pos: TablePos;
  isMe: boolean;
  isDealer: boolean;
  isTurn: boolean;
  wonTrick: boolean;
}) {
  const cls = ['seat', isMe && 'you', isTurn && 'turn', !seat.connected && 'away'].filter(Boolean).join(' ');
  const cards = `${seat.handCount} card${seat.handCount === 1 ? '' : 's'}`;
  return (
    <li className={cls} style={pos} aria-current={isTurn ? 'true' : undefined}>
      <span className="seat-avatar">
        <Avatar config={seat.avatarConfig} size={AVATAR_SIZE.chip} />
        {!seat.connected && <AwayIcon />}
        {wonTrick && <WinRing />}
        {isDealer && (
          <span className="dealer-chip" title="Dealer">
            D<span className="visually-hidden">ealer</span>
          </span>
        )}
        {seat.handCount > 0 && !isMe && (
          <span className="card-count" title={cards}>
            <span aria-hidden="true">{seat.handCount}</span>
            <span className="visually-hidden">{cards}</span>
          </span>
        )}
      </span>
      <span className="seat-name">{isMe ? 'You' : seat.displayName}</span>
      {seat.bid === null ? (
        <span className="seat-bid pending">
          Bid <span aria-hidden="true">?</span>
          <span className="visually-hidden">not placed yet</span>
        </span>
      ) : (
        <BidChip key={seat.bid} bid={seat.bid} won={seat.tricksWon} />
      )}
      {!seat.connected && <Disconnected deadline={seat.reconnectDeadline} compact />}
    </li>
  );
}

/** "Won 1/3" once the bid is in: the chip bounces in when the bid locks, the count pops per trick. */
function BidChip({ bid, won }: { bid: number; won: number }) {
  const enter = useEnter();
  return (
    <span className={enter ? 'seat-bid chip in' : 'seat-bid chip'}>
      Won <WonCount key={won} won={won} />/{bid}
    </span>
  );
}

function WonCount({ won }: { won: number }) {
  const enter = useEnter();
  return <span className={enter && won > 0 ? 'won-count pop' : 'won-count'}>{won}</span>;
}

/** The gold ring that pulses on the seat of whoever just won the trick. */
function WinRing() {
  return useEnter() ? <span className="win-ring" aria-hidden="true" /> : null;
}

/** Over the avatar of a player whose connection dropped. */
function AwayIcon() {
  return (
    <span className="away-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
        <path d="M2 8.5a15 15 0 0 1 20 0M5.5 12a10 10 0 0 1 13 0M9 15.5a5 5 0 0 1 6 0" />
        <circle cx="12" cy="19" r="1" fill="currentColor" />
        <path d="M3 3l18 18" />
      </svg>
    </span>
  );
}

/** What the seat markers mean, always visible (a tooltip can't be read on a phone). */
function TableKey({ anyAway }: { anyAway: boolean }) {
  return (
    <p className="table-key" aria-hidden="true">
      <span>
        <span className="dealer-chip">D</span> Dealer
      </span>
      <span>
        {/* A blank card back: a sample number here reads as someone's real count. */}
        <span className="card-count" /> Cards left in hand
      </span>
      {anyAway && (
        <span>
          <span className="badge away">Away</span> Reconnecting
        </span>
      )}
    </p>
  );
}

/** The trump card, in the middle of the table. */
function Trump({ game }: { game: GameView }) {
  if (game.roundNumber === 0) return null;
  const card = game.trumpCard;
  const choosing = game.stage === 'choosing_trump';
  // Two short lines at most, so the trick cards around it never cover it on a small table.
  let kicker = 'Trump';
  let label: string;
  let spoken: string;
  if (choosing) {
    kicker = 'Wizard';
    label = 'Dealer choosing…';
    spoken = 'Wizard turned up: the dealer is choosing trump';
  } else if (game.trumpSuit) {
    label = `${SUIT_SYMBOLS[game.trumpSuit]} ${SUIT_NAMES[game.trumpSuit]}`;
    if (game.trumpSource === 'declaration') kicker = 'Trump · declared';
    spoken = `Trump: ${SUIT_NAMES[game.trumpSuit]}${game.trumpSource === 'declaration' ? ', declared by the dealer' : ''}`;
  } else {
    label = 'No trump';
    if (!card) kicker = 'All dealt';
    spoken = card ? 'No trump' : 'No trump: every card was dealt';
  }
  const red = game.trumpSuit === 'hearts' || game.trumpSuit === 'diamonds';
  return (
    <div className="trump" aria-label={spoken} role="group">
      {card ? (
        <span className={choosing ? 'trump-card choosing' : 'trump-card'}>
          {/* Keyed by round: each round's flip turns face up as it is dealt. */}
          <FlipCard key={game.roundNumber} card={card} />
        </span>
      ) : (
        <span className="playing-card small empty" aria-hidden="true" />
      )}
      <TrumpText key={`${game.roundNumber}-${choosing}-${game.trumpSuit}`} kicker={kicker} label={label} red={red} />
    </div>
  );
}

/** A card that turns face up as it mounts (trump_revealed: rotateY with backface-visibility). */
function FlipCard({ card }: { card: CardData }) {
  const enter = useEnter();
  return (
    <span className={enter ? 'flip in' : 'flip'}>
      <Card card={card} size="small" />
      <CardBack size="small" />
    </span>
  );
}

/** The trump label, which pulses in when trump is settled. */
function TrumpText({ kicker, label, red }: { kicker: string; label: string; red: boolean }) {
  const enter = useEnter();
  return (
    <span className={enter ? 'trump-text in' : 'trump-text'} aria-hidden="true">
      <span className="trump-kicker">{kicker}</span>
      <strong className={red ? 'red' : undefined}>{label}</strong>
    </span>
  );
}

/**
 * The trick being played or, until the next card, the one just won (winner highlighted). Each card
 * lies on the felt in front of the player who played it; later cards stack on top.
 */
function TrickArea({ game, me, positions }: { game: GameView; me: string; positions: Map<string, TablePos> }) {
  const live = game.trick && game.trick.cards.length > 0 ? game.trick : null;
  const shown: PlayEntry[] | null = live ? live.cards : (game.lastTrick?.cards ?? null);
  if (!shown) return null;
  const winner = live ? null : game.lastTrick!.winnerId;
  return (
    <ol className="trick" aria-label={live ? `Trick ${live.trickNumber}` : 'Last trick'}>
      {shown.map((e, i) => {
        const seated = positions.get(e.player_id);
        const pos = seated ?? vacatedPos(shown, i, positions);
        const won = e.player_id === winner;
        const cls = ['trick-card', won && 'won', !seated && 'gone'].filter(Boolean).join(' ');
        return (
          <li key={cardKey(e.card, i)} className={cls} style={{ ...pos, zIndex: i + 1 }}>
            <Card card={e.card} size="small" />
            {!seated && (
              <span className="trick-name" aria-hidden="true">
                {game.names[e.player_id] ?? 'Left'}
              </span>
            )}
            <span className="visually-hidden">
              {' '}
              played by {nameOf(game, e.player_id, me)}
              {i === 0 ? ', led' : ''}
              {won ? ', won the trick' : ''}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Where to lay a card from a player who has left the table: where their seat was, between the
 * players who played just before and after them (play goes round in seat order). Never the
 * centre, which is where trump lies.
 */
function vacatedPos(cards: PlayEntry[], i: number, positions: Map<string, TablePos>): TablePos {
  const n = cards.length;
  const find = (step: number) => {
    for (let k = 1; k < n; k++) {
      const p = positions.get(cards[(i + step * k + n) % n].player_id);
      if (p) return p;
    }
    return null;
  };
  const before = find(-1);
  const after = find(1);
  let x = (before?.['--x'] ?? 0) + (after?.['--x'] ?? 0);
  let y = (before?.['--y'] ?? 0) + (after?.['--y'] ?? 0);
  if (before && after && Math.hypot(x, y) < 0.2) {
    // Opposite each other (or the same seat): the gap is a quarter turn on from the earlier one.
    x = -before['--y'];
    y = before['--x'];
  }
  const len = Math.hypot(x, y);
  return (len < 0.01 ? { '--x': 0, '--y': -1 } : { '--x': round3(x / len), '--y': round3(y / len) }) as TablePos;
}

function statusLine(game: GameView, me: string, turnId: string | null): string {
  const name = (id: string | null) => (id === me ? 'you' : ((id && game.names[id]) ?? 'someone'));
  switch (game.stage) {
    case 'choosing_trump':
      return game.dealerId === me ? 'Choose the trump suit.' : `Waiting for ${name(game.dealerId)} to choose trump.`;
    case 'bidding':
      return turnId === me ? 'Your bid.' : `Waiting for ${name(turnId)} to bid.`;
    case 'deciding':
      return 'Only two players are left. Waiting to hear whether the game goes on.';
    case 'playing': {
      const won = game.lastTrick && !(game.trick && game.trick.cards.length > 0) ? `${nameOf(game, game.lastTrick.winnerId, me)} won the trick. ` : '';
      return won + (turnId === me ? 'Your turn: play a card.' : `Waiting for ${name(turnId)} to play.`);
    }
    default:
      return game.lastTrick ? `${nameOf(game, game.lastTrick.winnerId, me)} won the last trick.` : 'Dealing…';
  }
}

function Actions({ game }: { game: GameView }) {
  if (game.bidRequest) return <BidPicker key={game.bidRequest.allowedBids.join()} game={game} allowedBids={game.bidRequest.allowedBids} />;
  if (game.playRequest) {
    // The status line already says it's your turn, and a rejected card shows as a toast; only
    // explain why some cards are dimmed.
    const all = (game.hand ?? []).length;
    if (game.playRequest.legalCards.length === all) return null;
    return (
      <div className="action-panel">
        <p className="muted play-hint">You must follow the suit led, so only the highlighted cards can be played.</p>
      </div>
    );
  }
  // Choosing trump is a sheet over the board (TrumpSheet).
  if (game.trumpRequest) return null;
  return game.error ? (
    <p className="error" role="alert">
      {game.error}
    </p>
  ) : null;
}

/**
 * The bid: pick a number from 0 to the trick count, then confirm. Under uneven bidding the
 * forbidden number stays visible but disabled, with the reason as text (phones can't hover).
 */
function BidPicker({ game, allowedBids }: { game: GameView; allowedBids: number[] }) {
  const { placeBid } = useGame();
  const [choice, setChoice] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  useEffect(() => {
    if (game.error) setSending(false);
  }, [game.error]);
  const allowed = new Set(allowedBids);
  const tricks = game.roundNumber;
  const options = Array.from({ length: tricks + 1 }, (_, i) => i);
  const blocked = options.filter((b) => !allowed.has(b));
  const soFar = game.seats.reduce((sum, s) => sum + (s.bid ?? 0), 0);
  const placed = game.seats.filter((s) => s.bid !== null).length;
  const submit = () => {
    if (choice === null) return;
    setSending(true);
    placeBid(choice);
  };
  return (
    <div className="action-panel bid-picker">
      <p className="action-title" id="bid-title">
        How many tricks will you win?
      </p>
      <p className="muted bid-context">
        {placed === 0 ? 'You bid first.' : `Bids so far: ${soFar}.`} {tricks} trick{tricks === 1 ? '' : 's'} this round.
      </p>
      <div className="bid-grid" role="group" aria-labelledby="bid-title">
        {options.map((b) => (
          <button
            key={b}
            type="button"
            className={choice === b ? 'bid-num selected' : 'bid-num'}
            aria-pressed={choice === b}
            onClick={() => setChoice(b)}
            disabled={!allowed.has(b) || sending}
            aria-describedby={allowed.has(b) ? undefined : 'bid-blocked'}
          >
            {b}
          </button>
        ))}
      </div>
      {blocked.length > 0 && (
        <p className="muted" id="bid-blocked">
          Uneven bidding: you can't bid {blocked.join(' or ')}, because the total would equal the {tricks} trick
          {tricks === 1 ? '' : 's'}.
        </p>
      )}
      {game.error && (
        <p className="error" role="alert">
          {game.error}
        </p>
      )}
      <button type="button" className="primary bid-submit" onClick={submit} disabled={choice === null || sending}>
        {sending ? (
          'Bidding…'
        ) : choice === null ? (
          'Pick a number'
        ) : (
          <>
            Bid <span className="ui-num">{choice}</span>
          </>
        )}
      </button>
    </div>
  );
}

/**
 * The dealer's trump choice after a Wizard is turned up: a sheet that slides up over the board,
 * with the hand repeated small so the choice can be made without closing it.
 */
function TrumpSheet({ game }: { game: GameView }) {
  const { selectTrump } = useGame();
  const { mounted, leaving } = usePresence(game.trumpRequest, 150);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (game.trumpRequest) first.current?.focus();
  }, [game.trumpRequest]);
  if (!mounted) return null;
  return (
    <div className={leaving ? 'sheet-backdrop leaving' : 'sheet-backdrop'}>
      <div className="modal sheet" role="dialog" aria-modal="true" aria-labelledby="trump-title">
        <h2 id="trump-title">Choose trump</h2>
        <div className="sheet-flip">
          {game.trumpCard && <Card card={game.trumpCard} />}
          <p>A Wizard was turned up. As dealer, you name the trump suit for this round.</p>
        </div>
        {game.hand && game.hand.length > 0 && (
          <div className="sheet-hand">
            <p className="muted">Your hand</p>
            <ul className="mini-hand">
              {game.hand.map((c, i) => (
                <li key={cardKey(c, i)}>
                  <Card card={c} size="small" />
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="choice-grid suits">
          {SUITS.map((suit: Suit, i) => (
            <button
              key={suit}
              ref={i === 0 ? first : undefined}
              type="button"
              onClick={() => selectTrump(suit)}
              className={`suit-btn ${suit}`}
              disabled={leaving}
            >
              <span aria-hidden="true">{SUIT_SYMBOLS[suit]}</span> {SUIT_NAMES[suit]}
            </button>
          ))}
        </div>
        {game.error && !leaving && (
          <p className="error" role="alert">
            {game.error}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The player's hand. On their turn the legal cards are buttons: the first tap picks a card (it
 * lifts), a second tap plays it. The rest are dimmed and disabled. Cards of the trump suit carry a
 * gold border.
 */
function Hand({
  game,
  sent,
  selected,
  flash,
  onSelect,
  onPlay,
}: {
  game: GameView;
  sent: CardData | null;
  selected: CardData | null;
  flash: { card: CardData; n: number } | null;
  onSelect: (card: CardData) => void;
  onPlay: (card: CardData) => void;
}) {
  const myTurn = !!game.playRequest && !sent;
  return (
    <ul className="hand">
      {(game.hand ?? []).map((c, i) => {
        const legal = myTurn && isLegal(game, c);
        const picked = legal && !!selected && sameCard(selected, c);
        const trump = !!game.trumpSuit && c.suit === game.trumpSuit;
        const flashing = !!flash && sameCard(flash.card, c);
        const cls = [
          'card-btn',
          game.playRequest && (isLegal(game, c) ? 'legal' : 'unplayable'),
          picked && 'selected',
          trump && 'trump-suit',
          // Two names, alternated, so a second rejection of the same card replays the flash.
          flashing && `rejected r${flash!.n % 2}`,
        ]
          .filter(Boolean)
          .join(' ');
        const name = cardLabel(c) + (trump ? ', trump' : '');
        return (
          <li key={cardKey(c, i)}>
            <button
              type="button"
              className={cls}
              disabled={!legal}
              aria-label={!legal ? name : picked ? `Play ${name}` : `Choose ${name}`}
              onClick={() => (picked ? onPlay(c) : onSelect(c))}
            >
              <Card card={c} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Under the hand on your turn: confirms the picked card (the second tap, as a button). */
function PlayBar({ selected, onPlay }: { selected: CardData | null; onPlay: (card: CardData) => void }) {
  return (
    <div className="play-bar">
      <button type="button" className="primary" disabled={!selected} onClick={() => selected && onPlay(selected)}>
        {selected ? `Play ${cardLabel(selected)}` : 'Tap a card to choose it'}
      </button>
    </div>
  );
}

/** Running scores, with this round's bid and tricks; the round-by-round table on demand. */
function Scoreboard({ game, turnId }: { game: GameView; turnId: string | null }) {
  const [full, setFull] = useState(false);
  const leader = Math.max(...game.seats.map((s) => s.score));
  return (
    <section className="scoreboard" aria-label="Scoreboard">
      <div className="scoreboard-head">
        <h2>Scores</h2>
        {game.history.length > 0 && (
          <button type="button" className="link" onClick={() => setFull((f) => !f)} aria-expanded={full}>
            {full ? 'Hide rounds' : 'Round by round'}
          </button>
        )}
      </div>
      {/* More than five players: the body scrolls under a sticky header (ui-foundation.md). */}
      <div className={game.seats.length > 5 ? 'score-scroll' : undefined}>
      <table className="score-table">
        <thead>
          <tr>
            <th scope="col">Player</th>
            <th scope="col">Bid</th>
            <th scope="col">Won</th>
            <th scope="col">Score</th>
          </tr>
        </thead>
        <tbody>
          {game.seats.map((s) => (
            <tr key={s.userId} className={s.userId === turnId ? 'turn' : undefined}>
              <th scope="row">
                <span className="score-player">
                  <Avatar config={s.avatarConfig} size={AVATAR_SIZE.scoreboard} />
                  <span>
                    {s.displayName}
                    {s.score === leader && game.history.length > 0 && <span className="muted"> · leads</span>}
                  </span>
                </span>
              </th>
              <td>{s.bid ?? '–'}</td>
              <td>{s.bid === null ? '–' : s.tricksWon}</td>
              <td className="num">{s.score}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {full && <RoundTable game={game} history={game.history} />}
    </section>
  );
}

/** Every scored round: bid / won and the score change per player, with running totals. */
function RoundTable({ game, history }: { game: GameView; history: RoundResult[] }) {
  // A column for everyone who played a round: current seats first, then players who left.
  const seated = new Set(game.seats.map((s) => s.userId));
  const columns = [...game.seats.map((s) => s.userId)];
  for (const r of history) for (const p of r.players) if (!columns.includes(p.userId)) columns.push(p.userId);
  return (
    <div className="table-scroll">
      <table className="score-table rounds">
        <thead>
          <tr>
            <th scope="col">Round</th>
            {columns.map((id) => (
              <th key={id} scope="col">
                {game.names[id] ?? 'Someone'}
                {!seated.has(id) && <span className="muted"> (left)</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {history.map((r) => (
            <tr key={r.roundNumber}>
              <th scope="row">{r.roundNumber}</th>
              {columns.map((id) => {
                const p = r.players.find((q) => q.userId === id);
                return p ? (
                  <td key={id}>
                    <span className="muted">
                      {p.bid}/{p.tricksWon}
                    </span>{' '}
                    <Delta value={p.delta} /> <strong className="num">{p.total}</strong>
                  </td>
                ) : (
                  <td key={id} className="muted">
                    —
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Delta({ value }: { value: number }) {
  return <span className={value >= 0 ? 'delta pos' : 'delta neg'}>{value > 0 ? `+${value}` : value}</span>;
}

/** Seconds left until `iso`, ticking. */
function useSecondsLeft(iso: string | null, fallbackMs: number): number {
  const [target] = useState(() => (iso ? Date.parse(iso) : Date.now() + fallbackMs));
  const end = iso ? Date.parse(iso) : target;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  return Math.max(0, Math.ceil((end - now) / 1000));
}

/**
 * The round just scored, over the board, for a few seconds (tap to close sooner). Rows slide in
 * one after another, each score change counts up, then the new total flashes in.
 */
function RoundSummary({ game, result }: { game: GameView; result: RoundResult }) {
  const { dismissSummary } = useGame();
  const enter = useEnter();
  const left = useSecondsLeft(null, ROUND_SUMMARY_MS);
  useEffect(() => {
    const t = setTimeout(dismissSummary, ROUND_SUMMARY_MS);
    return () => clearTimeout(t);
  }, [result, dismissSummary]);
  const last = result.roundNumber >= game.roundCount;
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="round-summary-title">
      <div className="modal">
        <h2 id="round-summary-title">Round {result.roundNumber} scores</h2>
        <table className="score-table">
          <thead>
            <tr>
              <th scope="col">Player</th>
              <th scope="col">Bid</th>
              <th scope="col">Won</th>
              <th scope="col">Points</th>
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            {result.players.map((p, i) => (
              <SummaryRow key={p.userId} game={game} row={p} index={i} animate={enter} />
            ))}
          </tbody>
        </table>
        <div className="modal-foot">
          <span className="countdown">{last ? 'Final scores…' : `Next round in ${left}…`}</span>
          <button type="button" className="primary" onClick={dismissSummary}>
            Continue
          </button>
        </div>
      </div>
    </div>
  );
}

/** Rows enter 80ms apart (--row-index); each count starts as its row lands (--duration-normal). */
const ROW_STAGGER_MS = 80;
const ROW_ENTER_MS = 250;

function SummaryRow({ game, row, index, animate }: { game: GameView; row: RoundResult['players'][number]; index: number; animate: boolean }) {
  const [delta, done] = useCountUp(row.delta, ROW_ENTER_MS + index * ROW_STAGGER_MS, animate);
  const seat = game.seats.find((s) => s.userId === row.userId);
  const exact = row.bid === row.tricksWon;
  return (
    <tr className={animate ? 'row-in' : undefined} style={{ '--row-index': index } as CSSProperties}>
      <th scope="row">
        <span className="score-player">
          {seat && <Avatar config={seat.avatarConfig} size={AVATAR_SIZE.scoreboard} />}
          <span>{game.names[row.userId] ?? 'Someone'}</span>
        </span>
      </th>
      <td>{row.bid}</td>
      <td>{row.tricksWon}</td>
      <td>
        <span className={exact ? 'delta pos' : 'delta neg'}>{delta > 0 ? `+${delta}` : delta}</span>
      </td>
      <td className="num">
        {done ? (
          <span key="total" className={animate ? 'total flash' : 'total'}>
            {row.total}
          </span>
        ) : (
          row.total - row.delta
        )}
      </td>
    </tr>
  );
}

/**
 * continue_or_end_request: a drop left two players. They choose (no answer by the deadline counts
 * as end); everyone else waits.
 */
function ContinueOrEnd({ game }: { game: GameView }) {
  const { user } = useAuth();
  const { chooseContinueOrEnd } = useGame();
  const decision = game.decision!;
  const left = useSecondsLeft(decision.deadline, 60_000);
  const mine = decision.remainingIds.includes(user?.id ?? '');
  const others = decision.remainingIds.filter((id) => id !== user?.id).map((id) => nameOf(game, id, user?.id ?? ''));
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="decide-title">
      <div className="modal">
        <h2 id="decide-title">Only two players left</h2>
        {mine ? (
          decision.myChoice ? (
            <p>
              You chose to {decision.myChoice === 'continue' ? 'keep playing' : 'end the game'}. Waiting for {others.join(' and ')}…
            </p>
          ) : (
            <p>
              Keep playing with {others.join(' and ')}, or end the game now? Ending records it as unfinished, with no winner. If
              either of you ends it, or nobody answers in time, the game ends.
            </p>
          )
        ) : (
          <p>The two remaining players are deciding whether to keep playing.</p>
        )}
        {game.error && (
          <p className="error" role="alert">
            {game.error}
          </p>
        )}
        <div className="modal-foot">
          <span className="countdown" role="timer">
            {left}s left
          </span>
          {mine && !decision.myChoice && (
            <>
              <button type="button" onClick={() => chooseContinueOrEnd('end')}>
                End game
              </button>
              <button type="button" className="primary" onClick={() => chooseContinueOrEnd('continue')}>
                Keep playing
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** game_abandoned: the server stopped the game (time limit). The room closes after the countdown. */
function Abandoned({ game }: { game: GameView }) {
  const { leave, leaving, error } = useLeave(game.roomId);
  return (
    <main className="page game-over">
      <p className="muted">Game stopped</p>
      <h1>No result</h1>
      <p>{ABANDON_MESSAGES[game.abandoned!]}</p>
      <div className="game-over-foot">
        <span className="muted">You will be returned to the lobby shortly.</span>
        <button type="button" className="primary" onClick={() => void leave()} disabled={leaving}>
          Back to lobby
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </main>
  );
}

/**
 * Winners, final standings and every round, with the countdown back to the lobby. A finished game
 * opens with a celebration: the winner's name scales in under a confetti burst, then the standings
 * stagger in and, after two seconds, the countdown.
 */
function GameOver({ game }: { game: GameView }) {
  const over = game.gameOver!;
  const enter = useEnter();
  const left = useSecondsLeft(over.closesAt, 30_000);
  // The server then moves this socket to the lobby (lobby_snapshot), which navigates away.
  const { leave, leaving, error } = useLeave(game.roomId);
  const name = (id: string) => game.names[id] ?? 'Someone';
  const avatarOf = (id: string) => game.seats.find((s) => s.userId === id)?.avatarConfig;
  const standings = [...over.finalScores].sort((a, b) => b.score - a.score);
  const winners = over.winnerIds.map(name);
  const early = over.status === 'incomplete';

  return (
    <main className={enter ? 'page game-over in' : 'page game-over'}>
      {enter && !early && <Confetti />}
      <p className="muted">{early ? 'Game ended early' : 'Game over'}</p>
      {early ? (
        <h1>No winner: the game was not finished</h1>
      ) : (
        <h1 className="winner">
          <span className="crown" aria-hidden="true">
            ♛
          </span>{' '}
          {winners.length > 1 ? `${winners.join(' and ')} tie for the win` : `${winners[0]} wins`}
        </h1>
      )}

      <ol className="standings">
        {standings.map((e, i) => {
          const avatar = avatarOf(e.player_id);
          return (
            <li
              key={e.player_id}
              className={over.winnerIds.includes(e.player_id) ? 'won' : undefined}
              style={{ '--row-index': i } as CSSProperties}
            >
              <span className="order">{i + 1}</span>
              {avatar && <Avatar config={avatar} size={AVATAR_SIZE.scoreboard} />}
              <span className="grow">{name(e.player_id)}</span>
              <strong className="num">{e.score}</strong>
            </li>
          );
        })}
      </ol>

      {game.history.length > 0 && (
        <section aria-label="Round by round">
          <h2>Round by round</h2>
          <RoundTable game={game} history={game.history} />
        </section>
      )}

      <div className="game-over-foot">
        <span className="countdown" role="timer">
          Returning to lobby in {clock(left)}…
        </span>
        <button type="button" className="primary" onClick={() => void leave()} disabled={leaving}>
          Leave now
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </main>
  );
}

/** A fixed, pseudo-random spread for the 40 confetti pieces (the same on every render). */
const CONFETTI = Array.from({ length: 40 }, (_, i) => {
  const r = (k: number) => {
    const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453;
    return x - Math.floor(x);
  };
  return {
    '--left': `${(r(1) * 100).toFixed(1)}%`,
    '--dx': `${Math.round((r(2) - 0.5) * 160)}px`,
    '--rot': `${Math.round(r(3) * 720 - 360)}deg`,
    '--delay': `${Math.round(r(4) * 250)}ms`,
    '--fall': `${Math.round(70 + r(5) * 30)}vh`,
  } as CSSProperties;
});

/** game_over: a one-off burst of CSS confetti (40 pieces, 1.2s, no loop). Hidden under reduced motion. */
function Confetti() {
  return (
    <div className="confetti" aria-hidden="true">
      {CONFETTI.map((style, i) => (
        <i key={i} className={`c${i % 4}`} style={style} />
      ))}
    </div>
  );
}
