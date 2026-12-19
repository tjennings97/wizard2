/**
 * Runs the tutorial demo in the browser: the real engine (server/src/engine) with the tutorial's
 * fixed deals, the computer players' strategy (server/src/bots/strategy.ts), and the same event
 * payloads the server sends (server/src/games/payloads.ts). Each event becomes a reducer action
 * through PLAY_ACTIONS, exactly as a socket event does, so the game board behaves as in a real
 * game. Nothing is sent to the server and nothing is saved.
 *
 * Pacing follows a real game: a computer player acts about a second after its turn starts, a last
 * card is played after 1.5 s (AUTO_PLAY_MS), and nothing moves while the board is showing the end
 * of a round (the reducer holds the next round's events until the summary closes).
 */
import { ruleBasedStrategy } from '../../../server/src/bots/strategy';
import type { CardData, Suit } from '../../../server/src/engine/Card';
import { EngineError } from '../../../server/src/engine/errors';
import { Game, type CardPlayed, type RoundStarted } from '../../../server/src/engine/Game';
import { Player } from '../../../server/src/engine/Player';
import {
  bidRequestPayload,
  bidsSoFar,
  gameOverPayload,
  gameStartedPayload,
  handDealtPayload,
  invalidBidPayload,
  invalidPlayPayload,
  invalidTrumpPayload,
  playEntries,
  playerReason,
  playRequestPayload,
  roundCompletePayload,
  roundStartedPayload,
  trumpRevealedPayload,
} from '../../../server/src/games/payloads';
import type { AvatarConfig } from '../../../server/src/shared/avatar';
import { TUTORIAL_PLAYER_SEAT, TUTORIAL_ROUNDS, tutorialDeck } from '../../../server/src/shared/tutorial';
import { cardLabel, SUIT_NAMES } from '../components/Card';
import { gameStartedAction, HOLD_LIMIT_MS, PLAY_ACTIONS, type Action, type CoachTip, type Payloads } from '../context/GameContext';
import { serverNow } from '../socket/serverClock';
import { DEMO_BOTS, DEMO_GAME_ID, TIPS } from './script';

/** A computer player's thinking time. */
const BOT_MS = 700;
/** A last card plays itself after this long, as in a real game (AUTO_PLAY_MS on the server). */
const AUTO_PLAY_MS = 1500;
/** How often a paused step checks whether the round's end has left the screen. */
const HOLD_POLL_MS = 300;
/** The game-over screen's countdown back to the lobby. */
export const DEMO_COUNTDOWN_MS = 30_000;

const WINNING_REASON: Record<string, string> = {
  wizard: 'the first Wizard played',
  trump: 'the highest trump',
  suited: 'the highest card of the suit led',
  jester: 'the first Jester (only Jesters were played)',
};

export interface TutorialHooks {
  /** Applies a game event to the board. */
  dispatch(action: Action): void;
  /** Shows the coaching for this moment. */
  coach(tip: CoachTip | null): void;
  /** The game is over; called with when the countdown back to the lobby ends. */
  finished(closesAt: number): void;
}

export class TutorialRunner {
  private readonly game: Game;
  private seq = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;
  /** Your plays so far this round (a round's tips are keyed by play number). */
  private yourPlays = 0;
  /** What happened in the last trick, said before the next coaching. */
  private trickNote: string | null = null;
  /**
   * True from round_complete until the board's round summary closes (releaseHold). Set here, at
   * the moment the event is sent, rather than read from the rendered state, which lags behind:
   * a step scheduled right after the round ends must still wait.
   */
  private holding = false;
  private holdSince = 0;
  /** Bumped at every turn, so a timer set for an earlier turn does nothing. */
  private turn = 0;

