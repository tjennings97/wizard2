import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { db } from '../db/knex';
import { ApiError } from '../http/errors';
import { GameService, type GameLifecycle } from '../games/service';
import { seatedPlayers } from '../games/queries';
import { logger } from '../logger';
import { activeMembershipFor, getRoomView, type RoomRow, type RoomView } from './queries';
import {
  HOST_AWAY_MS,
  MIN_PLAYERS_TO_START,
  ROOM_TIMEOUT_MS,
  clampConfig,
  configFromStored,
  configToStored,
  defaultConfig,
  joinRejection,
  maxRounds,
  type BidRule,
  type MemberRole,
  type RoomClosedReason,
  type RoomConfig,
} from './rules';

/**
 * What the room service tells the real-time layer after each change has been committed.
 * Implemented by the socket layer (socket/realtime.ts); the service never touches sockets.
 * Calls are made in the order the events must reach clients.
 */
export interface RoomNotifier {
  /** Whether the user has a live socket. Used for RoomMember.connected. */
  isConnected(userId: string): boolean;
  /** Move the user's sockets from the lobby into the room, send room_snapshot, broadcast user_joined. */
  userEnteredRoom(userId: string, room: RoomView): Promise<void>;
  /**
   * Broadcast user_left to the room, then return the user's sockets to the lobby. `reason` is
   * `voluntary` (they left, or quit a game) or `timeout` (a player whose reconnection window ran
   * out). A player leaving a game in progress is a drop: the game service applies the rules.
   */
  userLeftRoom(userId: string, role: MemberRole, room: RoomView, reason?: UserLeftReason): Promise<void>;
  hostChanged(roomId: string, hostUserId: string): Promise<void>;
  configUpdated(roomId: string, config: RoomConfig): Promise<void>;
  /** Broadcast room_closed to the room, then return every socket still in it to the lobby. */
  roomClosed(roomId: string, reason: RoomClosedReason): Promise<void>;
  /** Broadcast rooms_updated and presence_updated to the lobby. */
  lobbyChanged(): Promise<void>;
}

export const noopNotifier: RoomNotifier = {
  isConnected: () => false,
  userEnteredRoom: async () => {},
  userLeftRoom: async () => {},
  hostChanged: async () => {},
  configUpdated: async () => {},
  roomClosed: async () => {},
  lobbyChanged: async () => {},
};

export type UserLeftReason = 'voluntary' | 'timeout';

export interface ConfigPatch {
  roundCount?: number;
  bidRule?: BidRule;
}

const notFound = () => new ApiError(404, 'NOT_FOUND', 'Room not found.');
const alreadyInRoom = () => new ApiError(409, 'ALREADY_IN_ROOM', 'You are already in an active room or game.');
const notHost = () => new ApiError(403, 'NOT_HOST', 'Only the host can do that.');
const gameStarted = () => new ApiError(403, 'GAME_ALREADY_STARTED', 'The game has already started.');
const roundCountTooHigh = (playerCount: number) =>
  new ApiError(
    400,
    'ROUND_COUNT_EXCEEDS_MAX',
    `Maximum rounds for ${Math.max(MIN_PLAYERS_TO_START, playerCount)} players is ${maxRounds(playerCount)}.`,
  );

/** Serialises every room-membership change a user makes (create, join, leave). */
async function lockUser(trx: Knex.Transaction, userId: string): Promise<void> {
  await trx('users').where({ id: userId }).forUpdate().first('id');
}

async function lockRoom(trx: Knex.Transaction, roomId: string): Promise<RoomRow | undefined> {
  return trx('rooms').where({ id: roomId }).forUpdate().first();
}

async function countActive(trx: Knex.Transaction, roomId: string): Promise<{ players: number; spectators: number }> {
  const rows: { role: MemberRole; n: string }[] = await trx('room_members')
    .where({ room_id: roomId })
    .whereNull('left_at')
    .groupBy('role')
    .select('role', trx.raw('count(*) as n'));
  const get = (role: MemberRole) => Number(rows.find((r) => r.role === role)?.n ?? 0);
  return { players: get('player'), spectators: get('spectator') };
}

