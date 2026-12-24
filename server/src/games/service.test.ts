/**
 * GameService timers with Jest fake timers: the 2-minute seat hold, the 60-second continue-or-end
 * decision and the 3-hour game time limit. The database is mocked (the writes are asserted as
 * calls); the socket side is a recording notifier. Real sockets and Postgres are covered in
 * drops.int.test.ts.
 */
import { Card, Deck, EngineError, Game, Player, type BidRule, type DeckFactory } from '../engine';
import * as queries from './queries';
import { AUTO_PLAY_MS, BID_TIME_MS, GameService, type GameLifecycle, type GameServiceOptions } from './service';
import { ROUND_END_HOLD_MS } from '../shared/roundEnd';
import { DEFAULT_AVATAR } from '../shared/avatar';

jest.mock('../logger', () => {
  const noop = () => undefined;
  return { logger: { error: noop, warn: noop, info: noop, debug: noop } };
});
jest.mock('../db/knex', () => ({ db: { transaction: async (fn: (trx: unknown) => Promise<unknown>) => fn({}) } }));
jest.mock('./queries', () => ({
  insertGameEvents: jest.fn(async () => undefined),
  recordRound: jest.fn(async () => undefined),
  recordGameComplete: jest.fn(async () => undefined),
  recordGameIncomplete: jest.fn(async () => undefined),
  eventsBetween: jest.fn(async () => []),
}));

const mocked = queries as jest.Mocked<typeof queries>;

const SEC = 1000;
const MIN = 60 * SEC;

const S = (suit: 'hearts' | 'diamonds' | 'spades' | 'clubs', rank: number) => Card.suited(suit, rank);

/** A standard deck with `top` first. Round 1 deals one card each from seat 2, then flips. */
function stacked(top: Card[]): Deck {
  const rest = new Deck().peekAll();
  for (const c of top) rest.splice(rest.findIndex((r) => r.equals(c)), 1);
  return Deck.fromCards([...top, ...rest]);
}

/** Round 1 with three seats: b ♥5, c ♠9, a ♦2, then ♣3 is flipped (clubs trump). With four, d gets ♣3 and ♣Q is flipped. */
const deckFactory: DeckFactory = () => stacked([S('hearts', 5), S('spades', 9), S('diamonds', 2), S('clubs', 3), S('clubs', 12)]);

interface Sent {
  to: 'room' | string;
  event: string;
  payload: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  seq: number;
}

function setup(ids: string[] = ['a', 'b', 'c'], roundCount = 1, options: GameServiceOptions = {}, bidRule: BidRule = 'open') {
  const sent: Sent[] = [];
  const inRoom = new Set(ids);
  const service = new GameService({ deckFactory, ...options });
  service.setNotifier({
    deliverToRoom: (_roomId, event, payload, seq) => sent.push({ to: 'room', event, payload, seq }),
    deliverToUser: (_roomId, userId, event, payload, seq) => sent.push({ to: userId, event, payload, seq }),
    isInRoom: (_roomId, userId) => inRoom.has(userId),
  });
  const lifecycle: jest.Mocked<GameLifecycle> = {
    gameFinished: jest.fn(),
    // What RoomService does: mark them left, then user_left (timeout), which drops them.
    playerTimedOut: jest.fn(async (roomId: string, userId: string) => {
      await service.userLeft(roomId, userId, 'timeout', { user_id: userId, role: 'player', reason: 'timeout' });
    }),
    spectatorTimedOut: jest.fn(async (roomId: string, userId: string) => {
      await service.userLeft(roomId, userId, 'timeout', { user_id: userId, role: 'spectator', reason: 'timeout' });
    }),
  };
  service.setLifecycle(lifecycle);
  const game = new Game({
    gameId: 'g1',
    roomId: 'r1',
    players: ids.map((id) => new Player({ id, username: id, displayName: id.toUpperCase(), avatarConfig: DEFAULT_AVATAR, sessionId: null })),
    config: { roundCount, bidRule },
    deckFactory,
  });
  const ctx = (userId: string) => ({ userId, traceId: null });
  const room = (event: string) => sent.filter((e) => e.to === 'room' && e.event === event);
  return { service, game, sent, inRoom, lifecycle, ctx, room };
}

/** Lets queued game work (promise chains) run, without moving the clock. */
const flush = () => jest.advanceTimersByTimeAsync(0);

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-11-26T12:00:00Z') });
  jest.clearAllMocks();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('event log writes and delivery', () => {
  afterEach(() => mocked.insertGameEvents.mockImplementation(async () => undefined));

  /** For each game_events write: the events in it, and every event delivered before it. */
  function recordWrites(t: ReturnType<typeof setup>) {
    const writes: { events: string[]; deliveredBefore: string[] }[] = [];
    mocked.insertGameEvents.mockImplementation(async (rows) => {
      writes.push({ events: rows.map((r) => r.event), deliveredBefore: t.sent.map((e) => e.event) });
    });
    return (event: string) => writes.find((w) => w.events.includes(event))!;
  }

  it('sends a played card before logging it, so play does not wait on the database', async () => {
    const t = setup();
    const writeOf = recordWrites(t);
    await t.service.launch(t.game, t.game.startRound());
    for (const id of ['b', 'c', 'a']) await t.service.placeBid('r1', t.ctx(id), 0);
    await t.service.playCard('r1', t.ctx('b'), S('hearts', 5).toData());
    expect(writeOf('card_played').deliveredBefore).toContain('card_played');
  });

  it('logs game_started and user_left before sending them: restart cleanup and stats read them back', async () => {
    const t = setup(['a', 'b', 'c', 'd']);
    const writeOf = recordWrites(t);
    await t.service.launch(t.game, t.game.startRound());
    expect(writeOf('game_started').deliveredBefore).not.toContain('game_started');

    t.inRoom.delete('d');
    await t.service.userLeft('r1', 'd', 'voluntary', { user_id: 'd', role: 'player', reason: 'voluntary' });
    expect(writeOf('user_left').deliveredBefore).not.toContain('user_left');
    expect(t.room('user_left')).toHaveLength(1);
  });
});

