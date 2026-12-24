import type { Knex } from 'knex';
import { db } from '../db/knex';
import {
  EngineError,
  Game,
  Player,
  type AvatarConfig,
  type CardData,
  type CardPlayed,
  type DeckFactory,
  type GameState,
  type GameStateView,
  type PlayerDropped,
  type RandomSource,
  type RoundCompleted,
  type RoundStarted,
  type Suit,
  type Trick,
} from '../engine';
import { logger } from '../logger';
import { ROUND_END_HOLD_MS } from '../shared/roundEnd';
import { gamesCompletedTotal, gamesStartedTotal, wsReconnectionsTotal } from '../metrics/registry';
import type { RoomConfig } from '../rooms/rules';
import {
  bidRequestPayload,
  bidsSoFar,
  continueOrEndRequestPayload,
  gameAbandonedPayload,
  gameStartedPayload,
  gameTimeWarningPayload,
  gameStartingPayload,
  handDealtPayload,
  gameOverPayload,
  invalidBidPayload,
  invalidPlayPayload,
  invalidTrumpPayload,
  playerReason,
  playEntries,
  playerDisconnectedPayload,
  playRequestPayload,
  roundCompletePayload,
  roundStartedPayload,
  trumpRevealedPayload,
} from './payloads';
import {
  eventsBetween,
  insertGameEvents,
  recordGameComplete,
  recordGameIncomplete,
  recordRound,
  type DropReason,
  type GameEventRow,
  type GameEventType,
  type GamePlayerRow,
  type GameResultRow,
  type ReplayedEvent,
  type RoundRecord,
} from './queries';
import { RECONNECT_WINDOW_MS } from '../shared/reconnect';

/**
 * What the game service tells the real-time layer. Implemented by the socket layer
 * (socket/realtime.ts); the service never touches sockets. `seq` is the game's sequence number,
 * used as the envelope seq.
 */
export interface GameNotifier {
  /** Every socket in the room's channel (players and spectators). */
  deliverToRoom(roomId: string, event: string, payload: unknown, seq: number): void;
  /** Only this user's sockets in the room's channel. Never used for a room broadcast. */
  deliverToUser(roomId: string, userId: string, event: string, payload: unknown, seq: number): void;
  /** Whether the user has a socket in the room's channel. */
  isInRoom(roomId: string, userId: string): boolean;
}

const noopNotifier: GameNotifier = { deliverToRoom: () => {}, deliverToUser: () => {}, isInRoom: () => true };

/**
 * What the game service tells the room service. Implemented by RoomService, which owns the room
 * lifecycle; the game service never changes a room except for the in_progress → completing move
 * it writes with the game's results.
 */
export interface GameLifecycle {
  /**
   * The game has ended, game_over has been broadcast and the room is COMPLETING. Close the room
   * at `closesAt` (room_closed, everyone back to the lobby).
   */
  gameFinished(roomId: string, closesAt: Date): void;
  /**
   * A disconnected player's seat hold (RECONNECT_WINDOW_MS) ran out. Mark them left (room_members.left_at)
   * and broadcast user_left with reason "timeout", which applies the player-drop rules
   * (userLeft below).
   */
  playerTimedOut(roomId: string, userId: string): Promise<void>;
  /**
   * A spectator of a game in progress was disconnected for the reconnection window
   * (RECONNECT_WINDOW_MS). Mark them left and broadcast user_left (role "spectator", reason
   * "timeout"); they must rejoin the room to watch again.
   */
  spectatorTimedOut(roomId: string, userId: string): Promise<void>;
}

const noopLifecycle: GameLifecycle = { gameFinished: () => {}, playerTimedOut: async () => {}, spectatorTimedOut: async () => {} };

/** How long the room stays COMPLETING (the game-over screen) before it closes. */
export const COMPLETING_COUNTDOWN_MS = 30 * 1000;

/** Duplicate idempotency keys within this window are acknowledged without reprocessing. */
export const IDEMPOTENCY_WINDOW_MS = 60 * 1000;

/** How long the last two players have to answer continue_or_end_request. No answer counts as end. */
export const CONTINUE_DECISION_MS = 60 * 1000;

/**
 * A player whose turn it is with one card left has it played for them after this long: long
 * enough to see whose turn it is, short enough that the table does not wait.
 */
export const AUTO_PLAY_MS = 1500;

/**
 * How long a player has to bid. At the deadline the server bids for them: 0, or 1 when 0 is the
 * dealer's forbidden bid under uneven bidding. It keeps running while they are away, separately
 * from the reconnection window. Under blind bidding it is one deadline for everyone at once.
 * Declaring trump and playing cards have no timer.
 */
export const BID_TIME_MS = 2 * 60 * 1000;

/** A player's own bid this soon after one was placed for them is dropped without an error. */
const LATE_BID_GRACE_MS = 10 * 1000;

/** A game lasts at most this long from game_started. */
export const GAME_TIME_LIMIT_MS = 3 * 60 * 60 * 1000;

/** game_time_warning goes out this long before the limit. */
export const GAME_TIME_WARNING_LEAD_MS = 15 * 60 * 1000;

/**
 * Logged events that are read back from game_events: the restart cleanup (abandonInProgressGames:
 * the players at the start, and why each one who left went) and player stats (the player count).
 * publish writes a batch holding one of these before sending it, so no client sees one that a
 * crash kept out of the log.
 */
const LOGGED_BEFORE_SENT: ReadonlySet<GameEventType> = new Set<GameEventType>(['game_started', 'user_left']);

/** A spectator of a live game, as state_snapshot lists them. */
export interface SpectatorEntry {
  userId: string;
  displayName: string;
  avatarConfig: AvatarConfig;
}

/**
 * The view sent in state_snapshot: the engine's filtered view, with each player's reconnectDeadline
 * (ISO-8601) while their seat is held after a dropped connection, null otherwise, and who is
 * watching.
 */
export type SnapshotView = Omit<GameStateView, 'players'> & {
  players: (GameStateView['players'][number] & { reconnectDeadline: string | null })[];
  spectators: SpectatorEntry[];
  /** Whose bid it is and when the server bids for them; null outside bidding and under blind bidding. */
  bidTurn: { userId: string; deadline: string } | null;
  /** Under blind bidding, while bids are being taken: when the server bids 0 for everyone who has not bid. Null otherwise. */
  bidDeadline: string | null;
};

/** A reconnect that missed more events than this gets the state_snapshot without the replay. */
export const MAX_REPLAY_EVENTS = 200;

interface LogFields {
  eventType: GameEventType;
  actorUserId: string | null;
  /** Full-context snapshot for the log's `payload` column. Defaults to the sent payload. */
  context?: unknown;
  /** Defaults to the game's current round number at publish time. */
  roundNumber?: number;
  /** For trick-level events; null otherwise. */
  trickNumber?: number;
}

type Outbound =
  /** Broadcast to the room: takes the game's next seq and is logged. */
  | { to: 'room'; event: string; payload: unknown; log: LogFields }
  /** Unicast to one user: carries the current seq, is not logged (state_snapshot restores it). */
  | { to: 'user'; userId: string; event: string; payload: unknown };

class LiveGame {
  /** Seq of the last event broadcast to the room. */
  seq = 0;
  /** Actions on one game run one at a time, in arrival order. */
  queue: Promise<void> = Promise.resolve();
  /** `${userId}:${idempotencyKey}` → time first seen. */
  readonly keys = new Map<string, number>();
  /** When the current round was dealt, for rounds.started_at. */
  roundStartedAt = new Date();
  /** When game_started went out; the time limit runs from here. */
  readonly startedAt = new Date();
  /**
   * The event that ended the game (game_over, or game_abandoned at the time limit) once it has
   * ended; re-sent after state_snapshot. Nothing else is applied to an ended game.
   */
  ended: { event: string; payload: unknown } | null = null;
  /**
   * Seat holds of disconnected players (the RECONNECT_WINDOW_MS reconnection window), by user id:
   * the timer and when it fires (the reconnect_deadline, also sent in each state_snapshot).
   */
  readonly away = new Map<string, { timer: NodeJS.Timeout; deadline: Date }>();
  /**
   * The held seats that follow a real dropped connection, which ws_reconnections_total counts.
   * Not the holds for players who had no socket in the room when the game started.
   */
  readonly reconnecting = new Set<string>();
  /** Players who quit or timed out, for their game_results row. */
  readonly departed = new Map<string, { dropReason: DropReason; roundsPlayed: number }>();
  /** Answers to continue_or_end_request so far, by user id. */
  readonly choices = new Map<string, 'continue' | 'end'>();
  continueTimer: NodeJS.Timeout | null = null;
  /** The continue_or_end_request payload while a decision is pending; re-sent after state_snapshot. */
  continueRequest: unknown = null;
  warningTimer: NodeJS.Timeout | null = null;
  /**
   * Who is watching, in the order they arrived: seeded from the room at launch, then kept in step
   * with the user_joined / user_left broadcasts (in the game's queue), so state_snapshot agrees with
   * the event sequence it is numbered in.
   */
  readonly spectators = new Map<string, SpectatorEntry>();
  /** Spectators with no socket in the room, by user id: removed from the room when this fires. */
  readonly spectatorsAway = new Map<string, NodeJS.Timeout>();
  /** Plays the current player's last card for them (scheduleAutoPlay); null when none is due. */
  autoPlayTimer: NodeJS.Timeout | null = null;
  /**
   * The bidding turn in progress and its deadline (startBidTurn), or under blind bidding the one
   * deadline everyone bids by (startBlindBidding: `userId` null); null outside bidding.
   */
  bidTurn: { userId: string | null; deadline: Date; timer: NodeJS.Timeout | null } | null = null;
  /**
   * When a bid was last placed for each player whose time ran out, so their own bid arriving just
   * after is dropped quietly. Several at once under blind bidding. Cleared when a round is dealt
   * (openRound), so the grace never hides an error about a later round's bid.
   */
  readonly autoBidAt = new Map<string, number>();
  limitTimer: NodeJS.Timeout | null = null;