/** Marks the room closed and every remaining member as left. The caller holds the room lock. */
async function closeRoomTx(trx: Knex.Transaction, roomId: string): Promise<void> {
  await trx('rooms').where({ id: roomId }).update({ state: 'closed', closed_at: trx.fn.now() });
  await trx('room_members').where({ room_id: roomId }).whereNull('left_at').update({ left_at: trx.fn.now() });
}

export interface RoomServiceOptions {
  notifier?: RoomNotifier;
  /** Inactivity timeout from creation. Tests shorten it. */
  timeoutMs?: number;
  /** How long a disconnected host of an open room keeps the role. Tests shorten it. */
  hostAwayMs?: number;
  /** Runs started games. */
  games?: GameService;
}

export class RoomService implements GameLifecycle {
  private notifier: RoomNotifier;
  private readonly timeoutMs: number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** COMPLETING countdown timers (game over → room closed), keyed by room id. */
  private readonly closeTimers = new Map<string, NodeJS.Timeout>();
  private readonly hostAwayMs: number;
  /** Host-away grace timers, keyed by the disconnected user's id. */
  private readonly awayTimers = new Map<string, NodeJS.Timeout>();
  readonly games: GameService;

  constructor({
    notifier = noopNotifier,
    timeoutMs = ROOM_TIMEOUT_MS,
    hostAwayMs = HOST_AWAY_MS,
    games = new GameService(),
  }: RoomServiceOptions = {}) {
    this.notifier = notifier;
    this.games = games;
    this.timeoutMs = timeoutMs;
    this.hostAwayMs = hostAwayMs;
    games.setLifecycle(this);
  }

  /**
   * The game has ended and the room is COMPLETING: tell the lobby, and close the room when the
   * countdown runs out (or sooner, if everyone leaves first; see leaveRoom).
   */
  gameFinished(roomId: string, closesAt: Date): void {
    this.cancelCloseTimer(roomId);
    const timer = setTimeout(() => {
      this.closeTimers.delete(roomId);
      this.closeAfterGame(roomId).catch((err) => logger.error({ err, roomId }, 'room close after game failed'));
    }, Math.max(0, closesAt.getTime() - Date.now()));
    timer.unref();
    this.closeTimers.set(roomId, timer);
    void this.notify(() => this.notifier.lobbyChanged());
  }

  hasCloseTimer(roomId: string): boolean {
    return this.closeTimers.has(roomId);
  }

  /**
   * COMPLETING → CLOSED when the countdown fires: room_closed (`game_finished`) and everyone still
   * in the room back to the lobby. Also closes a room still marked in_progress, in case writing
   * the game's results (which moves it to completing) failed.
   */
  async closeAfterGame(roomId: string): Promise<void> {
    this.cancelCloseTimer(roomId);
    const closed = await db.transaction(async (trx) => {
      const row = await lockRoom(trx, roomId);
      if (!row || row.state === 'closed' || row.state === 'open') return false;
      await closeRoomTx(trx, roomId);
      return true;
    });
    // The game goes first, so room_closed is a plain room event, not part of the game's sequence.
    this.games.forget(roomId);
    if (!closed) return;
    logger.info({ roomId }, 'room closed after game');
    await this.afterClose(roomId, 'game_finished');
  }

  private cancelCloseTimer(roomId: string): void {
    const timer = this.closeTimers.get(roomId);
    if (timer) clearTimeout(timer);
    this.closeTimers.delete(roomId);
  }

  /**
   * The user's last socket closed while they were in `roomId`. If they are that open room's host
   * and still have no socket after the grace period, the host role passes on (transferHostIfAway).
   * Cheap to call for non-hosts: everything is checked when the timer fires.
   */
  userDisconnected(userId: string, roomId: string): void {
    this.cancelAway(userId);
    const timer = setTimeout(() => {
      this.awayTimers.delete(userId);
      this.transferHostIfAway(userId, roomId).catch((err) =>
        logger.error({ err, userId, roomId }, 'host-away transfer failed'),
      );
    }, this.hostAwayMs);
    timer.unref();
    this.awayTimers.set(userId, timer);
  }