describe('the 2-minute seat hold', () => {
  it('player_disconnected carries the deadline; at 2 min the room service is told the player timed out', async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    t.inRoom.delete('c');
    await t.service.playerDisconnected('r1', 'c');

    const [disc] = t.room('player_disconnected');
    expect(disc.payload).toEqual({ player_id: 'c', reconnect_deadline: '2026-11-26T12:02:00.000Z' });
    expect(t.service.isHoldingSeat('r1', 'c')).toBe(true);
    expect(t.game.getPlayer('c').connected).toBe(false);

    await jest.advanceTimersByTimeAsync(2 * MIN - 1);
    expect(t.lifecycle.playerTimedOut).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(t.lifecycle.playerTimedOut).toHaveBeenCalledWith('r1', 'c');
    await flush();
    // Three players became two: user_left (timeout), then the continue-or-end prompt.
    expect(t.room('user_left').map((e) => e.payload)).toEqual([{ user_id: 'c', role: 'player', reason: 'timeout' }]);
    expect(t.room('continue_or_end_request')).toHaveLength(1);
    expect(t.service.isHoldingSeat('r1', 'c')).toBe(false);
  });

  it('reconnecting within the window clears the hold: player_reconnected, and no timeout later', async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    t.inRoom.delete('c');
    await t.service.playerDisconnected('r1', 'c');
    await jest.advanceTimersByTimeAsync(90 * SEC);

    t.inRoom.add('c');
    await t.service.playerReconnected('r1', 'c');
    expect(t.room('player_reconnected').map((e) => e.payload)).toEqual([{ player_id: 'c' }]);
    expect(t.game.getPlayer('c').connected).toBe(true);

    await jest.advanceTimersByTimeAsync(3 * MIN);
    expect(t.lifecycle.playerTimedOut).not.toHaveBeenCalled();
    expect(t.room('user_left')).toHaveLength(0);
  });

  it('a player with no socket when the game starts gets the hold straight away', async () => {
    const t = setup();
    t.inRoom.delete('b');
    await t.service.launch(t.game, t.game.startRound());
    expect(t.room('player_disconnected').map((e) => e.payload.player_id)).toEqual(['b']);
    await jest.advanceTimersByTimeAsync(2 * MIN);
    expect(t.lifecycle.playerTimedOut).toHaveBeenCalledWith('r1', 'b');
  });

  it('a voluntary quit clears the hold, so the timer never fires', async () => {
    const t = setup(['a', 'b', 'c', 'd']);
    await t.service.launch(t.game, t.game.startRound());
    t.inRoom.delete('d');
    await t.service.playerDisconnected('r1', 'd');
    await t.service.userLeft('r1', 'd', 'voluntary', { user_id: 'd', role: 'player', reason: 'voluntary' });
    // Four became three: round 1 is re-dealt.
    expect(t.room('round_started').map((e) => e.payload.round_number)).toEqual([1, 1]);
    await jest.advanceTimersByTimeAsync(3 * MIN);
    expect(t.lifecycle.playerTimedOut).not.toHaveBeenCalled();
  });
});