  constructor(readonly game: Game) {}
}

/** Thrown when someone who is not seated in the game sends a game action. */
export class NotAPlayerError extends Error {
  constructor() {
    super('Spectators cannot take game actions.');
    this.name = 'NotAPlayerError';
  }
}

export interface GameServiceOptions {
  /** Stacked decks in tests. Defaults to a shuffled deck per round. */
  deckFactory?: DeckFactory;
  random?: RandomSource;
  /** How long the room stays COMPLETING after game_over. Tests shorten it. */
  countdownMs?: number;
  /** The disconnected player's seat hold. Tests shorten it. */
  reconnectWindowMs?: number;
  /** The continue-or-end decision window. Tests shorten it. */
  continueDecisionMs?: number;
  /** The game time limit, and how long before it the warning goes out. Tests shorten them. */
  timeLimitMs?: number;
  timeWarningLeadMs?: number;
  /** How long a player with one card left waits before it is played for them. Tests shorten it. */
  autoPlayMs?: number;
  /** How long a player has to bid before the server bids for them. Tests shorten it. */
  bidTimeMs?: number;
}

/** The user_joined broadcast (RealtimeService.userEnteredRoom). */
export interface UserJoinedPayload {
  user_id: string;
  display_name: string;
  avatar_config: AvatarConfig;
  role: 'player' | 'spectator';
  seat_index: number | null;
  player_count: number;
  spectator_count: number;
}

/** Who caused an action, for log lines. Null for server-initiated work. */
export interface ActionContext {
  userId: string | null;
  traceId: string | null;
}

const SERVER_CONTEXT: ActionContext = { userId: null, traceId: null };

export interface NewGame {
  gameId: string;
  roomId: string;
  /** Seat order: join order. Seat 1 deals round 1. */
  players: GamePlayerRow[];
  config: RoomConfig;
}

/**
 * Runs the games in progress, in memory on this single instance. Calls the engine, logs each
 * broadcast to game_events with its seq, and hands events to the notifier in order.
 * See docs/architecture/game-state-machine.md and docs/api/websocket-events.md.
 *
 * Covers start through game_over, and the connection side: a disconnected player's seat is held
 * for RECONNECT_WINDOW_MS (2 minutes), a player who quits or times out is dropped (the round is voided and re-dealt,
 * or the last two decide whether to continue), and a game is abandoned at the 3-hour limit.
 */
export class GameService {
  private notifier: GameNotifier = noopNotifier;
  private lifecycle: GameLifecycle = noopLifecycle;
  private readonly byRoom = new Map<string, LiveGame>();
  readonly countdownMs: number;
  readonly reconnectWindowMs: number;
  readonly continueDecisionMs: number;
  readonly timeLimitMs: number;
  readonly timeWarningLeadMs: number;
  readonly autoPlayMs: number;
  readonly bidTimeMs: number;

  constructor(private readonly options: GameServiceOptions = {}) {
    this.countdownMs = options.countdownMs ?? COMPLETING_COUNTDOWN_MS;
    this.reconnectWindowMs = options.reconnectWindowMs ?? RECONNECT_WINDOW_MS;
    this.continueDecisionMs = options.continueDecisionMs ?? CONTINUE_DECISION_MS;
    this.timeLimitMs = options.timeLimitMs ?? GAME_TIME_LIMIT_MS;
    this.timeWarningLeadMs = options.timeWarningLeadMs ?? GAME_TIME_WARNING_LEAD_MS;
    this.autoPlayMs = options.autoPlayMs ?? AUTO_PLAY_MS;
    this.bidTimeMs = options.bidTimeMs ?? BID_TIME_MS;
  }

  /** The socket layer is created after the service, so it is set late. */
  setNotifier(notifier: GameNotifier): void {
    this.notifier = notifier;
  }

  /** Set by the room service, which is created after this one. */
  setLifecycle(lifecycle: GameLifecycle): void {
    this.lifecycle = lifecycle;
  }

  /**
   * Builds the engine game. Pure: nothing is registered or sent, so the caller can still roll back.
   * Throws EngineError INVALID_CONFIG if the room's config does not fit the players.
   */
  create({ gameId, roomId, players, config }: NewGame): Game {
    return new Game({
      gameId,
      roomId,
      players: players.map(
        (p) => new Player({ id: p.id, username: p.username, displayName: p.displayName, avatarConfig: p.avatarConfig, sessionId: null }),
      ),
      config: { roundCount: config.roundCount, bidRule: config.bidRule, deckType: config.deckType },
      deckFactory: this.options.deckFactory,
      random: this.options.random,
    });
  }

  /**
   * Registers a created game whose round 1 is already dealt (`started`, from game.startRound()
   * inside the start transaction, so an engine failure rolls the start back) and announces it:
   * game_starting, game_started, then the round opening (see openRound). Nothing here can leave
   * the game half-started: the event log write and each delivery are guarded in publish, and the
   * game is playable (state_snapshot, bids) from the moment it is registered.
   *
   * Starts the 3-hour time limit. A player with no socket in the room right now is treated as
   * disconnected (player_disconnected and the seat hold), so a game never waits forever on someone
   * who never shows up.
   */
  async launch(game: Game, started: RoundStarted, ctx: ActionContext = SERVER_CONTEXT, spectators: SpectatorEntry[] = []): Promise<void> {
    const live = new LiveGame(game);
    for (const s of spectators) live.spectators.set(s.userId, { ...s });
    this.byRoom.set(game.roomId, live);
    gamesStartedTotal.inc();
    this.armTimeLimit(live);
    await this.run(live, ctx, async () => {
      const context = {
        config: game.config,
        players: game.activePlayers.map((p, i) => ({ userId: p.id, displayName: p.displayName, seatOrder: i + 1 })),
      };
      const announce: Outbound[] = [
        { to: 'room', event: 'game_starting', payload: gameStartingPayload(game), log: { eventType: 'game_starting', actorUserId: null, context, roundNumber: 0 } },
        { to: 'room', event: 'game_started', payload: gameStartedPayload(game, [...live.spectators.values()]), log: { eventType: 'game_started', actorUserId: null, context, roundNumber: 0 } },
      ];
      const absent = game.activePlayers
        .filter((p) => !this.notifier.isInRoom(game.roomId, p.id))
        .map((p) => this.holdSeat(live, p.id, { afterDisconnect: false }));
      await this.publish(live, ctx, [...announce, ...this.openRound(live, started), ...absent]);
    });
  }

  isLive(roomId: string): boolean {
    return this.byRoom.has(roomId);
  }

  gameIdFor(roomId: string): string | null {
    return this.byRoom.get(roomId)?.game.gameId ?? null;
  }

  /** Games registered and not yet ended (the games_active gauge). */
  activeCount(): number {
    let n = 0;
    for (const live of this.byRoom.values()) if (!live.ended) n++;
    return n;
  }

  /**
   * Runs `fn` in the game's queue with the viewer's filtered state, the current seq and the
   * prompt the viewer still owes (trump_selection_request, bid_request or play_request when it is
   * their turn; game_over or game_abandoned to everyone once the game has ended),
   * so what it sends is ordered with the game's events. Players get their own view, everyone else
   * the spectator view. Returns false (without calling `fn`) if the room has no live game.
   *
   * With `replayAfter` (a reconnect's last_seq_seen), `replay` is the logged broadcasts after it, up
   * to the view's seq, read from game_events: what the client missed. Empty if it missed more than
   * MAX_REPLAY_EVENTS (the view alone restores the state) or the log could not be read.
   */
  async withView(
    roomId: string,
    userId: string,
    fn: (view: SnapshotView, seq: number, prompt: { event: string; payload: unknown } | null, replay: ReplayedEvent[]) => void,
    replayAfter: number | null = null,
  ): Promise<boolean> {
    const live = this.byRoom.get(roomId);
    if (!live) return false;
    await this.run(live, SERVER_CONTEXT, async () => {
      const seq = live.seq;
      let replay: ReplayedEvent[] = [];
      if (replayAfter !== null && replayAfter < seq && seq - replayAfter <= MAX_REPLAY_EVENTS) {
        try {
          replay = await eventsBetween(live.game.gameId, replayAfter, seq);
        } catch (err) {
          logger.error({ err, ...this.logFields(live, { userId, traceId: null }), replayAfter }, 'replay read failed');
        }
      }
      fn(this.snapshotView(live, userId), seq, this.pendingPrompt(live, userId), replay);
    });
    return true;
  }