  /** The user has a socket again: they keep the host role. */
  userReconnected(userId: string): void {
    this.cancelAway(userId);
  }

  hasAwayTimer(userId: string): boolean {
    return this.awayTimers.has(userId);
  }

  /**
   * Gives the host role to the connected player with the lowest join order, if `userId` is still
   * the disconnected host of the open room. The old host stays a member. With no other connected
   * player, nothing changes (the inactivity timeout still closes the room).
   */
  async transferHostIfAway(userId: string, roomId: string): Promise<string | null> {
    const newHostId = await db.transaction(async (trx) => {
      const row = await lockRoom(trx, roomId);
      if (!row || row.state !== 'open' || row.host_user_id !== userId) return null;
      if (this.notifier.isConnected(userId)) return null;
      const candidates: { user_id: string }[] = await trx('room_members')
        .where({ room_id: roomId, role: 'player' })
        .whereNull('left_at')
        .whereNot({ user_id: userId })
        .orderBy('join_order', 'asc')
        .select('user_id');
      const next = candidates.find((c) => this.notifier.isConnected(c.user_id));
      if (!next) return null;
      await trx('rooms').where({ id: roomId }).update({ host_user_id: next.user_id });
      return next.user_id;
    });
    if (!newHostId) return null;

    logger.info({ userId, roomId, newHostId }, 'host disconnected: role transferred');
    await this.notify(async () => {
      await this.notifier.hostChanged(roomId, newHostId);
      await this.notifier.lobbyChanged();
    });
    return newHostId;
  }

  /** Starts the host-away grace period for `userId` in `roomId` if they have no socket. */
  private armIfAway(userId: string, roomId: string): void {
    if (!this.notifier.isConnected(userId)) this.userDisconnected(userId, roomId);
  }

  private cancelAway(userId: string): void {
    const timer = this.awayTimers.get(userId);
    if (timer) clearTimeout(timer);
    this.awayTimers.delete(userId);
  }

  /** The socket layer is created after the service (it reads rooms on connect), so it is set late. */
  setNotifier(notifier: RoomNotifier): void {
    this.notifier = notifier;
  }

  isConnected(userId: string): boolean {
    return this.notifier.isConnected(userId);
  }

  async createRoom(userId: string, config: Partial<RoomConfig> = {}): Promise<RoomView> {
    const fullConfig = { ...defaultConfig(1), ...config };
    if (fullConfig.roundCount > maxRounds(1)) throw roundCountTooHigh(1);

    const room = await db.transaction(async (trx) => {
      await lockUser(trx, userId);
      if (await activeMembershipFor(userId, trx)) throw alreadyInRoom();

      const [row]: RoomRow[] = await trx('rooms')
        .insert({ host_user_id: userId, config: configToStored(fullConfig) })
        .returning('*');
      await trx('room_members').insert({ room_id: row.id, user_id: userId, role: 'player', join_order: 1 });
      return (await getRoomView(row.id, trx))!;
    });

    logger.info({ userId, roomId: room.id }, 'room created');
    this.scheduleTimeout(room.id, room.createdAt);
    // Created over REST with no socket open: the host is already away.
    this.armIfAway(userId, room.id);
    await this.notify(async () => {
      await this.notifier.userEnteredRoom(userId, room);
      await this.notifier.lobbyChanged();
    });
    return room;
  }