  constructor(
    private readonly me: { id: string; displayName: string; avatarConfig: AvatarConfig },
    private readonly hooks: TutorialHooks,
  ) {
    const player = (id: string, name: string, avatar: AvatarConfig) =>
      new Player({ id, username: id, displayName: name, avatarConfig: avatar, sessionId: null });
    // You sit among the computer players in the seat that deals the last round.
    const players = DEMO_BOTS.map((b) => player(b.id, b.name, b.avatar));
    players.splice(TUTORIAL_PLAYER_SEAT, 0, player(me.id, me.displayName, me.avatarConfig));
    this.game = new Game({
      gameId: DEMO_GAME_ID,
      roomId: DEMO_GAME_ID,
      players,
      config: { roundCount: TUTORIAL_ROUNDS, bidRule: 'uneven' },
      deckFactory: (_ruleset, n) => tutorialDeck(n),
    });
  }

  start(): void {
    this.seq++;
    this.hooks.dispatch(gameStartedAction(gameStartedPayload(this.game), this.seq, this.me.id));
    this.openRound(this.game.startRound());
  }

  /** The round summary has closed: the next round may go on. */
  releaseHold(): void {
    this.holding = false;
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  // --- Your actions (from the board) -------------------------------------

  selectTrump(suit: Suit): void {
    try {
      this.game.declareTrump(this.me.id, suit);
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      this.send('invalid_trump_error', invalidTrumpPayload(this.me.id, err.code, playerReason(this.game, this.me.id, err.code, err.message)));
      return;
    }
    this.revealTrump();
  }

  placeBid(bid: number): void {
    try {
      this.bid(this.me.id, bid);
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      this.send('invalid_bid_error', invalidBidPayload(this.game, this.me.id, err.code, playerReason(this.game, this.me.id, err.code, err.message)));
    }
  }

  playCard(card: CardData): void {
    try {
      this.play(this.me.id, card);
    } catch (err) {
      if (!(err instanceof EngineError)) throw err;
      this.send('invalid_play_error', invalidPlayPayload(this.game, this.me.id, err.code, playerReason(this.game, this.me.id, err.code, err.message)));
    }
  }

  // --- The game ----------------------------------------------------------

  private send<E extends keyof typeof PLAY_ACTIONS>(event: E, payload: Payloads[E]): void {
    if (this.stopped) return;
    this.seq++;
    this.hooks.dispatch(PLAY_ACTIONS[event](payload, this.seq, this.me.id));
  }

  /** Runs `fn` after `ms`, waiting while the end of a round is on screen. */
  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (this.stopped) return;
      // As in a live game, a summary that never closes stops holding after HOLD_LIMIT_MS.
      if (this.holding && Date.now() - this.holdSince < HOLD_LIMIT_MS) this.later(HOLD_POLL_MS, fn);
      else fn();
    }, ms);
    this.timers.add(t);
  }

  private openRound(started: RoundStarted): void {
    this.yourPlays = 0;
    this.trickNote = null;
    this.send('round_started', roundStartedPayload(started));
    this.send('hand_dealt', handDealtPayload(this.game, this.me.id));
    // The new round's coaching waits until the last round's summary has been seen.
    const tips = TIPS[started.roundNumber - 1];
    this.later(0, () => this.hooks.coach(tips.intro));
    if (started.requiresDeclaration) {
      if (started.dealerId === this.me.id) {
        this.send('trump_selection_request', { player_id: this.me.id, round_number: started.roundNumber });
      } else {
        const dealer = started.dealerId;
        this.later(BOT_MS * 1.5, () => {
          this.game.declareTrump(dealer, ruleBasedStrategy.chooseTrump(this.game.toPlayerView(dealer)));
          this.revealTrump();
        });
      }
      return;
    }
    this.revealTrump();
  }

  private revealTrump(): void {
    const round = this.game.currentRound!;
    this.send('trump_revealed', {
      ...trumpRevealedPayload(round.roundNumber, round.trumpSuit, round.trumpCard?.toData() ?? null, round.trumpSource),
      bid_turn: null,
    });
    if (round.trumpSource === 'declaration') {
      const dealer = this.game.getPlayer(round.dealerId).displayName;
      this.later(0, () => this.hooks.coach({ title: 'Trump chosen', text: `${dealer} chose ${SUIT_NAMES[round.trumpSuit!].toLowerCase()} as trump.` }));
    }
    this.nextTurn();
  }

  /** Asks you, or schedules a computer player, for whatever the game is waiting on. */
  private nextTurn(): void {
    const game = this.game;
    const id = game.currentTurnId;
    if (!id) return;
    const turn = ++this.turn;
    const isMe = id === this.me.id;
    if (game.phase === 'bidding') {
      if (isMe) {
        this.send('bid_request', bidRequestPayload(game, id));
        this.later(0, () => this.hooks.coach(this.bidTip()));
      } else {
        this.later(BOT_MS, () => this.bid(id, ruleBasedStrategy.chooseBid(game.toPlayerView(id), game.currentRound!.allowedBids(id))));
      }
      return;
    }
    if (game.phase !== 'trick') return;
    const oneCardLeft = game.getPlayer(id).hand.length === 1;
    if (isMe) {
      this.send('play_request', playRequestPayload(game, id));
      this.later(0, () => this.hooks.coach(this.playTip(oneCardLeft)));
    }
    // A last card plays itself (yours too, unless you tap it first); otherwise a computer player
    // takes a moment.
    if (oneCardLeft || !isMe) {
      this.later(oneCardLeft ? AUTO_PLAY_MS : BOT_MS, () => {
        // Still this turn (you may have played your last card yourself meanwhile).
        if (this.turn !== turn) return;
        const legal = game.legalCards(id).map((c) => c.toData());
        this.play(id, oneCardLeft ? legal[0] : ruleBasedStrategy.chooseCard(game.toPlayerView(id), legal));
      });
    }
  }

  private bid(id: string, bid: number): void {
    const result = this.game.placeBid(id, bid);
    this.send('bid_placed', { player_id: id, bid: result.bid, auto_bid: false, bid_turn: null });
    if (result.biddingComplete) this.send('all_bids_placed', { bids: bidsSoFar(this.game) });
    this.nextTurn();
  }

  private play(id: string, card: CardData): void {
    const game = this.game;
    const played = game.playCard(id, card);
    // This turn is over, even if no next turn starts here (the round or game ended, or a computer
    // dealer is about to declare trump): a timer set for it must do nothing.
    this.turn++;
    const round = game.currentRound!;
    const trick = round.tricks[played.trickNumber - 1];
    if (id === this.me.id) this.yourPlays++;
    this.send('card_played', {
      player_id: id,
      card: played.card.toData(),
      trick_number: played.trickNumber,
      current_winner_id: trick.currentWinner(round.trumpSuit),
      auto_played: false,
    });
    if (played.trickCompleted) {
      const tc = played.trickCompleted;
      this.send('trick_complete', { winner_id: tc.winnerId, cards_played: playEntries(trick), trick_number: tc.trickNumber });
      const who = tc.winnerId === this.me.id ? 'You' : game.getPlayer(tc.winnerId).displayName;
      this.trickNote = `${who} won the trick with the ${cardLabel(tc.winningCard.toData())}: ${WINNING_REASON[tc.winningCardType]}.`;
      if (!played.roundCompleted) this.hooks.coach({ title: 'Trick won', text: this.trickNote });
    }
    if (played.roundCompleted) {
      this.endRound(played);
      return;
    }
    this.nextTurn();
  }

  private endRound(played: CardPlayed): void {
    const game = this.game;
    const rc = played.roundCompleted!;
    this.holding = true;
    this.holdSince = Date.now();
    this.send('round_complete', roundCompletePayload(game, rc));
    this.hooks.coach(this.scoreTip(rc.results.find((r) => r.playerId === this.me.id)!));
    if (!rc.isFinalRound) {
      // The board holds these until the round summary closes, as with the server.
      this.openRound(game.startRound());
      return;
    }
    const result = game.endGame();
    // The score tip stays up during the last round's summary; the game-over screen has no coach.
    // The countdown back to the lobby starts once that summary closes, so it shows in full.
    this.later(0, () => {
      const closesAt = serverNow() + DEMO_COUNTDOWN_MS;
      this.send('game_over', gameOverPayload(game, result, new Date(closesAt), DEMO_COUNTDOWN_MS));
      this.hooks.finished(closesAt);
    });
  }

  // --- Coaching ----------------------------------------------------------

  private bidTip(): CoachTip {
    const round = this.game.currentRound!;
    const tips = TIPS[round.roundNumber - 1];
    // First to bid: the round's introduction has had no time on screen, so say both.
    if (round.bidTotal === 0 && round.bidOrder[0] === this.me.id) {
      return { title: tips.intro.title, text: `${tips.intro.text} ${tips.bid.text}` };
    }
    return tips.bid;
  }

  private playTip(lastCard: boolean): CoachTip {
    const round = this.game.currentRound!;
    const trick = round.currentTrick!;
    const hand = this.game.getPlayer(this.me.id).hand;
    // A scripted tip describes the table the coaching expects; if you played differently and the
    // table isn't that, fall back to the general hints below.
    const scripted = TIPS[round.roundNumber - 1].plays?.[this.yourPlays + 1];
    const applies =
      !!scripted &&
      (scripted.when.lead === undefined || scripted.when.lead === (trick.cards.length === 0)) &&
      (scripted.when.follow === undefined || (trick.cards.length > 0 && scripted.when.follow === trick.suitToFollow)) &&
      (scripted.when.holds ?? []).every((c) => hand.some((h) => h.equals(c)));
    const note = this.trickNote ? `${this.trickNote} ` : '';
    this.trickNote = null;
    if (scripted && applies) return { title: scripted.title, text: note + scripted.text };
    let text: string;
    if (lastCard) {
      text = 'Your last card is played for you, or tap it to play it now.';
    } else if (trick.cards.length === 0) {
      text = 'You lead this trick: play any card. The suit you lead is the suit others must follow.';
    } else {
      const follow = trick.suitToFollow;
      if (!follow && trick.cards[0].card.isWizard) {
        text = 'A Wizard was led, so there is no suit to follow: play any card.';
      } else if (!follow) {
        // Only Jesters so far: the first card that is not a Jester decides.
        text = 'Only Jesters have been played, so there is no suit yet: play any card. A suited card sets the suit for everyone after you.';
      } else if (hand.some((c) => c.suit === follow)) {
        const suit = SUIT_NAMES[follow].toLowerCase();
        text = `${SUIT_NAMES[follow]} were led and you hold some, so you must play one of your ${suit}, or a Wizard or Jester.`;
      } else {
        const trump = round.trumpSuit;
        text = `You have no ${SUIT_NAMES[follow].toLowerCase()}, so you may play any card.${trump && trump !== follow ? ` A trump (${SUIT_NAMES[trump].toLowerCase()}) would beat them.` : ''}`;
      }
    }
    return { title: 'Your turn', text: note + text };
  }

  private scoreTip(r: { bid: number; tricksWon: number; scoreDelta: number }): CoachTip {
    const tricks = (n: number) => `${n} trick${n === 1 ? '' : 's'}`;
    if (r.bid === r.tricksWon) {
      return {
        title: `+${r.scoreDelta} points`,
        text: `You bid ${r.bid} and won ${tricks(r.tricksWon)}: exactly right, so 20 + 10 × ${r.tricksWon} = ${r.scoreDelta}.`,
      };
    }
    const off = Math.abs(r.bid - r.tricksWon);
    const delta = `−${Math.abs(r.scoreDelta)}`; // a true minus sign, as in "−10 ×"
    return {
      title: `${delta} points`,
      text: `You bid ${r.bid} but won ${tricks(r.tricksWon)}: off by ${off}, so −10 × ${off} = ${delta}. Over or under, a missed bid costs 10 per trick.`,
    };
  }
}
