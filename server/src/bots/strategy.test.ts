import { Card, type CardData } from '../engine/Card';
import { Deck } from '../engine/Deck';
import { Game } from '../engine/Game';
import type { GameStateView } from '../engine/GameState';
import { Player } from '../engine/Player';
import type { UserProps } from '../engine/User';
import { DEFAULT_AVATAR } from '../shared/avatar';
import { expectedTricks, ruleBasedStrategy as bot } from './strategy';

const S = Card.suited;
const W = Card.wizard;
const J = Card.jester;

const props = (id: string): UserProps => ({ id, username: id, displayName: id, avatarConfig: DEFAULT_AVATAR, sessionId: null });

/** Deterministic PRNG (mulberry32) for reproducible deals. Tests only. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard deck with `top` placed first (in order) and the rest after. */
function stacked(top: Card[]): Deck {
  const rest = new Deck().peekAll();
  for (const c of top) rest.splice(rest.findIndex((r) => r.equals(c)), 1);
  return Deck.fromCards([...top, ...rest]);
}

const has = (cards: readonly CardData[], c: CardData) => cards.some((x) => Card.fromData(x).equals(c));

/** Plays one decision for whoever is to act, checking the view hides every other hand. */
function step(game: Game): void {
  const id = game.currentTurnId!;
  const view = game.toPlayerView(id);
  for (const p of view.players) if (p.userId !== id) expect(p.hand).toBeNull();
  if (game.phase === 'trump_declaration') game.declareTrump(id, bot.chooseTrump(view));
  else if (game.phase === 'bidding') {
    const allowed = game.currentRound!.allowedBids(id);
    const bid = bot.chooseBid(view, allowed);
    expect(allowed).toContain(bid);
    game.placeBid(id, bid);
  } else {
    const legal = game.legalCards(id).map((c) => c.toData());
    const card = bot.chooseCard(view, legal);
    expect(has(legal, card)).toBe(true);
    game.playCard(id, card);
  }
}