  async joinRoom(userId: string, roomId: string, role: MemberRole): Promise<RoomView> {
    const { room, configChanged } = await db.transaction(async (trx) => {
      await lockUser(trx, userId);
      const row = await lockRoom(trx, roomId);
      if (!row) throw notFound();
      if (await activeMembershipFor(userId, trx)) throw alreadyInRoom();

      const counts = await countActive(trx, roomId);
      const rejection = joinRejection(row.state, role, counts);
      if (rejection === 'ROOM_NOT_JOINABLE') {
        throw new ApiError(
          403,
          'ROOM_NOT_JOINABLE',
          role === 'player' ? 'This room is not accepting new players.' : 'This room is not accepting spectators.',
        );
      }
      if (rejection === 'ROOM_FULL') {
        throw new ApiError(
          409,
          'ROOM_FULL',
          role === 'player' ? 'This room has reached its player limit.' : 'This room has reached its spectator limit.',
        );
      }

      const { max } = (await trx('room_members').where({ room_id: roomId }).max('join_order as max').first()) as {
        max: number | null;
      };
      const joinOrder = (max ?? 0) + 1;
      // A user who left and rejoins reuses their row (docs/architecture/data-model.md, Rejoining).
      const reused = await trx('room_members')
        .where({ room_id: roomId, user_id: userId })
        .update({ role, join_order: joinOrder, joined_at: trx.fn.now(), left_at: null });
      if (reused === 0) {
        await trx('room_members').insert({ room_id: roomId, user_id: userId, role, join_order: joinOrder });
      }

      // More players lowers the maximum round count; bring the configured count down with it.
      let changed = false;
      if (role === 'player') {
        const current = configFromStored(row.config, counts.players);
        const clamped = clampConfig(current, counts.players + 1);
        if (clamped !== current) {
          await trx('rooms').where({ id: roomId }).update({ config: configToStored(clamped) });
          changed = true;
        }
      }
      return { room: (await getRoomView(roomId, trx))!, configChanged: changed };
    });

    logger.info({ userId, roomId, role }, 'user joined room');
    await this.notify(async () => {
      await this.notifier.userEnteredRoom(userId, room);
      if (configChanged) await this.notifier.configUpdated(roomId, room.config);
      await this.notifier.lobbyChanged();
    });
    return room;
  }

  async leaveRoom(userId: string, roomId: string): Promise<void> {
    const outcome = await db.transaction(async (trx) => {
      await lockUser(trx, userId);
      const row = await lockRoom(trx, roomId);
      if (!row) throw notFound();
      const member: { role: MemberRole } | undefined = await trx('room_members')
        .where({ room_id: roomId, user_id: userId })
        .whereNull('left_at')
        .first('role');
      if (!member || row.state === 'closed') throw new ApiError(404, 'NOT_FOUND', 'You are not in this room.');

      // A player leaving a game in progress has quit: they stay out (joining again as a player is
      // refused once the game has started; as a spectator it is allowed), and the game service
      // applies the player-drop rules when user_left goes out below.
      await trx('room_members').where({ room_id: roomId, user_id: userId }).update({ left_at: trx.fn.now() });

      let newHostId: string | null = null;
      let closed = false;
      if (row.state === 'completing') {
        // The game is over: leaving is not a quit. The last one out closes the room at once.
        const { players, spectators } = await countActive(trx, roomId);
        if (players + spectators === 0) {
          await closeRoomTx(trx, roomId);
          closed = true;
        }
      } else if (row.state === 'open' && member.role === 'player') {
        const remaining: { user_id: string }[] = await trx('room_members')
          .where({ room_id: roomId, role: 'player' })
          .whereNull('left_at')
          .orderBy('join_order', 'asc')
          .select('user_id');
        if (remaining.length === 0) {
          await closeRoomTx(trx, roomId);
          closed = true;
        } else if (row.host_user_id === userId) {
          // The next connected player by join order; if nobody is connected, the first player,
          // whose own grace period then starts (below).
          const next = remaining.find((m) => this.notifier.isConnected(m.user_id)) ?? remaining[0];
          await trx('rooms').where({ id: roomId }).update({ host_user_id: next.user_id });
          newHostId = next.user_id;
        }
      }
      return { role: member.role, newHostId, closed, completing: row.state === 'completing', room: (await getRoomView(roomId, trx))! };
    });

    logger.info({ userId, roomId, role: outcome.role, newHostId: outcome.newHostId, closed: outcome.closed }, 'user left room');
    if (outcome.closed) {
      this.cancelTimeout(roomId);
      this.cancelCloseTimer(roomId);
    }
    if (outcome.newHostId) this.armIfAway(outcome.newHostId, roomId);
    await this.notify(async () => {
      await this.notifier.userLeftRoom(userId, outcome.role, outcome.room);
      if (outcome.newHostId) await this.notifier.hostChanged(roomId, outcome.newHostId);
      if (outcome.closed) {
        // Nobody is left in the room to receive room_closed; the lobby hears of it below.
        if (outcome.completing) this.games.forget(roomId);
        await this.notifier.roomClosed(roomId, outcome.completing ? 'game_finished' : 'empty');
      }
      await this.notifier.lobbyChanged();
    });
  }