describe('the 60-second continue-or-end decision', () => {
  it('no answer within 60 s counts as end: game_over incomplete (mutual_end), results written, room completing', async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    await t.service.userLeft('r1', 'c', 'voluntary', { user_id: 'c', role: 'player', reason: 'voluntary' });

    const [req] = t.room('continue_or_end_request');
    expect(req.payload).toEqual({ remaining_player_ids: ['a', 'b'], decision_deadline: '2026-11-26T12:01:00.000Z' });

    await jest.advanceTimersByTimeAsync(60 * SEC - 1);
    expect(t.room('game_over')).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);

    const [over] = t.room('game_over');
    expect(over.payload).toMatchObject({ game_id: 'g1', status: 'incomplete', winner_ids: [] });
    expect(mocked.recordGameIncomplete).toHaveBeenCalledTimes(1);
    const end = mocked.recordGameIncomplete.mock.calls[0][1];
    expect(end).toMatchObject({ gameId: 'g1', roomId: 'r1', dropReason: 'mutual_end', playerCountAtDrop: 2 });
    expect(end.results.map((r) => [r.userId, r.outcome, r.dropReason]).sort()).toEqual([
      ['a', 'incomplete', 'mutual_end'],
      ['b', 'incomplete', 'mutual_end'],
      ['c', 'incomplete', 'player_quit'],
    ]);
    expect(t.lifecycle.gameFinished).toHaveBeenCalledWith('r1', expect.any(Date));
  });

  it('both answering continue in time re-deals the round for two; the timer then does nothing', async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    await t.service.userLeft('r1', 'c', 'voluntary', { user_id: 'c', role: 'player', reason: 'voluntary' });
    await t.service.chooseContinueOrEnd('r1', t.ctx('a'), 'continue');
    await jest.advanceTimersByTimeAsync(30 * SEC);
    expect(t.room('round_started')).toHaveLength(1);
    await t.service.chooseContinueOrEnd('r1', t.ctx('b'), 'continue');

    expect(t.room('round_started').map((e) => e.payload.round_number)).toEqual([1, 1]);
    expect(t.game.activePlayers.map((p) => p.id)).toEqual(['a', 'b']);
    expect(t.game.phase).toBe('bidding');
    await jest.advanceTimersByTimeAsync(2 * MIN);
    expect(t.room('game_over')).toHaveLength(0);
  });

  it('either player answering end ends the game at once', async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    await t.service.userLeft('r1', 'a', 'voluntary', { user_id: 'a', role: 'player', reason: 'voluntary' });
    await t.service.chooseContinueOrEnd('r1', t.ctx('b'), 'continue');
    await t.service.chooseContinueOrEnd('r1', t.ctx('c'), 'end');
    expect(t.room('game_over').map((e) => e.payload.status)).toEqual(['incomplete']);
    expect(mocked.recordGameIncomplete.mock.calls[0][1]).toMatchObject({ dropReason: 'mutual_end' });
    // The decision timer was cleared with the game.
    await jest.advanceTimersByTimeAsync(2 * MIN);
    expect(t.room('game_over')).toHaveLength(1);
  });
});

describe('the 3-hour game time limit', () => {
  it('warns at 2 h 45 m, then abandons at 3 h: game_abandoned, incomplete with time_limit, room completing', async () => {
    // Nobody bids: keep the bid timer from bidding for them before the limit.
    const t = setup(undefined, 1, { bidTimeMs: 24 * 60 * MIN });
    await t.service.launch(t.game, t.game.startRound());

    await jest.advanceTimersByTimeAsync(2 * 60 * MIN + 45 * MIN - 1);
    expect(t.room('game_time_warning')).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.room('game_time_warning').map((e) => e.payload)).toEqual([
      { game_id: 'g1', ends_at: '2026-11-26T15:00:00.000Z', minutes_remaining: 15 },
    ]);

    await jest.advanceTimersByTimeAsync(15 * MIN - 1);
    expect(t.room('game_abandoned')).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.room('game_abandoned').map((e) => e.payload)).toEqual([{ reason: 'time_limit', game_id: 'g1' }]);
    expect(t.room('game_time_warning')).toHaveLength(1);
    expect(t.game.phase).toBe('incomplete');
    const end = mocked.recordGameIncomplete.mock.calls[0][1];
    expect(end).toMatchObject({ dropReason: 'time_limit', playerCountAtDrop: 3 });
    expect(end.results.every((r) => r.outcome === 'incomplete' && r.dropReason === 'time_limit')).toBe(true);
    // The round in progress was not scored.
    expect(mocked.recordRound).not.toHaveBeenCalled();
    expect(end.state.roundHistory).toHaveLength(0);
    expect(t.lifecycle.gameFinished).toHaveBeenCalledTimes(1);
  });

  const reach: Record<string, (t: ReturnType<typeof setup>) => Promise<void>> = {
    bidding: async () => undefined,
    trick: async (t) => {
      for (const id of ['b', 'c', 'a']) await t.service.placeBid('r1', t.ctx(id), 0);
    },
    // The drop comes 30 s before the limit, inside the 60-second decision window.
    awaiting_continue_decision: async (t) => {
      await jest.advanceTimersByTimeAsync(3 * 60 * MIN - 30 * SEC);
      await t.service.userLeft('r1', 'c', 'voluntary', { user_id: 'c', role: 'player', reason: 'voluntary' });
    },
  };
  it.each(Object.keys(reach))('abandons from the %s phase', async (phase) => {
    // Round 1 deals one card each: keep auto-play from finishing the game before the limit.
    const t = setup(undefined, 1, { autoPlayMs: 24 * 60 * MIN, bidTimeMs: 24 * 60 * MIN });
    await t.service.launch(t.game, t.game.startRound());
    await reach[phase](t);
    expect(t.game.phase).toBe(phase);
    await jest.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(t.room('game_abandoned')).toHaveLength(1);
    expect(t.room('game_over')).toHaveLength(0);
    expect(t.game.phase).toBe('incomplete');
  });

  it('abandons while the dealer is declaring trump (Wizard flipped)', async () => {
    const t = setup();
    const wizardFlip: DeckFactory = () => stacked([S('hearts', 5), S('spades', 9), S('diamonds', 2), Card.wizard()]);
    const game = new Game({
      gameId: 'g1',
      roomId: 'r1',
      players: ['a', 'b', 'c'].map((id) => new Player({ id, username: id, displayName: id, avatarConfig: DEFAULT_AVATAR, sessionId: null })),
      config: { roundCount: 1 },
      deckFactory: wizardFlip,
    });
    await t.service.launch(game, game.startRound());
    expect(game.phase).toBe('trump_declaration');
    await jest.advanceTimersByTimeAsync(3 * 60 * MIN);
    expect(t.room('game_abandoned')).toHaveLength(1);
  });

  it('a game that finishes normally clears its timers: no warning, no abandonment, no seat holds', async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    t.inRoom.delete('a');
    await t.service.playerDisconnected('r1', 'a');
    for (const id of ['b', 'c', 'a']) await t.service.placeBid('r1', t.ctx(id), 0);
    await t.service.playCard('r1', t.ctx('b'), S('hearts', 5).toData());
    await t.service.playCard('r1', t.ctx('c'), S('spades', 9).toData());
    await t.service.playCard('r1', t.ctx('a'), S('diamonds', 2).toData());
    expect(t.room('game_over').map((e) => e.payload.status)).toEqual(['complete']);

    await jest.advanceTimersByTimeAsync(4 * 60 * MIN);
    expect(t.room('game_time_warning')).toHaveLength(0);
    expect(t.room('game_abandoned')).toHaveLength(0);
    expect(t.lifecycle.playerTimedOut).not.toHaveBeenCalled();
    expect(mocked.recordGameIncomplete).not.toHaveBeenCalled();
  });

  it('forgetting the game (its room closed) clears the timers too', async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    t.service.forget('r1');
    await jest.advanceTimersByTimeAsync(4 * 60 * MIN);
    expect(t.room('game_time_warning')).toHaveLength(0);
    expect(t.room('game_abandoned')).toHaveLength(0);
  });
});

