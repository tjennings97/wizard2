/**
 * The tutorial's players and coaching (docs/product/ui-ux-flows.md, Tutorial demo). The fixed
 * deals are in server/src/shared/tutorial.ts, where a test plays every round to check this text
 * still matches what happens. The computer players use the rule-based strategy
 * (server/src/bots/strategy.ts), which has no randomness, so the same plays always lead to the
 * same game.
 */
import { Card, type Suit } from '../../../server/src/engine/Card';
import type { AvatarConfig } from '../../../server/src/shared/avatar';

export const DEMO_GAME_ID = 'demo';

/** The computer players, in seat order; you sit among them in TUTORIAL_PLAYER_SEAT. */
export const DEMO_BOTS: { id: string; name: string; avatar: AvatarConfig }[] = [
  { id: 'demo-ada', name: 'Ada', avatar: { head: 'head-02', skin: 'skin-02', face: 'face-03', hair: 'hair-05', hairColor: 'hair-color-04' } },
  { id: 'demo-merlin', name: 'Merlin', avatar: { head: 'head-01', skin: 'skin-04', face: 'face-02', hair: 'hair-03', hairColor: 'hair-color-06' } },
  { id: 'demo-rowan', name: 'Rowan', avatar: { head: 'head-03', skin: 'skin-05', face: 'face-05', hair: 'hair-07', hairColor: 'hair-color-05' } },
];

export interface Tip {
  title: string;
  text: string;
}

/**
 * A tip for one of your plays, shown only when the table is as it describes: you lead (or not),
 * the suit to follow, and cards you still hold. If you played differently earlier and the table
 * isn't that, the general hints show instead.
 */
export interface PlayTip extends Tip {
  when: { lead?: boolean; follow?: Suit; holds?: Card[] };
}

/** Coaching for one round, in TUTORIAL_DEALS order. */
export interface RoundTips {
  /** Shown when the round is dealt. */
  intro: Tip;
  /** Shown when it is your turn to bid. */
  bid: Tip;
  /**
   * Shown for your plays, by play number in the round (1 = your first). Plays without one get the
   * general hints (lead, follow suit, trump in). server/src/bots/tutorial.test.ts makes the same
   * plays (COACHED_PLAYS) to check the round goes as these say.
   */
  plays?: Record<number, PlayTip>;
}

export const TIPS: RoundTips[] = [
  {
    intro: {
      title: 'Round 1: one card each',
      text: 'In round 1 everyone gets one card, in round 2 two, and so on. The card turned up in the middle is trump: hearts beat every other suit this round.',
    },
    bid: {
      title: 'Your bid',
      text: 'Bid how many tricks you will win. You hold a Wizard, and a Wizard always wins its trick. Bid 1.',
    },
    plays: {
      1: { title: 'Playing', text: 'With one card left, it is played for you. Watch who takes the trick.', when: { holds: [Card.wizard()] } },
    },
  },
  {
    intro: {
      title: 'Round 2: no trump',
      text: 'A Jester was turned up, so there is no trump this round: the highest card of the suit led wins, and a Wizard still beats everything.',
    },
    bid: {
      title: 'Your bid',
      text: 'Your Ace of spades is the highest spade. Your Jester never wins a trick. Bid 1.',
    },
    plays: {
      1: {
        title: 'You lead',
        text: 'You sit left of the dealer, so you lead the first trick. Lead the Ace of spades: everyone who has a spade must play one, and none of them beats an Ace.',
        when: { lead: true, holds: [Card.suited('spades', 14)] },
      },
      2: {
        title: 'Jesters',
        text: 'Your Jester leads the last trick and will lose it. When a Jester is led, the next card that is not a Jester sets the suit to follow.',
        when: { lead: true, holds: [Card.jester()] },
      },
    },
  },
  {
    intro: {
      title: 'Round 3: you deal',
      text: 'You are the dealer, so you bid last. Spades are trump. This game uses uneven bidding: the dealer may not make the bids add up to the number of tricks.',
    },
    bid: {
      title: 'Your bid as dealer',
      text: 'Your Wizard looks like 1 trick, but the others bid 2 between them, so 1 would make the bids add up to the 3 tricks: as dealer you cannot bid it. Bid 2: your low trump can win a trick too.',
    },
    plays: {
      1: {
        title: 'Follow suit',
        text: 'Diamonds were led and you hold the 4 of diamonds, so you must play it, or your Wizard, which may be played at any time. Play the 4 and save the Wizard.',
        when: { follow: 'diamonds', holds: [Card.suited('diamonds', 4), Card.wizard()] },
      },
      2: {
        title: 'Trump in',
        text: 'Hearts were led and you have none, so you may play any card. Your 8 of spades is a trump and beats every heart: play it, and keep the Wizard for the last trick.',
        when: { follow: 'hearts', holds: [Card.suited('spades', 8), Card.wizard()] },
      },
    },
  },
];
