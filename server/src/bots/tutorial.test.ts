/**
 * The tutorial demo's coaching (client/src/demo/script.ts) makes claims about each fixed deal:
 * who wins, which card is forced, which bid is forbidden. The computer players' strategy has no
 * randomness, so those claims hold as long as the deals, the engine and the strategy agree. This
 * plays the tutorial with "you" bidding as coached and playing like the computer players, and
 * checks every claim, so a change to any of them can't quietly break the tutorial's story.
 */
import type { CardData } from '../engine/Card';
import { Game } from '../engine/Game';
import { Player } from '../engine/Player';
import { DEFAULT_AVATAR } from '../shared/avatar';
import { TUTORIAL_DEALS, TUTORIAL_PLAYER_SEAT, TUTORIAL_ROUNDS, tutorialDeck } from '../shared/tutorial';
import { ruleBasedStrategy as bot } from './strategy';

const YOU = 'you';
/** Seat order: you sit in TUTORIAL_PLAYER_SEAT among the computer players. */
const IDS = ['ada', 'merlin', 'rowan'];
IDS.splice(TUTORIAL_PLAYER_SEAT, 0, YOU);
/** The bids the coaching suggests. */
const COACHED_BIDS = [1, 1, 2];
/** Plays the coaching asks for, by round and your play number (1-based); otherwise you play like a computer player. */
const COACHED_PLAYS: Record<string, CardData> = {
  // Round 3: follow diamonds with the 4 and save the Wizard, then trump the hearts with the 8.
  '3-1': { type: 'suited', suit: 'diamonds', rank: 4 },
  '3-2': { type: 'suited', suit: 'spades', rank: 8 },
};

interface Seen {
  dealer: string;
  trump: string | null;
  bids: Record<string, number>;
  /** Your bid choices when it was your turn. */
  yourAllowed: number[];
  /** For each of your plays: the suit to follow and your legal cards. */
  yourPlays: { toFollow: string | null; legal: CardData[] }[];
  /** Winner and winning card type of each trick. */
  tricks: { winner: string; type: string }[];
  declared: string | null;
}

function playTutorial(): Seen[] {
  const game = new Game({
    gameId: 'demo',
    roomId: 'demo',
    players: IDS.map((id) => new Player({ id, username: id, displayName: id, avatarConfig: DEFAULT_AVATAR, sessionId: null })),
    config: { roundCount: TUTORIAL_ROUNDS, bidRule: 'uneven' },
    deckFactory: (_r, n) => tutorialDeck(n),
  });
  const rounds: Seen[] = [];
  for (let r = 1; r <= TUTORIAL_ROUNDS; r++) {
    const started = game.startRound();
    const seen: Seen = { dealer: started.dealerId, trump: started.trumpSuit, bids: {}, yourAllowed: [], yourPlays: [], tricks: [], declared: null };
    while (game.phase !== 'round_end') {
      const id = game.currentTurnId!;
      const view = game.toPlayerView(id);
      if (game.phase === 'trump_declaration') {
        const suit = bot.chooseTrump(view);
        game.declareTrump(id, suit);
        seen.declared = suit;
        seen.trump = suit;
      } else if (game.phase === 'bidding') {
        const allowed = game.currentRound!.allowedBids(id);
        if (id === YOU) seen.yourAllowed = allowed;
        const bid = id === YOU ? COACHED_BIDS[r - 1] : bot.chooseBid(view, allowed);
        game.placeBid(id, bid);
        seen.bids[id] = bid;
      } else {
        const legal = game.legalCards(id).map((c) => c.toData());
        if (id === YOU) seen.yourPlays.push({ toFollow: game.currentRound!.currentTrick!.suitToFollow, legal });
        const coached = id === YOU ? COACHED_PLAYS[`${r}-${seen.yourPlays.length}`] : undefined;
        const played = game.playCard(id, coached ?? bot.chooseCard(view, legal));
        if (played.trickCompleted) seen.tricks.push({ winner: played.trickCompleted.winnerId, type: played.trickCompleted.winningCardType });
      }
    }
    rounds.push(seen);
  }
  return rounds;
}

describe('tutorial deals', () => {
  const rounds = playTutorial();

  it('deals every scripted hand without reusing a card', () => {
    for (let n = 1; n <= TUTORIAL_ROUNDS; n++) expect(() => tutorialDeck(n)).not.toThrow();
    expect(TUTORIAL_DEALS).toHaveLength(TUTORIAL_ROUNDS);
  });

  it('seats you so the deal reaches you in the last round', () => {
    expect(IDS).toEqual(['ada', 'merlin', YOU, 'rowan']);
  });

  it('round 1: hearts are trump and your Wizard wins', () => {
    const r = rounds[0];
    expect(r.dealer).toBe('ada');
    expect(r.trump).toBe('hearts');
    expect(r.tricks).toEqual([{ winner: YOU, type: 'wizard' }]);
  });

  it('round 2: no trump; you lead the Ace of spades, everyone follows, and you win it; your Jester loses', () => {
    const r = rounds[1];
    expect(r.trump).toBeNull();
    expect(r.yourPlays[0].toFollow).toBeNull(); // you lead
    expect(r.tricks[0]).toEqual({ winner: YOU, type: 'suited' });
    expect(r.tricks[1].winner).not.toBe(YOU);
    expect(r.tricks.filter((t) => t.winner === YOU)).toHaveLength(1); // your bid of 1 is made
  });

  it('round 3: you deal and bid last; the others bid 2, so 1 is forbidden and 2 is made', () => {
    const r = rounds[2];
    expect(r.dealer).toBe(YOU);
    expect(r.trump).toBe('spades');
    const others = IDS.filter((id) => id !== YOU).reduce((sum, id) => sum + r.bids[id], 0);
    expect(others).toBe(2);
    expect(r.yourAllowed).not.toContain(1);
    expect(r.yourAllowed).toContain(2);
    // Diamonds are led: you must follow with the 4 of diamonds (or the Wizard, allowed any time),
    // so your trump is not playable yet.
    expect(r.yourPlays[0].toFollow).toBe('diamonds');
    expect(r.yourPlays[0].legal).toEqual([
      { type: 'wizard', suit: null, rank: null },
      { type: 'suited', suit: 'diamonds', rank: 4 },
    ]);
    // Then hearts, which you hold none of: you trump in.
    expect(r.yourPlays[1].toFollow).toBe('hearts');
    expect(r.yourPlays[1].legal.some((c) => c.suit === 'hearts')).toBe(false);
    expect(r.tricks[1]).toEqual({ winner: YOU, type: 'trump' });
    expect(r.tricks.filter((t) => t.winner === YOU)).toHaveLength(2);
  });
});