  /**
   * The user's own view of the room's live game (game.toPlayerView: their hand only), or null if
   * the room has no live game or the user holds no seat in it. Read outside the game's queue: a
   * point-in-time snapshot for bug reports, never sent to a client.
   */
  playerView(roomId: string, userId: string): GameStateView | null {
    const live = this.byRoom.get(roomId);
    if (!live || !live.game.activePlayers.some((p) => p.id === userId)) return null;
    return live.game.toPlayerView(userId);
  }

  /** Whether the user holds a seat in the room's live game (has not quit or timed out). */
  isSeated(roomId: string, userId: string): boolean {
    return this.byRoom.get(roomId)?.game.activePlayers.some((p) => p.id === userId) ?? false;
  }

  /** Current seq of the room's game, or null if there is none. For unicasts from other layers. */
  currentSeq(roomId: string): number | null {
    return this.byRoom.get(roomId)?.seq ?? null;
  }

  /**
   * Adds a spectator to the live game's list, in the game's queue, before their state_snapshot is
   * sent (RealtimeService.userEnteredRoom), so their own snapshot already lists them. The
   * user_joined that follows (publishRoomEvent) sets the same entry again. No-op without a live game.
   */
  async addSpectator(roomId: string, spectator: SpectatorEntry): Promise<void> {
    const live = this.byRoom.get(roomId);
    if (!live) return;
    await this.run(live, SERVER_CONTEXT, async () => {
      live.spectators.set(spectator.userId, { ...spectator });
    });
  }

  /**
   * Broadcasts user_joined (a spectator joining) as part of the game's sequence, so it is numbered
   * and logged like any other. Returns false if the room has no live game.
   */
  async publishRoomEvent(roomId: string, event: 'user_joined', actorUserId: string, payload: UserJoinedPayload): Promise<boolean> {
    const live = this.byRoom.get(roomId);
    if (!live) return false;
    const ctx: ActionContext = { userId: actorUserId, traceId: null };
    await this.run(live, ctx, () => {
      if (payload.role === 'spectator') {
        live.spectators.set(payload.user_id, { userId: payload.user_id, displayName: payload.display_name, avatarConfig: payload.avatar_config });
      }
      return this.publish(live, ctx, [{ to: 'room', event, payload, log: { eventType: event, actorUserId } }]);
    });
    return true;
  }

  /**
   * A member has left the room (their room_members.left_at is set): broadcasts user_left in the
   * game's sequence. If they held a seat in a game still being played, that is a drop
   * (`voluntary` = quit, `timeout` = the seat hold ran out) and the player-drop rules follow, in
   * the same step: with 3 or more players left the round is voided and re-dealt (round_started,
   * hand_dealt, ...); with 2, continue_or_end_request; with 1, the game ends incomplete
   * (game_over). Anyone else leaving (a spectator, or anyone once the game is over) is not a
   * drop. Returns false if the room has no live game.
   */
  async userLeft(roomId: string, userId: string, reason: 'voluntary' | 'timeout', payload: unknown): Promise<boolean> {
    const live = this.byRoom.get(roomId);
    if (!live) return false;
    const ctx: ActionContext = { userId, traceId: null };
    await this.run(live, ctx, async () => {
      this.clearSeatHold(live, userId);
      this.clearSpectatorAway(live, userId);
      live.spectators.delete(userId);
      const game = live.game;
      const out: Outbound[] = [{ to: 'room', event: 'user_left', payload, log: { eventType: 'user_left', actorUserId: userId } }];
      if (live.ended || !game.activePlayers.some((p) => p.id === userId)) {
        await this.publish(live, ctx, out);
        return;
      }

      const dropReason: DropReason = reason === 'voluntary' ? 'player_quit' : 'player_timeout';
      const roundsPlayed = game.toGameState().roundHistory.length;
      let dropped: PlayerDropped;
      try {
        dropped = game.removePlayer(userId);
      } catch (err) {
        if (!(err instanceof EngineError)) throw err;
        logger.error({ err, ...this.logFields(live, ctx) }, 'player drop refused by the engine');
        await this.publish(live, ctx, out);
        return;
      }
      live.departed.set(userId, { dropReason, roundsPlayed });
      logger.info({ ...this.logFields(live, ctx), dropReason, outcome: dropped.outcome, remaining: game.activePlayers.length }, 'player dropped');

      let closesAt: Date | null = null;
      switch (dropped.outcome) {
        case 'round_redealt':
          out.push(...this.openRound(live, dropped.roundStarted!));
          break;
        case 'removed':
          out.push(...this.resumeAfterDrop(live, ctx));
          break;
        case 'continue_or_end':
          out.push(this.askContinueOrEnd(live));
          break;
        case 'incomplete': {
          const end = await this.endEarly(live, ctx, dropReason);
          out.push(end.item);
          closesAt = end.closesAt;
          break;
        }
      }
      await this.publish(live, ctx, out);
      if (closesAt) this.finished(live, ctx, closesAt);
    });
    return true;
  }

  /**
   * The user's last socket in the room has closed. A player still seated in a game being played
   * keeps their seat for the reconnection window: player_disconnected goes out and the hold
   * starts. If it runs out, the room service is told (GameLifecycle.playerTimedOut).
   */
  async playerDisconnected(roomId: string, userId: string): Promise<void> {
    const live = this.byRoom.get(roomId);
    if (!live) return;
    const ctx: ActionContext = { userId, traceId: null };
    await this.run(live, ctx, async () => {
      if (live.ended || live.away.has(userId) || !live.game.activePlayers.some((p) => p.id === userId)) return;
      // A socket that came back while this waited in the queue.
      if (this.notifier.isInRoom(roomId, userId)) return;
      await this.publish(live, ctx, [this.holdSeat(live, userId, { afterDisconnect: true })]);
    });
  }

  /**
   * A spectator's last socket left the room of a game in progress: like a player, they have the
   * reconnection window to come back, or they are removed from the room (spectatorTimedOut →
   * user_left, reason "timeout"). Nothing is broadcast meanwhile; they stay in the Watching list.
   * A no-op for anyone not watching, or once the game has ended.
   */
  async spectatorDisconnected(roomId: string, userId: string): Promise<void> {
    const live = this.byRoom.get(roomId);
    if (!live) return;
    await this.run(live, { userId, traceId: null }, async () => {
      if (live.ended || !live.spectators.has(userId) || live.spectatorsAway.has(userId)) return;
      // A socket that came back while this waited in the queue.
      if (this.notifier.isInRoom(roomId, userId)) return;
      const timer = setTimeout(() => {
        if (live.spectatorsAway.get(userId) !== timer || this.byRoom.get(roomId) !== live) return;
        live.spectatorsAway.delete(userId);
        logger.info({ ...this.logFields(live, { userId, traceId: null }), event: 'game.spectator_timeout' }, 'spectator did not come back');
        this.lifecycle
          .spectatorTimedOut(roomId, userId)
          .catch((err) => logger.error({ err, ...this.logFields(live, { userId, traceId: null }) }, 'spectator timeout handling failed'));
      }, this.reconnectWindowMs);
      timer.unref();
      live.spectatorsAway.set(userId, timer);
    });
  }

  /** Clears a spectator's away timer. Returns whether there was one. */
  private clearSpectatorAway(live: LiveGame, userId: string): boolean {
    const timer = live.spectatorsAway.get(userId);
    if (!timer) return false;
    clearTimeout(timer);
    live.spectatorsAway.delete(userId);
    return true;
  }

  /**
   * A player whose seat is held has a socket in the room again (after it was sent state_snapshot):
   * the hold is cleared and player_reconnected goes out. A spectator who was away is simply back
   * (their timer is cleared, nothing is broadcast). A no-op for anyone else.
   */
  async playerReconnected(roomId: string, userId: string): Promise<void> {
    const live = this.byRoom.get(roomId);
    if (!live) return;
    const ctx: ActionContext = { userId, traceId: null };
    await this.run(live, ctx, async () => {
      this.clearSpectatorAway(live, userId);
      const reconnecting = live.reconnecting.has(userId);
      const held = this.clearSeatHold(live, userId);
      if (held && reconnecting) wsReconnectionsTotal.inc({ outcome: 'success' });
      const player = live.game.activePlayers.find((p) => p.id === userId);
      // Also a player whose hold ran out but who was not dropped (the timeout could not be
      // recorded): they are back, so they are connected again.
      if (!player || (!held && player.connected)) return;
      player.connected = true;
      if (live.ended) return;
      await this.publish(live, ctx, [
        { to: 'room', event: 'player_reconnected', payload: { player_id: userId }, log: { eventType: 'player_reconnected', actorUserId: userId } },
      ]);
    });
  }