  /**
   * A disconnected player's reconnection window ran out (GameLifecycle): they are treated as having
   * quit. Marks them left and broadcasts user_left with reason "timeout"; the game service then
   * applies the player-drop rules. Does nothing if they are no longer a player in the room's game
   * in progress (they quit meanwhile, or the game ended).
   */
  async playerTimedOut(roomId: string, userId: string): Promise<void> {
    await this.timedOut(roomId, userId, 'player');
  }

  /** A spectator of the game in progress did not come back within the reconnection window. */
  async spectatorTimedOut(roomId: string, userId: string): Promise<void> {
    await this.timedOut(roomId, userId, 'spectator');
  }

  /** Marks the member left of a game in progress and broadcasts user_left (reason "timeout"). */
  private async timedOut(roomId: string, userId: string, role: MemberRole): Promise<void> {
    const room = await db.transaction(async (trx) => {
      await lockUser(trx, userId);
      const row = await lockRoom(trx, roomId);
      if (!row || row.state !== 'in_progress') return null;
      const left = await trx('room_members')
        .where({ room_id: roomId, user_id: userId, role })
        .whereNull('left_at')
        .update({ left_at: trx.fn.now() });
      if (left === 0) return null;
      return (await getRoomView(roomId, trx))!;
    });
    if (!room) return;

    logger.info({ userId, roomId, role }, `${role} timed out of the game`);
    await this.notify(async () => {
      await this.notifier.userLeftRoom(userId, role, room, 'timeout');
      await this.notifier.lobbyChanged();
    });
  }

  async updateConfig(userId: string, roomId: string, patch: ConfigPatch): Promise<RoomConfig> {
    const config = await db.transaction(async (trx) => {
      const row = await lockRoom(trx, roomId);
      if (!row || row.state === 'closed') throw notFound();
      if (row.state !== 'open') throw gameStarted();
      if (row.host_user_id !== userId) throw notHost();

      const { players } = await countActive(trx, roomId);
      if (patch.roundCount !== undefined && patch.roundCount > maxRounds(players)) throw roundCountTooHigh(players);
      const next: RoomConfig = { ...configFromStored(row.config, players), ...patch };
      await trx('rooms').where({ id: roomId }).update({ config: configToStored(next) });
      return next;
    });

    logger.info({ userId, roomId, config }, 'room config updated');
    await this.notify(async () => {
      await this.notifier.configUpdated(roomId, config);
      await this.notifier.lobbyChanged();
    });
    return config;
  }

  /**
   * POST /rooms/{roomId}/start. Applies every start guard, creates the engine game from the room
   * config and the players in join order (seat order), inserts the games row and moves the room
   * to in_progress, all in one transaction. Round 1 is dealt in the engine inside that transaction
   * too (the engine is pure), so an engine failure rolls the whole start back and the room stays
   * open. Once committed, the game service registers the game and announces it (game_starting,
   * game_started, round_started, hand_dealt, ...). The host
   * role is dissolved: the inactivity timer and host-away timers no longer apply.
   */
  async startGame(userId: string, roomId: string, traceId: string | null = null): Promise<RoomView> {
    const { room, game, started } = await db.transaction(async (trx) => {
      const row = await lockRoom(trx, roomId);
      if (!row || row.state === 'closed') throw notFound();
      if (row.state !== 'open') throw gameStarted();
      if (row.host_user_id !== userId) throw notHost();
      const players = await seatedPlayers(trx, roomId);
      if (players.length < MIN_PLAYERS_TO_START) {
        throw new ApiError(400, 'NOT_ENOUGH_PLAYERS', `At least ${MIN_PLAYERS_TO_START} players are required to start.`);
      }
      // Pure: throws before anything is written if the config does not fit the players.
      const game = this.games.create({
        gameId: randomUUID(),
        roomId,
        players,
        config: configFromStored(row.config, players.length),
      });
      const started = game.startRound();
      await trx('games').insert({ id: game.gameId, room_id: roomId, status: 'in_progress' });
      await trx('rooms').where({ id: roomId }).update({ state: 'in_progress' });
      return { room: (await getRoomView(roomId, trx))!, game, started };
    });

    logger.info({ userId, traceId, roomId, gameId: game.gameId }, 'game started');
    this.cancelTimeout(roomId);
    for (const m of room.members) this.cancelAway(m.userId);
    await this.notify(async () => {
      const spectators = room.members
        .filter((m) => m.role === 'spectator')
        .map((m) => ({ userId: m.userId, displayName: m.displayName, avatarConfig: m.avatarConfig }));
      await this.games.launch(game, started, { userId, traceId }, spectators);
      await this.notifier.lobbyChanged();
    });
    return room;
  }