describe('playerView (bug report snapshots)', () => {
  it("is the player's own view: their hand only, other hands hidden", async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    const view = t.service.playerView('r1', 'a')!;
    expect(view.viewerUserId).toBe('a');
    const a = view.players.find((p) => p.userId === 'a')!;
    expect(a.hand).toEqual([S('diamonds', 2).toJSON()]);
    for (const p of view.players.filter((p) => p.userId !== 'a')) {
      expect(p.hand).toBeNull();
      expect(p.handCount).toBe(1);
    }
  });

  it('is null for a room with no live game and for someone without a seat', async () => {
    const t = setup(['a', 'b', 'c', 'd']);
    expect(t.service.playerView('r1', 'a')).toBeNull();
    await t.service.launch(t.game, t.game.startRound());
    expect(t.service.playerView('r1', 'spectator')).toBeNull();
    await t.service.userLeft('r1', 'd', 'voluntary', { user_id: 'd', role: 'player', reason: 'voluntary' });
    expect(t.service.playerView('r1', 'd')).toBeNull();
    expect(t.service.playerView('other-room', 'a')).toBeNull();
  });
});

describe('playing the last card automatically', () => {
  // Round 1 deals one card each. Bidding starts at b (left of dealer a), so b leads.
  const bidAll = async (t: ReturnType<typeof setup>) => {
    for (const id of ['b', 'c', 'a']) await t.service.placeBid('r1', t.ctx(id), 0);
  };

  it(`plays a lone card for the player after ${AUTO_PLAY_MS} ms, flagged auto_played, with the current winner`, async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    await bidAll(t);
    await jest.advanceTimersByTimeAsync(AUTO_PLAY_MS - 1);
    expect(t.room('card_played')).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(1);
    expect(t.room('card_played').map((e) => e.payload)).toEqual([
      { player_id: 'b', card: S('hearts', 5).toData(), trick_number: 1, current_winner_id: 'b', auto_played: true },
    ]);

    // Each following player with one card is played for in turn, and the round and game end.
    await jest.advanceTimersByTimeAsync(2 * AUTO_PLAY_MS);
    expect(t.room('card_played').map((e) => [e.payload.player_id, e.payload.auto_played])).toEqual([
      ['b', true],
      ['c', true],
      ['a', true],
    ]);
    expect(t.room('trick_complete')).toHaveLength(1);
    expect(t.room('game_over')).toHaveLength(1);
  });

  it('lets the player play it first; the timer then does nothing', async () => {
    const t = setup();
    await t.service.launch(t.game, t.game.startRound());
    await bidAll(t);
    await jest.advanceTimersByTimeAsync(AUTO_PLAY_MS / 2);
    await t.service.playCard('r1', t.ctx('b'), S('hearts', 5).toData());

    await jest.advanceTimersByTimeAsync(AUTO_PLAY_MS / 2);
    expect(t.room('card_played').map((e) => [e.payload.player_id, e.payload.auto_played])).toEqual([['b', false]]);
    expect(t.sent.filter((e) => e.event === 'invalid_play_error')).toHaveLength(0);
    // c's timer started when b played.
    await jest.advanceTimersByTimeAsync(AUTO_PLAY_MS / 2);
    expect(t.room('card_played').map((e) => e.payload.player_id)).toEqual(['b', 'c']);
  });

  it('does not play for a player with more than one card', async () => {
    const t = setup(undefined, 2);
    await t.service.launch(t.game, t.game.startRound());
    await bidAll(t);
    await jest.advanceTimersByTimeAsync(10 * AUTO_PLAY_MS); // round 1 plays itself out
    expect(t.room('round_complete')).toHaveLength(1);
    // Round 2: two cards each, so nothing is played until someone plays.
    const before = t.room('card_played').length;
    for (const id of ['c', 'a', 'b']) await t.service.placeBid('r1', t.ctx(id), 0);
    await jest.advanceTimersByTimeAsync(10 * AUTO_PLAY_MS);
    expect(t.room('card_played')).toHaveLength(before);
  });
});

