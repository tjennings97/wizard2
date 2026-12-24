# Wizard — UI/UX Flow Diagrams

## Overview

This document maps every user-facing flow in Wizard to the states defined in the Game State Machine and the requirements in the PRD. Each flow shows the screens a user sees, the decisions they make, and the socket events or API calls that move them to the next state. Flows are ordered from first use (authentication) through a complete game to admin operations.

**How to read the flows: **Rounded rectangles are screens or UI states; diamonds are decisions; arrows are user actions or system transitions; dashed arrows are socket events broadcast by the server. Guards from the State Machine are noted in italics on the relevant decision.

## Flow 1 — Authentication

Three separate sub-flows share the landing page entry point: login, invite-code registration, and password reset. The forced credential change intercepts login when an admin has reset a user's credentials.

&#91;embedded content: authentication flow · login, registration, password reset, forced credential change\]

**Key guards: **A new login invalidates any existing session (single-session rule). Invite codes expire after 7 days; expired or redeemed codes are rejected by the server when the registration form is submitted, and no account is created. Registration is one form that includes the avatar picker, which starts from a random avatar (see the Avatar System Specification). Password reset has no email step — username + recovery passphrase only. An admin-triggered credential reset sets `requires_credential_change = true`; the client redirects to the forced change screen before any other navigation and clears the flag once both password and recovery passphrase are saved.

**Forced credential change screen:** One form: temporary password (from the admin), new password, new recovery passphrase (each entered twice), sent as a single `PATCH /users/me`. The new secrets must differ from the current ones. When the response comes back with `requiresCredentialChange: false` the user goes straight to the lobby; until then nothing else in the app is reachable (no lobby, no socket). A Log out button is always available.

**Re-auth prompt and signed-out notices:** When the session ends, or is about to reach its 30-day cap, the client returns to the existing login screen (no separate dialog) and shows why:

| Trigger | Login screen shows |
| --- | --- |
| `401 UNAUTHORIZED` (no session, expired, bad cookie) | Login screen, no message |
| `401 SESSION_INVALIDATED` or socket `session_error` with `reason: "displaced"` | “You signed in on another device.” |
| `SESSION_INVALIDATED` with no `reason` (session ended before reasons were recorded) | “You were signed out. Please sign in again.” |
| `reason: "logout"` | “You logged out in another tab.” |
| `reason: "password_reset"` | “You were signed out because your password was reset.” |
| `reason: "credential_change"` (changed on another device) | “You were signed out because your password or recovery passphrase was changed.” |
| `reason: "admin_reset"` | “You were signed out because an admin reset your password. Sign in with the temporary password they gave you.” |
| `401 REAUTH_REQUIRED` (REST or socket `session_error`) — the **re-auth prompt** | “Please sign in again to continue.” with the username pre-filled and the password field focused |

The `reason` comes from REST `details.reason` or the socket `session_error`. A fatal socket `session_error` tears down the socket and applies the same mapping. For `credential_change` the client first checks `GET /users/me` (immediately, then after 1 s and 3 s): another tab on the same browser may have made the change and its new cookie may still be landing. Only a `401` there signs the user out; a network or server error keeps them signed in and reconnects the socket, whose handshake decides. The re-auth prompt is shown when the session is within 24 hours of its 30-day cap: on app load (`GET /users/me`), on any request, or when the socket connects, unless the user is an active player in a game in progress, who finishes the game first. Signing in again issues a fresh 30-day session and returns the user to the URL they were on. On app load the client does not know who the user is, so the pre-filled username is the last one that signed in on this device (kept in browser storage; left empty if storage is unavailable).

**Profile (`/profile`, from the account menu in the lobby header):** Avatar, Appearance (directly under Avatar), display name, password and recovery passphrase, each its own section. Changing the password or passphrase asks for the current password and signs out every other device (they see the `credential_change` notice above); this device stays signed in on a new session and its socket reconnects. The recovery passphrase must differ from the password. A new display name shows up straight away in lobby presence and in an open room's member list; a game in progress keeps the name it started with. Username is shown but cannot be changed. The avatar section shows the current avatar; "Change avatar" opens the picker, and saving sends the whole config. The new avatar shows on this device straight away; other players see it on their next lobby or room snapshot (no broadcast), and a game in progress keeps the avatar it started with. The Appearance section sets the theme for this device: Device (the default, following the phone or computer's light/dark setting), Light or Dark. It applies at once, is kept in the browser's local storage (not the account), and other devices keep their own setting. Every profile section collapses to its heading (see Collapsing below).

