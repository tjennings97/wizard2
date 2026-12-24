# Wizard — Animation & Transition Spec

## Principles

Animations serve the game, not the interface. Every motion either communicates state change, confirms a player action, or buys time for the server to respond. Decoration for its own sake is cut.

**Three rules that govern every animation in this spec:**

1. **Motion follows the server.** Nothing animates until the corresponding WebSocket event arrives. One exception: your own card leaves your hand for the table as you tap it, while `play_card` is still on its way (decided 2026-12-21: the wait for the server after a tap felt slow, and you can only tap cards the server already listed as legal, so a rejection is rare). Everything else, other players' cards included, waits for its event.
2. **Parallel where possible, sequential only where necessary.** Multiple non-dependent changes animate simultaneously. Sequential chains are reserved for cause-and-effect moments (card played → trick winner declared → cards swept).
3. **Interruptible beats, uninterruptible resolutions.** Idle animations (turn indicator pulse, disconnect countdown) can be interrupted by a game event. Resolution animations (trick sweep, score count-up) run to completion before the next phase begins.

## Timing & Easing Reference

All durations and curves are defined as CSS custom properties on `:root`. Use these tokens everywhere — never hardcode a duration.

```css
/* Durations */
--duration-instant:   80ms;   /* state flips: disabled, selected */
--duration-fast:     150ms;   /* hover, focus, button press */
--duration-normal:   250ms;   /* panel open/close, toast slide-in */
--duration-slow:     400ms;   /* trump flip, modal */
--duration-dramatic: 600ms;   /* trick sweep, score count-up start */
--duration-card-travel: 250ms; /* a played card's flight to the table */
--duration-card-land:   100ms; /* its landing pulse */

/* Easing curves */
--ease-standard:  cubic-bezier(0.4, 0, 0.2, 1);  /* most UI motion */
--ease-decelerate: cubic-bezier(0, 0, 0.2, 1);   /* elements entering the screen */
--ease-accelerate: cubic-bezier(0.4, 0, 1, 1);   /* elements leaving the screen */
--ease-spring:    cubic-bezier(0.34, 1.56, 0.64, 1); /* card lift, selection bounce */
```

**Which curve to use:**

| Motion type | Curve | Example |
| --- | --- | --- |
| Entering screen | `--ease-decelerate` | Toast slide-in, modal open |
| Leaving screen | `--ease-accelerate` | Toast dismiss, modal close |
| Position change on screen | `--ease-standard` | Card move to table center |
| Elastic / tactile feel | `--ease-spring` | Card lift on hover, bid confirm |
| Opacity-only fade | `--ease-standard` | Seat dim on disconnect |

## Game Event Animations

Each entry maps a WebSocket event to its visual behaviour. Triggered on event, not on user action.

### `card_played` (on `card_played` broadcast)

Sequence (total 350ms, the first two run in parallel):

1. **Other hand cards** close the gap (your own card only): each slides from its old place in the stacked fans to its new one (FLIP on its layout position) over `--duration-normal` with `--ease-standard`.
2. **Card travels** to its place on the table: `transform: translate(x, y)` + `scale(0.9)` over `--duration-card-travel` with `--ease-standard`. Start position = card's current DOM coordinates (use `getBoundingClientRect`).
3. **Card lands** on table: brief scale pulse `scale(0.9 → 1.0)` over `--duration-card-land` with `--ease-spring`.

Another player's card travels from their seat on receipt of `card_played`. Your own card travels from where it lay in your hand as you tap it (rule 1's exception), and `play_card` is sent at the same moment. When `card_played` confirms it, the card is already in place and does not move again. A card whose player has left the table has nowhere to come from, so it only settles in place (fade and scale in).