  /** Whether a spectator is away and will be removed if they do not come back (tests). */
  isSpectatorAway(roomId: string, userId: string): boolean {
    return this.byRoom.get(roomId)?.spectatorsAway.has(userId) ?? false;
  }

  /** Whether the user's seat is being held for them (tests). */
  isHoldingSeat(roomId: string, userId: string): boolean {
    return this.byRoom.get(roomId)?.away.has(userId) ?? false;
  }

  /**
   * One of the last two players answers continue_or_end_request. `end` from either ends the game
   * incomplete (mutual_end) at once; once both have said `continue`, the voided round is re-dealt
   * for the two of them. Anything else (no decision pending, not a choice) is ignored.
   */
  async chooseContinueOrEnd(roomId: string, ctx: ActionContext & { userId: string }, choice: unknown, idempotencyKey?: unknown): Promise<void> {
    const { userId } = ctx;
    const live = this.liveFor(roomId, userId);
    await this.run(live, ctx, () => this.once(live, userId, idempotencyKey, async () => {
      const game = live.game;
      if (live.ended || game.phase !== 'awaiting_continue_decision' || (choice !== 'continue' && choice !== 'end')) {
        logger.debug({ ...this.logFields(live, ctx), choice, phase: game.phase }, 'choose_continue_or_end ignored');
        return;
      }
      live.choices.set(userId, choice);
      logger.info({ ...this.logFields(live, ctx), choice }, 'continue or end chosen');
      if (choice === 'end') {
        const end = await this.endEarly(live, ctx, 'mutual_end');
        await this.publish(live, ctx, [end.item]);
        this.finished(live, ctx, end.closesAt);
        return;
      }
      if (!game.activePlayers.every((p) => live.choices.get(p.id) === 'continue')) return;
      this.clearContinueTimer(live);
      live.choices.clear();
      const started = game.resolveContinueOrEnd(true);
      await this.publish(live, ctx, started ? this.openRound(live, started) : this.resumeAfterDrop(live, ctx));
    }));
  }

  /** The dealer declares trump after a Wizard flip. */
  async selectTrump(roomId: string, ctx: ActionContext & { userId: string }, suit: unknown, idempotencyKey?: unknown): Promise<void> {
    const { userId } = ctx;
    const live = this.liveFor(roomId, userId);
    await this.run(live, ctx, () => this.once(live, userId, idempotencyKey, async () => {
      const game = live.game;
      const dealerHand = game.getPlayer(userId).hand.map((c) => c.toData());
      const scoresBeforeRound = game.scores;
      try {
        game.declareTrump(userId, suit as Suit);
      } catch (err) {
        if (!(err instanceof EngineError)) throw err;
        await this.publish(live, ctx, [
          { to: 'user', userId, event: 'invalid_trump_error', payload: invalidTrumpPayload(userId, err.code, playerReason(game, userId, err.code, err.message)) },
        ]);
        return;
      }
      const round = game.currentRound!;
      const bidding = this.openBidding(live);
      await this.publish(live, ctx, [
        {
          to: 'room',
          event: 'trump_revealed',
          payload: {
            ...trumpRevealedPayload(round.roundNumber, round.trumpSuit, round.trumpCard?.toData() ?? null, round.trumpSource),
            ...bidding.fields,
          },
          log: {
            eventType: 'trump_declared',
            actorUserId: userId,
            context: { dealerUserId: userId, declaredSuit: round.trumpSuit, dealerHand, roundNumber: round.roundNumber, scoresBeforeRound },
          },
        },
        ...bidding.requests,
      ]);
    }));
  }

  async placeBid(roomId: string, ctx: ActionContext & { userId: string }, bid: unknown, idempotencyKey?: unknown): Promise<void> {
    const live = this.liveFor(roomId, ctx.userId);
    await this.run(live, ctx, () => this.once(live, ctx.userId, idempotencyKey, () => this.applyBid(live, ctx, bid, false)));
  }

  /**
   * A bid: the player's own place_bid, or the one the server places when their time runs out
   * (startBidTurn / startBlindBidding, `autoBid`). Runs in the game's queue. Starts the next
   * bidder's turn, or ends bidding (all_bids_placed, the first play_request).
   *
   * Under blind bidding the room is told only that the player has bid (blind_bid_placed, no number)
   * and the bidder alone gets their bid back (blind_bid_confirmed); every bid is revealed at once in
   * all_bids_placed.
   */
  private async applyBid(live: LiveGame, ctx: ActionContext & { userId: string }, bid: unknown, autoBid: boolean): Promise<void> {
    const { userId } = ctx;
    const game = live.game;
    const blind = game.config.bidRule === 'blind';
    // What the bidder could see when they bid: nobody else's bid under blind bidding.
    const priorBids = blind ? [] : bidsSoFar(game).map((b) => ({ playerId: b.player_id, bid: b.bid }));
    const handAtBid = game.getPlayer(userId).hand.map((c) => c.toData());
    const scoresBeforeBid = game.scores;

    let result;
    try {
      result = game.placeBid(userId, bid as number);
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      if (autoBid) {
        logger.error({ err, ...this.logFields(live, ctx), bid, event: 'game.auto_bid_failed' }, 'automatic bid refused by the engine');
        await this.reopenBidTurn(live, ctx);
        return;
      }
      // Their own bid, just after their time ran out and one was placed for them: that bid stands,
      // and an error now would only confuse them.
      const late = live.autoBidAt.get(userId);
      const tooLate = err.code === 'ALREADY_BID' || err.code === 'NOT_YOUR_TURN' || err.code === 'INVALID_PHASE';
      if (tooLate && late !== undefined && Date.now() - late < LATE_BID_GRACE_MS) return;
      await this.publish(live, ctx, [
        { to: 'user', userId, event: 'invalid_bid_error', payload: invalidBidPayload(game, userId, err.code, playerReason(game, userId, err.code, err.message)) },
      ]);
      return;
    }
    if (autoBid) live.autoBidAt.set(userId, Date.now());

    const round = game.currentRound!;
    // The log keeps the bid either way (game_events.payload is never sent); under blind bidding the
    // broadcast does not carry it.
    const context = {
      playerId: userId,
      bid: result.bid,
      autoBid,
      bidRule: game.config.bidRule,
      // Under blind bidding: the order the bids came in, not a seat-based turn.
      bidPosition: blind ? round.bidOrder.length - round.pendingBidders.length : result.bidPosition,
      handAtBid,
      trumpSuit: round.trumpSuit,
      trumpSource: round.trumpSource,
      priorBids,
      roundNumber: round.roundNumber,
      scoresBeforeBid,
    };
    const out: Outbound[] = [];
    if (blind) {
      if (result.biddingComplete) this.clearBidTurn(live);
      out.push(
        {
          to: 'room',
          event: 'blind_bid_placed',
          payload: { player_id: userId, auto_bid: autoBid },
          log: { eventType: 'bid_placed', actorUserId: userId, context },
        },
        { to: 'user', userId, event: 'blind_bid_confirmed', payload: { player_id: userId, bid: result.bid, auto_bid: autoBid } },
      );
    } else {
      const turn = result.biddingComplete ? this.clearBidTurn(live) : this.startBidTurn(live);
      out.push({
        to: 'room',
        event: 'bid_placed',
        payload: { player_id: userId, bid: result.bid, auto_bid: autoBid, bid_turn: turn },
        log: { eventType: 'bid_placed', actorUserId: userId, context },
      });
    }
    if (result.biddingComplete) {
      const bids = bidsSoFar(game);
      out.push({
        to: 'room',
        event: 'all_bids_placed',
        payload: { bids },
        log: {
          eventType: 'all_bids_placed',
          actorUserId: null,
          context: {
            roundNumber: round.roundNumber,
            bids: Object.fromEntries(bids.map((b) => [b.player_id, b.bid])),
            bidTotal: round.bidTotal,
            trickCount: round.roundNumber,
          },
        },
      });
      out.push(this.playRequest(game));
    } else if (!blind) {
      out.push(this.bidRequest(live));
    }
    await this.publish(live, ctx, out);
    this.scheduleAutoPlay(live);
  }

