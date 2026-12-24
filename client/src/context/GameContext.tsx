import { createContext, useCallback, useContext, useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import type {
  AvatarConfig,
  BidEntry,
  BidRule,
  Card,
  GameStateView,
  PlayEntry,
  PlayerSummary,
  RoundScoreEntry,
  ScoreEntry,
  Suit,
  TrumpSource,
} from '../api/types';
import { ApiRequestError } from '../api/http';
import { leaveRoom } from '../api/rooms';
import type { Envelope } from '../socket/client';
import { noteServerTime } from '../socket/serverClock';
import { useAuth } from './AuthContext';
import { useRealtime } from './SocketContext';

export interface SeatView {
  userId: string;
  displayName: string;
  /** As when the game started; avatar changes mid-game are not shown (avatar-system.md). */
  avatarConfig: AvatarConfig;
  seatIndex: number;
  /** Null until they bid; under blind bidding, null for other players until every bid is in. */
  bid: number | null;
  /** They have bid this round (under blind bidding, before the number is shown). */
  hasBid: boolean;
  handCount: number;
  /** Tricks won this round. */
  tricksWon: number;
  /** Cumulative score. */
  score: number;
  /** False while the seat is held for the player to reconnect. */
  connected: boolean;
  /** When the held seat is given up, if known. */
  reconnectDeadline: string | null;
}

/** Where the round is, as the client renders it. */
export type RoundStage =
  /** Dealt; trump not settled yet (a Wizard was flipped and the dealer is choosing). */
  | 'choosing_trump'
  | 'bidding'
  /** Every bid is in; tricks are being played. */
  | 'playing'
  /** A drop left two players; they are deciding whether to continue. */
  | 'deciding'
  /** The game has ended (game_over). */
  | 'game_over'
  /** The server stopped the game (game_abandoned). */
  | 'abandoned'
  | 'waiting';

export interface LastTrick {
  winnerId: string;
  cards: PlayEntry[];
  /** Which trick of which round, so the table keeps the same card elements from play to sweep. */
  roundNumber: number;
  trickNumber: number;
}

export interface BidTurn {
  userId: string;
  deadline: string;
}

export interface SpectatorView {
  userId: string;
  displayName: string;
  avatarConfig: AvatarConfig;
}

export interface TrickView {
  trickNumber: number;
  /** Who leads (plays first). */
  leaderId: string;
  cards: PlayEntry[];
  /** Who is taking the trick with the cards so far (card_played.current_winner_id); null before the first card. */
  winnerSoFar: string | null;
}

/** One scored round, for the round summary and the full scoreboard. */
export interface RoundResult {
  roundNumber: number;
  /** The players dealt into that round, in seat order (someone who left later is still listed). */
  players: { userId: string; bid: number; tricksWon: number; delta: number; total: number }[];
}

export interface GameOverView {
  /** `incomplete`: the game ended early (players left) and nobody won. */
  status: 'complete' | 'incomplete';
  finalScores: ScoreEntry[];
  winnerIds: string[];
  /** When the room closes and everyone returns to the lobby. Null until game_over arrives. */
  closesAt: string | null;
}

export interface GameView {
  gameId: string;
  roomId: string;
  roundCount: number;
  bidRule: BidRule;
  /** Seat order. */
  seats: SeatView[];
  /** Display name of everyone who has played in this game, including players who left. */
  names: Record<string, string>;
  isSpectator: boolean;
  /** Who is watching, in the order they arrived (you included, if you are watching). */
  spectators: SpectatorView[];
  roundNumber: number;
  dealerId: string | null;
  trumpCard: Card | null;
  trumpSuit: Suit | null;
  trumpSource: TrumpSource;
  stage: RoundStage;
  /** The viewer's hand; null for spectators. */
  hand: Card[] | null;
  /** Set while the server has asked this player to bid. */
  bidRequest: { allowedBids: number[] } | null;
  /** Whose bid it is and when the server bids for them (2 minutes); null outside bidding and under blind bidding. */
  bidTurn: BidTurn | null;
  /** Under blind bidding: when the server bids 0 for everyone who has not bid (2 minutes); null otherwise. */
  bidDeadline: string | null;
  /** Set while the server has asked this player (the dealer) to declare trump. */
  trumpRequest: boolean;
  /** Set while the server has asked this player to play; only these cards may be played. */
  playRequest: { legalCards: Card[] } | null;
  /** The trick being played, or null outside trick play. */
  trick: TrickView | null;
  /** The trick just won, shown until the next card is played. */
  lastTrick: LastTrick | null;
  /** Scored rounds, oldest first. */
  history: RoundResult[];
  /** The round just scored, shown briefly before the next round (dismissed by the page). */
  roundSummary: RoundResult | null;
  gameOver: GameOverView | null;
  /** Set while the last two players decide whether to continue (continue_or_end_request). */
  decision: { remainingIds: string[]; deadline: string | null; myChoice: 'continue' | 'end' | null } | null;
  /** Set once game_time_warning has arrived: the game is stopped at `endsAt`. */
  timeWarning: { endsAt: string } | null;
  /** Why the server stopped the game, once game_abandoned has arrived. */
  abandoned: AbandonReason | null;
  /** A passing message, e.g. who left. */
  notice: string | null;
  error: string | null;
  /** Envelope seq of the last game event applied. */
  seq: number;
  /**
   * True from a state_snapshot (reconnect or page load) until the next live broadcast. What is on
   * screen then is shown as it is, without event animations (animation-transitions.md: "Never
   * animate during reconnection").
   */
  restored: boolean;
  /**
   * How many state_snapshots this game has had. A render that applies a new one shows a restored
   * state even if a live event was batched with it (the server sends player_reconnected right
   * after the snapshot).
   */
  snapshots: number;
  /**
   * Game events received while a round's end is on screen (from a live round_complete until the
   * round summary is dismissed), applied in order once it is. The server opens the next round at
   * once; this keeps the board on the finished round until its sweep and scores have been seen.
   */
  held: Action[] | null;
}

type State = GameView | null;

export type AbandonReason = 'server_restart' | 'time_limit';

export const ABANDON_MESSAGES: Record<AbandonReason, string> = {
  time_limit: 'The game reached its 3-hour limit and was stopped. No result was recorded.',
  server_restart: 'The server restarted, so your game was stopped. No result was recorded.',
};

export type Action =
  | { type: 'reset' }
  | {
      type: 'game_started';
      seq: number;
      userId: string;
      gameId: string;
      roomId: string;
      roundCount: number;
      bidRule: BidRule;
      players: PlayerSummary[];
      spectators: SpectatorView[];
    }
  | { type: 'spectator_joined'; seq: number; spectator: SpectatorView }
  | { type: 'round_started'; seq: number; roundNumber: number; dealerId: string; trumpSuit: Suit | null; trumpCard: Card | null }
  | { type: 'hand_dealt'; seq: number; hand: Card[]; roundNumber: number }
  | {
      type: 'trump_revealed';
      seq: number;
      trumpSuit: Suit | null;
      trumpCard: Card | null;
      trumpSource: TrumpSource;
      bidTurn?: BidTurn | null;
      bidDeadline?: string | null;
    }
  | { type: 'trump_selection_request'; seq: number }
  | { type: 'bid_request'; seq: number; allowedBids: number[] }
  | { type: 'bid_placed'; seq: number; userId: string; playerId: string; bid: number; bidTurn?: BidTurn | null }
  | { type: 'bid_timer_restarted'; seq: number; bidTurn: BidTurn | null; bidDeadline: string | null }
  | { type: 'blind_bid_placed'; seq: number; userId: string; playerId: string }
  | { type: 'blind_bid_confirmed'; seq: number; playerId: string; bid: number }
  | { type: 'all_bids_placed'; seq: number; bids: BidEntry[] }
  | { type: 'play_request'; seq: number; trickNumber: number; legalCards: Card[] }
  | { type: 'card_played'; seq: number; userId: string; playerId: string; card: Card; trickNumber: number; currentWinnerId?: string | null }
  | { type: 'trick_complete'; seq: number; winnerId: string; cards: PlayEntry[]; trickNumber: number }
  | { type: 'round_complete'; seq: number; roundNumber: number; scores: RoundScoreEntry[]; totals: ScoreEntry[] }
  | { type: 'game_over'; seq: number; status: 'complete' | 'incomplete'; finalScores: ScoreEntry[]; winnerIds: string[]; closesAt: string }
  | { type: 'player_disconnected'; seq: number; playerId: string; deadline: string }
  | { type: 'player_reconnected'; seq: number; playerId: string }
  | { type: 'user_left'; seq: number; userId: string; playerId: string; role: string; reason: string }
  | { type: 'continue_or_end_request'; seq: number; remainingIds: string[]; deadline: string }
  | { type: 'choice_sent'; choice: 'continue' | 'end' }
  | { type: 'game_time_warning'; seq: number; endsAt: string }
  | { type: 'game_abandoned'; seq: number; gameId: string; reason: AbandonReason }
  | { type: 'error'; seq: number; reason: string; allowedBids?: number[]; legalCards?: Card[] }
  | { type: 'state_snapshot'; seq: number; view: GameStateView }
  | { type: 'dismiss_summary' }
  | { type: 'clear_notice' }
  | { type: 'clear_error' };

/**
 * Broadcasts that change the game step by step. One whose seq is not past the last applied one is
 * already reflected in the state (a reconnect replays what was missed after its state_snapshot):
 * it only updates what the snapshot does not show (the last trick, the round summary).
 */
const INCREMENTAL = new Set<Action['type']>([
  'round_started',
  'trump_revealed',
  'bid_placed',
  'blind_bid_placed',
  'all_bids_placed',
  'card_played',
  'trick_complete',
  'round_complete',
  'player_disconnected',
  'player_reconnected',
  'user_left',
  'spectator_joined',
]);

/** Events sent to this player alone (and errors): they carry the game's seq but are not part of its sequence. */
const UNICAST = new Set<Action['type']>([
  'hand_dealt',
  'trump_selection_request',
  'bid_request',
  'bid_timer_restarted',
  'blind_bid_confirmed',
  'play_request',
  'error',
]);

export const sameCard = (a: Card, b: Card) => a.type === b.type && a.suit === b.suit && a.rank === b.rank;

function historyFromView(view: GameStateView): RoundResult[] {
  const totals = new Map<string, number>();
  return view.roundHistory.map((r) => ({
    roundNumber: r.roundNumber,
    players: r.players.map((x) => {
      const total = (totals.get(x.userId) ?? 0) + x.scoreDelta;
      totals.set(x.userId, total);
      return { userId: x.userId, bid: x.bid, tricksWon: x.tricksWon, delta: x.scoreDelta, total };
    }),
  }));
}

function snapshotState(view: GameStateView, seq: number, prev: State): GameView {
  const same = prev?.gameId === view.gameId ? prev : null;
  const me = view.players.find((p) => p.userId === view.viewerUserId);
  const stage: RoundStage =
    view.phase === 'trump_declaration'
      ? 'choosing_trump'
      : view.phase === 'bidding'
        ? 'bidding'
        : view.phase === 'trick'
          ? 'playing'
          : view.phase === 'awaiting_continue_decision'
            ? 'deciding'
            : view.phase === 'completed'
              ? 'game_over'
              : 'waiting';
  const open = view.tricksSoFar.at(-1);
  const trick =
    view.phase === 'trick' && open && open.winnerUserId === null
      ? {
          trickNumber: open.trickNumber,
          leaderId: open.leaderUserId,
          cards: open.cards.map((c) => ({ player_id: c.userId, card: c.card })),
          winnerSoFar: open.currentWinnerUserId ?? null,
        }
      : null;
  const seats = [...view.players]
    .sort((a, b) => a.seatOrder - b.seatOrder)
    .map((p) => ({
      userId: p.userId,
      displayName: p.displayName,
      avatarConfig: p.avatarConfig,
      seatIndex: p.seatOrder - 1,
      bid: p.bid,
      // Older servers omit it: a bid shown is a bid placed.
      hasBid: p.hasBid ?? p.bid !== null,
      handCount: p.handCount,
      tricksWon: p.tricksWon,
      score: p.cumulativeScore,
      connected: p.connected,
      // From the snapshot when the seat is held; a client that missed player_disconnected (it joined
      // or reconnected later) still gets the countdown. Older servers omit it: keep what we had.
      reconnectDeadline: p.connected
        ? null
        : (p.reconnectDeadline ?? same?.seats.find((s) => s.userId === p.userId)?.reconnectDeadline ?? null),
    }));
  return {
    gameId: view.gameId,
    roomId: view.roomId,
    roundCount: view.config.roundCount,
    bidRule: view.config.bidRule,
    seats,
    names: {
      ...same?.names,
      ...Object.fromEntries((view.droppedPlayers ?? []).map((p) => [p.userId, p.displayName])),
      ...Object.fromEntries(view.players.map((p) => [p.userId, p.displayName])),
    },
    isSpectator: view.viewerUserId === null,
    // Older servers omit it: keep what we had.
    spectators: (view.spectators ?? same?.spectators ?? []).map((s) => ({ userId: s.userId, displayName: s.displayName, avatarConfig: s.avatarConfig })),
    bidTurn: view.bidTurn ?? null,
    bidDeadline: view.bidDeadline ?? null,
    roundNumber: view.currentRound,
    dealerId: view.dealerUserId,
    trumpCard: view.trumpCard,
    trumpSuit: view.trumpSuit,
    trumpSource: view.trumpSource,
    stage,
    hand: me?.hand ?? null,
    // A pending bid_request, trump_selection_request, play_request or game_over follows the snapshot.
    bidRequest: null,
    trumpRequest: false,
    playRequest: null,
    trick,
    lastTrick: null,
    history: historyFromView(view),
    roundSummary: null,
    gameOver:
      view.phase === 'completed'
        ? { status: 'complete', finalScores: seats.map((s) => ({ player_id: s.userId, score: s.score })), winnerIds: view.winnerUserIds, closesAt: null }
        : null,
    // The pending continue_or_end_request follows the snapshot with the deadline.
    decision:
      view.phase === 'awaiting_continue_decision'
        ? { remainingIds: seats.map((s) => s.userId), deadline: same?.decision?.deadline ?? null, myChoice: same?.decision?.myChoice ?? null }
        : null,
    timeWarning: same?.timeWarning ?? null,
    abandoned: same?.abandoned ?? null,
    notice: same?.notice ?? null,
    error: null,
    seq,
    restored: true,
    snapshots: (same?.snapshots ?? 0) + 1,
    // A snapshot is the current state: anything held is already in it (or in the replay after it).
    held: null,
  };
}

/** A broadcast the state already reflects (see INCREMENTAL): only the transient display is updated. */
function replayed(state: GameView, action: Action): GameView {
  switch (action.type) {
    case 'round_started':
    case 'card_played':
      return { ...state, lastTrick: null };
    case 'trick_complete':
      return {
        ...state,
        lastTrick: { winnerId: action.winnerId, cards: action.cards, roundNumber: state.roundNumber, trickNumber: action.trickNumber },
      };
    case 'round_complete': {
      const result = [...state.history].reverse().find((h) => h.roundNumber === action.roundNumber);
      return result ? { ...state, roundSummary: result } : state;
    }
    case 'player_disconnected':
      return {
        ...state,
        seats: state.seats.map((s) => (s.userId === action.playerId && !s.connected ? { ...s, reconnectDeadline: action.deadline } : s)),
      };
    default:
      return state;
  }
}

/**
 * Applied at once even while a round's end is held (see GameView.held): replies to this player's
 * own actions, and the server stopping the game.
 */
const APPLY_DURING_ROUND_END = new Set<Action['type']>(['error', 'game_abandoned']);

/** The seat after `userId`, clockwise. */
function nextSeat(seats: SeatView[], userId: string): string {
  const i = seats.findIndex((s) => s.userId === userId);
  return seats[(i + 1) % seats.length].userId;
}

export function reducer(state: State, action: Action): State {
  if (action.type === 'reset') return null;
  if (action.type === 'game_started') {
    return {
      gameId: action.gameId,
      roomId: action.roomId,
      roundCount: action.roundCount,
      bidRule: action.bidRule,
      seats: action.players.map((p) => ({
        userId: p.user_id,
        displayName: p.display_name,
        avatarConfig: p.avatar_config,
        seatIndex: p.seat_index,
        bid: null,
        hasBid: false,
        handCount: 0,
        tricksWon: 0,
        score: 0,
        connected: true,
        reconnectDeadline: null,
      })),
      names: Object.fromEntries(action.players.map((p) => [p.user_id, p.display_name])),
      isSpectator: !action.players.some((p) => p.user_id === action.userId),
      spectators: action.spectators,
      bidTurn: null,
      bidDeadline: null,
      roundNumber: 0,
      dealerId: null,
      trumpCard: null,
      trumpSuit: null,
      trumpSource: null,
      stage: 'waiting',
      hand: null,
      bidRequest: null,
      trumpRequest: false,
      playRequest: null,
      trick: null,
      lastTrick: null,
      history: [],
      roundSummary: null,
      gameOver: null,
      decision: null,
      timeWarning: null,
      abandoned: null,
      notice: null,
      error: null,
      seq: action.seq,
      restored: false,
      snapshots: 0,
      held: null,
    };
  }
  if (action.type === 'state_snapshot') return snapshotState(action.view, action.seq, state);
  if (!state) return state;
  if (action.type === 'clear_error') return { ...state, error: null };
  if (action.type === 'clear_notice') return { ...state, notice: null };
  if (action.type === 'dismiss_summary') {
    // The next round (or the game-over screen) now shows: apply what arrived meanwhile.
    const held = state.held ?? [];
    return held.reduce<State>((s, a) => reducer(s, a), { ...state, roundSummary: null, held: null });
  }
  if (state.held && !APPLY_DURING_ROUND_END.has(action.type)) return { ...state, held: [...state.held, action] };
  if (action.type === 'choice_sent') return state.decision ? { ...state, decision: { ...state.decision, myChoice: action.choice } } : state;
  if (INCREMENTAL.has(action.type) && action.seq <= state.seq) return replayed(state, action);
  // An older request (replayed) is stale; the one following a snapshot carries the snapshot's seq.
  if (action.type === 'continue_or_end_request' && action.seq < state.seq) return state;

  // Only broadcasts advance seq. A unicast carries the game's seq as it stood when sent, which may
  // be past broadcasts still held for the round's end (an error reply is applied during the hold):
  // counting it would make those broadcasts look already applied, and the next round would never open.
  const seq = UNICAST.has(action.type) ? state.seq : Math.max(state.seq, action.seq);
  const next = { ...state, seq, restored: state.restored && !INCREMENTAL.has(action.type) };
  switch (action.type) {
    case 'round_started':
      return {
        ...next,
        roundNumber: action.roundNumber,
        dealerId: action.dealerId,
        trumpCard: action.trumpCard,
        trumpSuit: action.trumpSuit,
        trumpSource: null,
        stage: action.trumpCard?.type === 'wizard' ? 'choosing_trump' : 'waiting',
        seats: next.seats.map((s) => ({ ...s, bid: null, hasBid: false, tricksWon: 0, handCount: action.roundNumber })),
        hand: next.isSpectator ? null : [],
        bidRequest: null,
        bidTurn: null,
        bidDeadline: null,
        trumpRequest: false,
        playRequest: null,
        trick: null,
        lastTrick: null,
        decision: null,
        error: null,
      };
    case 'hand_dealt':
      return { ...next, hand: action.hand };
    case 'trump_revealed':
      return {
        ...next,
        trumpSuit: action.trumpSuit,
        trumpCard: action.trumpCard,
        trumpSource: action.trumpSource,
        stage: 'bidding',
        trumpRequest: false,
        bidTurn: action.bidTurn ?? null,
        bidDeadline: action.bidDeadline ?? null,
        error: null,
      };
    case 'trump_selection_request':
      return { ...next, trumpRequest: true };
    case 'bid_request':
      return { ...next, stage: 'bidding', bidRequest: { allowedBids: action.allowedBids } };
    case 'bid_placed': {
      const mine = action.playerId === action.userId;
      return {
        ...next,
        seats: next.seats.map((s) => (s.userId === action.playerId ? { ...s, bid: action.bid, hasBid: true } : s)),
        // Older servers omit it: keep what we had.
        bidTurn: action.bidTurn === undefined ? next.bidTurn : action.bidTurn,
        bidRequest: mine ? null : next.bidRequest,
        error: mine ? null : next.error,
      };
    }
    case 'bid_timer_restarted':
      // The server restarted the bid clock (an automatic bid failed): show the new deadline.
      return next.stage === 'bidding' ? { ...next, bidTurn: action.bidTurn, bidDeadline: action.bidDeadline } : next;
    case 'blind_bid_placed': {
      // Blind bidding: who has bid, not what. The bidder's own number comes in blind_bid_confirmed.
      const mine = action.playerId === action.userId;
      return {
        ...next,
        seats: next.seats.map((s) => (s.userId === action.playerId ? { ...s, hasBid: true } : s)),
        bidRequest: mine ? null : next.bidRequest,
        error: mine ? null : next.error,
      };
    }
    case 'blind_bid_confirmed':
      return {
        ...next,
        seats: next.seats.map((s) => (s.userId === action.playerId ? { ...s, bid: action.bid, hasBid: true } : s)),
        bidRequest: null,
        error: null,
      };
    case 'all_bids_placed': {
      // Every bid at once: under blind bidding, this is when the others' bids are revealed.
      const bids = new Map(action.bids.map((b) => [b.player_id, b.bid]));
      return {
        ...next,
        stage: 'playing',
        bidRequest: null,
        bidTurn: null,
        bidDeadline: null,
        seats: next.seats.map((s) => ({ ...s, bid: bids.get(s.userId) ?? s.bid, hasBid: true })),
        // The first bidder (left of the dealer) leads the first trick.
        trick: { trickNumber: 1, leaderId: action.bids[0]?.player_id ?? '', cards: [], winnerSoFar: null },
      };
    }
    case 'play_request':
      return { ...next, stage: 'playing', playRequest: { legalCards: action.legalCards } };
    case 'card_played': {
      const mine = action.playerId === action.userId;
      const trick = next.trick ?? { trickNumber: action.trickNumber, leaderId: action.playerId, cards: [], winnerSoFar: null };
      let hand = next.hand;
      if (mine && hand) {
        const i = hand.findIndex((c) => sameCard(c, action.card));
        if (i >= 0) hand = [...hand.slice(0, i), ...hand.slice(i + 1)];
      }
      return {
        ...next,
        hand,
        seats: next.seats.map((s) => (s.userId === action.playerId ? { ...s, handCount: Math.max(0, s.handCount - 1) } : s)),
        trick: {
          ...trick,
          cards: [...trick.cards, { player_id: action.playerId, card: action.card }],
          // Older servers omit it: no highlight rather than a wrong one.
          winnerSoFar: action.currentWinnerId ?? null,
        },
        lastTrick: null,
        playRequest: mine ? null : next.playRequest,
        error: mine ? null : next.error,
      };
    }
    case 'trick_complete': {
      const more = action.trickNumber < next.roundNumber;
      return {
        ...next,
        seats: next.seats.map((s) => (s.userId === action.winnerId ? { ...s, tricksWon: s.tricksWon + 1 } : s)),
        lastTrick: { winnerId: action.winnerId, cards: action.cards, roundNumber: next.roundNumber, trickNumber: action.trickNumber },
        trick: more ? { trickNumber: action.trickNumber + 1, leaderId: action.winnerId, cards: [], winnerSoFar: null } : null,
      };
    }
    case 'round_complete': {
      const totals = new Map(action.totals.map((t) => [t.player_id, t.score]));
      const result: RoundResult = {
        roundNumber: action.roundNumber,
        players: action.scores.map((x) => ({
          userId: x.player_id,
          bid: x.bid,
          tricksWon: x.tricks_won,
          delta: x.score,
          total: totals.get(x.player_id) ?? 0,
        })),
      };
      return {
        ...next,
        stage: 'waiting',
        seats: next.seats.map((s) => ({ ...s, score: totals.get(s.userId) ?? s.score })),
        history: [...next.history.filter((h) => h.roundNumber !== action.roundNumber), result],
        roundSummary: result,
        playRequest: null,
        trick: null,
        held: [],
      };
    }
    case 'game_over':
      return {
        ...next,
        stage: 'game_over',
        roundSummary: null,
        playRequest: null,
        bidRequest: null,
        bidTurn: null,
        bidDeadline: null,
        trumpRequest: false,
        decision: null,
        gameOver: { status: action.status, finalScores: action.finalScores, winnerIds: action.winnerIds, closesAt: action.closesAt },
      };
    case 'game_abandoned':
      if (action.gameId !== next.gameId) return state;
      return {
        ...next,
        held: null,
        stage: 'abandoned',
        abandoned: action.reason,
        roundSummary: null,
        playRequest: null,
        bidRequest: null,
        bidTurn: null,
        bidDeadline: null,
        trumpRequest: false,
        decision: null,
      };
    case 'player_disconnected':
      return {
        ...next,
        seats: next.seats.map((s) => (s.userId === action.playerId ? { ...s, connected: false, reconnectDeadline: action.deadline } : s)),
      };
    case 'player_reconnected':
      return {
        ...next,
        seats: next.seats.map((s) => (s.userId === action.playerId ? { ...s, connected: true, reconnectDeadline: null } : s)),
      };
    case 'spectator_joined':
      return {
        ...next,
        spectators: [...next.spectators.filter((s) => s.userId !== action.spectator.userId), action.spectator],
      };
    case 'user_left': {
      if (action.role === 'spectator') return { ...next, spectators: next.spectators.filter((s) => s.userId !== action.playerId) };
      if (action.role !== 'player') return next;
      // Once the game has ended the table is final: players leaving for the lobby must not
      // drop their seats, or the results screen loses their names and scores.
      if (next.stage === 'game_over' || next.stage === 'abandoned') return next;
      const seat = next.seats.find((s) => s.userId === action.playerId);
      if (!seat) return next;
      const why = action.reason === 'timeout' ? 'did not reconnect in time' : 'left the game';
      return {
        ...next,
        seats: next.seats.filter((s) => s.userId !== action.playerId).map((s, i) => ({ ...s, seatIndex: i })),
        // A re-deal (round_started) or the continue-or-end question follows.
        bidRequest: null,
        bidTurn: null,
        bidDeadline: null,
        trumpRequest: false,
        playRequest: null,
        trick: null,
        notice: `${seat.displayName} ${why}.`,
      };
    }
    case 'continue_or_end_request':
      return {
        ...next,
        stage: 'deciding',
        bidRequest: null,
        trumpRequest: false,
        playRequest: null,
        bidTurn: null,
        bidDeadline: null,
        trick: null,
        decision: {
          remainingIds: action.remainingIds,
          deadline: action.deadline,
          myChoice: next.decision?.myChoice ?? null,
        },
      };
    case 'game_time_warning':
      return { ...next, timeWarning: { endsAt: action.endsAt } };
    case 'error':
      return {
        ...next,
        error: action.reason,
        bidRequest: next.bidRequest && action.allowedBids?.length ? { allowedBids: action.allowedBids } : next.bidRequest,
        playRequest: next.playRequest && action.legalCards?.length ? { legalCards: action.legalCards } : next.playRequest,
      };
  }
}

/**
 * Whose turn it is to bid: the first seat after the dealer, clockwise, without a bid. Null under
 * blind bidding, where everyone bids at once.
 */
export function currentBidderId(game: GameView): string | null {
  if (game.stage !== 'bidding' || game.dealerId === null || game.bidRule === 'blind') return null;
  const n = game.seats.length;
  const dealer = game.seats.findIndex((s) => s.userId === game.dealerId);
  for (let i = 1; i <= n; i++) {
    const seat = game.seats[(dealer + i) % n];
    if (seat.bid === null) return seat.userId;
  }
  return null;
}

/** Whose turn it is to play: the leader, then clockwise. Null once everyone has played. */
export function currentPlayerId(game: GameView): string | null {
  const trick = game.trick;
  if (game.stage !== 'playing' || !trick || trick.cards.length >= game.seats.length) return null;
  const last = trick.cards.at(-1);
  return last ? nextSeat(game.seats, last.player_id) : trick.leaderId;
}

/** Whoever the game is waiting on. */
export function currentTurnId(game: GameView): string | null {
  if (game.stage === 'choosing_trump') return game.dealerId;
  if (game.stage === 'bidding') return currentBidderId(game);
  return currentPlayerId(game);
}

export function isLegal(game: GameView, card: Card): boolean {
  return !!game.playRequest?.legalCards.some((c) => sameCard(c, card));
}

/** A tutorial hint shown above the table (the demo only; null in a real game). */
export interface CoachTip {
  title: string;
  text: string;
}

export interface GameValue {
  game: GameView | null;
  /** Leaves the game: POST /rooms/{roomId}/leave in a real game; back to the lobby in the demo. */
  leave(): Promise<void>;
  /** The demo's coaching for this moment, or null. */
  coach: CoachTip | null;
  /** True in the tutorial demo, which runs in the browser and saves nothing. */
  isDemo: boolean;
  /** Shown in the lobby after the game this client was showing was abandoned (e.g. a restart). */
  lobbyNotice: string | null;
  selectTrump(suit: Suit): void;
  placeBid(bid: number): void;
  playCard(card: Card): void;
  chooseContinueOrEnd(choice: 'continue' | 'end'): void;
  dismissSummary(): void;
  clearNotice(): void;
  clearLobbyNotice(): void;
  clearError(): void;
}

/** Longest a round's end holds back the next round's events (sweep + summary take about 6 s). */
export const HOLD_LIMIT_MS = 15_000;

/** Client keepalive (docs/api/websocket-events.md, ping). */
const PING_INTERVAL_MS = 15_000;

const GameContext = createContext<GameValue | null>(null);

/** Provides a game to the game page: the live socket game (GameProvider) or the demo. */
export const GameValueProvider = GameContext.Provider;

export type Payloads = {
  game_started: {
    game_id: string;
    room_id: string;
    round_count: number;
    bid_rule: BidRule;
    players: PlayerSummary[];
    spectators?: { user_id: string; display_name: string; avatar_config: AvatarConfig }[];
  };
  round_started: { round_number: number; dealer_id: string; trump_suit: Suit | null; trump_card: Card | null };
  hand_dealt: { hand: Card[]; round_number: number };
  trump_revealed: {
    trump_suit: Suit | null;
    trump_card: Card | null;
    trump_source: TrumpSource;
    bid_turn?: { player_id: string; deadline: string } | null;
    bid_deadline?: string | null;
  };
  trump_selection_request: { player_id: string; round_number: number };
  bid_request: { allowed_bids: number[] };
  bid_placed: { player_id: string; bid: number; auto_bid?: boolean; bid_turn?: { player_id: string; deadline: string } | null };
  bid_timer_restarted: { bid_turn: { player_id: string; deadline: string } | null; bid_deadline: string | null };
  blind_bid_placed: { player_id: string; auto_bid: boolean };
  blind_bid_confirmed: { player_id: string; bid: number; auto_bid: boolean };
  all_bids_placed: { bids: BidEntry[] };
  play_request: { player_id: string; trick_number: number; trick_so_far: PlayEntry[]; legal_cards: Card[] };
  card_played: { player_id: string; card: Card; trick_number: number; current_winner_id?: string | null; auto_played?: boolean };
  trick_complete: { winner_id: string; cards_played: PlayEntry[]; trick_number: number };
  round_complete: { round_number: number; scores_this_round: RoundScoreEntry[]; cumulative_scores: ScoreEntry[] };
  game_over: { status?: 'complete' | 'incomplete'; final_scores: ScoreEntry[]; winner_ids: string[]; closes_at: string };
  player_disconnected: { player_id: string; reconnect_deadline: string };
  player_reconnected: { player_id: string };
  user_left: { user_id: string; role: string; reason: string };
  user_joined: { user_id: string; display_name: string; avatar_config: AvatarConfig; role: string };
  continue_or_end_request: { remaining_player_ids: string[]; decision_deadline: string };
  game_time_warning: { game_id: string; ends_at: string; minutes_remaining: number };
  game_abandoned: { reason: AbandonReason; game_id: string };
  invalid_bid_error: { reason: string; allowed_bids: number[] };
  invalid_trump_error: { reason: string };
  invalid_play_error: { reason: string; legal_cards: Card[] };
  state_snapshot: { game_state: GameStateView; seq: number };
  session_error: { code: string; message: string; fatal: boolean };
  lobby_snapshot: unknown;
  room_snapshot: unknown;
};

type PlayEvent =
  | 'round_started'
  | 'hand_dealt'
  | 'trump_revealed'
  | 'trump_selection_request'
  | 'bid_request'
  | 'bid_placed'
  | 'bid_timer_restarted'
  | 'blind_bid_placed'
  | 'blind_bid_confirmed'
  | 'all_bids_placed'
  | 'play_request'
  | 'card_played'
  | 'trick_complete'
  | 'round_complete'
  | 'game_over'
  | 'invalid_bid_error'
  | 'invalid_trump_error'
  | 'invalid_play_error';

/**
 * The reducer action for each game-play event, as a pure function of its payload. Shared by the
 * socket (GameProvider) and the tutorial demo (demo/runner.ts), which builds the same payloads
 * in the browser, so both drive the board the same way. `userId` is the viewer.
 */
export const PLAY_ACTIONS: { [E in PlayEvent]: (p: Payloads[E], seq: number, userId: string) => Action } = {
  round_started: (p, seq) => ({ type: 'round_started', seq, roundNumber: p.round_number, dealerId: p.dealer_id, trumpSuit: p.trump_suit, trumpCard: p.trump_card }),
  hand_dealt: (p, seq) => ({ type: 'hand_dealt', seq, hand: p.hand, roundNumber: p.round_number }),
  trump_revealed: (p, seq) => ({
    type: 'trump_revealed',
    seq,
    trumpSuit: p.trump_suit,
    trumpCard: p.trump_card,
    trumpSource: p.trump_source,
    bidTurn: p.bid_turn && { userId: p.bid_turn.player_id, deadline: p.bid_turn.deadline },
    bidDeadline: p.bid_deadline ?? null,
  }),
  trump_selection_request: (_p, seq) => ({ type: 'trump_selection_request', seq }),
  bid_request: (p, seq) => ({ type: 'bid_request', seq, allowedBids: p.allowed_bids }),
  bid_placed: (p, seq, userId) => ({
    type: 'bid_placed',
    seq,
    userId,
    playerId: p.player_id,
    bid: p.bid,
    bidTurn: p.bid_turn === undefined ? undefined : p.bid_turn && { userId: p.bid_turn.player_id, deadline: p.bid_turn.deadline },
  }),
  bid_timer_restarted: (p, seq) => ({
    type: 'bid_timer_restarted',
    seq,
    bidTurn: p.bid_turn && { userId: p.bid_turn.player_id, deadline: p.bid_turn.deadline },
    bidDeadline: p.bid_deadline,
  }),
  blind_bid_placed: (p, seq, userId) => ({ type: 'blind_bid_placed', seq, userId, playerId: p.player_id }),
  blind_bid_confirmed: (p, seq) => ({ type: 'blind_bid_confirmed', seq, playerId: p.player_id, bid: p.bid }),
  all_bids_placed: (p, seq) => ({ type: 'all_bids_placed', seq, bids: p.bids }),
  play_request: (p, seq) => ({ type: 'play_request', seq, trickNumber: p.trick_number, legalCards: p.legal_cards }),
  card_played: (p, seq, userId) => ({
    type: 'card_played',
    seq,
    userId,
    playerId: p.player_id,
    card: p.card,
    trickNumber: p.trick_number,
    currentWinnerId: p.current_winner_id,
  }),
  trick_complete: (p, seq) => ({ type: 'trick_complete', seq, winnerId: p.winner_id, cards: p.cards_played, trickNumber: p.trick_number }),
  round_complete: (p, seq) => ({ type: 'round_complete', seq, roundNumber: p.round_number, scores: p.scores_this_round, totals: p.cumulative_scores }),
  game_over: (p, seq) => ({
    type: 'game_over',
    seq,
    status: p.status ?? 'complete',
    finalScores: p.final_scores,
    winnerIds: p.winner_ids,
    closesAt: p.closes_at,
  }),
  invalid_bid_error: (p, seq) => ({ type: 'error', seq, reason: p.reason, allowedBids: p.allowed_bids }),
  invalid_trump_error: (p, seq) => ({ type: 'error', seq, reason: p.reason }),
  invalid_play_error: (p, seq) => ({ type: 'error', seq, reason: p.reason, legalCards: p.legal_cards }),
};

/** Play events sent to the whole room (tracked for gaps); the rest go to one player. */
const BROADCAST_PLAY_EVENTS = new Set<PlayEvent>([
  'round_started',
  'trump_revealed',
  'bid_placed',
  'blind_bid_placed',
  'all_bids_placed',
  'card_played',
  'trick_complete',
  'round_complete',
  'game_over',
]);

/** The game_started action, for the socket and the demo. */
export function gameStartedAction(p: Payloads['game_started'], seq: number, userId: string): Action {
  return {
    type: 'game_started',
    seq,
    userId,
    gameId: p.game_id,
    roomId: p.room_id,
    roundCount: p.round_count,
    bidRule: p.bid_rule,
    players: p.players,
    spectators: (p.spectators ?? []).map((s) => ({ userId: s.user_id, displayName: s.display_name, avatarConfig: s.avatar_config })),
  };
}

function newKey(): string | undefined {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : undefined;
}

/**
 * Live game state from socket events (players and spectators). Reset when the server puts the
 * socket back in the lobby or an open room.
 */
export function GameProvider({ children }: { children: ReactNode }) {
  const { socket } = useRealtime();
  const { user } = useAuth();
  const userId = user?.id ?? '';
  const displayName = user?.displayName ?? '';
  const [game, dispatch] = useReducer(reducer, null);
  const [lobbyNotice, setLobbyNotice] = useState<string | null>(null);
  // Read by socket handlers, which outlive renders: the current game, and the id of the last one
  // shown (it survives the reset when the server puts the socket back in the lobby).
  const gameRef = useRef<GameView | null>(null);
  gameRef.current = game;
  const lastGameIdRef = useRef<string | null>(null);
  if (game) lastGameIdRef.current = game.gameId;
  /** Highest game seq received, to spot a gap (a missed broadcast) and ask for a resync. */
  const lastSeqRef = useRef(0);

  useEffect(() => {
    if (!socket) return;
    const handlers: [string, (envelope: Envelope<never>) => void][] = [];
    const emit = (event: string, payload: Record<string, unknown>) =>
      socket.emit(event, { event, seq: 0, timestamp: new Date().toISOString(), payload: { player_id: userId, ...payload } });
    /** A game broadcast: if its seq skips one, ask the server for what was missed. */
    const track = (seq: number) => {
      const last = lastSeqRef.current;
      if (last > 0 && seq > last + 1) emit('sync_request', { last_seq_seen: last });
      lastSeqRef.current = Math.max(last, seq);
    };
    const on = <E extends keyof Payloads>(event: E, handle: (payload: Payloads[E], seq: number) => void, broadcast = false) => {
      const h = (envelope: Envelope<Payloads[E]>) => {
        // Countdowns run on the server's clock (see serverClock).
        noteServerTime(envelope.timestamp);
        if (broadcast) track(envelope.seq);
        handle(envelope.payload, envelope.seq);
      };
      socket.on(event as string, h);
      handlers.push([event as string, h as (envelope: Envelope<never>) => void]);
    };
    const B = true;

    on('game_started', (p, seq) => {
      lastSeqRef.current = seq;
      dispatch(gameStartedAction(p, seq, userId));
    });
    for (const event of Object.keys(PLAY_ACTIONS) as PlayEvent[]) {
      const toAction = PLAY_ACTIONS[event] as (p: unknown, seq: number, userId: string) => Action;
      on(event, (p, seq) => dispatch(toAction(p, seq, userId)), BROADCAST_PLAY_EVENTS.has(event));
    }
    on('player_disconnected', (p, seq) => dispatch({ type: 'player_disconnected', seq, playerId: p.player_id, deadline: p.reconnect_deadline }), B);
    on('player_reconnected', (p, seq) => dispatch({ type: 'player_reconnected', seq, playerId: p.player_id }), B);
    on('user_left', (p, seq) => {
      // Outside a game user_left is a room event with the socket's own seq: not tracked here.
      if (gameRef.current) track(seq);
      dispatch({ type: 'user_left', seq, userId, playerId: p.user_id, role: p.role, reason: p.reason });
    });
    on('user_joined', (p, seq) => {
      // Outside a game user_joined is a room event with the socket's own seq: not tracked here.
      if (gameRef.current) track(seq);
      // Dispatched even before the game has rendered (it may follow game_started or a snapshot
      // before React commits); the reducer drops it when there is no game.
      if (p.role === 'spectator') {
        dispatch({ type: 'spectator_joined', seq, spectator: { userId: p.user_id, displayName: p.display_name, avatarConfig: p.avatar_config } });
      }
    });
    on(
      'continue_or_end_request',
      (p, seq) => dispatch({ type: 'continue_or_end_request', seq, remainingIds: p.remaining_player_ids, deadline: p.decision_deadline }),
      B,
    );
    on('game_time_warning', (p, seq) => dispatch({ type: 'game_time_warning', seq, endsAt: p.ends_at }), B);
    on('game_abandoned', (p, seq) => {
      if (gameRef.current) track(seq);
      dispatch({ type: 'game_abandoned', seq, gameId: p.game_id, reason: p.reason });
      // Also shown in the lobby, where the client goes next (or already is, after a restart).
      if (p.game_id === lastGameIdRef.current) setLobbyNotice(ABANDON_MESSAGES[p.reason] ?? 'The game was stopped.');
    });
    on('session_error', (p, seq) => {
      if (!p.fatal) dispatch({ type: 'error', seq, reason: p.message });
    });
    on('state_snapshot', (p) => {
      lastSeqRef.current = p.seq;
      dispatch({ type: 'state_snapshot', seq: p.seq, view: p.game_state });
    });
    const leaveGame = () => {
      lastSeqRef.current = 0;
      dispatch({ type: 'reset' });
    };
    on('lobby_snapshot', leaveGame);
    on('room_snapshot', leaveGame);

    // Back after a dropped connection while in a game: ask for what was missed. The server sends
    // state_snapshot on connect anyway; join_game adds the replay of the events after last_seq_seen
    // (and game_abandoned if the game was stopped meanwhile, e.g. by a restart).
    const onConnect = () => {
      const g = gameRef.current;
      if (g) emit('join_game', { display_name: displayName, last_seq_seen: g.seq });
    };
    socket.on('connect', onConnect);

    // Keepalive: the server treats a client that stops pinging for 30 s as disconnected. Background
    // tabs throttle timers, so also ping on each Socket.io heartbeat (driven by the network).
    const ping = () => {
      if (socket.connected) socket.emit('ping', { event: 'ping', seq: 0, timestamp: new Date().toISOString(), payload: { client_time: new Date().toISOString() } });
    };
    ping();
    const pinger = setInterval(ping, PING_INTERVAL_MS);
    socket.io.on('ping', ping);

    return () => {
      for (const [event, h] of handlers) socket.off(event, h);
      socket.off('connect', onConnect);
      socket.io.off('ping', ping);
      clearInterval(pinger);
      lastSeqRef.current = 0;
      dispatch({ type: 'reset' });
    };
  }, [socket, userId, displayName]);

  const send = useCallback(
    (event: string, payload: Record<string, unknown>) => {
      socket?.emit(event, {
        event,
        seq: 0,
        timestamp: new Date().toISOString(),
        payload: { player_id: userId, ...payload, idempotency_key: newKey() },
      });
    },
    [socket, userId],
  );

  const dismissSummary = useCallback(() => dispatch({ type: 'dismiss_summary' }), []);
  // The round summary releases held events when it closes; if it is never on screen to close
  // (another page is showing), release them anyway rather than freeze the game.
  const holding = !!game?.held;
  useEffect(() => {
    if (!holding) return;
    const t = setTimeout(dismissSummary, HOLD_LIMIT_MS);
    return () => clearTimeout(t);
  }, [holding, dismissSummary]);
  const roomId = game?.roomId;
  const value: GameValue = {
    game,
    leave: async () => {
      if (!roomId) return;
      try {
        await leaveRoom(roomId);
      } catch (err) {
        // 404: we are not in the room any more. It closed while this socket was not listening (it
        // was cut off), so the lobby_snapshot that would have taken us back never came. A fresh
        // connection is placed where we are, the lobby, which resets the game and navigates.
        if (!(err instanceof ApiRequestError && err.status === 404) || !socket) throw err;
        socket.disconnect().connect();
      }
    },
    coach: null,
    isDemo: false,
    lobbyNotice,
    selectTrump: (suit) => {
      dispatch({ type: 'clear_error' });
      send('select_trump', { suit });
    },
    placeBid: (bid) => {
      dispatch({ type: 'clear_error' });
      send('place_bid', { bid });
    },
    playCard: (card) => {
      dispatch({ type: 'clear_error' });
      send('play_card', { card });
    },
    chooseContinueOrEnd: (choice) => {
      dispatch({ type: 'clear_error' });
      dispatch({ type: 'choice_sent', choice });
      send('choose_continue_or_end', { choice });
    },
    dismissSummary,
    clearNotice: () => dispatch({ type: 'clear_notice' }),
    clearLobbyNotice: () => setLobbyNotice(null),
    clearError: () => dispatch({ type: 'clear_error' }),
  };
  return <GameContext.Provider value={value}>{children}</GameContext.Provider>;
}

export function useGame(): GameValue {
  const ctx = useContext(GameContext);
  if (!ctx) throw new Error('useGame must be used inside GameProvider');
  return ctx;
}