**Profile — Stats and history:** The top of the profile page, above the account forms. Data comes from `GET /users/me/metrics` and `GET /users/me/history`; how each figure is calculated is defined under "How the metrics are calculated" in the PRD. No charts and no per-game detail view (both deferred to the analytics dashboard).

- **Collapsing:** every profile section (Stats, History, Avatar, Appearance, Display name, Password, Recovery passphrase) and every admin panel section (Invites, Users, Bug reports) collapses to its heading. The whole heading is the toggle (a button with `aria-expanded`, at least 44px tall, chevron down when open and right when collapsed). Each starts expanded; the choice is kept per device in local storage, like the theme, and the Stats panel keeps it in every state (loading, empty, loaded). While an admin section shows a one-time secret (a new invite code, or temporary credentials after a reset) it stays open and its heading does not toggle, so the secret cannot be hidden before it is saved.
- **Stat tiles:** Games played (with the incomplete count beneath, e.g. "2 ended early"), Win rate, Bid accuracy (with overbid and underbid shares beneath), Average bid error, Average score per round, Perfect games. The Perfect games tile shows the total with a breakdown by game length beneath, longest first, e.g. "20 rounds ×1 · 8 rounds ×3". A figure with no data (null) shows "—".
- **Win rate by player count:** a small table below the tiles, one row per player count with at least one completed game: player count, completed games (`completedGamesByPlayerCount`), win rate.
- **History list:** newest first, 20 per page with a "Load more" button (if a game ended since the list loaded, the pages have shifted: the client re-reads the pages shown and the stats rather than appending). Each row shows: outcome badge (Win / Loss / Ended early) and placement ("2nd of 5"); a "Perfect" badge when `perfect` is true; final score; player count and rounds played of the game's total ("8 of 12 rounds"); date; opponents' avatars, each a 44px button labelled with the opponent's display name: hovering over one (with a mouse), tapping it or focusing it with the keyboard shows the name in a small tag above it, as with spectators' heads in the stands (a tapped name hides after 3 seconds, on a second tap or on a tap anywhere else); bid record ("5 exact · 2 overbid · 1 underbid"). Incomplete rows replace the placement with the reason, by `dropReason`: `player_quit` "Ended: you left", `player_timeout` "Ended: you lost connection" (when `leftEarly`; a player still seated when the others leaving ended the game sees "Ended: the other players left"), `mutual_end` "Ended early by agreement", `server_restart` "Ended: server restart", `time_limit` "Ended: 3-hour limit". Rows themselves are not tappable; only the opponents' avatars are.
- **Bid rule filter:** at the top of the Stats panel, a toggle "Games: All / Uneven / Open / Blind" (All by default, not remembered). Choosing a rule reloads the tiles, the win-rate table and the History list for that rule's games only (`?bid_rule=`), and the History heading says which ("History: blind bidding"). With no games under the chosen rule: "No blind bidding games yet." under the filter. Each history row also names its bid rule (e.g. "4 players · 8 of 12 rounds · Blind · date").
- **Empty state:** "No games yet. Your stats appear here after your first game." Tiles and the filter are not shown.
- **Explanations:** every tile and the win-rate table has an ⓘ button (touch target ≥ 44×44px, labelled for its stat, e.g. "How is win rate calculated?") that opens a short popover with the text below; it opens on tap or keyboard activation, never on hover alone, and closes on a second tap, Escape or tapping outside. The history list has one footnote beneath it. The text lives in one client module so later views reuse it.

| Stat | Explanation shown to the player |
| --- | --- |
| Games played | Every game you were dealt into, including ones that ended early. |
| Win rate | Wins ÷ completed games. Games that ended early (someone left, the server restarted, the 3-hour limit) don't count. Tied top scores all count as wins. |
| Bid accuracy | Rounds where you won exactly the tricks you bid ÷ all rounds you've played, including rounds from games that ended early. Rounds that were cancelled and re-dealt don't count. |
| Overbid / underbid | Overbid: you bid more tricks than you won. Underbid: you bid fewer tricks than you won. Each is shown as a share of all rounds you've played. |
| Average bid error | On average, how many tricks your bid was off by. Exact rounds count as 0. |
| Average score per round | Your total points ÷ rounds you've played, including rounds from games that ended early. |
| Perfect games | Full-length games, the most rounds for the number of players, where every one of your bids was exact and nobody left the game. Grouped by how many rounds the game had. |
| Win rate by player count | Win rate for completed games of each size, by the number of players at the start. Sizes you haven't completed a game at aren't shown. |
| *History footnote* | Placement: tied players share a place (1st, 1st, 3rd). Games that ended early show no placement, just the reason they ended. Opponents are shown with their current name and avatar. |