  /**
   * Starts the round's bidding once trump is settled: the first bidder's turn, or under blind
   * bidding everyone's at once. `fields` go into trump_revealed (bid_turn, bid_deadline); `requests`
   * are the bid_request(s) that follow it. `extraMs` as in startBidTurn.
   */
  private openBidding(live: LiveGame, extraMs = 0): { fields: { bid_turn: { player_id: string; deadline: string } | null; bid_deadline: string | null }; requests: Outbound[] } {
    if (live.game.config.bidRule === 'blind') {
      const deadline = this.startBlindBidding(live, extraMs);
      return { fields: { bid_turn: null, bid_deadline: deadline }, requests: this.blindBidRequests(live) };
    }
    return { fields: { bid_turn: this.startBidTurn(live, extraMs), bid_deadline: null }, requests: [this.bidRequest(live)] };
  }

  /**
   * Starts blind bidding: one deadline for every player, after which the server bids 0 for each
   * one who has not bid (one at a time, in bidding order, the last of which reveals the bids).
   * Replaces any earlier timer. Returns the deadline (ISO-8601) for trump_revealed.
   */
  private startBlindBidding(live: LiveGame, extraMs = 0): string {
    this.clearBidTurn(live);
    const ms = this.bidTimeMs + extraMs;
    const turn: NonNullable<LiveGame['bidTurn']> = { userId: null, deadline: new Date(Date.now() + ms), timer: null };
    turn.timer = setTimeout(() => {
      this.runTimer(live, 'auto-bid', async () => {
        const round = live.game.currentRound;
        if (live.bidTurn !== turn || live.ended || live.game.phase !== 'bidding' || !round?.isBlind) return;
        for (const userId of round.pendingBidders) {
          // A bid that failed (not expected) reopens bidding; stop here rather than bid on into it.
          if (live.bidTurn !== turn) return;
          const ctx = { userId, traceId: null };
          logger.info({ ...this.logFields(live, ctx), bid: 0, event: 'game.auto_bid' }, 'bid time ran out');
          await this.applyBid(live, ctx, 0, true);
        }
      });
    }, ms);
    turn.timer.unref();
    live.bidTurn = turn;
    return turn.deadline.toISOString();
  }

  /** bid_request to each player who has not bid yet under blind bidding, with the shared deadline. */
  private blindBidRequests(live: LiveGame): Outbound[] {
    const deadline = this.bidDeadline(live);
    return live.game.currentRound!.pendingBidders.map((userId): Outbound => ({
      to: 'user',
      userId,
      event: 'bid_request',
      payload: { ...bidRequestPayload(live.game, userId), deadline },
    }));
  }

  /**
   * Starts the current bidder's turn: their deadline, after which the server bids for them (0, or
   * 1 when 0 is forbidden to them), and the bid_turn the broadcast that opens it carries. Replaces
   * any earlier turn's timer. A bid of their own first wins: the timer finds the turn has moved on.
   */
  private startBidTurn(live: LiveGame, extraMs = 0): { player_id: string; deadline: string } {
    this.clearBidTurn(live);
    const userId = live.game.currentRound!.currentBidderId!;
    const ms = this.bidTimeMs + extraMs;
    const turn: NonNullable<LiveGame['bidTurn']> = { userId, deadline: new Date(Date.now() + ms), timer: null };
    turn.timer = setTimeout(() => {
      this.runTimer(live, 'auto-bid', async () => {
        const game = live.game;
        if (live.bidTurn !== turn || live.ended || game.phase !== 'bidding' || game.currentRound?.currentBidderId !== userId) return;
        const allowed = game.currentRound.allowedBids(userId);
        const bid = allowed.includes(0) ? 0 : allowed.includes(1) ? 1 : allowed[0];
        const ctx = { userId, traceId: null };
        if (bid === undefined) {
          // Not expected: the engine offers no bid to the player whose turn it is.
          logger.error({ ...this.logFields(live, ctx), event: 'game.auto_bid_failed' }, 'no bid to place for the player');
          await this.reopenBidTurn(live, ctx);
          return;
        }
        logger.info({ ...this.logFields(live, ctx), bid, event: 'game.auto_bid' }, 'bid time ran out');
        await this.applyBid(live, ctx, bid, true);
      });
    }, ms);
    turn.timer.unref();
    live.bidTurn = turn;
    return { player_id: userId, deadline: turn.deadline.toISOString() };
  }

  /**
   * The automatic bid could not be placed (not expected). Give the bidder (under blind bidding,
   * everyone who has not bid) a fresh 2 minutes rather than leave the game waiting with the clock
   * at 0:00: the new deadline goes to everyone in bid_timer_restarted, then bid_request(s).
   */
  private async reopenBidTurn(live: LiveGame, ctx: ActionContext): Promise<void> {
    const bidding = this.openBidding(live);
    // Everyone's countdown still shows the old deadline (0:00): tell every player and spectator the
    // new one. Sent to each user rather than broadcast, so it is not logged (no event type for it);
    // a client that misses it gets the deadline in its next state_snapshot.
    const watchers = [...live.game.activePlayers.map((p) => p.id), ...live.spectators.keys()];
    const restarted = watchers.map((userId): Outbound => ({ to: 'user', userId, event: 'bid_timer_restarted', payload: bidding.fields }));
    await this.publish(live, ctx, [...restarted, ...bidding.requests]);
  }

  /** Ends the bidding turn in progress, if any. Returns null (no bid_turn) for payloads. */
  private clearBidTurn(live: LiveGame): null {
    if (live.bidTurn?.timer) clearTimeout(live.bidTurn.timer);
    live.bidTurn = null;
    return null;
  }

  /**
   * The bid turn (or blind bidding deadline) as clients may see it: only while the game is actually
   * bidding, and for a turn only while it is still that player's.
   */
  private bidTurnView(live: LiveGame): boolean {
    const round = live.game.currentRound;
    if (!live.bidTurn || live.ended || live.game.phase !== 'bidding' || !round) return false;
    return live.bidTurn.userId === null ? round.isBlind : round.currentBidderId === live.bidTurn.userId;
  }

  async playCard(roomId: string, ctx: ActionContext & { userId: string }, card: unknown, idempotencyKey?: unknown): Promise<void> {
    const live = this.liveFor(roomId, ctx.userId);
    await this.run(live, ctx, () => this.once(live, ctx.userId, idempotencyKey, () => this.applyPlay(live, ctx, card, false)));
  }

  /**
   * A card leaving a hand: the player's own play_card, or the last card played for them
   * (scheduleAutoPlay, `autoPlayed`). Runs in the game's queue. card_played carries who is taking
   * the trick so far; then trick_complete, the round's end or the next play_request.
   */
  private async applyPlay(live: LiveGame, ctx: ActionContext & { userId: string }, card: unknown, autoPlayed: boolean): Promise<void> {
    const { userId } = ctx;
    const game = live.game;
    const round = game.currentRound;
    // Context for the log, as it stood before the card left the hand.
    const trick = game.phase === 'trick' ? round?.currentTrick ?? null : null;
    const before = round && trick
      ? {
          playPosition: trick.size + 1,
          handBeforePlay: game.getPlayer(userId).hand.map((c) => c.toData()),
          cardsPlayedInTrick: logEntries(trick),
          tricksWonPerPlayer: tricksWonPerPlayer(game),
          bidsThisRound: Object.fromEntries(round.bidOrder.map((id) => [id, round.getBid(id)])),
        }
      : null;

    let played: CardPlayed;
    try {
      played = game.playCard(userId, toCardData(card));
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      await this.publish(live, ctx, [
        { to: 'user', userId, event: 'invalid_play_error', payload: invalidPlayPayload(game, userId, err.code, playerReason(game, userId, err.code, err.message)) },
      ]);
      return;
    }

    // The round the card was played in (still current: the next one is dealt below).
    const r = game.currentRound!;
    const playedTrick = r.tricks[played.trickNumber - 1];
    const roundNumber = r.roundNumber;
    const trickNumber = played.trickNumber;
    const out: Outbound[] = [
      {
        to: 'room',
        event: 'card_played',
        payload: {
          player_id: userId,
          card: played.card.toData(),
          trick_number: trickNumber,
          current_winner_id: playedTrick.currentWinner(r.trumpSuit),
          auto_played: autoPlayed,
        },
        log: {
          eventType: 'card_played',
          actorUserId: userId,
          roundNumber,
          trickNumber,
          context: {
            playerId: userId,
            card: played.card.toData(),
            autoPlayed,
            ...before,
            ledSuit: playedTrick.ledSuit,
            trumpSuit: r.trumpSuit,
            roundNumber,
            trickNumber,
          },
        },
      },
    ];
    const tc = played.trickCompleted;
    if (tc) {
      out.push({
        to: 'room',
        event: 'trick_complete',
        payload: { winner_id: tc.winnerId, cards_played: playEntries(playedTrick), trick_number: tc.trickNumber },
        log: {
          eventType: 'trick_completed',
          actorUserId: null,
          roundNumber,
          trickNumber,
          context: {
            trickNumber,
            roundNumber,
            winnerUserId: tc.winnerId,
            winningCard: tc.winningCard.toData(),
            winningCardType: tc.winningCardType,
            allCardsPlayed: logEntries(playedTrick),
            tricksWonPerPlayer: tricksWonPerPlayer(game),
          },
        },
      });
    }

    let closesAt: Date | null = null;
    if (played.roundCompleted) {
      const end = await this.endRound(live, ctx, played.roundCompleted);
      out.push(...end.out);
      closesAt = end.closesAt;
    } else {
      out.push(this.playRequest(game));
    }
    await this.publish(live, ctx, out);
    if (closesAt) this.finished(live, ctx, closesAt);
    this.scheduleAutoPlay(live);
  }