describe('ruleBasedStrategy', () => {
  it('plays only legal moves and finishes every game (soak)', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const random = seeded(seed);
      const count = 3 + (seed % 6); // 3–8 players
      const ids = Array.from({ length: count }, (_, i) => `p${i}`);
      const game = new Game({
        gameId: 'g',
        roomId: 'r',
        players: ids.map((id) => new Player(props(id))),
        config: { roundCount: Math.floor(60 / count), bidRule: seed % 2 ? 'uneven' : 'open' },
        random,
      });
      game.startRound();
      for (;;) {
        if (game.phase === 'round_end') {
          if (!game.hasMoreRounds) break;
          game.startRound();
          continue;
        }
        step(game);
      }
      expect(game.endGame().winnerIds.length).toBeGreaterThan(0);
    }
  });

  describe('chooseTrump', () => {
    it('declares the suit it holds most of', () => {
      // p2 deals round 3 (the deal rotates): p0, p1, then p2 get 3 cards each, then a Wizard is flipped.
      const game = new Game({
        gameId: 'g',
        roomId: 'r',
        players: ['p0', 'p1', 'p2'].map((id) => new Player(props(id))),
        config: { roundCount: 3 },
        deckFactory: (_r, n) =>
          n === 3
            ? stacked([S('hearts', 2), S('hearts', 3), S('hearts', 4), S('spades', 2), S('spades', 3), S('spades', 4), S('clubs', 9), S('clubs', 3), S('hearts', 14), W()])
            : new Deck().shuffle(),
      });
      for (let r = 1; r <= 3; r++) {
        game.startRound();
        if (r < 3) while (game.phase !== 'round_end') step(game);
      }
      expect(game.phase).toBe('trump_declaration');
      expect(game.currentTurnId).toBe('p2');
      expect(bot.chooseTrump(game.toPlayerView('p2'))).toBe('clubs');
    });
  });

  describe('chooseBid', () => {
    it('counts Wizards and high trumps', () => {
      expect(expectedTricks([W(), S('hearts', 14), S('hearts', 13), S('spades', 2)], 'hearts', 4)).toBeCloseTo(0.95 + 0.85 + 0.7, 5);
      expect(expectedTricks([J(), S('spades', 2), S('clubs', 3)], 'hearts', 4)).toBe(0);
    });

    it('takes the nearest allowed bid when its first choice is forbidden', () => {
      const view = viewWithHand([W(), S('spades', 2)], 'hearts', 2);
      expect(bot.chooseBid(view, [0, 1, 2])).toBe(1);
      // 1 forbidden (uneven, dealer): 0 and 2 are equally near; the lower is safer.
      expect(bot.chooseBid(view, [0, 2])).toBe(0);
    });

    it('bids 1 in round 1 with a Wizard and 0 with a low card', () => {
      expect(bot.chooseBid(viewWithHand([W()], 'hearts', 1), [0, 1])).toBe(1);
      expect(bot.chooseBid(viewWithHand([S('spades', 5)], 'hearts', 1), [0, 1])).toBe(0);
    });
  });

  describe('chooseCard', () => {
    it('last to play and needing a trick: wins as cheaply as possible', () => {
      const view = trickView({ bid: 1, won: 0, trump: 'hearts', played: [S('spades', 10), S('spades', 12)] });
      const legal = [S('spades', 13), S('spades', 14), W()].map((c) => c.toData());
      expect(bot.chooseCard(view, legal)).toEqual(S('spades', 13).toData());
    });

    it('trying to lose: sheds the highest card that still loses', () => {
      const view = trickView({ bid: 0, won: 0, trump: 'hearts', played: [S('spades', 10), S('spades', 12)] });
      const legal = [S('spades', 3), S('spades', 11), S('spades', 13)].map((c) => c.toData());
      expect(bot.chooseCard(view, legal)).toEqual(S('spades', 11).toData());
    });

    it('cannot win: throws a Jester first', () => {
      const view = trickView({ bid: 1, won: 0, trump: 'hearts', played: [W(), S('spades', 12)] });
      const legal = [J(), S('clubs', 9)].map((c) => c.toData());
      expect(bot.chooseCard(view, legal)).toEqual(J().toData());
    });
  });
});

/** A bidding view for p0 holding `hand` in round `round`, with no other bids yet. */
function viewWithHand(hand: Card[], trump: GameStateView['trumpSuit'], round: number): GameStateView {
  return {
    viewerUserId: 'p0',
    currentRound: round,
    trumpSuit: trump,
    config: { roundCount: 5, bidRule: 'uneven', deckType: 'standard', deckSize: 60 },
    tricksSoFar: [],
    players: ['p0', 'p1', 'p2', 'p3'].map((id) => ({
      userId: id,
      hand: id === 'p0' ? hand.map((c) => c.toData()) : null,
      bid: null,
      tricksWon: 0,
    })),
  } as unknown as GameStateView;
}

/** p0's view as the last of three to play, with `played` already in the trick. */
function trickView(o: { bid: number; won: number; trump: GameStateView['trumpSuit']; played: Card[] }): GameStateView {
  return {
    viewerUserId: 'p0',
    currentRound: 3,
    trumpSuit: o.trump,
    config: { roundCount: 5, bidRule: 'open', deckType: 'standard', deckSize: 60 },
    tricksSoFar: [
      {
        trickNumber: 1,
        leaderUserId: 'p1',
        cards: o.played.map((c, i) => ({ userId: `p${i + 1}`, card: c.toData() })),
        winnerUserId: null,
        winningCardType: null,
        currentWinnerUserId: null,
      },
    ],
    players: ['p0', 'p1', 'p2'].map((id) => ({
      userId: id,
      hand: id === 'p0' ? [] : null,
      bid: id === 'p0' ? o.bid : 1,
      tricksWon: id === 'p0' ? o.won : 0,
    })),
  } as unknown as GameStateView;
}
