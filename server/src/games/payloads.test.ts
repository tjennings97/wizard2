import { Card, Deck, Game, Player } from '../engine';
import { bidRequestPayload, bidsSoFar, gameStartedPayload, handDealtPayload, invalidBidPayload, playerReason, roundStartedPayload } from './payloads';
import { DEFAULT_AVATAR } from '../shared/avatar';

const player = (id: string) => new Player({ id, username: id, displayName: id.toUpperCase(), avatarConfig: DEFAULT_AVATAR, sessionId: null });

function game(bidRule: 'open' | 'uneven' = 'open'): Game {
  const top = [Card.suited('hearts', 5), Card.suited('spades', 9), Card.wizard(), Card.suited('clubs', 12)];
  const rest = new Deck().peekAll().filter((c) => !top.some((t) => t.equals(c)));
  return new Game({
    gameId: 'g1',
    roomId: 'r1',
    players: ['a', 'b', 'c'].map(player),
    config: { roundCount: 3, bidRule },
    deckFactory: () => Deck.fromCards([...top, ...rest]),
  });
}

describe('game payloads', () => {
  it('game_started lists players in seat order with 0-based seats', () => {
    expect(gameStartedPayload(game())).toEqual({
      game_id: 'g1',
      room_id: 'r1',
      round_count: 3,
      bid_rule: 'open',
      players: [
        { user_id: 'a', display_name: 'A', avatar_config: DEFAULT_AVATAR, seat_index: 0 },
        { user_id: 'b', display_name: 'B', avatar_config: DEFAULT_AVATAR, seat_index: 1 },
        { user_id: 'c', display_name: 'C', avatar_config: DEFAULT_AVATAR, seat_index: 2 },
      ],
      spectators: [],
    });
  });

  it('game_started lists the spectators present at the start', () => {
    const watcher = { userId: 's', displayName: 'S', avatarConfig: DEFAULT_AVATAR };
    expect(gameStartedPayload(game(), [watcher]).spectators).toEqual([{ user_id: 's', display_name: 'S', avatar_config: DEFAULT_AVATAR }]);
  });

  it('round_started carries the dealer and flipped card; hand_dealt only the addressed hand', () => {
    const g = game();
    const started = g.startRound();
    expect(roundStartedPayload(started)).toEqual({
      round_number: 1,
      dealer_id: 'a',
      trump_suit: 'clubs',
      trump_card: { suit: 'clubs', rank: 12, type: 'suited' },
    });
    expect(handDealtPayload(g, 'b')).toEqual({ hand: [{ suit: 'hearts', rank: 5, type: 'suited' }], round_number: 1 });
  });

  it('bid_request lists bids so far in bidding order and the allowed bids', () => {
    const g = game('uneven');
    g.startRound();
    g.placeBid('b', 1);
    expect(bidsSoFar(g)).toEqual([{ player_id: 'b', bid: 1 }]);
    g.placeBid('c', 0);
    // Uneven, but round 1 is exempt: the dealer may bring the total to 1.
    expect(bidRequestPayload(g, 'a')).toEqual({
      player_id: 'a',
      round_number: 1,
      bids_so_far: [
        { player_id: 'b', bid: 1 },
        { player_id: 'c', bid: 0 },
      ],
      hand_size: 1,
      allowed_bids: [0, 1],
    });
  });

  it('invalid_bid_error gives the bid range, and no allowed bids when it is not your turn', () => {
    const g = game();
    expect(invalidBidPayload(g, 'b', 'INVALID_PHASE', 'x')).toEqual({
      player_id: 'b',
      code: 'INVALID_PHASE',
      reason: 'x',
      min_bid: 0,
      max_bid: 0,
      allowed_bids: [],
    });
    g.startRound();
    expect(invalidBidPayload(g, 'c', 'NOT_YOUR_TURN', 'x')).toMatchObject({ max_bid: 1, allowed_bids: [] });
    expect(invalidBidPayload(g, 'b', 'INVALID_BID', 'x')).toMatchObject({ allowed_bids: [0, 1] });
  });
});

describe('playerReason', () => {
  it('names players by display name, never by user id', () => {
    const g = game();
    g.startRound(); // bidding: b first
    expect(playerReason(g, 'c', 'NOT_YOUR_TURN', "It is b's turn to bid")).toBe("Not yet: it's B's turn to bid.");
    for (const id of ['b', 'c', 'a']) g.placeBid(id, 0);
    expect(playerReason(g, 'c', 'NOT_YOUR_TURN', "It is b's turn to play")).toBe("Not yet: it's B's turn to play.");
    expect(playerReason(g, 'b', 'CARD_NOT_IN_HAND', 'Player b does not hold that card')).toBe("That card isn't in your hand.");
    expect(playerReason(g, 'b', 'ALREADY_BID', 'Player b has already bid')).toBe('You have already bid this round.');
    expect(playerReason(g, 'b', 'INVALID_BID', 'Bid must be an integer from 0 to 1')).toBe('Bid must be an integer from 0 to 1');
    for (const code of ['NOT_YOUR_TURN', 'ALREADY_BID', 'CARD_NOT_IN_HAND', 'INVALID_PHASE', 'UNKNOWN_PLAYER', 'SOMETHING_NEW']) {
      for (const id of ['a', 'b', 'c']) expect(playerReason(g, 'c', code, `Player ${id} x`)).not.toMatch(/\b[abc]\b'?s? (turn|has|does)/);
    }
  });
});
