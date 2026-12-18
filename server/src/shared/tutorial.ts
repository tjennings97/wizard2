/**
 * The tutorial demo's fixed deals (docs/product/ui-ux-flows.md, Tutorial demo). The client runs
 * the tutorial in the browser (client/src/demo/) and adds the coaching text; the deals live here so
 * server/src/bots/tutorial.test.ts can check each round still plays out as that text says.
 *
 * Four seats, three rounds, uneven bidding; about two minutes. Seat 0 deals round 1 and the deal
 * moves one seat clockwise each round. The person playing sits in TUTORIAL_PLAYER_SEAT (2), so
 * they deal round 3 and bid last in it, under the uneven rule. The other seats are the computer
 * players.
 */
import { Card } from '../engine/Card';
import { Deck } from '../engine/Deck';

export const TUTORIAL_SEATS = 4;
export const TUTORIAL_ROUNDS = 3;
/** The seat of the person playing (0-based): they deal round 3. */
export const TUTORIAL_PLAYER_SEAT = 2;

export interface TutorialDeal {
  /** Hands by seat, seat 0 first; seat 2 is the person playing. */
  hands: [Card[], Card[], Card[], Card[]];
  /** The card turned up for trump. */
  flip: Card;
}

const S = Card.suited;
const W = Card.wizard;
const J = Card.jester;

export const TUTORIAL_DEALS: readonly TutorialDeal[] = [
  // 1. Seat 0 deals; one card each, hearts trump. Your Wizard always wins.
  { hands: [[S('spades', 7)], [S('diamonds', 13)], [W()], [S('clubs', 3)]], flip: S('hearts', 9) },
  // 2. Seat 1 deals, so you lead. A Jester is turned up: no trump. Your Ace of spades leads and
  //    takes the trick (everyone follows spades); your Jester then leads and loses.
  {
    hands: [
      [S('spades', 12), S('clubs', 2)],
      [S('diamonds', 9), S('spades', 5)],
      [S('spades', 14), J()],
      [S('spades', 10), S('diamonds', 6)],
    ],
    flip: J(),
  },
  // 3. You deal and bid last; spades are trump. The others bid 2, so your natural 1 is forbidden.
  //    Diamonds are led (you must follow), then hearts, which you trump; your Wizard takes the last.
  {
    hands: [
      [S('hearts', 14), S('hearts', 9), S('clubs', 14)],
      [S('spades', 13), S('hearts', 5), S('clubs', 8)],
      [W(), S('spades', 8), S('diamonds', 4)],
      [S('hearts', 13), S('clubs', 7), S('diamonds', 3)],
    ],
    flip: S('spades', 6),
  },
];

/**
 * The deck for round `n` (1-based): hands in dealing order (left of the dealer first), then the
 * trump card, then the cards nobody holds. Matches Game.deal, so each seat gets its scripted hand.
 * Pass as Game's `deckFactory`.
 */
export function tutorialDeck(n: number): Deck {
  const deal = TUTORIAL_DEALS[n - 1];
  const dealer = (n - 1) % TUTORIAL_SEATS;
  const order: Card[] = [];
  for (let i = 1; i <= TUTORIAL_SEATS; i++) order.push(...deal.hands[(dealer + i) % TUTORIAL_SEATS]);
  order.push(deal.flip);
  // Take one copy of each scripted card out of the deck (there are four identical Wizards and
  // four Jesters); a card the deck has run out of is a mistake in the script.
  const rest = new Deck().peekAll();
  for (const c of order) {
    const i = rest.findIndex((r) => r.equals(c));
    if (i < 0) throw new Error(`Tutorial round ${n} uses ${c.toString()} more times than the deck has it`);
    rest.splice(i, 1);
  }
  return Deck.fromCards([...order, ...rest]);
}
