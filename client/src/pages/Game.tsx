import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MutableRefObject, type RefObject } from 'react';
import { Link, useParams } from 'react-router';
import { BID_RULE_NAMES, SUITS, type Card as CardData, type PlayEntry, type Suit } from '../api/types';
import { Card, CardBack, SUIT_NAMES, SUIT_SYMBOLS, cardKey, cardLabel } from '../components/Card';
import { useToast } from '../components/Toast';
import { MotionContext, useCountUp, useEnter, usePresence } from '../hooks/motion';
import { useAuth } from '../context/AuthContext';
import {
  ABANDON_MESSAGES,
  currentTurnId,
  isLegal,
  sameCard,
  useGame,
  type GameView,
  type LastTrick,
  type RoundResult,
  type SeatView,
} from '../context/GameContext';
import { canMoveCards, pageRect, settle, slide, sweep, travel, trickTimeline, type PageRect } from '../hooks/cardMotion';
import { useRealtime } from '../context/SocketContext';
import { AVATAR_SIZE, Avatar } from '../components/Avatar';
import { Stands } from '../components/Stands';
import { Dialog } from '../components/Dialog';
import { Menu } from '../components/Menu';
import { BookIcon, RulesDialog } from '../components/Rules';
import { RECONNECT_WINDOW_MS } from '../../../server/src/shared/reconnect';
import { ROUND_SUMMARY_MS } from '../../../server/src/shared/roundEnd';
import { serverNow } from '../socket/serverClock';

/** How long the round summary stays up before the next round shows (docs/design/ui-foundation.md). */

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
  // Snapshots already shown: a render that brings a new one must not animate (see `snapshots`).
  const shownSnapshots = useRef(0);
  const freshSnapshot = !!game && game.snapshots !== shownSnapshots.current;
  useEffect(() => {
    shownSnapshots.current = game?.snapshots ?? 0;
  });

  if (!game || game.gameId !== id) {
    return (
      <main className="page">
        <p className="muted">{connected ? 'You are not in this game.' : 'Connecting…'}</p>
        <Link to="/">Back to lobby</Link>
      </main>
    );
  }
  return <MotionContext.Provider value={!game.restored && !freshSnapshot}>{screen(game, connected)}</MotionContext.Provider>;
}

/** The game screen for the tutorial demo (demo/DemoPage.tsx), which has no server or snapshots. */
export function DemoGameScreen({ game }: { game: GameView }) {
  return <MotionContext.Provider value={true}>{screen(game, true)}</MotionContext.Provider>;
}

function screen(game: GameView, connected: boolean) {
  if (game.abandoned || game.gameOver) {
    // The way back to the lobby comes from the server, so say when we cannot hear it.
    return (
      <>
        {!connected && (
          <p className="banner warn" role="status">
            Connection lost. Reconnecting…
          </p>
        )}
        {game.abandoned ? <Abandoned game={game} /> : <GameOver game={game} />}
      </>
    );
  }
  return (
    <>
      {!connected && (
        <p className="banner warn" role="status">
          {/* Spectators have no seat to hold. */}
          Connection lost. Reconnecting…
          {!game.isSpectator && ` Your seat is held for ${spokenDuration(RECONNECT_WINDOW_MS / 1000)}.`}
        </p>
      )}
      <Board game={game} connected={connected} />
      <TrumpSheet game={game} />
      {game.roundSummary && <RoundSummary key={game.roundSummary.roundNumber} game={game} result={game.roundSummary} />}
      {!game.roundSummary && game.decision && <ContinueOrEnd game={game} />}
    </>
  );
}

/**
 * Leaves the game: POST /rooms/{roomId}/leave, after which the server moves the socket to the
 * lobby; in the demo, straight back to the lobby (GameValue.leave).
 */