**Winning so far.** The card that `current_winner_id` names carries a thin gold ring (`box-shadow: 0 0 0 2px var(--accent-gold)`, eased over `--duration-fast` as for any card's shadow). When a later card takes the lead, the ring moves to it as that card lands. The won trick keeps its full 3px ring (`trick_complete`). An auto-played last card (`auto_played: true`) travels like any other.

---

### `invalid_play_error` (unicast, your turn only)

1. Card leaves the table and is back in its place in your hand at once; the other hand cards slide back to make room (the same FLIP as `card_played`).
2. Card flashes red: `box-shadow: 0 0 0 3px var(--color-danger)` pulses once over `--duration-fast`, fades over `--duration-normal`.
3. Toast slides in top-center: `invalid_play_error.reason` as the message, `--color-danger` variant, 3s auto-dismiss.
4. `legal_cards` from the payload → re-apply unplayable state (`opacity: 0.35`) to any cards not in that set.

---

### `trick_complete` (on `trick_complete` broadcast)

Sequential — wait for each step:

1. **Pause 400ms** after last card lands (let players read the trick).
2. **Winner highlight**: gold ring pulses on `winner_id` seat avatar — `box-shadow: 0 0 0 4px var(--accent-gold)` over `--duration-fast`, holds 600ms.
3. **Cards sweep** to winner's seat: all `cards_played` translate simultaneously toward winner seat position over `--duration-dramatic` with `--ease-accelerate`, then `opacity → 0` over `--duration-fast`.
4. **Trick counter** on winner's seat increments with a brief scale pop (`scale(1 → 1.2 → 1)` over `--duration-normal`).
5. If tricks remain: `play_request` arrives and next player's turn indicator activates.

The server does not wait for this sequence: the next `play_request` (or the next round) may arrive while it runs. The client keeps its own copy of the won trick and finishes the sweep regardless; new cards are laid on top. Under reduced motion there is no sweep: the won trick stays on the table, winner highlighted, until the next card is played.

---

### `round_complete` / Scoring overlay

The overlay waits for the last trick's sweep to finish (rule 3), then fades in (`opacity: 0 → 1`, `--duration-normal`). Then score rows animate in sequence, 80ms stagger between rows:

1. Each row slides in from left (`translateX(-16px) → 0`, `--duration-normal`, `--ease-decelerate`).
2. **Delta values** count up from 0 to their final value over `--duration-dramatic`. Color: `--color-success` for exact bid, `--color-danger` for miss.
3. **Cumulative scores** update after deltas finish, with a brief number flash.
4. Hold for 3 seconds (countdown badge visible), then overlay dismisses and next round begins. The server starts the next round straight away; the client holds those events (new hand, trump, bid requests, or `game_over`) until the overlay is dismissed, then applies them in order, so the board stays on the finished round underneath.

---

### `trump_revealed`

1. Trump card flips face-up: `rotateY(0 → 180deg)` over `--duration-slow` with `--ease-standard` (use CSS 3D transform with backface-visibility).
2. Trump suit indicator in the game HUD pulses in: `opacity: 0 → 1` + `scale(0.8 → 1)` over `--duration-normal` with `--ease-spring`.
3. If suit is trump, cards in hand with that suit get a subtle gold shimmer border (`--suit-trump-indicator`) over `--duration-normal`.

---

### `trump_selection_request` (dealer unicast)

1. Suit picker modal slides up from bottom: `translateY(100% → 0)` over `--duration-normal` with `--ease-decelerate`.
2. Other players see: trump card visible, spinner overlay on card with text "Dealer choosing…" — no animation needed, just opacity fade-in.
3. On `trump_revealed` broadcast: spinner fades out, suit picker dismisses with `translateY(0 → 100%)` over `--duration-fast`.

---

### `game_starting` (countdown)

1. Countdown badge renders in room center: number counts down from `countdown_seconds`.
2. Each tick: scale pulse `scale(1 → 1.15 → 1)` over 800ms, `--ease-spring`.
3. On 0: badge scales out `scale(1 → 0)` over `--duration-fast`, game board fades in `opacity: 0 → 1` over `--duration-normal`.

---

### `game_over` (win screen)

1. Overlay fades in over `--duration-slow`.
2. Winner name renders in Cinzel, scales in: `scale(0.8 → 1)` over `--duration-dramatic` with `--ease-spring`.
3. Confetti burst: CSS-only particle animation, 40 particles, random `translateY` + `rotate`, 1.2s duration, no loop.
4. Full scoreboard rows stagger in (same pattern as `round_complete`) 300ms after winner reveal.
5. Countdown badge for lobby return appears after 2s.

## UI State Animations

These are ambient or persistent animations tied to game state, not discrete events.

### Active turn indicator

Triggered when `play_request` or `bid_request` arrives for the current player. The seat's border turns azure (`--turn`, outlined by `--turn-halo` so it stands off the felt) and its avatar gets an azure ring that breathes like a candle until the action is taken: it swells with a glow (`--turn-glow`), flickers once, and settles, on a 2.4s loop. Azure keeps the turn apart from the gold border of your own seat and reads on the vellum seat chips in light mode. The "Your turn" pill (gold leaf) glows gold (`--candle`) on the same rhythm (`@keyframes candle`):

```css
@keyframes turn-pulse {
  0%, 100% { transform: scale(1);    opacity: 0.9;  box-shadow: 0 0 6px var(--turn-glow-dim); }
  40%      {                                         box-shadow: 0 0 16px var(--turn-glow); }
  50%      { transform: scale(1.12); opacity: 0.35; }
  55%      {                                         box-shadow: 0 0 9px var(--turn-glow-dim); }
}
.seat.turn .seat-avatar::after {
  animation: turn-pulse 2.4s ease-in-out infinite;
}
```

Stop the animation immediately when `bid_placed` or `card_played` arrives for that player.

### Card hover (playable)

Applied only when it is the current player's turn and the card is in `legal_cards`:

```css
.card--playable:hover {
  transform: translateY(-8px);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
  transition: transform var(--duration-fast) var(--ease-spring),
              box-shadow var(--duration-fast) var(--ease-standard);
}
```

### Card selected state

One tap plays a card: there is no separate select step or confirm button. The tapped card goes straight to the table (`card_played`, rule 1's exception), so this state is only a fallback: for a tap when there is no trick on the table for the card to join, and for a card whose play is unanswered while the connection is down (it leaves the table and waits here, since nobody knows yet whether the server has it; the reconnect settles it). The card then lifts into this state while `play_card` is sent and holds it until `card_played` confirms the play (then it travels to the table) or `invalid_play_error` rejects it:

```css
.card--selected {
  transform: translateY(-8px);
  border: 2px solid var(--accent-gold);
  box-shadow: 0 8px 24px rgba(0,0,0,0.4), 0 0 0 3px var(--accent-gold-glow);
  transition: all var(--duration-fast) var(--ease-spring);
}
```

### Disconnect countdown (on `user_left` with `reason: "timeout"` pending)

Triggered when another player's ping times out (2-minute window before `user_left` is broadcast). Show a countdown badge on their seat:

1. Seat dims to `opacity: 0.5` over `--duration-normal`.
2. Disconnect icon fades in over avatar.
3. Countdown badge (e.g. "1:58") renders and decrements every second.
4. At 0: `user_left` arrives — seat either clears (lobby) or stays dimmed with "Disconnected" label (mid-game).

If the player reconnects (`player_reconnected`): reverse — seat brightens, badge clears, all over `--duration-normal`.

### Buttons

Plaque buttons (ui-foundation.md "Button") change colour and brightness over `--duration-normal` with `--ease-standard`, slower than a flat UI, so state changes feel like light moving over metal rather than a switch.

- **Glint:** on hover, a primary (gold-leaf) button sweeps a skewed band of light across once, left to right, over `--duration-dramatic` with `--ease-decelerate` (`@keyframes glint`). Hover-only: touch screens skip it.
- **Press:** the plaque sinks 1px and darkens (`translateY(1px)`, `brightness(0.9)`) over `--duration-fast`, like pressing a stamp.

### Bid locked-in confirmation

On `bid_placed` for the current player (unicast confirmed):

1. Bid number chip on the player's seat bounces in: `scale(0 → 1.2 → 1)` over `--duration-normal` with `--ease-spring`.
2. Chip background: `--bg-elevated` with gold border.
3. If uneven rule active and player submitted the forbidden number: this never fires — `invalid_bid_error` fires instead (toast + re-enable picker).

### Blind bids

- On `blind_bid_placed`, the seat's dashed "Bid ✓" chip bounces in the same way (`chip-in`); on `blind_bid_confirmed` your own seat shows your bid chip.
- On `all_bids_placed` every seat's bid chip bounces in at the same moment: no stagger and no seat-by-seat order.
- Nothing animates when the state is restored from `state_snapshot` (as everywhere).

## Implementation Notes

**Use CSS over JS for everything possible.** The timing token variables, keyframes, and class-toggled transitions above are all CSS. JS is only needed where DOM coordinates are required (card travel path in `card_played`, using `getBoundingClientRect`) or where an animation must be driven by a timer synced to the server (disconnect countdown, round end countdown).

**Reduce motion.** Respect the OS-level preference:

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
```

`animation-iteration-count: 1` stops looping animations (turn pulse, spinner) from flickering at 0.01ms per cycle; the rule lives in `client/src/styles/tokens.css`. State changes must still happen (cards must still move to the table) — only the motion is removed. Test all flows with reduced motion enabled.

**Card travel implementation.** The cleanest pattern for moving a card from hand to table is the FLIP technique (First, Last, Invert, Play):

1. Record the card's starting `getBoundingClientRect()`.
2. Move the card element to its final DOM position (table center).
3. Record the final `getBoundingClientRect()`.
4. Apply an inverted `transform` to snap it back to the start visually.
5. Animate `transform → none` — the browser does the rest.

This avoids absolute positioning or portal hacks and keeps the card in normal document flow at its destination.

**Stagger utility.** For lists that animate in (scoreboard rows, bidding order), use a CSS custom property for the delay:

```css
.score-row {
  animation: slide-in var(--duration-normal) var(--ease-decelerate) both;
  animation-delay: calc(var(--row-index) * 80ms);
}
```

Set `--row-index` via inline style in JSX: `style={{ '--row-index': index }}`.

**Animation sequencing.** For multi-step sequences like `trick_complete`, use a small promise chain or async/await rather than nested `setTimeout` calls. Tie each step to the `animationend` or `transitionend` event of the previous one where possible — this keeps timing correct even if the browser throttles the animation.

**Never animate during reconnection.** When a `state_snapshot` arrives (reconnect path), apply all state changes instantly with `transition: none` — do not replay animations. The player needs to see the current state immediately, not watch a sequence of events they missed.
