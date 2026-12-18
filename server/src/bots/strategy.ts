/**
 * Computer players' decisions: a rule-based strategy.
 *
 * Pure functions of a player's own view, like the engine: no I/O, no randomness. A strategy sees
 * only what a human in that seat sees (`game.toPlayerView(botId)`: other hands are null), and
 * "does this card win?" is always answered by the engine's own ruleset, so a bot and the referee
 * never disagree about the rules. The tutorial demo runs this in the browser; bots in real rooms,
 * if they are built, can call it from the game service.
 */
import { Card, SUITS, type CardData, type Suit } from '../engine/Card';
import type { GameStateView, PlayerStateView } from '../engine/GameState';
import { getRuleset } from '../engine/rulesets';
import type { PlayedCard } from '../engine/Trick';

export interface BotStrategy {
  /** Trump to declare after a Wizard is flipped (the bot is the dealer). */
  chooseTrump(view: GameStateView): Suit;
  /** A bid from `allowed` (Round.allowedBids, which already applies the uneven rule). */
  chooseBid(view: GameStateView, allowed: readonly number[]): number;
  /** A card from `legal` (Game.legalCards, which already applies the follow-suit rule). */
  chooseCard(view: GameStateView, legal: readonly CardData[]): CardData;
}

/** Starting estimates of the chance each card wins a trick. */
export const BID_WEIGHTS = {
  wizard: 0.95,
  trump: { 14: 0.85, 13: 0.7, 12: 0.45, 11: 0.35 } as Record<number, number>,
  lowTrump: 0.15,
  /** Added for each trump beyond the third: length wins late tricks. */
  longTrump: 0.25,
  offAce: 0.6,
  offKing: 0.25,
  /** With no trump nothing beats a high card of the suit led except a Wizard. */
  noTrumpAce: 0.8,
  noTrumpKing: 0.4,
  /** How much to shade the estimate when earlier bids already claim more tricks than exist. */
  crowded: 0.4,
} as const;

function me(view: GameStateView): PlayerStateView {
  const p = view.players.find((x) => x.userId === view.viewerUserId);
  if (!p || !p.hand) throw new Error('A strategy needs the view of a seated player');
  return p;
}

/** Ordering for "cheapest" and "highest": Jesters lowest, then off-suit, led suit, trump, Wizards. */
function value(card: CardData, trump: Suit | null, led: Suit | null): number {
  if (card.type === 'wizard') return 100;
  if (card.type === 'jester') return 0;
  const rank = card.rank ?? 0;
  if (trump && card.suit === trump) return 60 + rank;
  if (led && card.suit === led) return 30 + rank;
  return rank;
}

function cheapest(cards: readonly CardData[], trump: Suit | null, led: Suit | null): CardData {
  return [...cards].sort((a, b) => value(a, trump, led) - value(b, trump, led))[0];
}

function highest(cards: readonly CardData[], trump: Suit | null, led: Suit | null): CardData {
  return [...cards].sort((a, b) => value(b, trump, led) - value(a, trump, led))[0];
}

/** Expected tricks from a hand: the sum of each card's chance of winning a trick. */
export function expectedTricks(hand: readonly CardData[], trump: Suit | null, playerCount: number): number {
  const w = BID_WEIGHTS;
  // An off-suit high card is less safe with more players (more chances someone trumps it).
  const crowd = Math.min(1, 4 / (playerCount + 1));
  let total = 0;
  const trumps = hand.filter((c) => c.type === 'suited' && c.suit === trump).sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0));
  trumps.forEach((c, i) => {
    total += w.trump[c.rank ?? 0] ?? w.lowTrump;
    if (i >= 3) total += w.longTrump;
  });
  for (const c of hand) {
    if (c.type === 'wizard') total += w.wizard;
    else if (c.type === 'suited' && c.suit !== trump) {
      if (c.rank === 14) total += (trump ? w.offAce : w.noTrumpAce) * crowd;
      else if (c.rank === 13) total += (trump ? w.offKing : w.noTrumpKing) * crowd;
    }
  }
  return total;
}

/** The allowed bid nearest `target`, preferring the lower on a tie or when `target` is forbidden. */
function nearestAllowed(target: number, allowed: readonly number[]): number {
  return [...allowed].sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b)[0];
}