## Flow 2 — Lobby

The lobby is the default screen for any authenticated user not in a game. All active rooms and the live presence list are pushed in real time via Socket.io.

&#91;embedded content: lobby flow · room listing, presence, four actions\]

**Lobby header:** The Wizard brand on the left; on the right your avatar (with your name beside it from 480px), which opens the **account menu**: "Signed in as *name*", **Profile**, **Rules**, **Play the tutorial**, **Admin** (admins only) and **Log out**, set apart at the bottom. It opens and closes like the game menu (Flow 3, Game menu), so the header stays on one row on a phone.

**Constraints: **A user already in a game (as player or spectator) cannot open or join another room — the lobby disables those actions. COMPLETING and CLOSED rooms are not shown. Spectators joining an in-progress game see the board but never receive hand data (`hand_dealt` is player-specific only).

**Tutorial demo (`/demo`):** **Play the tutorial** in the account menu starts a short guided game against three computer players (Ada, Merlin and Rowan), with no wait for other people. It uses the real game board. Three rounds, uneven bidding, about two minutes:

1. One card each, hearts trump: you hold a Wizard and are told to bid 1. Every card is a last card, so all are played automatically.
2. No trump (a Jester is turned up): you lead your Ace of spades and everyone follows spades; your Jester then leads the last trick and loses.
3. You deal and bid last: the others bid 2, so 1 (your Wizard's natural bid) is greyed out and you are told to bid 2. Diamonds are led and you must follow; then you trump a heart trick with a low spade and your Wizard takes the last trick.

A coaching card under the game bar says what is happening: each round's introduction, a tip on your bid, a tip on each play (scripted for the plays above, shown only while the table is as the tip describes, so a different earlier play gets the general hints instead: whether you lead, must follow suit, may trump in, or face a Wizard or only Jesters), who won each trick and why (first Wizard, highest trump, highest card of the suit led), and how your round was scored ("You bid 1 and won 1 trick: exactly right, so 20 + 10 × 1 = 30"). You may play any legal card; the coaching only suggests. Computer players take about 0.7 s per move, a last card plays itself after 1.5 s, and the round summary shows between rounds as in a real game. The game menu's last item is **Exit tutorial** (no confirmation), which returns to the lobby. The game-over screen adds "That's the tutorial. Nothing was saved." and returns to the lobby after its countdown. Nothing is sent to the server: no room, no game record, no stats.

## Flow 3 — Room & Pre-Game

This flow covers the waiting room from entry through game start. Host and non-host players see different controls.

**Entry:** Player joins from lobby → `user_joined` broadcast → all members see updated player list and avatars. Join order is shown.

**Host controls (only the host sees these):**

| Control | Options | Notes |
| --- | --- | --- |
| Round count | 1 – floor(60 / max(3, playerCount)) | Never more than 20 (the 3-player maximum), even before 3 players have joined. Selector updates live as players join/leave |
| Bid rule | Uneven (default) / Open / Blind | Uneven: dealer’s bid cannot make sum equal trick count (from round 2; round 1 is unrestricted). Blind: everyone bids at once, bids hidden until all are in. A hint under the toggle explains the selected rule |
| Start game | Button enabled when ≥ 3 players | Disabled below 3 players; grayed with count shown |

**Host transfer:** If the host leaves before the game starts, or is disconnected for 2 minutes, the role passes automatically to the next player by join order (for a disconnect, the next connected player; the old host stays as a player). The new host is notified via `host_changed`; no page reload required.

**Room timeout:** If the game has not started within 10 minutes of the room opening, the server fires `room_closed` and all members are returned to the lobby.

**Game start sequence:**

1. Host taps Start → server validates ≥ 3 players, room is OPEN
2. Room transitions to IN PROGRESS; 10-minute timer cancelled
3. Server emits `game_starting` to room, then `round_started` with trump card info, then `hand_dealt` to each player individually
4. All players are taken to the Game board; spectators remain in observer view
5. Host role dissolves — no elevated control during the game

**Rules reference:** **Rules** in the lobby's account menu and the game menu, and a small **Rules** button (book icon) in the room header (beside Leave room), opens a popup with a short summary of the Game Rules Reference: goal, deck, each round and trump, bidding (including uneven, open and blind bidding and the 2-minute bid timer), playing tricks, who wins a trick, scoring, and reconnection / player drop / time limit. In a room or a game it also says which bid rule that game uses. When a rule in the Game Rules Reference changes, update `client/src/components/Rules.tsx` to match.

**Popups:** Rules and Watching open the same way: a popup over the screen with a title, a × at the top and a Close button at the foot; Escape or a tap outside also closes it, and focus returns to the button that opened it. The popup scrolls on small screens and sits above the game's own dialogs. The game carries on underneath (the bid timer keeps running).

**Game menu (Game board):** The game header holds only what players check every turn: Round *n* of *m* and the bid total on the left (stacked on two lines when there is no room), and at the right a **⋯** button, with a Spectating badge just left of it for spectators. Everything else is behind ⋯, for players and spectators alike. Tapping it opens a short list under it: the bid rule (Uneven bidding, Open bidding or Blind bidding, text only, not tappable), **Watching *n*** with an eye icon (only while anyone is spectating), **Rules**, and **Leave game** (Stop watching for a spectator; a player is asked to confirm, since they cannot rejoin as a player). Choosing an item closes the list; Escape, a second tap on ⋯ or a tap outside also closes it. Tap or keyboard only, never hover. The ⋯ button shows no spectator count: the spectators' heads around the table already show that someone is watching.

**Who is watching (Game board):** **Watching *n*** in the game menu opens a popup listing the spectators' avatars and names, in the order they arrived (your own entry marked "(you)"), with the **Show on table** switch under the list. It updates live as spectators join and leave ("No one is watching now." if the last one leaves while it is open). A spectator whose connection drops stays listed for up to 2 minutes; if they have not come back by then they are removed from the room (and from the list and the table) and must rejoin to watch.

**Spectators in the stands:** Each spectator's avatar head (28px, slightly faded, with a faint gold ring) floats outside the felt, scattered loosely around the table like an audience: in the corners and the gaps between seats, never over a seat chip, the felt or the space beside the bottom seat, and spread apart from each other. Heads fade in as spectators arrive and bob gently (still under reduced motion). Hovering over a head (with a mouse), tapping it (on a phone) or focusing it with the keyboard shows a small name tag under or over it (on the side away from the nearest edge); a tapped name hides after 3 seconds, on a second tap or on a tap anywhere else. Each head is a 44px touch target around the 28px avatar, and heads are kept far enough apart that targets never overlap. A head that finds no room is left out, and is still in the Watching list. The **Show on table** switch in the Watching popup turns the heads on or off for this device (kept in local storage); it starts on.

**Chat** is available from the moment the room opens and persists for the room’s lifecycle. It is not stored after the room closes.

## Flow 4 — Round Setup: Trump Determination

At the start of every round the server flips the top card of the remaining deck. The card type determines which of four paths is taken before bidding begins.

&#91;embedded content: trump determination · 4 paths from flip to bidding\]

**Path details:**

| Flip result | Trump | UI shown |
| --- | --- | --- |
| Suited card | Card’s suit | Trump indicator updated for all |
| Jester | None | “No trump this round” banner |
| Wizard | Dealer declares | Dealer sees a suit-selection prompt; others see “Waiting for dealer” |
| No card (60 ÷ players = 0) | None | Silent — no flip, no prompt |

After any path resolves, `trump_revealed` is broadcast and the Bidding Phase begins.

## Flow 5 — Bidding Phase

Bidding proceeds in seat order starting left of the dealer. Each player bids 0 to N (the round number = number of tricks this round). The scoreboard shows all bids placed so far.

&#91;embedded content: bidding phase · bid order, last-bidder constraint, trick phase entry\]

**Uneven rule:** When the host chose Uneven bidding, from round 2 onward the last bidder’s UI blocks any bid that would make the total equal the trick count. The forbidden bid is shown greyed-out. All other bids remain valid. Round 1 has no forbidden bid.

**Bid timer:** The bidder's seat shows a countdown from 2:00 to everyone (gold, turning to the warning colour in the last 15 seconds). Under your own bid buttons: "Bid within 1:42, or 0 will be bid for you." (1 for a dealer who may not bid 0). At 0:00 the server bids for you and play moves on; a tap that arrives just after is ignored, with no error. If the bidder is disconnected, the banner under the header says "Sam is away. If they don't return, a bid is placed for them in 1:05." instead of "Game paused" (the game is only paused, waiting for them, when it is their turn to declare trump or play).

**Blind bidding:** When the host chose Blind, every player is asked to bid as soon as trump is settled; there is no turn and no seat is highlighted as the bidder. The bid picker says only how many tricks there are this round (no bids so far to show), and the status line "Your bid. No one sees the bids until everyone has bid." (then "Waiting for Sam to bid." or "Waiting for 3 players to bid."). Each seat that has not bid shows the shared countdown; a seat that has bid shows a dashed "Bid ✓" chip (popping in like a bid chip), and your own seat shows your bid. The game header shows "Bids in 2 / 4" instead of the bid total. A bid cannot be changed. When the last bid is in or the time runs out (anyone left bids 0), every seat's bid chip pops in at the same moment; there is no seat-by-seat order. The scoreboard shows "–" for other players' bids until then.

**Scoreboard during bidding: **Running totals update live. Each player’s row shows their bid once placed; the current bidder is highlighted.

## Flow 6 — Trick Phase

For each of the N tricks in the round, the play loop runs until all players have played a card, then resolves a winner.

**Trick play loop:**

1. Lead player identified (left of dealer for trick 1; winner of previous trick thereafter)
2. `play_request` emitted to the active player; all others see “waiting”
3. Active player plays a card from their hand
   - **Guard:** Card must be in hand. If the player holds cards of the led suit, they must follow suit. Jester and Wizard may always be played.
   - The tapped card goes to the table at once, before the server answers; an invalid play is rejected server-side, and the client returns the card to the hand, shows an error and re-prompts
4. `card_played` broadcast to room (hand size decrements for that player)
5. If more players remain: advance to next player, return to step 2
6. When all players have played: resolve the trick

**Trick resolution (server-side, no UI input needed):**

| Priority | Winner |
| --- | --- |
| 1st | First Wizard played |
| 2nd | Highest trump card |
| 3rd | Highest card of the led suit |
| 4th | First Jester (all-Jester trick) |

`trick_complete` broadcast with winner and winning card type. `tricksWon` increments for the winner. Scoreboard shows live over/under status (e.g. “Bid 3 — Won 1 — Need 2 more”).

**After each trick:** If more tricks remain, winner leads the next trick (return to step 1). When all N tricks are played, `round_complete` is emitted and the Round Scoring flow begins (Flow 7).

**Suit-follow display:** Playable cards are highlighted; unplayable cards are dimmed. Jester and Wizard are always selectable.

## Flow 7 — Round End & Scoring

After all N tricks are played, the server computes scores and decides whether to start the next round or end the game.

**Scoring rules applied (per player):**

| Result | Score |
| --- | --- |
| Exact bid | +20 + (10 × tricks won) |
| Overbid (bid more than won) | −10 × (bid − tricks won) |
| Underbid (bid fewer than won) | −10 × (tricks won − bid) |

Scores may go negative. Results written to `round_players`; `games.state` checkpoint written.

**UI shown after `round_complete`:**

- Full round summary: each player’s bid, tricks won, score delta, and cumulative score
- Full scoreboard popup available (round-by-round breakdown for all past rounds)
- Players see their updated hand (empty) and the scoreboard

**Branch: more rounds?**

- `currentRound < config.roundCount` → next round begins (dealer rotates; deck shuffled; N+1 cards dealt; return to Flow 4)
- `currentRound === config.roundCount` → Game End (Flow 8)

## Flow 8 — Game End

The final round’s scores trigger the game end sequence.

**Sequence after final scoring:**

1. `game_results` written to DB; `games.status = complete`; `game_over` broadcast
2. Winner(s) announced — tied players are co-winners
3. Full scoreboard displayed (round-by-round breakdown)
4. 30-second countdown timer starts and is visible to all
5. Players may leave manually before countdown ends
6. On countdown expiry: all remaining users sent to lobby; room transitions to COMPLETING → CLOSED

**Incomplete game:** If the game ended due to player drop (`outcome = incomplete`), a banner explains why. No winner is declared. Partial per-round stats are still recorded.

## Flow 9 — Player Drop & Edge Cases

Three events can remove a player from an active game: socket disconnect (with a 2-minute reconnect window), explicit quit, and timeout. All paths converge at a “players remaining” decision.

&#91;embedded content: player drop · disconnect/reconnect, quit, drop to 2 players\]

**Reconnection window:** A disconnected player has 2 minutes to reconnect (validated against their session token). During this window, other players see a disconnect indicator and the game pauses for that player’s turn. A page refresh counts as disconnect + reconnect — the server timer is authoritative.

**Drop to ≥ 3 players:** Current round voided; re-dealt to remaining players for the same round number. Scores from prior rounds are kept.

**Drop to exactly 2 players:** Both remaining players receive `continue_or_end_request`. They have 60 seconds to respond. If both choose continue, the round is re-dealt for 2 players. If either chooses end, or the timeout expires, the game ends as INCOMPLETE.

**Drop to ≤ 1 player:** Game ends as INCOMPLETE automatically.

**Host leaves before game starts:** The host role transfers to the next player by join order. `host_changed` broadcast. If no players remain, the room closes.

## Flow 10 — Admin Panel

The admin panel is a protected section of the main application, accessible only to users with the admin role. It is not a separate app.

Its three sections (Invites, Users, Bug reports) each collapse to their heading, like the profile sections (see Collapsing under "Profile — Stats and history"), and stay open while showing a one-time invite code or temporary credentials.

**Invite management flow:**

1. Admin navigates to Admin Panel (role-checked by middleware)
2. Admin enters optional recipient label and clicks Generate Code
3. Code displayed once, with a Copy button — admin copies and shares out-of-band (text, voice, etc.). Codes are lowercase and grouped with dashes; registration ignores case, spaces and dashes
4. Code record stored: label, created, expiry (7 days), status = pending
5. Admin can revoke any pending invite at any time (status → revoked)
6. Expired unclaimed codes auto-transition to expired status; cannot be redeemed

**Invite table columns:** Label · Status (pending / accepted / expired / revoked) · Created · Expires · Used by. The code is not a column: only its hash is stored, so it can be shown only at creation. A Revoke button (with confirmation) appears on pending invites.

**Invite filter:** The table shows pending invites by default, so an invite drops out of view once it is accepted, expires or is revoked. A Show filter (Pending / Accepted / Expired / Revoked / All) brings the others back; no invite is ever deleted.

**Role management flow:**

1. Admin views user list (paged, with a filter by username or display name)
2. Selects a user → Make admin (or Remove admin, for another admin)
3. Confirmation prompt → role updated
4. Admin cannot remove their own admin role (lockout prevention); another admin must do so. The panel shows no Remove admin button on the admin's own row

**Account reset flow (when user loses both credentials):**

1. Admin locates user record and chooses Reset credentials (with confirmation; not offered on the admin's own row, and refused by the server for it: admins change their own credentials on the profile page)
2. The server generates a temporary password and recovery passphrase and ends all of the user's sessions (their devices show the `admin_reset` notice from Flow 1)
3. Temporary credentials returned once in the response (never stored in plaintext) and shown once with Copy buttons, for the admin to pass on out-of-band
4. `requires_credential_change = true` flag set on the user record
5. On the user’s next login, the client intercepts and forces the credential change screen before any other navigation (see Flow 1). The server enforces this too: until the change is made, every route except `GET /users/me`, `PATCH /users/me` and logout returns `403 CREDENTIAL_CHANGE_REQUIRED`
6. Flag clears once both password and recovery passphrase are updated

**Bug reports:**

1. Admin opens the Bug reports section of the panel: reports newest first, 20 per page, with a Show filter (Open, the default / Dismissed / All) and a severity filter (All / High / Medium / Low)
2. Each report shows severity, time, description, reporter, page, round and trick (if in a game), and the trace ID with a Copy button
3. "Full context" opens the URL, room and game ids, browser, the device's send time and, for a report sent mid-game, the reporter's own game view
4. To see what happened on the server, the admin searches the logs by the trace ID (Observability & Alerting Guide, "Correlating a bug report with server logs")
5. Once a report is handled, the admin picks a resolution (Resolved / Not a bug / Cannot reproduce / Won't fix) and chooses Dismiss. The report leaves the Open view. In the Dismissed view it shows the resolution, who dismissed it and when, and a Reopen button that returns it to Open

**Security:** All admin routes are protected by role-check middleware. Admin panel is part of the main React app, not a separate service.