describe('the 2-minute bid timer', () => {
  it(`bids 0 for a player whose ${BID_TIME_MS / MIN}-minute turn runs out, flagged auto_bid; the next turn gets its own deadline`, async () => {
    const t = setup(undefined, 1, { autoPlayMs: 24 * 60 * MIN });
    await t.service.launch(t.game, t.game.startRound());
    const [revealed] = t.room('trump_revealed');
    expect(revealed.payload.bid_turn).toEqual({ player_id: 'b', deadline: '2026-11-26T12:02:00.000Z' });
    const [request] = t.sent.filter((e) => e.to === 'b' && e.event === 'bid_request');
    expect(request.payload.deadline).toBe('2026-11-26T12:02:00.000Z');

    await jest.advanceTimersByTimeAsync(BID_TIME_MS - 1);
    expect(t.room('bid_placed')).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    const [placed] = t.room('bid_placed');
    expect(placed.payload).toEqual({ player_id: 'b', bid: 0, auto_bid: true, bid_turn: { player_id: 'c', deadline: '2026-11-26T12:04:00.000Z' } });
  });

  it('a bid of their own first wins; the timer then does nothing', async () => {
    const t = setup(undefined, 1, { autoPlayMs: 24 * 60 * MIN });
    await t.service.launch(t.game, t.game.startRound());
    await jest.advanceTimersByTimeAsync(BID_TIME_MS / 2);
    await t.service.placeBid('r1', t.ctx('b'), 1);
    const [placed] = t.room('bid_placed');
    expect(placed.payload).toMatchObject({ player_id: 'b', bid: 1, auto_bid: false, bid_turn: { player_id: 'c' } });
    // b's old deadline passes: nothing. c's own turn runs the full two minutes from b's bid.
    await jest.advanceTimersByTimeAsync(BID_TIME_MS / 2);
    expect(t.room('bid_placed')).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(BID_TIME_MS / 2);
    expect(t.room('bid_placed').map((e) => [e.payload.player_id, e.payload.auto_bid])).toEqual([['b', false], ['c', true]]);
  });

  it('keeps running while the bidder is away, independent of the seat hold', async () => {
    const t = setup(undefined, 1, { autoPlayMs: 24 * 60 * MIN });
    await t.service.launch(t.game, t.game.startRound());
    // Away halfway through the turn: the bid lands while their seat is still held.
    await jest.advanceTimersByTimeAsync(BID_TIME_MS / 2);
    t.inRoom.delete('b');
    await t.service.playerDisconnected('r1', 'b');
    await jest.advanceTimersByTimeAsync(BID_TIME_MS / 2);
    expect(t.room('bid_placed')[0].payload).toMatchObject({ player_id: 'b', bid: 0, auto_bid: true });
    expect(t.service.isHoldingSeat('r1', 'b')).toBe(true);
  });

  it('bids 1 for the dealer when 0 is forbidden under uneven bidding', async () => {
    const t = setup(undefined, 2, { autoPlayMs: 24 * 60 * MIN });
    const uneven = new Game({
      gameId: 'g1',
      roomId: 'r1',
      players: ['a', 'b', 'c'].map((id) => new Player({ id, username: id, displayName: id.toUpperCase(), avatarConfig: DEFAULT_AVATAR, sessionId: null })),
      config: { roundCount: 2, bidRule: 'uneven' },
      deckFactory,
    });
    await t.service.launch(uneven, uneven.startRound());
    await jest.advanceTimersByTimeAsync(10 * BID_TIME_MS); // round 1 bids itself (0, 0, 0)
    for (const id of ['b', 'c', 'a']) if (uneven.phase === 'trick') await t.service.playCard('r1', t.ctx(id), uneven.getPlayer(id).hand[0].toData());
    await jest.advanceTimersByTimeAsync(0);
    expect(uneven.currentRoundNumber).toBe(2);
    // Round 2 (dealer b): c and a bid 1 and 1, so the dealer may not bid 0 (total 2 = tricks).
    const before = t.room('bid_placed').length;
    await t.service.placeBid('r1', t.ctx('c'), 1);
    await t.service.placeBid('r1', t.ctx('a'), 1);
    await jest.advanceTimersByTimeAsync(BID_TIME_MS);
    const dealer = t.room('bid_placed').slice(before).at(-1)!;
    expect(dealer.payload).toMatchObject({ player_id: 'b', bid: 1, auto_bid: true, bid_turn: null });
  });

  it("drops, without an error, the player's own bid arriving just after one was placed for them", async () => {
    const t = setup(undefined, 1, { autoPlayMs: 24 * 60 * MIN });
    await t.service.launch(t.game, t.game.startRound());
    await jest.advanceTimersByTimeAsync(BID_TIME_MS);
    expect(t.room('bid_placed')[0].payload).toMatchObject({ player_id: 'b', auto_bid: true });
    await t.service.placeBid('r1', t.ctx('b'), 1);
    expect(t.sent.filter((e) => e.to === 'b' && e.event === 'invalid_bid_error')).toHaveLength(0);
    // Long after, a stray bid is an ordinary error again.
    await jest.advanceTimersByTimeAsync(30 * SEC);
    await t.service.placeBid('r1', t.ctx('b'), 1);
    expect(t.sent.filter((e) => e.to === 'b' && e.event === 'invalid_bid_error')).toHaveLength(1);
  });

  it('re-opens the turn if the engine refuses the automatic bid, sending no error to the idle player', async () => {
    const t = setup(undefined, 1, { autoPlayMs: 24 * 60 * MIN });
    await t.service.launch(t.game, t.game.startRound());
    jest.spyOn(t.game, 'placeBid').mockImplementationOnce(() => {
      throw new EngineError('INVALID_BID', 'refused for the test');
    });
    await jest.advanceTimersByTimeAsync(BID_TIME_MS);
    expect(t.room('bid_placed')).toHaveLength(0);
    expect(t.sent.filter((e) => e.event === 'invalid_bid_error')).toHaveLength(0);
    const requests = t.sent.filter((e) => e.to === 'b' && e.event === 'bid_request');
    expect(requests).toHaveLength(2);
    expect(requests[1].payload.deadline).toBe('2026-11-26T12:04:00.000Z');
    // Everyone's countdown moves to the new deadline.
    const restarted = t.sent.filter((e) => e.event === 'bid_timer_restarted');
    expect(restarted.map((e) => e.to).sort()).toEqual(['a', 'b', 'c']);
    expect(restarted[0].payload).toEqual({ bid_turn: { player_id: 'b', deadline: '2026-11-26T12:04:00.000Z' }, bid_deadline: null });
    await jest.advanceTimersByTimeAsync(BID_TIME_MS);
    expect(t.room('bid_placed')[0].payload).toMatchObject({ player_id: 'b', bid: 0, auto_bid: true });
  });

  it(`gives the first bidder of a round after a scored round ${ROUND_END_HOLD_MS / SEC} s more, for the round summary`, async () => {
    const t = setup(undefined, 2, { autoPlayMs: AUTO_PLAY_MS });
    await t.service.launch(t.game, t.game.startRound());
    for (const id of ['b', 'c', 'a']) await t.service.placeBid('r1', t.ctx(id), 0);
    await jest.advanceTimersByTimeAsync(3 * AUTO_PLAY_MS); // round 1's three cards play themselves
    expect(t.room('round_complete')).toHaveLength(1);
    const [, round2] = t.room('trump_revealed');
    expect(Date.parse(round2.payload.bid_turn.deadline) - Date.now()).toBe(BID_TIME_MS + ROUND_END_HOLD_MS);
  });

  it('clears the turn when the round is re-dealt after a drop: the new first bidder gets a fresh deadline', async () => {
    const t = setup(['a', 'b', 'c', 'd'], 1, { autoPlayMs: 24 * 60 * MIN });
    await t.service.launch(t.game, t.game.startRound());
    await jest.advanceTimersByTimeAsync(BID_TIME_MS / 2);
    await t.service.userLeft('r1', 'd', 'voluntary', { user_id: 'd', role: 'player', reason: 'voluntary' });
    const [, redealt] = t.room('trump_revealed');
    expect(redealt.payload.bid_turn.deadline).toBe('2026-11-26T12:03:00.000Z');
    await jest.advanceTimersByTimeAsync(BID_TIME_MS / 2);
    expect(t.room('bid_placed')).toHaveLength(0);
  });
});