  /**
   * If the player to play has one card left, play it for them after autoPlayMs: there is no
   * choice to make, and the table should not wait on it (even while they are away). A play of
   * their own in the meantime wins; the timer then finds the turn has moved on and does nothing.
   */
  private scheduleAutoPlay(live: LiveGame): void {
    if (live.autoPlayTimer) clearTimeout(live.autoPlayTimer);
    live.autoPlayTimer = null;
    const game = live.game;
    const userId = game.phase === 'trick' && !live.ended ? game.currentTurnId : null;
    if (!userId || game.getPlayer(userId).hand.length !== 1) return;
    const round = game.currentRoundNumber;
    const trick = game.currentRound!.currentTrick!.trickNumber;
    const timer = setTimeout(() => {
      if (live.autoPlayTimer !== timer) return;
      live.autoPlayTimer = null;
      this.runTimer(live, 'auto-play', async () => {
        const g = live.game;
        // Still the same turn: nothing has been played, quit or re-dealt since.
        if (live.ended || g.phase !== 'trick' || g.currentTurnId !== userId || g.currentRoundNumber !== round) return;
        if (g.currentRound!.currentTrick!.trickNumber !== trick) return;
        const hand = g.getPlayer(userId).hand;
        if (hand.length !== 1) return;
        await this.applyPlay(live, { userId, traceId: null }, hand[0].toData(), true);
      });
    }, this.autoPlayMs);
    timer.unref();
    live.autoPlayTimer = timer;
  }

  /** Drops the room's game from memory once its room has closed. */
  forget(roomId: string): void {
    const live = this.byRoom.get(roomId);
    if (live) this.clearTimers(live);
    this.byRoom.delete(roomId);
  }

  /** Forgets every game and clears its timers (shutdown and tests). Does not touch the database. */
  stop(): void {
    for (const live of this.byRoom.values()) this.clearTimers(live);
    this.byRoom.clear();
  }

  // --- internals --------------------------------------------------------------------------

  /**
   * After the last trick of a round: round_complete, the round written to rounds and
   * round_players with the games.state checkpoint, then either the next round's opening events
   * or, after the final round, the game's results and game_over. A failed write is logged and
   * the game carries on, as for the event log: the database is the record, not the game.
   */
  private async endRound(
    live: LiveGame,
    ctx: ActionContext,
    rc: RoundCompleted,
  ): Promise<{ out: Outbound[]; closesAt: Date | null }> {
    const game = live.game;
    const round = game.currentRound!;
    const out: Outbound[] = [
      {
        to: 'room',
        event: 'round_complete',
        payload: roundCompletePayload(game, rc),
        log: {
          eventType: 'round_completed',
          actorUserId: null,
          roundNumber: rc.roundNumber,
          context: {
            roundNumber: rc.roundNumber,
            results: rc.results.map((x) => ({
              userId: x.playerId,
              bid: x.bid,
              tricksWon: x.tricksWon,
              scoreDelta: x.scoreDelta,
              cumulativeScore: rc.scores[x.playerId],
            })),
          },
        },
      },
    ];
    const record: RoundRecord = {
      gameId: game.gameId,
      roundNumber: rc.roundNumber,
      dealerUserId: round.dealerId,
      trumpSuit: round.trumpSuit,
      trumpSource: round.trumpSource,
      startedAt: live.roundStartedAt,
      players: rc.results.map((x) => ({
        userId: x.playerId,
        bid: x.bid,
        tricksWon: x.tricksWon,
        scoreDelta: x.scoreDelta,
        bidPosition: round.bidPosition(x.playerId),
      })),
    };

    if (!rc.isFinalRound) {
      await this.persist(live, ctx, 'round record', (trx) => recordRound(trx, record, game.toGameState()));
      let started: RoundStarted;
      try {
        started = game.startRound();
      } catch (err) {
        // Not expected (the deck is built fresh each round). The round's results still go out;
        // the game waits in round_end until it is abandoned.
        logger.error({ err, ...this.logFields(live, ctx), roundNumber: rc.roundNumber + 1 }, 'next round deal failed');
        return { out, closesAt: null };
      }
      // The client shows the last trick and the round summary before this round's events.
      out.push(...this.openRound(live, started, ROUND_END_HOLD_MS));
      return { out, closesAt: null };
    }

    const result = game.endGame();
    this.clearTimers(live);
    gamesCompletedTotal.inc({ status: 'complete' });
    const closesAt = new Date(Date.now() + this.countdownMs);
    const payload = gameOverPayload(game, result, closesAt, this.countdownMs);
    live.ended = { event: 'game_over', payload };
    const state = game.toGameState();
    await this.persist(live, ctx, 'game result', async (trx) => {
      await recordRound(trx, record, state);
      await recordGameComplete(trx, {
        gameId: game.gameId,
        roomId: game.roomId,
        state,
        results: this.resultRows(live, state, { winners: new Set(result.winnerIds) }),
      });
    });
    out.push({
      to: 'room',
      event: 'game_over',
      payload,
      log: {
        eventType: 'game_completed',
        actorUserId: null,
        roundNumber: rc.roundNumber,
        context: {
          finalScores: result.scores,
          winners: result.winnerIds,
          status: 'complete',
          roundCount: game.config.roundCount,
          playerCount: game.activePlayers.length,
        },
      },
    });
    return { out, closesAt };
  }

  /**
   * Ends the game early: the round in progress is not scored, nobody wins. Writes games.status =
   * incomplete with `dropReason`, game_results (outcome incomplete) and the final checkpoint, and
   * moves the room to completing. Returns the event that announces it: game_over (status
   * incomplete) after a drop or a mutual end, game_abandoned at the time limit. The caller
   * publishes it, then calls finished().
   */
  private async endEarly(live: LiveGame, ctx: ActionContext, dropReason: DropReason): Promise<{ item: Outbound; closesAt: Date }> {
    const game = live.game;
    const phaseBefore = game.phase;
    const roundNumber = game.currentRoundNumber;
    if (game.phase === 'awaiting_continue_decision' && dropReason === 'mutual_end') game.resolveContinueOrEnd(false);
    else if (game.phase !== 'incomplete') game.abandon();
    this.clearTimers(live);
    gamesCompletedTotal.inc({ status: 'incomplete' });

    const closesAt = new Date(Date.now() + this.countdownMs);
    const state = game.toGameState();
    await this.persist(live, ctx, 'incomplete game result', (trx) =>
      recordGameIncomplete(trx, {
        gameId: game.gameId,
        roomId: game.roomId,
        state,
        dropReason,
        playerCountAtDrop: game.activePlayers.length,
        results: this.resultRows(live, state, { dropReason }),
      }),
    );
    logger.info({ ...this.logFields(live, ctx), dropReason, phaseBefore, roundNumber }, 'game ended incomplete');

    let item: Outbound;
    if (dropReason === 'time_limit' || dropReason === 'server_restart') {
      const payload = gameAbandonedPayload(game.gameId, dropReason);
      item = {
        to: 'room',
        event: 'game_abandoned',
        payload,
        log: { eventType: 'game_abandoned', actorUserId: null, context: { ...payload, phase: phaseBefore, roundNumber, scores: game.scores } },
      };
    } else {
      const payload = gameOverPayload(game, { winnerIds: [], scores: game.scores }, closesAt, this.countdownMs, 'incomplete');
      item = {
        to: 'room',
        event: 'game_over',
        payload,
        log: {
          eventType: 'game_completed',
          actorUserId: null,
          context: {
            finalScores: game.scores,
            winners: [],
            status: 'incomplete',
            dropReason,
            roundCount: game.config.roundCount,
            playerCount: game.activePlayers.length,
          },
        },
      };
    }
    live.ended = { event: item.event, payload: item.payload };
    return { item, closesAt };
  }

