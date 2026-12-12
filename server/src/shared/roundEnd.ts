/**
 * The client's pause between rounds (docs/design/animation-transitions.md, "trick_complete" and
 * "round_complete"): the last trick's pause, winner highlight and sweep, then the round summary,
 * during which the client holds the next round's events (trump_revealed, bid_request, ...).
 *
 * Shared by the client (how long the summary stays up) and the server (the first bidder of a round
 * that follows a scored round gets this much extra, so they still see a full two minutes once the
 * bid buttons appear).
 *
 * The client imports this file directly: keep it pure TypeScript with no imports and no Node or
 * DOM APIs.
 */

/** How long the round summary stays on screen before it closes itself. */
export const ROUND_SUMMARY_MS = 3000;

/** The last trick before the summary: about 0.4 s pause, 0.6 s winner highlight, 0.6 s sweep, rounded up. */
export const LAST_TRICK_MS = 2000;

/** Extra time on the first bidding turn of a round that follows a scored round. */
export const ROUND_END_HOLD_MS = ROUND_SUMMARY_MS + LAST_TRICK_MS;