function useLeave() {
  const { leave: leaveGame } = useGame();
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const leave = async () => {
    setLeaving(true);
    setError(null);
    try {
      await leaveGame();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not leave the room.');
      setLeaving(false);
    }
  };
  return { leave, leaving, error };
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

/** Whether spectators' heads show around the table: per device (localStorage), on unless turned off. */
const STANDS_KEY = 'wizard:showSpectatorsOnTable';

function useShowStands(): [boolean, () => void] {
  const [show, setShow] = useState(() => {
    try {
      return localStorage.getItem(STANDS_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const toggle = () =>
    setShow((was) => {
      try {
        if (was) localStorage.setItem(STANDS_KEY, '0');
        else localStorage.removeItem(STANDS_KEY);
      } catch {
        // Storage blocked (private mode): the choice lasts until the page closes.
      }
      return !was;
    });
  return [show, toggle];
}

function Board({ game, connected }: { game: GameView; connected: boolean }) {
  const { user } = useAuth();
  const [showStands, toggleStands] = useShowStands();
  // Leave game lives in the menu; its error shows under the bar, where it has room to wrap.
  const leaveState = useLeave();
  const { playCard } = useGame();
  const { toast } = useToast();
  const me = user?.id ?? '';
  const turnId = currentTurnId(game);
  const [tableRef, aspect] = useAspect();
  const order = tableOrder(game, me, aspect);
  const positions = new Map(order.map(({ seat, pos }) => [seat.userId, pos]));
  const mySeat = game.isSpectator ? null : (game.seats.find((s) => s.userId === me) ?? null);
  const bidTotal = game.seats.reduce((sum, s) => sum + (s.bid ?? 0), 0);
  // Blind bids are taken: only who has bid is known, not the total.
  const blindBidding = game.bidRule === 'blind' && game.stage === 'bidding';
  const bidsIn = game.seats.filter((s) => s.hasBid).length;
  // The card just sent, until the server answers (a new prompt, or an error re-enabling the hand).
  const [sent, setSent] = useState<SentCard | null>(null);
  // While the server has not answered the play_request it was sent for, your card is already on
  // the table (animation-transitions.md, rule 1's exception). Any answer replaces playRequest, so
  // it is pending for this render only if the request is still the same object: card_played puts
  // the real card in its place (same key, so it does not travel again); invalid_play_error sends
  // it back to the hand. While the connection is down nobody knows whether the server has it, so
  // the card waits lifted in the hand instead (the reconnect's state_snapshot settles it).
  const awaiting = !!sent && !!game.playRequest && sent.request === game.playRequest;
  const pendingPlay = awaiting && connected && game.trick ? sent : null;
  // A rejected card flashes red; `n` restarts the flash if the same card is rejected again.
  const [flash, setFlash] = useState<{ card: CardData; n: number } | null>(null);
  const pending = useRef<CardData | null>(null);
  // Where each card in the hand was last drawn: a played card travels to the table from there.
  const handRects = useRef<HandRects>(new Map());
  // Declared before the reset below: an invalid_play_error also replaces playRequest.
  useEffect(() => {
    if (!game.error || !pending.current) return;
    toast(game.error, 'error');
    const card = pending.current;
    pending.current = null;
    setFlash((f) => ({ card, n: (f?.n ?? 0) + 1 }));
  }, [game.error, toast]);
  // The server's answer ends the wait: a new playRequest (card_played, invalid_play_error, a
  // snapshot) or an error. Not the local clear_error that playCard dispatches as the card is sent.
  useEffect(() => setSent(null), [game.playRequest]);
  useEffect(() => {
    if (game.error) setSent(null);
  }, [game.error]);
  useEffect(() => {
    if (!game.playRequest) pending.current = null;
  }, [game.playRequest]);
  const play = (card: CardData, key: string, from: PageRect) => {
    setSent({ card, key, from, request: game.playRequest });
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
          <div className="game-bar-stats">
            <span>
              Round <strong>{game.roundNumber}</strong> of {game.roundCount}
            </span>
            {blindBidding ? (
              <span>
                Bids in <strong>{bidsIn}</strong> / {game.seats.length}
              </span>
            ) : (
              <span>
                Bids <strong>{bidTotal}</strong> / {game.roundNumber} trick{game.roundNumber === 1 ? '' : 's'}
              </span>
            )}
          </div>
          <div className="game-bar-end">
            {game.isSpectator && <span className="badge">Spectating</span>}
            <GameMenu game={game} me={me} showStands={showStands} onToggleStands={toggleStands} leaveState={leaveState} />
          </div>
        </header>
        {leaveState.error && (
          <p className="error" role="alert">
            {leaveState.error}
          </p>
        )}
        {game.timeWarning && <TimeWarning endsAt={game.timeWarning.endsAt} />}
        {stalled && <StalledBanner seat={stalled} me={me} bidDeadline={game.bidTurn?.userId === stalled.userId ? game.bidTurn.deadline : null} />}
        {game.notice && <GameNotice text={game.notice} />}
        <Coach />
      </div>

      <section className={order.length >= 7 ? 'round-table crowded' : 'round-table'} aria-label="Table" ref={tableRef}>
        <div className="felt" aria-hidden="true" />
        <Trump game={game} />
        {showStands && <Stands spectators={game.spectators} me={me} layoutKey={`${order.map(({ seat }) => seat.userId).join()}|${aspect}`} />}
        <TrickArea game={game} me={me} positions={positions} handRects={handRects} pendingCard={pendingPlay?.card ?? null} sent={sent} />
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
              bidDeadline={
                blindBidding
                  ? seat.hasBid
                    ? null
                    : game.bidDeadline
                  : game.bidTurn?.userId === seat.userId
                    ? game.bidTurn.deadline
                    : null
              }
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
          <Hand game={game} sent={sent} pendingCard={pendingPlay?.card ?? null} flash={flash} onPlay={play} handRects={handRects} />
          <PlayHint game={game} />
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

/**
 * The game menu: a ⋯ button at the right of the game bar holding what is not needed every turn:
 * the bid rule (text only), Watching (when anyone is), Rules and Leave game / Stop watching
 * (docs/product/ui-ux-flows.md, Game menu). No count on the button: the spectators' heads around
 * the table already show that someone is watching. Watching and Rules open as popups (Dialog);
 * focus returns to the ⋯ button when they close.
 */
function GameMenu({
  game,
  me,
  showStands,
  onToggleStands,
  leaveState: { leave, leaving },
}: {
  game: GameView;
  me: string;
  showStands: boolean;
  onToggleStands: () => void;
  leaveState: ReturnType<typeof useLeave>;
}) {
  const [dialog, setDialog] = useState<'watching' | 'rules' | null>(null);
  const { isDemo } = useGame();
  const button = useRef<HTMLButtonElement>(null);
  const n = game.spectators.length;
  const closeDialog = useCallback(() => {
    setDialog(null);
    button.current?.focus();
  }, []);
  // A quit: the player cannot come back as a player, so confirm first. The demo has nothing to lose.
  const onLeave = () => {
    if (isDemo || game.isSpectator || window.confirm('Leave this game? You cannot rejoin it as a player (you may watch it as a spectator).')) {
      void leave();
    }
  };

  return (
    <>
      <Menu
        label="Game menu"
        buttonRef={button}
        toggle={
          <span aria-hidden="true" className="dots">
            ⋯
          </span>
        }
      >
        {(close) => (
          <>
            <p className="menu-info">{BID_RULE_NAMES[game.bidRule]} bidding</p>
            {n > 0 && (
              <button type="button" className="ghost" onClick={() => {
                  close();
                  setDialog('watching');
                }} aria-haspopup="dialog">
                <EyeIcon />
                Watching <strong>{n}</strong>
              </button>
            )}
            <button type="button" className="ghost" onClick={() => {
                close();
                setDialog('rules');
              }} aria-haspopup="dialog">
              <BookIcon />
              Rules
            </button>
            <button type="button" className="ghost menu-danger" onClick={() => {
                close();
                onLeave();
              }} disabled={leaving}>
              {isDemo ? 'Exit tutorial' : game.isSpectator ? 'Stop watching' : 'Leave game'}
            </button>
          </>
        )}
      </Menu>
      {dialog === 'rules' && <RulesDialog bidRule={game.bidRule} onClose={closeDialog} />}
      {dialog === 'watching' && (
        <WatchingDialog game={game} me={me} showStands={showStands} onToggleStands={onToggleStands} onClose={closeDialog} />
      )}
    </>
  );
}

/**
 * Who is watching: the spectators' avatars and names in the order they arrived, updated live
 * (user_joined / user_left), and the Show on table switch for the heads around the table.
 */
function WatchingDialog({
  game,
  me,
  showStands,
  onToggleStands,
  onClose,
}: {
  game: GameView;
  me: string;
  showStands: boolean;
  onToggleStands: () => void;
  onClose(): void;
}) {
  return (
    <Dialog title="Watching" onClose={onClose} className="watching-sheet">
      {game.spectators.length === 0 ? (
        <p className="muted">No one is watching now.</p>
      ) : (
        <ul className="watching-names" aria-label="Spectators">
          {game.spectators.map((s) => (
            <li key={s.userId}>
              <Avatar config={s.avatarConfig} size={AVATAR_SIZE.header} />
              <span>
                {s.displayName}
                {s.userId === me ? ' (you)' : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      <button type="button" role="switch" aria-checked={showStands} className="ghost stands-switch" onClick={onToggleStands}>
        <span>Show on table</span>
        <span className="switch-track" aria-hidden="true" />
      </button>
    </Dialog>
  );
}

function EyeIcon() {
  return (
    <svg className="eye-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <circle cx="12" cy="12" r="3" fill="currentColor" />
    </svg>
  );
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

/** The tutorial's coaching for this moment (demo only): a card under the game bar. */
function Coach() {
  const { coach } = useGame();
  if (!coach) return null;
  return (
    <section className="coach" aria-live="polite" aria-label="Tutorial">
      <p className="coach-title">{coach.title}</p>
      <p className="coach-text">{coach.text}</p>
    </section>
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

/**
 * Whose turn it is, and they are away. While they are bidding the game is not paused: their bid
 * is placed for them when their bid clock runs out, so the banner says when. Otherwise (declaring
 * trump, playing a card) the game waits for them.
 */
function StalledBanner({ seat, me, bidDeadline }: { seat: SeatView; me: string; bidDeadline: string | null }) {
  const name = seat.userId === me ? 'you' : seat.displayName;
  if (!bidDeadline) {
    return (
      <p className="banner warn" role="status">
        Game paused: waiting for {name} to reconnect.
      </p>
    );
  }
  return (
    <p className="banner warn" role="status">
      <AwayBidLine name={seat.userId === me ? null : seat.displayName} deadline={bidDeadline} />
    </p>
  );
}

/** `name` null: it is you (a reconnecting moment before your seat shows connected again). */
function AwayBidLine({ name, deadline }: { name: string | null; deadline: string }) {
  const left = useSecondsLeft(deadline, 0);
  const time = <strong>{clock(left)}</strong>;
  if (name === null) return <>Bid within {time}, or a bid is placed for you.</>;
  return (
    <>
      {name} is away. If they don't return, a bid is placed for them in {time}.
    </>
  );
}

/** The bid countdown on the bidder's seat ("1:42"); the last 15 seconds in the warning colour. */
function BidClock({ deadline }: { deadline: string }) {
  const left = useSecondsLeft(deadline, 0);
  return (
    <span className={left <= 15 ? 'badge bid-clock low' : 'badge bid-clock'} title="Time left to bid">
      <span aria-hidden="true">{clock(left)}</span>
      <span className="visually-hidden">{spokenDuration(left)} left to bid</span>
    </span>
  );
}

/** Under the bid buttons: how long is left, and what the server will bid if time runs out. */
function BidCountdown({ deadline, autoBid }: { deadline: string; autoBid: number }) {
  const left = useSecondsLeft(deadline, 0);
  return (
    <p className={left <= 15 ? 'bid-countdown low' : 'bid-countdown muted'} role="timer" aria-live="off">
      Bid within <strong>{clock(left)}</strong>, or {autoBid} will be bid for you.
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
  bidDeadline,
}: {
  seat: SeatView;
  pos: TablePos;
  isMe: boolean;
  isDealer: boolean;
  isTurn: boolean;
  wonTrick: boolean;
  /** When the server bids for this player, while it is their turn to bid (under blind bidding, until they bid). */
  bidDeadline: string | null;
}) {
  const cls = ['seat', isMe && 'you', isTurn && 'turn', !seat.connected && 'away'].filter(Boolean).join(' ');
  const cards = `${seat.handCount} card${seat.handCount === 1 ? '' : 's'}`;
  return (
    <li className={cls} style={pos} aria-current={isTurn ? 'true' : undefined} data-seat={seat.userId}>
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
      {seat.bid === null && seat.hasBid ? (
        <BidPlaced />
      ) : seat.bid === null ? (
        <span className="seat-bid pending">
          Bid <span aria-hidden="true">?</span>
          <span className="visually-hidden">not placed yet</span>
        </span>
      ) : (
        <BidChip key={seat.bid} bid={seat.bid} won={seat.tricksWon} />
      )}
      {bidDeadline && <BidClock key={bidDeadline} deadline={bidDeadline} />}
      {!seat.connected && <Disconnected deadline={seat.reconnectDeadline} compact />}
    </li>
  );
}

/** Blind bidding: they have bid; the number is shown when every bid is in. Pops in like the bid chip. */
function BidPlaced() {
  const enter = useEnter();
  return (
    <span className={enter ? 'seat-bid chip placed in' : 'seat-bid chip placed'}>
      Bid <span aria-hidden="true">✓</span>
      <span className="visually-hidden">placed, hidden until everyone has bid</span>
    </span>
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

/**
 * Tricks won. A new win counts up when the swept trick reaches the seat (trick_complete step 4),
 * not when the trick is decided.
 */
function WonCount({ won }: { won: number }) {
  const enter = useEnter();
  const wait = enter && won > 0 && canMoveCards();
  const [shown, setShown] = useState(wait ? won - 1 : won);
  useEffect(() => {
    if (shown === won) return;
    const t = setTimeout(() => setShown(won), trickTimeline().arrive);
    return () => clearTimeout(t);
    // Keyed by `won`: one count per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <span className={enter && won > 0 && shown === won ? 'won-count pop' : 'won-count'}>{shown}</span>;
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

/** Last drawn place of each card in the hand, by its hand key (see handKeys). */
type HandRects = Map<string, { at: { x: number; y: number }; card: PageRect }>;

/** A card you tapped: its key in the hand, where it lay, and the play_request it answers. */
interface SentCard {
  card: CardData;
  key: string;
  /** The tapped card's place on the page: it travels to the table from here. */
  from: PageRect;
  request: GameView['playRequest'];
}

/** "wizard--" / "suited-hearts-12": identical cards share it. */
const cardId = (c: CardData) => `${c.type}-${c.suit ?? ''}-${c.rank ?? ''}`;

/** Suits in hand order: colours alternate red, black, red, black. */
const HAND_SUIT_ORDER: readonly Suit[] = ['hearts', 'spades', 'diamonds', 'clubs'];

/** Where a card sorts in the hand: Jesters first, then suits (rank low to high), Wizards last. */
function handSortKey(c: CardData): number {
  if (c.type === 'jester') return 0;
  if (c.type === 'wizard') return 1000;
  return 100 * (HAND_SUIT_ORDER.indexOf(c.suit!) + 1) + (c.rank ?? 0);
}

/** The hand as the player sees it, sorted (the server deals in no particular order). */
export function sortHand(hand: CardData[]): CardData[] {
  return [...hand].sort((a, b) => handSortKey(a) - handSortKey(b));
}

/** Stable keys for a hand: the card plus which copy it is ("wizard--#1"), not its position. */
function handKeys(hand: CardData[]): string[] {
  const seen = new Map<string, number>();
  return hand.map((c) => {
    const id = cardId(c);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return `${id}#${n}`;
  });
}

interface TableCard {
  key: string;
  entry: PlayEntry;
  pos: TablePos;
  seated: boolean;
  won: boolean;
  /** Taking the trick in progress with the cards so far: a thinner gold ring that moves as the lead changes. */
  winning: boolean;
  led: boolean;
}

/**
 * The trick on the felt: each card lies in front of the player who played it, later cards on top.
 * A card arrives by travelling from the player's hand (yours) or seat (anyone else's). When the
 * trick is won it stays for a moment, the winner's seat glows, then the cards sweep into that seat
 * and vanish (trick_complete). Under reduced motion, or right after a reconnect, the won trick
 * simply stays until the next card, as before.
 */
function TrickArea({
  game,
  me,
  positions,
  handRects,
  pendingCard,
  sent,
}: {
  game: GameView;
  me: string;
  positions: Map<string, TablePos>;
  handRects: MutableRefObject<HandRects>;
  /** Your card, played but not yet confirmed: shown as the trick's next card. */
  pendingCard: CardData | null;
  /** The card you tapped, which travels from where you tapped it. */
  sent: SentCard | null;
}) {
  const moving = useContext(MotionContext) && canMoveCards();
  // The won trick being swept, held here so the sweep finishes even if the next card (or the next
  // round) arrives first. Set during render, so its cards never leave the table for a frame.
  const [prevLast, setPrevLast] = useState(game.lastTrick);
  const [held, setHeld] = useState<LastTrick | null>(null);
  if (game.lastTrick !== prevLast) {
    setPrevLast(game.lastTrick);
    if (game.lastTrick && moving) setHeld(game.lastTrick);
  }
  const listRef = useRef<HTMLOListElement>(null);

  useEffect(() => {
    if (!held) return;
    const t = trickTimeline();
    const anims: Animation[] = [];
    const start = setTimeout(() => {
      const ol = listRef.current;
      if (!ol) return;
      const seat = ol.closest('.round-table')?.querySelector(`[data-seat="${CSS.escape(held.winnerId)}"] .seat-avatar`);
      const to = seat ? pageRect(seat) : null;
      ol.querySelectorAll<HTMLLIElement>(`li[data-trick="${trickKey(held.roundNumber, held.trickNumber)}"]`).forEach((li) => {
        const card = li.querySelector<HTMLElement>('.playing-card');
        if (card) anims.push(sweep(card, pageRect(li), to, 0));
      });
    }, t.sweep);
    const end = setTimeout(() => setHeld((h) => (h === held ? null : h)), t.end + 50);
    return () => {
      clearTimeout(start);
      clearTimeout(end);
      anims.forEach((x) => x.cancel());
    };
  }, [held]);

  // Your unconfirmed card goes after the trick's cards, under the key card_played will give it.
  const trick =
    game.trick && pendingCard && !game.trick.cards.some((c) => c.player_id === me)
      ? { ...game.trick, cards: [...game.trick.cards, { player_id: me, card: pendingCard }] }
      : game.trick;
  const current = trick && trick.cards.length > 0 ? trick : null;
  // Without motion the won trick stays, highlighted, until the next card is played.
  const resting = !moving && !current ? game.lastTrick : null;
  const cards: TableCard[] = [];
  const add = (list: PlayEntry[], round: number, trick: number, winnerId: string | null, winningId: string | null = null) =>
    list.forEach((entry, i) => {
      const seated = positions.get(entry.player_id);
      cards.push({
        key: `${trickKey(round, trick)}-${i}`,
        entry,
        pos: seated ?? vacatedPos(list, i, positions),
        seated: !!seated,
        won: entry.player_id === winnerId,
        winning: entry.player_id === winningId,
        led: i === 0,
      });
    });
  const sweeping = held && !(current && held.roundNumber === game.roundNumber && current.trickNumber === held.trickNumber) ? held : null;
  if (sweeping) add(sweeping.cards, sweeping.roundNumber, sweeping.trickNumber, sweeping.winnerId);
  if (current) add(current.cards, game.roundNumber, current.trickNumber, null, current.winnerSoFar);
  if (resting) add(resting.cards, resting.roundNumber, resting.trickNumber, resting.winnerId);
  if (cards.length === 0) return null;
  return (
    <ol className="trick" aria-label={current ? `Trick ${current.trickNumber}` : 'Last trick'} ref={listRef}>
      {cards.map((c, i) => (
        <TrickCard key={c.key} card={c} z={i + 1} game={game} me={me} handRects={handRects} sent={sent} />
      ))}
    </ol>
  );
}

const trickKey = (round: number, trick: number) => `r${round}-t${trick}`;

/** One card on the felt. It travels in from its player as it mounts (card_played). */
function TrickCard({
  card,
  z,
  game,
  me,
  handRects,
  sent,
}: {
  card: TableCard;
  z: number;
  game: GameView;
  me: string;
  handRects: MutableRefObject<HandRects>;
  sent: SentCard | null;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const enter = useEnter();
  useLayoutEffect(() => {
    const li = ref.current;
    const face = li?.querySelector<HTMLElement>('.playing-card');
    if (!enter || !li || !face || !canMoveCards()) return;
    const from = travelOrigin(li, card.entry, me, handRects.current, sent);
    if (from) travel(face, from);
    else settle(face);
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const { entry } = card;
  const cls = ['trick-card', card.won && 'won', card.winning && 'winning', !card.seated && 'gone'].filter(Boolean).join(' ');
  return (
    <li ref={ref} className={cls} style={{ ...card.pos, zIndex: z }} data-trick={card.key.replace(/-\d+$/, '')}>
      <Card card={entry.card} size="small" />
      {!card.seated && (
        <span className="trick-name" aria-hidden="true">
          {game.names[entry.player_id] ?? 'Left'}
        </span>
      )}
      <span className="visually-hidden">
        {' '}
        played by {nameOf(game, entry.player_id, me)}
        {card.led ? ', led' : ''}
        {card.won ? ', won the trick' : ''}
        {card.winning ? ', taking the trick so far' : ''}
      </span>
    </li>
  );
}

/**
 * Where a played card comes from: your own card from where you tapped it (`sent`), or else (played
 * for you: the last card) from where it lay in your hand, its last drawn place; anyone else's from
 * their seat. Null if neither is on screen.
 */
function travelOrigin(li: HTMLElement, entry: PlayEntry, me: string, rects: HandRects, sent: SentCard | null): PageRect | null {
  if (entry.player_id === me) {
    if (sent && sameCard(sent.card, entry.card)) return sent.from;
    const id = cardId(entry.card);
    for (const [key, r] of rects) {
      if (key.startsWith(`${id}#`) && !document.querySelector(`[data-card="${CSS.escape(key)}"]`)) return r.card;
    }
  }
  const seat = li.closest('.round-table')?.querySelector(`[data-seat="${CSS.escape(entry.player_id)}"] .seat-avatar`);
  return seat ? pageRect(seat) : null;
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
    case 'bidding': {
      if (game.bidRule !== 'blind') return turnId === me ? 'Your bid.' : `Waiting for ${name(turnId)} to bid.`;
      const waiting = game.seats.filter((s) => !s.hasBid);
      if (waiting.some((s) => s.userId === me)) return 'Your bid. No one sees the bids until everyone has bid.';
      if (waiting.length === 1) return `Waiting for ${name(waiting[0].userId)} to bid.`;
      return `Waiting for ${waiting.length} players to bid.`;
    }
    case 'deciding':
      return 'Only two players are left. Waiting to hear whether the game goes on.';
    case 'playing': {
      const won = game.lastTrick && !(game.trick && game.trick.cards.length > 0) ? `${nameOf(game, game.lastTrick.winnerId, me)} won the trick. ` : '';
      // One card left: the server plays it for them shortly (AUTO_PLAY_MS); you may tap yours first.
      const last = game.seats.find((s) => s.userId === turnId)?.handCount === 1;
      if (last) return won + (turnId === me ? 'Playing your last card… Tap it to play now.' : `Playing ${name(turnId)}'s last card…`);
      return won + (turnId === me ? 'Your turn: play a card.' : `Waiting for ${name(turnId)} to play.`);
    }
    default:
      return game.lastTrick ? `${nameOf(game, game.lastTrick.winnerId, me)} won the last trick.` : 'Dealing…';
  }
}

function Actions({ game }: { game: GameView }) {
  if (game.bidRequest) return <BidPicker key={game.bidRequest.allowedBids.join()} game={game} allowedBids={game.bidRequest.allowedBids} />;
  // Playing: the hand itself is the action; PlayHint (under the cards) explains any dimmed ones.
  if (game.playRequest) return null;
  // Choosing trump is a sheet over the board (TrumpSheet).
  if (game.trumpRequest) return null;
  return game.error ? (
    <p className="error" role="alert">
      {game.error}
    </p>
  ) : null;
}

/**
 * Under the hand on your turn: the status line already says it's your turn, and a rejected card
 * shows as a toast; this only explains why some cards are dimmed.
 */
function PlayHint({ game }: { game: GameView }) {
  if (!game.playRequest || game.playRequest.legalCards.length === (game.hand ?? []).length) return null;
  return <p className="muted play-hint">You must follow the suit led, so only the highlighted cards can be played.</p>;
}

/**
 * The bid: one tap on a number from 0 to the trick count places it. Under uneven bidding the
 * forbidden number stays visible but disabled, with the reason as text (phones can't hover).
 */
function BidPicker({ game, allowedBids }: { game: GameView; allowedBids: number[] }) {
  const { placeBid } = useGame();
  const { user } = useAuth();
  const me = user?.id ?? '';
  // The bid just sent: it stays lit and the picker waits until the server answers. An error, or a
  // new request (e.g. re-sent after a reconnect), opens it again.
  const [sent, setSent] = useState<number | null>(null);
  useEffect(() => {
    if (game.error) setSent(null);
  }, [game.error]);
  useEffect(() => setSent(null), [game.bidRequest]);
  const allowed = new Set(allowedBids);
  const tricks = game.roundNumber;
  const options = Array.from({ length: tricks + 1 }, (_, i) => i);
  const blocked = options.filter((b) => !allowed.has(b));
  const soFar = game.seats.reduce((sum, s) => sum + (s.bid ?? 0), 0);
  const placed = game.seats.filter((s) => s.bid !== null).length;
  const blind = game.bidRule === 'blind';
  // Under blind bidding one deadline for everyone; otherwise this player's own turn.
  const deadline = blind ? game.bidDeadline : game.bidTurn?.userId === me ? game.bidTurn.deadline : null;
  const bid = (b: number) => {
    setSent(b);
    placeBid(b);
  };
  return (
    <div className="action-panel bid-picker">
      <p className="action-title" id="bid-title">
        How many tricks will you win?
      </p>
      <p className="muted bid-context">
        {/* Blind: the status line already says the bids are hidden; only the trick count here. */}
        {blind ? '' : placed === 0 ? 'You bid first. ' : `Bids so far: ${soFar}. `}
        {tricks} trick{tricks === 1 ? '' : 's'} this round.
      </p>
      <div className="bid-grid" role="group" aria-labelledby="bid-title">
        {options.map((b) => (
          <button
            key={b}
            type="button"
            className={sent === b ? 'bid-num selected' : 'bid-num'}
            aria-label={`Bid ${b}`}
            onClick={() => bid(b)}
            disabled={!allowed.has(b) || sent !== null}
            aria-describedby={allowed.has(b) ? undefined : 'bid-blocked'}
          >
            {b}
          </button>
        ))}
      </div>
      {deadline && <BidCountdown key={deadline} deadline={deadline} autoBid={allowed.has(0) ? 0 : 1} />}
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
              {sortHand(game.hand).map((c, i) => (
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
 * The hand as stacked fans (docs/design/ui-foundation.md, "Hand"): rows of up to 7 cards, filled in
 * order (20 cards: 7, 7, 6), each row centred on a gentle arc. Cards always overlap by a fifth of
 * their width, closing up only to fit a full row; each row covers the one above below the centre
 * rank, so every card's letter or number shows and every card keeps a strip at least 44px wide
 * from a 375px screen up.
 */
const HAND_ROW = 7;
/** How much of a card shows above the row that covers it: just below the centre rank's ink. */
const HAND_PEEK = { 60: 56, 80: 72 } as Record<number, number>;
/** Room above the top row for a card's lift (selected, hover). */
const HAND_LIFT = 10;

function fanLayout(n: number, width: number, cardW: number, cardH: number) {
  const peek = HAND_PEEK[cardW] ?? Math.round(cardH * 0.67);
  const rows = Math.ceil(n / HAND_ROW);
  const pos: { x: number; y: number; rot: number }[] = [];
  for (let r = 0, i = 0; r < rows; r++) {
    const m = Math.min(HAND_ROW, n - i);
    const step = m > 1 ? Math.min(cardW * 0.8, (width - cardW) / (m - 1)) : 0;
    const x0 = (width - (cardW + (m - 1) * step)) / 2;
    for (let j = 0; j < m; j++, i++) {
      const t = m > 1 ? (j / (m - 1)) * 2 - 1 : 0;
      pos.push({ x: Math.round(x0 + j * step), y: Math.round(HAND_LIFT + r * peek + t * t * 5), rot: Math.round(t * 40) / 10 });
    }
  }
  return { pos, height: rows ? HAND_LIFT + (rows - 1) * peek + cardH + 6 : 0 };
}

/** The hand's width and the card size the CSS gives hand cards (60×84, or 80×112 from 900px). */
function useHandBox(ref: RefObject<HTMLElement>): { width: number; cardW: number; cardH: number } {
  const [box, setBox] = useState({ width: 0, cardW: 60, cardH: 84 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const big = window.matchMedia('(min-width: 900px)').matches;
      const next = { width: el.clientWidth, cardW: big ? 80 : 60, cardH: big ? 112 : 84 };
      setBox((b) => (b.width === next.width && b.cardW === next.cardW ? b : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return box;
}

/**
 * The player's hand. On their turn the legal cards are buttons: a tap plays the card, which leaves
 * the hand for the table at once while the server confirms it (`pendingCard`); if the server
 * refuses it, it comes back and flashes red. The rest are dimmed and disabled. Cards of the trump
 * suit carry a gold border. Laid out as stacked fans (fanLayout).
 */
function Hand({
  game,
  sent,
  pendingCard,
  flash,
  onPlay,
  handRects,
}: {
  game: GameView;
  sent: SentCard | null;
  pendingCard: CardData | null;
  flash: { card: CardData; n: number } | null;
  onPlay: (card: CardData, key: string, from: PageRect) => void;
  handRects: MutableRefObject<HandRects>;
}) {
  const myTurn = !!game.playRequest && !sent;
  const sorted = sortHand(game.hand ?? []);
  // The pending card is left out as card_played will remove it: the first copy (the reducer
  // removes the first match, and sorting keeps identical cards in order). The keys then match the
  // confirmed hand's, so with two Wizards the one left is not remounted when the play is confirmed.
  const gone = pendingCard ? sorted.findIndex((c) => sameCard(c, pendingCard)) : -1;
  const hand = gone >= 0 ? [...sorted.slice(0, gone), ...sorted.slice(gone + 1)] : sorted;
  const keys = handKeys(hand);
  const listRef = useRef<HTMLUListElement>(null);
  const live = useContext(MotionContext);
  const box = useHandBox(listRef);
  const layout = fanLayout(hand.length, box.width, box.cardW, box.cardH);
  // After each render: note where every card is (a played card travels from there) and, when
  // cards have shifted because one left, slide them from their old places (FLIP).
  useLayoutEffect(() => {
    const ul = listRef.current;
    const rects = handRects.current;
    // Not laid out yet (the first pass, before the hand's width is known): nothing to record.
    if (!ul || box.width === 0) return;
    const moving = live && canMoveCards();
    const present = new Set<string>();
    ul.querySelectorAll<HTMLLIElement>(':scope > li[data-card]').forEach((li) => {
      const key = li.dataset.card!;
      present.add(key);
      // Layout offsets, which a running slide (a transform) doesn't change.
      const now = { x: li.offsetLeft, y: li.offsetTop };
      const before = rects.get(key);
      if (moving && before && (before.at.x !== now.x || before.at.y !== now.y)) {
        li.getAnimations().forEach((x) => x.cancel());
        slide(li, before.at, now);
      }
      const btn = li.firstElementChild;
      rects.set(key, { at: now, card: pageRect(btn ?? li) });
    });
    // The trick card that just left has already read its place (the table renders first).
    for (const key of [...rects.keys()]) if (!present.has(key)) rects.delete(key);
  });
  return (
    <ul className="hand" ref={listRef} style={{ height: layout.height }}>
      {hand.map((c, i) => {
        const at = layout.pos[i];
        const legal = myTurn && isLegal(game, c);
        // Lifted only if the card could not go to the table at once (no trick on it to join).
        const picked = !!sent && sent.key === keys[i] && sent.request === game.playRequest;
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
          <li key={keys[i]} data-card={keys[i]} style={{ left: at.x, top: at.y, rotate: `${at.rot}deg`, zIndex: i + 1 }}>
            <button
              type="button"
              className={cls}
              disabled={!legal}
              aria-label={legal ? `Play ${name}` : name}
              onClick={(e) => onPlay(c, keys[i], pageRect(e.currentTarget))}
            >
              <Card card={c} />
            </button>
          </li>
        );
      })}
    </ul>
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

/**
 * Every round's bid/won, score change and running total, per player. With many players it scrolls
 * sideways: the Round column stays in place, and a shadow at either edge shows there is more.
 */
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
                    {/* One line on wide screens; on phones the total sits above bid/won and the change. */}
                    <span className="round-cell">
                      <span className="round-detail">
                        <span className="muted">
                          {p.bid}/{p.tricksWon}
                        </span>{' '}
                        <Delta value={p.delta} />
                      </span>{' '}
                      <strong className="num">{p.total}</strong>
                    </span>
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
/**
 * Whole seconds until `iso` (a server deadline), by the server's clock so a device whose clock is
 * off still counts down to the right moment. Without a deadline, `fallbackMs` from first render.
 */
function useSecondsLeft(iso: string | null, fallbackMs: number): number {
  const [target] = useState(() => (iso ? Date.parse(iso) : serverNow() + fallbackMs));
  const end = iso ? Date.parse(iso) : target;
  const [now, setNow] = useState(serverNow());
  useEffect(() => {
    const t = setInterval(() => setNow(serverNow()), 250);
    return () => clearInterval(t);
  }, []);
  return Math.max(0, Math.ceil((end - now) / 1000));
}

/**
 * The round just scored, over the board, for a few seconds (tap to close sooner). Rows slide in
 * one after another, each score change counts up, then the new total flashes in.
 */
function RoundSummary({ game, result }: { game: GameView; result: RoundResult }) {
  const enter = useEnter();
  // Resolution first (animation-transitions.md, rule 3): the last trick's sweep finishes before
  // the scores cover the table.
  const [ready, setReady] = useState(() => !enter || !canMoveCards());
  useEffect(() => {
    if (ready) return;
    const t = setTimeout(() => setReady(true), trickTimeline().end);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return ready ? <RoundSummaryDialog game={game} result={result} enter={enter} /> : null;
}

function RoundSummaryDialog({ game, result, enter }: { game: GameView; result: RoundResult; enter: boolean }) {
  const { dismissSummary } = useGame();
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
  const { leave, leaving, error } = useLeave();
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
  const { leave, leaving, error } = useLeave();
  const { isDemo } = useGame();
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

      {isDemo && (
        <p className="notice">
          That's the tutorial. Nothing was saved. To play for real, open a room from the lobby and invite two or more
          friends.
        </p>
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