describe('blind bidding', () => {
  const NEVER = 24 * 60 * MIN;
  const blind = (ids?: string[], roundCount = 1, options: GameServiceOptions = {}) =>
    setup(ids, roundCount, { autoPlayMs: NEVER, ...options }, 'blind');
  const to = (t: ReturnType<typeof setup>, userId: string, event: string) => t.sent.filter((e) => e.to === userId && e.event === event);

  it('asks everyone to bid at once, with one shared deadline and no bids so far', async () => {
    const t = blind();
    await t.service.launch(t.game, t.game.startRound());
    const [revealed] = t.room('trump_revealed');
    expect(revealed.payload).toMatchObject({ bid_turn: null, bid_deadline: '2026-11-26T12:02:00.000Z' });
    for (const id of ['a', 'b', 'c']) {
      const [request] = to(t, id, 'bid_request');
      expect(request.payload).toMatchObject({ player_id: id, bids_so_far: [], allowed_bids: [0, 1], deadline: '2026-11-26T12:02:00.000Z' });
    }
  });

  it('tells the room only who has bid; the bidder alone gets the number back', async () => {
    const t = blind();
    await t.service.launch(t.game, t.game.startRound());
    await t.service.placeBid('r1', t.ctx('c'), 1); // not the first seat: any order
    const [placed] = t.room('blind_bid_placed');
    expect(placed.payload).toEqual({ player_id: 'c', auto_bid: false });
    expect(t.room('bid_placed')).toHaveLength(0);
    expect(to(t, 'c', 'blind_bid_confirmed').map((e) => e.payload)).toEqual([{ player_id: 'c', bid: 1, auto_bid: false }]);
    expect(to(t, 'b', 'blind_bid_confirmed')).toHaveLength(0);

    // The log keeps the bid for the record, but what is replayed to clients (sentPayload) does not.
    const row = mocked.insertGameEvents.mock.calls.flatMap(([rows]) => rows).find((r) => r.event === 'blind_bid_placed')!;
    expect(row).toMatchObject({ eventType: 'bid_placed', sentPayload: { player_id: 'c', auto_bid: false } });
    expect(row.payload).toMatchObject({ playerId: 'c', bid: 1, bidRule: 'blind', priorBids: [], bidPosition: 1 });
    expect(JSON.stringify(row.sentPayload)).not.toContain('"bid"');
  });

  it('keeps bids out of every other view until all are in (players and spectators)', async () => {
    const t = blind();
    await t.service.launch(t.game, t.game.startRound());
    await t.service.placeBid('r1', t.ctx('c'), 1);
    const seen: Record<string, unknown> = {};
    for (const viewer of ['b', 'c', 'spectator']) {
      await t.service.withView('r1', viewer, (view, _seq, prompt) => {
        seen[viewer] = {
          bids: view.players.map((p) => [p.userId, p.bid, p.hasBid]),
          bidTurn: view.bidTurn,
          bidDeadline: view.bidDeadline,
          prompt: prompt?.event ?? null,
        };
      });
    }
    expect(seen.b).toEqual({
      bids: [['a', null, false], ['b', null, false], ['c', null, true]],
      bidTurn: null,
      bidDeadline: '2026-11-26T12:02:00.000Z',
      prompt: 'bid_request',
    });
    // c sees their own bid and is not asked again.
    expect(seen.c).toMatchObject({ bids: [['a', null, false], ['b', null, false], ['c', 1, true]], prompt: null });
    expect(seen.spectator).toMatchObject({ bids: [['a', null, false], ['b', null, false], ['c', null, true]], prompt: null });
  });

  it('locks a bid: a second one is refused', async () => {
    const t = blind();
    await t.service.launch(t.game, t.game.startRound());
    await t.service.placeBid('r1', t.ctx('c'), 1);
    await t.service.placeBid('r1', t.ctx('c'), 0);
    expect(to(t, 'c', 'invalid_bid_error').map((e) => e.payload.code)).toEqual(['ALREADY_BID']);
    expect(t.game.currentRound!.getBid('c')).toBe(1);
  });

  it('reveals every bid at once as soon as the last one is in, and the clock stops', async () => {
    const t = blind();
    await t.service.launch(t.game, t.game.startRound());
    await t.service.placeBid('r1', t.ctx('a'), 1);
    await t.service.placeBid('r1', t.ctx('c'), 0);
    expect(t.room('all_bids_placed')).toHaveLength(0);
    await t.service.placeBid('r1', t.ctx('b'), 0);
    const [all] = t.room('all_bids_placed');
    // Bidding order (left of the dealer first), so the first entry leads the first trick.
    expect(all.payload.bids).toEqual([
      { player_id: 'b', bid: 0 },
      { player_id: 'c', bid: 0 },
      { player_id: 'a', bid: 1 },
    ]);
    expect(to(t, 'b', 'play_request')).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(BID_TIME_MS);
    expect(t.room('blind_bid_placed').filter((e) => e.payload.auto_bid)).toHaveLength(0);
  });

  it('at the deadline bids 0 for everyone who has not bid, then reveals; the total may equal the tricks', async () => {
    const t = blind();
    await t.service.launch(t.game, t.game.startRound());
    await t.service.placeBid('r1', t.ctx('c'), 1);
    await jest.advanceTimersByTimeAsync(BID_TIME_MS - 1);
    expect(t.room('all_bids_placed')).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.room('blind_bid_placed').map((e) => e.payload)).toEqual([
      { player_id: 'c', auto_bid: false },
      { player_id: 'b', auto_bid: true },
      { player_id: 'a', auto_bid: true },
    ]);
    expect(to(t, 'b', 'blind_bid_confirmed').map((e) => e.payload)).toEqual([{ player_id: 'b', bid: 0, auto_bid: true }]);
    const [all] = t.room('all_bids_placed');
    expect(all.payload.bids.map((b: { bid: number }) => b.bid)).toEqual([0, 1, 0]); // total 1 = 1 trick
  });

  it("drops, without an error, a player's own bid arriving just after the deadline", async () => {
    const t = blind();
    await t.service.launch(t.game, t.game.startRound());
    await jest.advanceTimersByTimeAsync(BID_TIME_MS);
    expect(t.room('all_bids_placed')).toHaveLength(1);
    await t.service.placeBid('r1', t.ctx('a'), 1);
    expect(to(t, 'a', 'invalid_bid_error')).toHaveLength(0);
  });

  it('if an automatic bid fails, restarts the 2 minutes and tells every player and spectator the new deadline', async () => {
    const t = blind();
    await t.service.launch(t.game, t.game.startRound(), undefined, [{ userId: 's', displayName: 'S', avatarConfig: DEFAULT_AVATAR }]);
    await t.service.placeBid('r1', t.ctx('c'), 1);
    jest.spyOn(t.game, 'placeBid').mockImplementationOnce(() => {
      throw new EngineError('INVALID_BID', 'refused for the test');
    });
    await jest.advanceTimersByTimeAsync(BID_TIME_MS);
    expect(t.room('all_bids_placed')).toHaveLength(0);
    const restarted = t.sent.filter((e) => e.event === 'bid_timer_restarted');
    expect(restarted.map((e) => e.to).sort()).toEqual(['a', 'b', 'c', 's']);
    expect(restarted[0].payload).toEqual({ bid_turn: null, bid_deadline: '2026-11-26T12:04:00.000Z' });
    // Asked again: the two who have not bid, not c.
    expect(t.sent.filter((e) => e.event === 'bid_request').slice(3).map((e) => [e.to, e.payload.deadline])).toEqual([
      ['b', '2026-11-26T12:04:00.000Z'],
      ['a', '2026-11-26T12:04:00.000Z'],
    ]);
    await jest.advanceTimersByTimeAsync(BID_TIME_MS);
    expect(t.room('all_bids_placed')).toHaveLength(1);
  });

  it("forgets the late-bid grace when the next round is dealt: a repeated bid there is reported", async () => {
    const t = blind(undefined, 2, { autoPlayMs: AUTO_PLAY_MS });
    await t.service.launch(t.game, t.game.startRound());
    await jest.advanceTimersByTimeAsync(BID_TIME_MS); // everyone bid 0 for
    await jest.advanceTimersByTimeAsync(3 * AUTO_PLAY_MS); // round 1 plays itself; round 2 is dealt
    expect(t.game.currentRoundNumber).toBe(2);
    await t.service.placeBid('r1', t.ctx('a'), 1);
    await t.service.placeBid('r1', t.ctx('a'), 2);
    expect(to(t, 'a', 'invalid_bid_error').map((e) => e.payload.code)).toEqual(['ALREADY_BID']);
  });

  it(`gives everyone ${ROUND_END_HOLD_MS / SEC} s more in a round after a scored round`, async () => {
    const t = blind(undefined, 2, { autoPlayMs: AUTO_PLAY_MS });
    await t.service.launch(t.game, t.game.startRound());
    for (const id of ['a', 'b', 'c']) await t.service.placeBid('r1', t.ctx(id), 0);
    await jest.advanceTimersByTimeAsync(3 * AUTO_PLAY_MS);
    const [, round2] = t.room('trump_revealed');
    expect(Date.parse(round2.payload.bid_deadline) - Date.now()).toBe(BID_TIME_MS + ROUND_END_HOLD_MS);
    for (const id of ['a', 'b', 'c']) expect(to(t, id, 'bid_request').at(-1)!.payload.deadline).toBe(round2.payload.bid_deadline);
  });

  it('a re-deal after a drop throws out the bids already placed and starts a fresh 2 minutes for everyone', async () => {
    const t = blind(['a', 'b', 'c', 'd']);
    await t.service.launch(t.game, t.game.startRound());
    await t.service.placeBid('r1', t.ctx('b'), 1);
    await jest.advanceTimersByTimeAsync(BID_TIME_MS / 2);
    await t.service.userLeft('r1', 'd', 'voluntary', { user_id: 'd', role: 'player', reason: 'voluntary' });
    const [, redealt] = t.room('trump_revealed');
    expect(redealt.payload.bid_deadline).toBe('2026-11-26T12:03:00.000Z');
    expect(t.game.currentRound!.pendingBidders.sort()).toEqual(['a', 'b', 'c']);
    expect(to(t, 'b', 'bid_request')).toHaveLength(2);
    // The first deadline passes: nothing.
    await jest.advanceTimersByTimeAsync(BID_TIME_MS / 2);
    expect(t.room('blind_bid_placed')).toHaveLength(1);
  });

  it('a Wizard flip waits for the dealer; the 2 minutes start once trump is declared', async () => {
    const wizardFlip: DeckFactory = () => stacked([S('hearts', 5), S('spades', 9), S('diamonds', 2), Card.wizard()]);
    const t = setup(undefined, 1, { autoPlayMs: NEVER, deckFactory: wizardFlip }, 'blind');
    const g = new Game({
      gameId: 'g1',
      roomId: 'r1',
      players: ['a', 'b', 'c'].map((id) => new Player({ id, username: id, displayName: id.toUpperCase(), avatarConfig: DEFAULT_AVATAR, sessionId: null })),
      config: { roundCount: 1, bidRule: 'blind' },
      deckFactory: wizardFlip,
    });
    await t.service.launch(g, g.startRound());
    expect(t.sent.filter((e) => e.event === 'bid_request')).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(5 * MIN);
    await t.service.selectTrump('r1', t.ctx('a'), 'spades');
    const [revealed] = t.room('trump_revealed');
    expect(revealed.payload).toMatchObject({ trump_source: 'declaration', bid_turn: null, bid_deadline: '2026-11-26T12:07:00.000Z' });
    expect(t.sent.filter((e) => e.event === 'bid_request').map((e) => e.to).sort()).toEqual(['a', 'b', 'c']);
  });
});