  /**
   * game_results rows: the players still seated (win / loss, or incomplete with the game's
   * `dropReason`), and everyone who quit or timed out (incomplete, with their own reason and
   * their score and rounds when they left).
   */
  private resultRows(
    live: LiveGame,
    state: GameState,
    end: { winners: Set<string> } | { dropReason: DropReason },
  ): GameResultRow[] {
    const rows: GameResultRow[] = state.players.map((p) => ({
      userId: p.userId,
      finalScore: p.cumulativeScore,
      outcome: 'winners' in end ? (end.winners.has(p.userId) ? 'win' : 'loss') : 'incomplete',
      dropReason: 'winners' in end ? null : end.dropReason,
      roundsPlayed: state.roundHistory.length,
    }));
    for (const d of state.droppedPlayers) {
      const departed = live.departed.get(d.userId);
      rows.push({
        userId: d.userId,
        finalScore: d.finalScore,
        outcome: 'incomplete',
        dropReason: departed?.dropReason ?? 'player_quit',
        roundsPlayed: departed?.roundsPlayed ?? 0,
      });
    }
    return rows;
  }

  /** The game has ended: hand the room to the room service for the COMPLETING countdown. */
  private finished(live: LiveGame, ctx: ActionContext, closesAt: Date): void {
    try {
      this.lifecycle.gameFinished(live.game.roomId, closesAt);
    } catch (err) {
      logger.error({ err, ...this.logFields(live, ctx) }, 'game finished handling failed');
    }
  }

  /**
   * After a drop that voided no round (the game was between rounds): deal the next round. Only
   * reachable if dealing failed earlier, since the next round is normally dealt in the same step.
   */
  private resumeAfterDrop(live: LiveGame, ctx: ActionContext): Outbound[] {
    const game = live.game;
    if (game.phase !== 'round_end' || !game.hasMoreRounds) return [];
    try {
      return this.openRound(live, game.startRound(), ROUND_END_HOLD_MS);
    } catch (err) {
      logger.error({ err, ...this.logFields(live, ctx) }, 'deal after drop failed');
      return [];
    }
  }

  /** continue_or_end_request to the room, starting the decision window. */
  private askContinueOrEnd(live: LiveGame): Outbound {
    live.choices.clear();
    this.clearContinueTimer(live);
    const deadline = new Date(Date.now() + this.continueDecisionMs);
    const timer = setTimeout(() => {
      if (live.continueTimer !== timer) return;
      live.continueTimer = null;
      this.runTimer(live, 'continue decision timeout', async () => {
        if (live.ended || live.game.phase !== 'awaiting_continue_decision') return;
        const end = await this.endEarly(live, SERVER_CONTEXT, 'mutual_end');
        await this.publish(live, SERVER_CONTEXT, [end.item]);
        this.finished(live, SERVER_CONTEXT, end.closesAt);
      });
    }, this.continueDecisionMs);
    timer.unref();
    live.continueTimer = timer;
    live.continueRequest = continueOrEndRequestPayload(live.game, deadline);
    return {
      to: 'room',
      event: 'continue_or_end_request',
      payload: live.continueRequest,
      log: { eventType: 'continue_or_end_request', actorUserId: null },
    };
  }

  /**
   * Holds a disconnected player's seat: marks them disconnected and starts the reconnection
   * window. Returns the player_disconnected broadcast for the caller to publish. `afterDisconnect`
   * is false for a player who was absent when the game started: their hold is not a reconnection.
   */
  private holdSeat(live: LiveGame, userId: string, { afterDisconnect }: { afterDisconnect: boolean }): Outbound {
    this.clearSeatHold(live, userId);
    if (afterDisconnect) live.reconnecting.add(userId);
    const deadline = new Date(Date.now() + this.reconnectWindowMs);
    const timer = setTimeout(() => {
      if (live.away.get(userId)?.timer !== timer || this.byRoom.get(live.game.roomId) !== live) return;
      live.away.delete(userId);
      if (live.reconnecting.delete(userId)) wsReconnectionsTotal.inc({ outcome: 'timeout' });
      logger.warn({ ...this.logFields(live, { userId, traceId: null }), event: 'game.reconnect_timeout' }, 'reconnection window expired');
      this.lifecycle
        .playerTimedOut(live.game.roomId, userId)
        .catch((err) => logger.error({ err, ...this.logFields(live, { userId, traceId: null }) }, 'player timeout handling failed'));
    }, this.reconnectWindowMs);
    timer.unref();
    live.away.set(userId, { timer, deadline });
    live.game.getPlayer(userId).connected = false;
    return {
      to: 'room',
      event: 'player_disconnected',
      payload: playerDisconnectedPayload(userId, deadline),
      log: { eventType: 'player_disconnected', actorUserId: userId },
    };
  }

  /** Clears the user's seat hold. Returns whether there was one. */
  private clearSeatHold(live: LiveGame, userId: string): boolean {
    live.reconnecting.delete(userId);
    const hold = live.away.get(userId);
    if (!hold) return false;
    clearTimeout(hold.timer);
    live.away.delete(userId);
    return true;
  }

  private clearContinueTimer(live: LiveGame): void {
    if (live.continueTimer) clearTimeout(live.continueTimer);
    live.continueTimer = null;
  }

  /** The 3-hour limit: game_time_warning shortly before, then the game is abandoned. */
  private armTimeLimit(live: LiveGame): void {
    const endsAt = new Date(live.startedAt.getTime() + this.timeLimitMs);
    const warnIn = this.timeLimitMs - this.timeWarningLeadMs;
    if (warnIn > 0) {
      live.warningTimer = setTimeout(() => {
        live.warningTimer = null;
        this.runTimer(live, 'game time warning', async () => {
          if (live.ended) return;
          await this.publish(live, SERVER_CONTEXT, [
            {
              to: 'room',
              event: 'game_time_warning',
              payload: gameTimeWarningPayload(live.game, endsAt, Math.round(this.timeWarningLeadMs / 60000)),
              log: { eventType: 'game_time_warning', actorUserId: null },
            },
          ]);
        });
      }, warnIn);
      live.warningTimer.unref();
    }
    live.limitTimer = setTimeout(() => {
      live.limitTimer = null;
      this.runTimer(live, 'game time limit', async () => {
        if (live.ended) return;
        const end = await this.endEarly(live, SERVER_CONTEXT, 'time_limit');
        await this.publish(live, SERVER_CONTEXT, [end.item]);
        this.finished(live, SERVER_CONTEXT, end.closesAt);
      });
    }, this.timeLimitMs);
    live.limitTimer.unref();
  }

  /** Every timer of the game: seat holds, the continue decision and the time limit. */
  private clearTimers(live: LiveGame): void {
    for (const hold of live.away.values()) clearTimeout(hold.timer);
    live.away.clear();
    for (const timer of live.spectatorsAway.values()) clearTimeout(timer);
    live.spectatorsAway.clear();
    this.clearContinueTimer(live);
    if (live.warningTimer) clearTimeout(live.warningTimer);
    if (live.limitTimer) clearTimeout(live.limitTimer);
    if (live.autoPlayTimer) clearTimeout(live.autoPlayTimer);
    this.clearBidTurn(live);
    live.warningTimer = null;
    live.limitTimer = null;
    live.autoPlayTimer = null;
  }

  /** Runs a timer's work in the game's queue, unless the game has been forgotten meanwhile. */
  private runTimer(live: LiveGame, what: string, fn: () => Promise<void>): void {
    if (this.byRoom.get(live.game.roomId) !== live) return;
    this.run(live, SERVER_CONTEXT, fn).catch((err) => logger.error({ err, ...this.logFields(live, SERVER_CONTEXT) }, `${what} failed`));
  }

  private async persist(live: LiveGame, ctx: ActionContext, what: string, fn: (trx: Knex.Transaction) => Promise<void>): Promise<void> {
    try {
      await db.transaction(fn);
    } catch (err) {
      logger.error({ err, ...this.logFields(live, ctx), roundNumber: live.game.currentRoundNumber }, `${what} write failed`);
    }
  }