/** The trick in progress (the last one, until it has a winner). */
function currentTrick(view: GameStateView) {
  const t = view.tricksSoFar[view.tricksSoFar.length - 1];
  return t && !t.winnerUserId ? t : null;
}

export const ruleBasedStrategy: BotStrategy = {
  chooseTrump(view) {
    const hand = me(view).hand!;
    const score = (s: Suit) =>
      hand.filter((c) => c.suit === s).reduce((sum, c) => sum + 100 + (c.rank ?? 0), 0);
    return [...SUITS].sort((a, b) => score(b) - score(a))[0];
  },

  chooseBid(view, allowed) {
    const hand = me(view).hand!;
    const trump = view.trumpSuit;
    const n = view.players.length;
    let target: number;
    if (hand.length === 1) {
      // Round 1: bid 1 with a Wizard, a high trump or (no trump) an Ace.
      const c = hand[0];
      const strong = c.type === 'wizard' || (c.type === 'suited' && ((c.suit === trump && (c.rank ?? 0) >= 13) || (!trump && c.rank === 14)));
      target = strong ? 1 : 0;
    } else {
      let est = expectedTricks(hand, trump, n);
      const prior = view.players.reduce((sum, p) => sum + (p.bid ?? 0), 0);
      const othersLeft = view.players.filter((p) => p.bid === null && p.userId !== view.viewerUserId).length;
      // Earlier bids already claim more than their share: tricks will be contested, so shade down.
      const fairShare = (view.currentRound * (n - othersLeft - 1)) / n;
      if (prior > fairShare + 1) est -= BID_WEIGHTS.crowded;
      target = Math.max(0, Math.min(hand.length, Math.round(est)));
    }
    return nearestAllowed(target, allowed);
  },

  chooseCard(view, legal) {
    const self = me(view);
    const trump = view.trumpSuit;
    const trick = currentTrick(view);
    const ruleset = getRuleset(view.config.deckType);
    const plays: PlayedCard[] = (trick?.cards ?? []).map((p) => ({ playerId: p.userId, card: Card.fromData(p.card) }));
    const led = ruleset.suitToFollow(plays);
    const need = (self.bid ?? 0) - self.tricksWon;
    const tricksLeft = view.currentRound - view.tricksSoFar.filter((t) => t.winnerUserId).length;
    const last = plays.length === view.players.length - 1;
    const wins = (c: CardData) => ruleset.resolveTrick([...plays, { playerId: self.userId, card: Card.fromData(c) }], trump).winnerIndex === plays.length;

    // Leading: there is nothing to beat yet.
    if (plays.length === 0) {
      if (need > 0) {
        // Every remaining trick is needed: lead the strongest card. Otherwise a high card that is
        // likely to hold (a Wizard, a high trump, an off-suit Ace), else something low.
        if (need >= tricksLeft) return highest(legal, trump, null);
        const strong = legal.filter((c) => c.type === 'wizard' || (c.type === 'suited' && (c.rank ?? 0) >= 13));
        return strong.length ? highest(strong, trump, null) : cheapest(legal, trump, null);
      }
      // Dodging: lead low, keeping Wizards back.
      const safe = legal.filter((c) => c.type !== 'wizard');
      return cheapest(safe.length ? safe : legal, trump, null);
    }

    const winners = legal.filter(wins);
    if (need > 0) {
      if (winners.length === 0) return cheapest(legal, trump, led); // can't win: throw the least useful
      if (last) return cheapest(winners, trump, led); // nobody can beat it: win as cheaply as possible
      // Someone still plays after this: win with a card that is hard to beat, or save strength.
      const firm = winners.filter((c) => c.type === 'wizard' || (c.type === 'suited' && (c.rank ?? 0) >= 12));
      if (firm.length) return cheapest(firm, trump, led);
      return need >= tricksLeft ? highest(winners, trump, led) : cheapest(legal, trump, led);
    }
    // Trying to lose: shed the highest card that still loses; if every card wins, the cheapest.
    const losers = legal.filter((c) => !wins(c));
    return losers.length ? highest(losers, trump, led) : cheapest(legal, trump, led);
  },
};
