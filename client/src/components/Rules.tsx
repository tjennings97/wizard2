import { useCallback, useRef, useState } from 'react';
import { BID_RULE_NAMES, type BidRule } from '../api/types';
import { Dialog } from './Dialog';

/**
 * "Rules": a small button in the room header that opens a quick reference to the rules (a
 * player-facing summary of docs/product/game-rules.md). The lobby (AccountMenu) and the game
 * (GameMenu in pages/Game.tsx) open RulesDialog from their menus instead. In a room or game, `bidRule` adds a line saying which bid rule
 * this game uses. Keep the text in step with game-rules.md.
 */
export function Rules({ bidRule, className = 'ghost' }: { bidRule?: BidRule; className?: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus();
  }, []);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`${className} rules-btn`}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
      >
        <BookIcon />
        Rules
      </button>
      {open && <RulesDialog bidRule={bidRule} onClose={close} />}
    </>
  );
}

export function RulesDialog({ bidRule, onClose }: { bidRule?: BidRule; onClose(): void }) {
  return (
    <Dialog title="Rules" onClose={onClose} className="rules">
        {bidRule && (
          <p className="notice rules-this-game">
            This game uses <strong>{BID_RULE_NAMES[bidRule].toLowerCase()} bidding</strong> (see Bidding).
          </p>
        )}

        <h3>Goal</h3>
        <p>
          Each round, bid exactly how many tricks you will win. Hit your bid to score; miss it either way and you
          lose points. Highest total after the last round wins (ties share the win).
        </p>

        <h3>The deck</h3>
        <p>
          60 cards: four suits ranked 2 to Ace (Ace high), plus 4 <strong>Wizards</strong> and 4{' '}
          <strong>Jesters</strong>.
        </p>

        <h3>Each round</h3>
        <ul>
          <li>In round N everyone gets N cards. The deal moves one seat clockwise each round.</li>
          <li>
            The next card is turned up for <strong>trump</strong>: a suited card makes its suit trump; a Jester
            means no trump; a Wizard lets the dealer choose trump. If every card is dealt (the last round, when
            the deck divides evenly), there is no trump.
          </li>
        </ul>

        <h3>Bidding</h3>
        <p>Each player bids how many tricks they will win, from 0 up to N. A bid cannot be changed.</p>
        <p>
          <strong>Uneven and open bidding: in turn, around the table.</strong>
        </p>
        <ul>
          <li>Starting left of the dealer and going clockwise, one player bids at a time. The dealer bids last.</li>
          <li>Each bid is shown to everyone as soon as it is placed.</li>
          <li>
            <strong>Uneven:</strong> from round 2, the dealer may not bid a number that makes the total of all
            bids equal the number of tricks. <strong>Open:</strong> any total is allowed.
          </li>
          <li>You have 2 minutes when it is your turn. If time runs out, you bid 0 (or 1, if 0 is not allowed).</li>
        </ul>
        <p>
          <strong>Blind bidding: everyone at once, revealed together.</strong>
        </p>
        <ul>
          <li>There are no turns: everyone bids at the same time, in any order.</li>
          <li>
            You can see who has bid, but not what. When everyone has bid, all bids are revealed at the same
            moment.
          </li>
          <li>Any total is allowed.</li>
          <li>
            Everyone shares the same 2 minutes. When time runs out, anyone who hasn't bid bids 0, and the bids are
            revealed.
          </li>
        </ul>

        <h3>Playing tricks</h3>
        <ul>
          <li>The player left of the dealer leads the first trick; whoever wins a trick leads the next.</li>
          <li>
            <strong>Follow the suit led</strong> if you can. If you can't, play anything. A Wizard or Jester may
            be played at any time.
          </li>
          <li>
            Wizard led: no suit to follow. Jester led: the first card that isn't a Jester decides. A suited card
            sets the suit to follow; a Wizard means no suit to follow.
          </li>
          <li>Your last card in a round is played for you.</li>
        </ul>

        <h3>Who wins a trick</h3>
        <ol>
          <li>The first Wizard played.</li>
          <li>Otherwise, the highest trump.</li>
          <li>Otherwise, the highest card of the suit led.</li>
          <li>Only Jesters played: the first Jester.</li>
        </ol>

        <h3>Scoring</h3>
        <ul>
          <li>
            <strong>Exact bid:</strong> 20 + 10 per trick won. Bid 2, won 2 = 40. Bid 0, won 0 = 20.
          </li>
          <li>
            <strong>Missed bid:</strong> −10 per trick you were off by. Bid 3, won 1 = −20.
          </li>
          <li>Scores can go below zero.</li>
        </ul>

        <h3>Good to know</h3>
        <ul>
          <li>Lose your connection? Your seat is held for 2 minutes.</li>
          <li>If a player leaves, the current round is dealt again to those left.</li>
          <li>A game can last up to 3 hours.</li>
        </ul>
    </Dialog>
  );
}

export function BookIcon() {
  return (
    <svg className="rules-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path
        d="M4 5.5C4 4.7 4.7 4 5.5 4H11v16H5.5c-.8 0-1.5-.7-1.5-1.5v-13zM20 5.5c0-.8-.7-1.5-1.5-1.5H13v16h5.5c.8 0 1.5-.7 1.5-1.5v-13z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
    </svg>
  );
}