  async closeByHost(userId: string, roomId: string): Promise<void> {
    await db.transaction(async (trx) => {
      const row = await lockRoom(trx, roomId);
      if (!row || row.state === 'closed') throw notFound();
      if (row.state !== 'open') throw gameStarted();
      if (row.host_user_id !== userId) throw notHost();
      await closeRoomTx(trx, roomId);
    });
    logger.info({ userId, roomId }, 'room closed by host');
    await this.afterClose(roomId, 'host_closed');
  }

  /** Closes the room if its game still has not started. Fired by the inactivity timer. */
  async closeForInactivity(roomId: string): Promise<void> {
    this.timers.delete(roomId);
    const closed = await db.transaction(async (trx) => {
      const row = await lockRoom(trx, roomId);
      if (!row || row.state !== 'open') return false;
      await closeRoomTx(trx, roomId);
      return true;
    });
    if (!closed) return;
    logger.info({ roomId }, 'room closed for inactivity');
    await this.afterClose(roomId, 'inactivity');
  }

  /**
   * Timers live in memory, so after a restart the open rooms have none. Re-arm the inactivity
   * timers from created_at (rooms already past the timeout close straight away), close rooms that
   * were showing a game-over countdown, and start the host-away grace period for every host
   * without a socket, which right after a restart is all of them; a host who reconnects in time
   * keeps the role.
   */
  async restoreTimeouts(): Promise<void> {
    // A game-over countdown does not survive a restart, and the game it showed is gone: close.
    const completing: { id: string }[] = await db('rooms').where({ state: 'completing' }).select('id');
    for (const r of completing) await this.closeAfterGame(r.id);
    const rows: { id: string; created_at: Date; host_user_id: string }[] = await db('rooms')
      .where({ state: 'open' })
      .select('id', 'created_at', 'host_user_id');
    for (const r of rows) {
      this.scheduleTimeout(r.id, new Date(r.created_at));
      this.armIfAway(r.host_user_id, r.id);
    }
  }

  /** Clears every pending timer (shutdown and tests). */
  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const t of this.awayTimers.values()) clearTimeout(t);
    this.awayTimers.clear();
    for (const t of this.closeTimers.values()) clearTimeout(t);
    this.closeTimers.clear();
  }

  hasTimeout(roomId: string): boolean {
    return this.timers.has(roomId);
  }

  private scheduleTimeout(roomId: string, createdAt: Date): void {
    this.cancelTimeout(roomId);
    const delay = Math.max(0, createdAt.getTime() + this.timeoutMs - Date.now());
    const timer = setTimeout(() => {
      this.closeForInactivity(roomId).catch((err) => logger.error({ err, roomId }, 'room inactivity close failed'));
    }, delay);
    timer.unref();
    this.timers.set(roomId, timer);
  }

  private cancelTimeout(roomId: string): void {
    const timer = this.timers.get(roomId);
    if (timer) clearTimeout(timer);
    this.timers.delete(roomId);
  }

  private async afterClose(roomId: string, reason: RoomClosedReason): Promise<void> {
    this.cancelTimeout(roomId);
    await this.notify(async () => {
      await this.notifier.roomClosed(roomId, reason);
      await this.notifier.lobbyChanged();
    });
  }

  /** The change is committed; a failed broadcast must not turn the request into an error. */
  private async notify(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      logger.error({ err }, 'room notification failed');
    }
  }
}