  /**
   * The events that open a dealt round: round_started, hand_dealt to each player, then either
   * trump_selection_request to the dealer (Wizard flipped) or trump_revealed and the first
   * bid_request (suited card, Jester, or no card left to flip; to every player under blind
   * bidding). `holdMs` is added to the first bidder's time (everyone's under blind bidding) when
   * the client will show the previous round's end first (ROUND_END_HOLD_MS).
   */
  private openRound(live: LiveGame, started: RoundStarted, holdMs = 0): Outbound[] {
    const game = live.game;
    const round = game.currentRound!;
    live.roundStartedAt = new Date();
    // A re-dealt or new round: any earlier bidding turn is over, and so is the grace for bids that
    // arrive late for it. Bidding starts below, or after the dealer declares trump (selectTrump),
    // which has no timer.
    this.clearBidTurn(live);
    live.autoBidAt.clear();
    const trumpCard = started.trumpCard?.toData() ?? null;
    const out: Outbound[] = [
      {
        to: 'room',
        event: 'round_started',
        payload: roundStartedPayload(started),
        log: {
          eventType: 'round_started',
          actorUserId: null,
          context: {
            roundNumber: started.roundNumber,
            dealerUserId: started.dealerId,
            trumpCard,
            trumpSuit: started.trumpSuit,
            trumpSource: started.trumpSource,
            requiresDeclaration: started.requiresDeclaration,
            dealtHands: round.dealtHands,
            scoresBeforeRound: game.scores,
          },
        },
      },
      ...game.activePlayers.map(
        (p): Outbound => ({ to: 'user', userId: p.id, event: 'hand_dealt', payload: handDealtPayload(game, p.id) }),
      ),
    ];
    if (started.requiresDeclaration) {
      out.push({
        to: 'user',
        userId: started.dealerId,
        event: 'trump_selection_request',
        payload: { player_id: started.dealerId, round_number: started.roundNumber },
      });
    } else {
      const bidding = this.openBidding(live, holdMs);
      out.push(
        {
          to: 'room',
          event: 'trump_revealed',
          payload: { ...trumpRevealedPayload(started.roundNumber, started.trumpSuit, trumpCard, started.trumpSource), ...bidding.fields },
          log: { eventType: 'trump_revealed', actorUserId: null },
        },
        ...bidding.requests,
      );
    }
    return out;
  }

  /** The request a player would have been sent for the current turn, if it is theirs. */
  private pendingPrompt(live: LiveGame, userId: string): { event: string; payload: unknown } | null {
    const game = live.game;
    if (live.ended) return live.ended;
    if (game.phase === 'awaiting_continue_decision' && live.continueRequest) {
      return { event: 'continue_or_end_request', payload: live.continueRequest };
    }
    // Blind bidding has no turns: everyone who has not bid yet is asked.
    const round = game.currentRound;
    if (game.phase === 'bidding' && round?.isBlind) {
      if (!round.pendingBidders.includes(userId)) return null;
      return { event: 'bid_request', payload: { ...bidRequestPayload(game, userId), deadline: this.bidDeadline(live) } };
    }
    if (game.currentTurnId !== userId) return null;
    if (game.phase === 'trump_declaration') {
      return { event: 'trump_selection_request', payload: { player_id: userId, round_number: game.currentRoundNumber } };
    }
    if (game.phase === 'bidding') return { event: 'bid_request', payload: { ...bidRequestPayload(game, userId), deadline: this.bidDeadline(live) } };
    if (game.phase === 'trick') return { event: 'play_request', payload: playRequestPayload(game, userId) };
    return null;
  }

  private playRequest(game: Game): Outbound {
    const player = game.currentTurnId!;
    return { to: 'user', userId: player, event: 'play_request', payload: playRequestPayload(game, player) };
  }

  /** bid_request to the current bidder, with the deadline of the turn startBidTurn began. */
  private bidRequest(live: LiveGame): Outbound {
    const bidder = live.game.currentRound!.currentBidderId!;
    return { to: 'user', userId: bidder, event: 'bid_request', payload: { ...bidRequestPayload(live.game, bidder), deadline: this.bidDeadline(live) } };
  }

  private bidDeadline(live: LiveGame): string | null {
    return this.bidTurnView(live) ? live.bidTurn!.deadline.toISOString() : null;
  }

  private viewFor(game: Game, userId: string): GameStateView {
    return game.activePlayers.some((p) => p.id === userId) ? game.toPlayerView(userId) : game.toSpectatorView();
  }

  /**
   * The state_snapshot view: viewFor plus each player's reconnectDeadline while their seat is held
   * (null otherwise), so a client that missed player_disconnected still shows the countdown. The
   * deadline lives here, beside the timer, not in the engine.
   */
  private snapshotView(live: LiveGame, userId: string): SnapshotView {
    const view = this.viewFor(live.game, userId);
    return {
      ...view,
      players: view.players.map((p) => ({ ...p, reconnectDeadline: live.away.get(p.userId)?.deadline.toISOString() ?? null })),
      spectators: [...live.spectators.values()].map((s) => ({ ...s })),
      bidTurn: this.bidTurnView(live) && live.bidTurn!.userId !== null ? { userId: live.bidTurn!.userId, deadline: live.bidTurn!.deadline.toISOString() } : null,
      bidDeadline: this.bidTurnView(live) && live.bidTurn!.userId === null ? live.bidTurn!.deadline.toISOString() : null,
    };
  }

  /** The room's live game, if `userId` is seated in it. */
  private liveFor(roomId: string, userId: string): LiveGame {
    const live = this.byRoom.get(roomId);
    if (!live || !live.game.activePlayers.some((p) => p.id === userId)) throw new NotAPlayerError();
    return live;
  }

  /**
   * Runs an action once per idempotency key. The key is recorded only after the action has been
   * processed and published (an invalid_*_error reply counts), so if the action throws, a retry
   * with the same key is processed rather than silently acknowledged.
   */
  private async once(live: LiveGame, userId: string, key: unknown, fn: () => Promise<void>): Promise<void> {
    if (typeof key !== 'string' || key.length === 0 || key.length > 64) return fn();
    const now = Date.now();
    for (const [k, at] of live.keys) if (now - at > IDEMPOTENCY_WINDOW_MS) live.keys.delete(k);
    const id = `${userId}:${key}`;
    if (live.keys.has(id)) return;
    await fn();
    live.keys.set(id, Date.now());
  }

  private logFields(live: LiveGame, ctx: ActionContext) {
    return { userId: ctx.userId, traceId: ctx.traceId, gameId: live.game.gameId, roomId: live.game.roomId };
  }

  private run<T>(live: LiveGame, ctx: ActionContext, fn: () => Promise<T>): Promise<T> {
    const result = live.queue.then(fn);
    live.queue = result.then(
      () => undefined,
      (err) => logger.error({ err, ...this.logFields(live, ctx) }, 'game action failed'),
    );
    return result;
  }

  /**
   * Numbers the broadcasts, appends them to game_events and delivers everything in order, all
   * before the game's queue moves on. Most events are delivered first, so play does not wait on
   * the database; a batch with an event something reads back from the log (LOGGED_BEFORE_SENT) is
   * written first, so a crash in between can never leave clients having seen what the log lacks.
   * A failed log write is logged and the events are still delivered: the game must not stall on
   * the audit log. A failed delivery is logged and the remaining ones still go out.
   */
  private async publish(live: LiveGame, ctx: ActionContext, items: Outbound[]): Promise<void> {
    const { game } = live;
    const rows: GameEventRow[] = [];
    const deliveries: (() => void)[] = [];
    for (const item of items) {
      if (item.to === 'room') {
        const seq = ++live.seq;
        rows.push({
          gameId: game.gameId,
          seq,
          event: item.event,
          eventType: item.log.eventType,
          roundNumber: item.log.roundNumber ?? game.currentRoundNumber,
          trickNumber: item.log.trickNumber ?? null,
          actorUserId: item.log.actorUserId,
          payload: item.log.context ?? item.payload,
          sentPayload: item.payload,
        });
        deliveries.push(() => this.notifier.deliverToRoom(game.roomId, item.event, item.payload, seq));
      } else {
        const seq = live.seq;
        deliveries.push(() => this.notifier.deliverToUser(game.roomId, item.userId, item.event, item.payload, seq));
      }
    }
    // Replay stays complete either way: it reads the log inside this game's queue (withView),
    // which this method holds until the write has finished.
    const writeFirst = rows.some((r) => LOGGED_BEFORE_SENT.has(r.eventType));
    const write = async () => {
      try {
        await insertGameEvents(rows);
      } catch (err) {
        logger.error({ err, ...this.logFields(live, ctx), seqs: rows.map((r) => r.seq) }, 'game event log write failed');
      }
    };
    // One failed delivery must not stop the rest: the game state has already moved on.
    const deliver = () => {
      for (const d of deliveries) {
        try {
          d();
        } catch (err) {
          logger.error({ err, ...this.logFields(live, ctx) }, 'game event delivery failed');
        }
      }
    };
    if (writeFirst) {
      await write();
      deliver();
    } else {
      deliver();
      await write();
    }
  }
}

/** A trick's cards in the event log's camelCase shape. */
function logEntries(trick: Trick): { playerId: string; card: CardData }[] {
  return trick.cards.map((c) => ({ playerId: c.playerId, card: c.card.toData() }));
}

function tricksWonPerPlayer(game: Game): Record<string, number> {
  return Object.fromEntries(game.activePlayers.map((p) => [p.id, p.tricksWon]));
}

/**
 * The card a client named, in the engine's shape. Anything that is not a card comes out as one
 * nobody holds, so the engine answers CARD_NOT_IN_HAND. Wizards and Jesters have no suit or rank,
 * whatever the client sent.
 */
function toCardData(value: unknown): CardData {
  const o = value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  if (o.type === 'wizard' || o.type === 'jester') return { type: o.type, suit: null, rank: null };
  return { type: o.type, suit: o.suit, rank: o.rank } as CardData;
}
