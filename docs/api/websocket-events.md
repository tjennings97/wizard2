# WebSocket Event Taxonomy

Oct 17, 2026 · @TJ

## Overview

This taxonomy defines every WebSocket message exchanged between client and server in the Wizard card game. It is the authoritative contract between the frontend and the game server; the OpenAPI spec governs REST endpoints for session setup, while this document covers all real-time events once a WebSocket connection is established.

**Scope.** All events emitted or consumed over the WebSocket: lobby presence and room updates, room chat, bidding, card play, scoring, disconnection and reconnection, and error handling. Out of scope: HTTP authentication, REST actions such as creating a room or changing its config (their results are pushed as events below), and static asset delivery.

**Source of truth for event names.** Every other document uses the event names defined here.

**Relationship to the Game State Machine.** Each server-emitted event corresponds to one or more state transitions defined in the Game State Machine doc. The `event` field on every server message maps directly to a GSM transition label. Clients must apply events in order; out-of-order delivery triggers a `sync_request`.

**Relationship to the OpenAPI Spec.** The OpenAPI spec defines `POST /auth/login`, which sets the signed HTTP-only session cookie. The browser sends that cookie with the Socket.io handshake; the client never reads or sends the token itself. All subsequent real-time communication uses the events below, not HTTP.

## Event Design Principles

### Naming Convention

All event names use `snake_case`. Client→Server events are imperative verbs (`place_bid`, `play_card`). Server→Client events are past-tense facts (`bid_placed`, `card_played`, `round_started`). Error events always end in `_error` (`invalid_play_error`).

### Envelope Schema

Every message, in both directions, is a JSON object with this top-level envelope:

```json
{
  "event": "string",       // event name
  "seq": 42,               // monotonic sequence number (server assigns on outbound; client sends 0)
  "timestamp": "ISO-8601", // UTC, millisecond precision
  "payload": {}            // event-specific data (see per-event schemas below)
}
```

`seq` is assigned by the server; clients send `0`. How it counts depends on where the socket is:

- **Lobby and open rooms:** per socket. Each event sent on the socket takes the next number.
- **A room whose game has started (players and spectators):** per game. Every event broadcast to the game's room takes the game's next `seq`, and every socket in the room receives it with the same number. Each one is logged in `game_events` with that `seq` (see the data model), which is what a reconnect replays from. A unicast (`hand_dealt`, `bid_request`, `trump_selection_request`, `play_request`, `state_snapshot`, `invalid_bid_error`, `invalid_trump_error`, `invalid_play_error`, `pong`, a non-fatal `session_error`) carries the game's current `seq` without advancing it, so it has the same number as the broadcast before it. Unicasts are not logged; `state_snapshot` restores what they carried.

Clients detect gaps and emit `sync_request` if `seq` jumps by more than 1. A repeated `seq` (a unicast after a broadcast) is not a gap. On entering a game, the client takes the `seq` of `state_snapshot` (or of `game_starting`, which is `1`) as its starting point.

**Replayed events.** After a `state_snapshot` with `seq` S, a reply to `join_game` or `sync_request` with `last_seq_seen` L replays the logged broadcasts with L < `seq` ≤ S, each with its original `seq` and payload (the `sent_payload` column, which never holds hands). They are already reflected in the snapshot: a client applies a broadcast only if its `seq` is greater than the last one applied, and may use the replayed ones to show what happened while it was away (the last trick, the round summary). If more than 200 events were missed, only the snapshot is sent.

### Delivery Guarantees

- **Ordering:** The server processes client events serially within a session. Server→Client events are emitted in state-machine transition order.
- **At-most-once from client:** Clients do not retry unless they receive a connection-level disconnect; reconnect carries a `last_seq_seen` to allow the server to replay missed events.
- **Idempotency:** Client events include an optional `idempotency_key` (UUID v4). Replayed events with a duplicate key within a 60-second window are silently acknowledged without reprocessing.

### Connection

The client opens one Socket.io connection per logged-in session, on the same origin as the page, at Socket.io's default path (`/socket.io/`, default namespace). In local dev, Vite proxies `/socket.io` to the server. The URL carries no session or game identifier: the session comes from the cookie sent with the handshake, and lobby/room/game membership is managed server-side via Socket.io rooms (`lobby`, `room:<roomId>`).

The event protocol is not versioned. The client and server ship in the same build and deploy together.

## Client → Server Events

All events below are sent by the client inside the standard envelope. `seq` is always `0` from the client.

### Session & Lobby

| Event | Trigger | Key Payload Fields |
| --- | --- | --- |
| `join_game` | The client reconnects while showing a game (or opens the game URL) | `player_id: string`, `display_name: string`, `last_seq_seen?: number` — the session is checked as for game actions. In a room with a live game: `state_snapshot`, the replayed events after `last_seq_seen` (see Replayed events), then the pending prompt (as after any `state_snapshot`); a player whose seat was held is reconnected (`player_reconnected`). Not in a live game: `game_abandoned` (unicast, the socket's own `seq`) if the user's latest game was abandoned (server restart or time limit), otherwise nothing. Connecting is enough to get back into a game (the server sends `state_snapshot` on connect); `join_game` adds the replay |
| `leave_game` | Player clicks Leave | `player_id: string` — the socket equivalent of `POST /rooms/{roomId}/leave`, for the socket's room. In a game in progress it is a quit (see Leave in the Lifecycle Summary) |
| `set_presence` | The client opens or leaves a page that is not the lobby while its socket is in the lobby (the admin panel) | `visible: boolean` — `false` leaves this socket out of lobby presence (`online_users`); `true` puts it back. Honoured for admins only (any other user stays visible). May be sent straight after connecting, before `lobby_snapshot`. A user shows while any of their lobby sockets is visible. The socket stays in the lobby and still receives lobby events. Each new socket starts visible, so the client sends it again after a reconnect. If the user's presence changes, the lobby gets `presence_updated` |

### Room

| Event | Trigger | Key Payload Fields |
| --- | --- | --- |
| `send_chat_message` | Player or spectator sends a chat message | `room_id: string`, `text: string` |

### Trump Selection Phase

| Event | Trigger | Key Payload Fields |
| --- | --- | --- |
| `select_trump` | Dealer picks trump suit (only when trump card is a Wizard) | `player_id: string`, `suit: "hearts"\|"diamonds"\|"clubs"\|"spades"`, `idempotency_key?: string` — answered with `invalid_trump_error` if the sender is not the dealer, trump is not awaiting a declaration, or `suit` is not a suit |

### Bidding Phase

| Event | Trigger | Key Payload Fields |
| --- | --- | --- |
| `place_bid` | Player submits bid | `player_id: string`, `bid: integer (0–round_number)`, `idempotency_key?: string` — answered with `invalid_bid_error` if it is not the sender's turn, bidding is not open, or the bid is not allowed |

### Trick-Playing Phase

| Event | Trigger | Key Payload Fields |
| --- | --- | --- |
| `play_card` | Player plays a card | `player_id: string`, `card: Card` (as in `hand_dealt`), `idempotency_key?: string` — answered with `invalid_play_error` if it is not the sender's turn, trick play is not under way, the card is not in their hand, or the follow-suit rule forbids it |

### Player Drop

| Event | Trigger | Key Payload Fields |
| --- | --- | --- |
| `choose_continue_or_end` | One of the two remaining players answers `continue_or_end_request` | `player_id: string`, `choice: "continue"\|"end"`, `idempotency_key?: string` — `end` from either player ends the game at once; when both have answered `continue`, the voided round is re-dealt for the two of them. Ignored if no decision is pending or `choice` is neither value (there is no error event for it) |

### Sync & Control

| Event | Trigger | Key Payload Fields |
| --- | --- | --- |
| `sync_request` | Client detects a `seq` gap | `player_id: string`, `last_seq_seen: number` — answered exactly like `join_game` |
| `ping` | Client keepalive (every 15 s, and on each Socket.io heartbeat, which background tabs do not throttle) | `client_time: ISO-8601` — answered with `pong`. Once a socket has sent a `ping`, 30 s without another disconnects it (see Idle & Timeout Policy). A client that never pings relies on Socket.io's own heartbeat |

### Game actions: who acts, ordering and session refresh

These rules apply to every game action (`select_trump`, `place_bid`, `play_card`, `choose_continue_or_end`); the session check and ordering also apply to `join_game`, `sync_request` and `leave_game`:

- **The acting player is the socket's user.** The `player_id` in the payload is informational and is ignored; a socket cannot act for someone else.
- **Ordering:** events from one socket are handled one at a time, in the order sent, and actions on one game are applied one at a time across all its players.
- **Session refresh:** before an action, the server validates the socket's session cookie again with `authenticateToken`, which also slides the session's 24-hour idle expiry, so a player who only uses the socket stays logged in. This is throttled per socket: at most once every 5 minutes (connecting counts as a check). If the session has ended or expired, the server sends `session_error` (`fatal: true`, with the failure `code`) and disconnects, and the action is not applied.
- **Could not process:** if the session check cannot run (for example a database error) or the action fails unexpectedly on the server, the action is not applied and the socket gets `session_error` `{ code: "ACTION_FAILED", fatal: false }`; the socket stays connected. The client may resend the action with the same `idempotency_key`: a key is recorded only once its action has been processed.
- **Not a player:** an action from a spectator (or anyone not seated in the game) gets `session_error` `{ code: "SPECTATOR_ACTION_FORBIDDEN", fatal: false }`; the socket stays connected.
- **Outside a game:** an action from a socket that is not in a room with a live game is not applied, but it is answered so the client can recover (for example one still showing a bid panel after a server restart): `game_abandoned` if the user's latest game was abandoned (server restart or time limit); otherwise the action's error with `code: "INVALID_PHASE"` (`invalid_trump_error`, `invalid_bid_error` with `min_bid` and `max_bid` `0` and empty `allowed_bids`, or `invalid_play_error` with empty `legal_cards`). `choose_continue_or_end` has no error event and gets nothing. These replies carry the socket's own `seq`.
- **Once the game has ended** (`game_over` or `game_abandoned`), actions are refused with `INVALID_PHASE`.

## Server → Client Events

The server broadcasts most events to all players in the session. Unicast events (marked **U**) are sent only to the addressed player.

### Lobby & Room

| Event | Broadcast | Key Payload Fields |
| --- | --- | --- |
| `lobby_snapshot` | **U** | `rooms: RoomSummary[]`, `online_users: UserSummary[]` — sent on entering the lobby |
| `rooms_updated` | Lobby | `rooms: RoomSummary[]` |
| `presence_updated` | Lobby | `online_users: UserSummary[]` (users in the lobby, less those on the admin panel: see `set_presence`) — also sent when a lobby user changes their display name |
| `room_snapshot` | **U** | `room_id`, `config: RoomConfig`, `members: MemberSummary[]`, `host_id` — sent on entering a room, and again to every member of an open room when one of them changes their display name (`PATCH /users/me`). A started game keeps the names it started with |
| `host_changed` | Room | `room_id`, `host_id` |
| `room_config_updated` | Room | `room_id`, `config: RoomConfig` — after the host changes config via REST |
| `chat_message` | Room | `room_id`, `sender_id`, `display_name`, `text`, `sent_at: ISO-8601` |
| `room_closed` | Room | `room_id`, `reason: "inactivity"\|"game_finished"\|"empty"\|"host_closed"` — members (including spectators) return to the lobby. `empty`: the last player left an open room; `host_closed`: the host closed it via `DELETE /rooms/{roomId}`; `game_finished`: the 30-second game-over countdown ran out. A `room_closed` after a game is not part of the game's sequence and is not logged: the game is dropped first, so it carries the socket's next `seq` (the game's last `seq` + 1). If every member leaves during the countdown the room closes at once and, with nobody left in it, only the lobby hears (`rooms_updated`) |

### Lobby & Game Flow

| Event | Broadcast | Key Payload Fields |
| --- | --- | --- |
| `user_joined` | All | `user_id`, `display_name`, `avatar_config: AvatarConfig`, `role: "player"\|"spectator"`, `seat_index: integer\|null` (null for spectators), `player_count`, `spectator_count` — sent for players and spectators |
| `user_left` | All | `user_id`, `role: "player"\|"spectator"`, `reason: "voluntary"\|"timeout"`, `player_count`, `spectator_count` — player-drop rules apply only when `role` is `player` and a game is in progress. Then the player is out of the game for good and the drop's consequence follows at once: with 3 or more players left, the voided round is re-dealt at the same round number (`round_started`, `hand_dealt`, ...); with 2, `continue_or_end_request`; with 1, `game_over` (`status: "incomplete"`). `timeout`: a disconnected player did not come back within 2 minutes, or a spectator of a game in progress had no connection to it for 2 minutes (nothing is broadcast while they are away; they are removed from the room and must rejoin to watch) |
| `game_starting` | All | `game_id: string`, `countdown_seconds: integer`, `player_order: string[]` — the host started the game (`POST /rooms/{roomId}/start`). `countdown_seconds` is `0`: the game starts at once. `player_order` is the seat order (join order); seat 1 deals round 1 |
| `game_started` | All | `game_id: string`, `room_id: string`, `round_count: integer`, `bid_rule: "open"\|"uneven"\|"blind"`, `players: PlayerSummary[]` — `PlayerSummary` is `{ user_id, display_name, avatar_config, seat_index }` (`seat_index` 0-based, as in `user_joined`; `avatar_config` is the `AvatarConfig` from the OpenAPI spec, as the player's avatar was when the game started); `spectators: { user_id, display_name, avatar_config }[]`, the room's spectators when the game started, in arrival order. Clients go to the game screen (`/game/{game_id}`) |
| `game_over` | All | `game_id`, `status: "complete"\|"incomplete"`, `final_scores: ScoreEntry[]` (seat order, players still seated), `winner_ids: string[]` — every player tied for the highest score; tied players are co-winners — `closes_at: ISO-8601`, `countdown_seconds: integer` (`30`). `complete`: sent right after the final `round_complete`. `incomplete`: the game ended early after a player drop (one player left, or the last two did not both choose to continue); the round in progress is not scored and `winner_ids` is empty. The room is now COMPLETING: at `closes_at` it closes (`room_closed`, `reason: "game_finished"`) and everyone returns to the lobby. Members may leave sooner with `POST /rooms/{roomId}/leave`; this is not a quit |
| `game_time_warning` | All | `game_id: string`, `ends_at: ISO-8601`, `minutes_remaining: 15`: sent once, 15 minutes before the 3-hour game time limit |
| `game_abandoned` | All | `reason: "server_restart"\|"time_limit"`, `game_id: string` — `time_limit`: broadcast at the 3-hour limit; the game is recorded incomplete with no winner, the room is COMPLETING and closes after the 30-second countdown as after `game_over` (clients show the message and return to the lobby). `server_restart`: the game was lost to a restart; sent as a unicast to a socket that sends `join_game` or a game action afterwards (see Game actions, Outside a game) |
| `player_disconnected` | All | `player_id`, `reconnect_deadline: ISO-8601` — the player's last socket in the room closed (or a player had no socket when the game started); the seat is held until the deadline. Not sent once the game has ended |
| `player_reconnected` | All | `player_id` — the player has a socket in the room again within the window (sent after their `state_snapshot`); clears the disconnect indicator |
| `continue_or_end_request` | All | `remaining_player_ids: string[]`, `decision_deadline: ISO-8601` — a drop left exactly two players; each answers with `choose_continue_or_end` by the deadline, 60 s on. `end` from either player, or no answer from both by the deadline, ends the game (`game_over`, `status: "incomplete"`, recorded with `drop_reason = 'mutual_end'`). Bidding and play wait meanwhile |

### Round & Deal

| Event | Broadcast | Key Payload Fields |
| --- | --- | --- |
| `round_started` | All | `round_number: integer`, `dealer_id: string`, `trump_suit: string\|null`, `trump_card: Card\|null` — `trump_card` is the flipped card, `null` when every card was dealt and nothing is flipped. `trump_suit` is `null` for a Jester, a Wizard (until the dealer declares) and no flip. `Card` is `{ suit: string\|null, rank: integer\|null, type: "suited"\|"wizard"\|"jester" }` (rank 2–14, Ace = 14; Wizards and Jesters have no suit or rank) |
| `hand_dealt` | **U** | `hand: Card[]`, `round_number: integer` — each player gets only their own hand, after `round_started`; never sent to spectators |
| `trump_revealed` | All | `round_number: integer`, `trump_suit: string\|null`, `trump_card: Card\|null`, `trump_source: "flip"\|"declaration"\|null`, `bid_turn: { player_id, deadline } \| null` (whose bid it is first and when the server bids for them, ISO-8601: 2 minutes on, plus 5 s in a round that follows a scored round, while the client shows the last trick and the round summary; `null` under blind bidding), `bid_deadline: ISO-8601 \| null` (blind bidding only: when the server bids 0 for everyone who has not bid, the same 2 minutes plus 5 s; `null` otherwise) — trump is settled for the round and bidding starts. Sent right after the `hand_dealt` events for a suited card (`flip`), a Jester (`trump_suit: null`, `trump_source: null`) and no flip (`trump_card: null`); after the dealer's `select_trump` for a Wizard (`declaration`) |
| `trump_selection_request` | **U** | `player_id` (the dealer), `round_number: integer` — sent only when the turned-up trump card is a Wizard; dealer must respond with `select_trump`. Other players learn of it from `round_started` (`trump_card` is a Wizard, `trump_suit` is `null`) |

### Bidding Phase

| Event | Broadcast | Key Payload Fields |
| --- | --- | --- |
| `bid_request` | **U** | `player_id`, `round_number`, `bids_so_far: BidEntry[]`, `hand_size: integer`, `allowed_bids: integer[]`, `deadline: ISO-8601` (when the server bids for them, as in the `bid_turn` that started this turn) — to the next bidder only, starting left of the dealer; the dealer bids last. Under blind bidding, to every player at once when bidding starts (and again after `state_snapshot` to each who has not bid), with `bids_so_far: []`, every bid from 0 to the round number allowed and the shared `deadline`. `BidEntry` is `{ player_id, bid }`, in bidding order. `allowed_bids` is `0…round_number`, minus the one bid that would make the total equal the trick count when the dealer bids under the uneven rule in round 2 or later (round 1 is exempt) |
| `bid_placed` | All | `player_id`, `bid: integer`, `auto_bid: boolean` (`true` when the bidder's 2 minutes ran out and the server bid for them), `bid_turn: { player_id, deadline } \| null` (the next bidder's turn and deadline; `null` after the last bid, when `all_bids_placed` follows) |
| `blind_bid_placed` | All | `player_id`, `auto_bid: boolean` (`true` when the 2 minutes ran out and the server bid 0 for them) — blind bidding only, instead of `bid_placed`: the player has bid. It never carries the bid: no one else learns it until `all_bids_placed`. At the deadline one is sent per player who had not bid, in bidding order |
| `bid_timer_restarted` | **U** | `bid_turn: { player_id, deadline } \| null`, `bid_deadline: ISO-8601 \| null` (as in `trump_revealed`) — to every player and spectator, one by one (not logged, no seq of its own), when the server could not place an automatic bid (not expected) and gave the bidder (under blind bidding, everyone who has not bid) a fresh 2 minutes; the new `bid_request`(s) follow. Clients replace the countdown's deadline. A client that misses it gets the deadline in its next `state_snapshot` |
| `blind_bid_confirmed` | **U** | `player_id`, `bid: integer`, `auto_bid: boolean` — blind bidding only: the bidder's own bid, to their sockets alone, right after their `blind_bid_placed` |
| `all_bids_placed` | All | `bids: BidEntry[]` — every player has bid, in bidding order; trick play begins. Under blind bidding this is when the bids are revealed, all at once |

### Trick-Playing Phase

| Event | Broadcast | Key Payload Fields |
| --- | --- | --- |
| `play_request` | **U** | `player_id`, `round_number`, `trick_number`, `trick_so_far: PlayEntry[]`, `legal_cards: Card[]` — to the player whose turn it is, never to spectators: the first bidder (left of the dealer) after `all_bids_placed`, the next player clockwise after each `card_played`, and the winner after `trick_complete` when tricks remain. `PlayEntry` is `{ player_id, card: Card }`, in play order. `legal_cards` is the cards in the player's hand the follow-suit rule allows, in hand order. If the player has one card left, the server plays it for them 1.5 s later (`card_played` with `auto_played: true`), whether or not they are connected, unless they play it first |
| `card_played` | All | `player_id`, `card: Card`, `trick_number: integer` (1-based within the round), `current_winner_id: string` (who is taking the trick with the cards played so far, by the trick-winner priority; on the trick's last card, the `trick_complete` winner), `auto_played: boolean` (`true` when the server played the player's last card for them, see `play_request`) |
| `trick_complete` | All | `winner_id: string`, `cards_played: PlayEntry[]`, `trick_number: integer` — right after the trick's last `card_played`. The winner leads the next trick |
| `round_complete` | All | `round_number`, `scores_this_round: RoundScoreEntry[]`, `cumulative_scores: ScoreEntry[]`, `is_final_round: boolean` — right after the round's last `trick_complete`. `ScoreEntry` is `{ player_id, score }` (the running total); `RoundScoreEntry` is `{ player_id, bid, tricks_won, score }` where `score` is the round's score change. Both lists are in seat order. Unless it was the final round, the next round follows at once (`round_started`, `hand_dealt`, ...); the client holds its round summary on screen for a few seconds on its own. After the final round, `game_over` follows |

### Sync, Error & Control

| Event | Broadcast | Key Payload Fields |
| --- | --- | --- |
| `state_snapshot` | **U** | `game_state: GameStateView`, `seq: integer` (replay from `last_seq_seen`) — the recipient's filtered view (`game.toPlayerView(userId)`: own hand only; spectators get `game.toSpectatorView()`), never the server-side `GameState`. Each entry in `game_state.players` also carries `reconnectDeadline` (ISO-8601, the same instant as that player's `player_disconnected.reconnect_deadline`) while their seat is held, and `null` otherwise, so a client that joins or reconnects after a player went away can still count down their seat hold. `game_state.bidTurn` is `{ userId, deadline }` while a player is bidding (whose turn, and when the server bids for them), `null` otherwise (and always under blind bidding); `game_state.bidDeadline` is the blind bidding deadline while blind bids are being taken, `null` otherwise. Each entry in `game_state.players` carries `hasBid` (whether they have bid this round); while blind bids are being taken, `bid` is `null` for everyone but the viewer (and for everyone in a spectator's view). `game_state.spectators` lists who is watching, as `{ userId, displayName, avatarConfig }` in arrival order, consistent with `seq` (later `user_joined` / `user_left` with `role: "spectator"` keep it current). Each entry in `game_state.tricksSoFar` carries `currentWinnerUserId`: who is taking that trick so far (its winner once complete). `seq` is the game seq the view reflects. Sent when a socket connects while its user is in a room with a game in progress, to a spectator who joins a game in progress (instead of `room_snapshot`), and in reply to `join_game` and `sync_request` (then followed by the replayed events). If it is the recipient's turn to declare trump, bid or play, the matching `trump_selection_request`, `bid_request` or `play_request` follows it. While the last two players decide, the pending `continue_or_end_request` follows it (to everyone, with the original deadline). Once the game is over (room COMPLETING), `game_over` or `game_abandoned` follows it, so the client can show the result |
| `pong` | **U** | `server_time: ISO-8601` — the reply to `ping` |
| `invalid_play_error` | **U** | `player_id`, `code: string`, `reason: string`, `legal_cards: Card[]` — `code` is `NOT_YOUR_TURN`, `CARD_NOT_IN_HAND` (including anything that is not a card), `ILLEGAL_CARD` (follow-suit) or `INVALID_PHASE` (no trick in play). `legal_cards` is what the sender may play now: empty when it is not their turn |
| `invalid_bid_error` | **U** | `player_id`, `code: string`, `reason: string`, `min_bid: integer`, `max_bid: integer`, `allowed_bids: integer[]` — `code` is `NOT_YOUR_TURN`, `INVALID_BID` (out of range, not an integer, or blocked by the uneven rule), `ALREADY_BID` (also a second blind bid: a bid cannot be changed) or `INVALID_PHASE` (not bidding now). Under blind bidding there is no `NOT_YOUR_TURN`. `allowed_bids` is empty when it is not the sender's turn |
| `invalid_trump_error` | **U** | `player_id`, `code: string`, `reason: string` — a refused `select_trump`: `code` is `NOT_YOUR_TURN` (not the dealer), `INVALID_SUIT` or `INVALID_PHASE` (no declaration pending) |
| `session_error` | **U** | `code: string`, `message: string`, `fatal: boolean`, `reason?: string` — `code: "SESSION_INVALIDATED"` (fatal) is sent to every socket on a session that a newer login, a password reset, a logout or a password / passphrase change (`PATCH /users/me`) has ended, with `reason` `"displaced"`, `"password_reset"`, `"logout"`, `"credential_change"` or `"admin_reset"` (an admin credential reset) so the client can say which, and the socket is then disconnected (on connect with an already-ended session, `reason` is the recorded one, and absent for sessions ended before reasons were recorded); `code: "REAUTH_REQUIRED"` (fatal) is sent on connect when the session is within 24 hours of its 30-day cap and the user is not reconnecting to a game in progress; `code: "ACTION_FAILED"` (not fatal) when a game action could not be processed (see Game actions) |

## Event Sequencing & State Transitions

The table below maps each GSM state to the events that drive entry, the client events valid in that state, and the exit event that signals the transition.

| GSM State | Entry Event (Server) | Valid Client Events | Exit Event (Server) |
| --- | --- | --- | --- |
| `LOBBY` | `user_joined` | &#32;`leave_game` | `game_starting` |
| `DEALING` | `game_started` / `round_started` | — | `hand_dealt` (all players) |
| `BIDDING` | `all_bids_placed` pending; `bid_request` per player (all at once under blind bidding) | `place_bid` | `all_bids_placed` |
| `PLAYING` | `all_bids_placed` | `play_card` | `round_complete` |
| `SCORING` | `round_complete` | — | `round_started` or `game_over` |
| `GAME_OVER` | `game_over` | `leave_game` (or `POST /rooms/{roomId}/leave`) | `room_closed` (`game_finished`) after the 30-second countdown |

**Server restart.** A restart loses every game in memory. Before accepting traffic, the startup cleanup records each in-progress game as incomplete (`drop_reason = 'server_restart'`) and closes its room, so a reconnecting client is placed in the lobby (`lobby_snapshot`). A client that was showing the game and sends `join_game` (as it does on reconnect) or a game action gets `game_abandoned` (`reason: "server_restart"`, unicast) and tells the player what happened. There is no valid client event in response; the game cannot be resumed.

**Game time limit.** A game may run for at most 3 hours from `game_started`. At 2 h 45 min the server broadcasts `game_time_warning`. At 3 hours it broadcasts `game_abandoned` (`reason: "time_limit"`) from whatever non-terminal state the game is in, and the game is recorded as incomplete with no winner, exactly as for a server restart. Clients return to the lobby.

### Ordering Guarantees

- The server never emits two events for the same session simultaneously; they are serialised and `seq`-stamped before delivery.
- Clients must buffer events received during a network hiccup and apply them in `seq` order after reconnection.
- A client that receives `seq N+2` without `seq N+1` emits `sync_request` immediately; the server replies with `state_snapshot` replaying from `last_seq_seen`.

### Error Recovery

1. **Invalid action:** Server emits `invalid_play_error`, `invalid_bid_error` or `invalid_trump_error` (unicast). State does not change; the client re-enables the relevant UI.
2. **Fatal session error:** Server emits `session_error` with `fatal: true`. The client disconnects and shows a re-join prompt.
3. **Reconnect:** Client sends `join_game` with `last_seq_seen` within the 2-minute window. Server validates the session, emits `state_snapshot` (the player's own view, so they resume exactly where they left off), replays any events with `seq > last_seq_seen`, and broadcasts `player_reconnected`.

## Room & Session Management Events

### Lifecycle Summary

| Phase | Who | Event | Notes |
| --- | --- | --- | --- |
| Connect | Client | *(WebSocket upgrade, no event)* | The browser sends the signed HTTP-only session cookie with the handshake (`withCredentials: true`). The server verifies the cookie and calls `authenticateToken` (the same check as REST `requireAuth`). On failure it emits `session_error` (`code` = the failure code, e.g. `UNAUTHORIZED` or `SESSION_INVALIDATED`, `fatal: true`) and disconnects. If the session is within 24 hours of its 30-day cap and the user is not reconnecting to a game in progress, it emits `session_error` (`code: "REAUTH_REQUIRED"`, `fatal: true`) and disconnects. A user flagged for a forced credential change gets `code: "CREDENTIAL_CHANGE_REQUIRED"` (fatal) |
| Session ended elsewhere | Server → Client | `session_error` | When a newer login, a password reset, a logout or a password / passphrase change ends a session, every socket using it receives `code: "SESSION_INVALIDATED"` (`fatal: true`, `reason`: `"displaced"`, `"password_reset"`, `"logout"`, `"credential_change"` or `"admin_reset"`) and is disconnected. A `credential_change` also reaches the device that made the change, whose old session was replaced: that client checks `GET /users/me` with its new cookie and, if it succeeds, reconnects instead of signing out. The auth routes publish the ended session ids in-process once their transaction commits; the socket layer subscribes. Single-instance only |
| Join | Client → Server | `join_game` | Server uses the session bound at connect (`socket.data.userId`); assigns seat |
| Seat confirmed | Server → Client | `user_joined` (broadcast) | All room members receive the newcomer's info and role |
| Leave (intentional) | Client → Server | `leave_game` (or `POST /rooms/{roomId}/leave`) | The player has quit. Server broadcasts `user_left` with `reason: "voluntary"`; in a game, player-drop rules apply, the player's sockets return to the lobby, and they cannot rejoin the game as a player (joining as a spectator is allowed). After the game is over (COMPLETING) leaving is not a quit |
| Disconnect detected | Server → All | `player_disconnected` | The player's last socket in the room closed, or a client that pings sent no `ping` for 30 s (the server disconnects it). Only for a player still seated in a game being played. Seat held; 2-minute reconnection window starts. A player with no socket in the room when the game starts is treated the same way |
| Reconnect (within window) | Client → Server | Socket connect; then `join_game` with `last_seq_seen` | On connect the server sends `state_snapshot` and the pending prompt, then broadcasts `player_reconnected`. `join_game` then gets a second `state_snapshot` with the missed events replayed |
| Window expires | Server → All | `user_left` | `reason: "timeout"`; treated as a quit (the member is marked left), player-drop rules apply |

### Spectator Mode

Spectators join a room with `POST /rooms/{roomId}/join` (`role: "spectator"`), before or during the game; their socket is then moved into the room (`room_snapshot` before the game, `state_snapshot` with the spectator view during it). A socket equivalent (`join_game` with `role: "spectator"`) is not built yet: `join_game` only resyncs the socket's current room. The server:

- Sends them all broadcast events.
- Never sends `bid_request`, `play_request`, or `hand_dealt` to them.
- Rejects any action events (`select_trump`, `place_bid`, `play_card`) with `session_error` code `SPECTATOR_ACTION_FORBIDDEN` (`fatal: false`).

Spectator joins and leaves are broadcast to the room like players': `user_joined` / `user_left` with `role: "spectator"`. During a game they are part of the game's `seq` and event log like any other broadcast. A spectator leaving never triggers player-drop rules.

### Idle & Timeout Policy

| Condition | Timeout | Server Action |
| --- | --- | --- |
| No `ping` from client | 30 s | Treated as a disconnect: `player_disconnected`, then the 2-minute reconnection window. Socket.io does not reconnect a socket the server closed, so the client reconnects it itself (1 s, doubling to 30 s) unless a fatal `session_error` came first; on connect the server places it where the user is now (game, room or lobby) |
| Disconnected player does not rejoin | 2 min after `player_disconnected` | `user_left` (timeout), then the player-drop rules |
| A player does not bid | 2 min after their bidding turn starts (`bid_turn.deadline`) | The server bids for them: 0, or 1 when 0 is the dealer's forbidden bid under uneven bidding (`bid_placed`, `auto_bid: true`). Runs whether or not they are connected, separately from the reconnection window; a re-deal starts a fresh turn. The first bidder of a round that follows a scored round gets 5 s more (the client's end-of-round pause, `ROUND_END_HOLD_MS`). A `place_bid` from that player arriving within 10 s after the bid placed for them is dropped without `invalid_bid_error`. Deadlines are server instants: clients count down by the server's clock, estimated from each envelope's `timestamp` |
| Blind bidding: players have not all bid | 2 min after bidding starts (`bid_deadline`; plus 5 s in a round after a scored round) | The server bids 0 for each player who has not bid (`blind_bid_placed`, `auto_bid: true`, in bidding order), then `all_bids_placed` reveals every bid. Runs whether or not they are connected; a re-deal discards the bids placed and starts a fresh 2 minutes. A late `place_bid` from one of them within 10 s is dropped without an error |
| The last two players do not both answer `continue_or_end_request` | 60 s after it | Treated as end: `game_over` (`status: "incomplete"`) |
| Game running | 2 h 45 min after `game_started` | `game_time_warning` |
| Game running | 3 h after `game_started` | `game_abandoned` (`reason: "time_limit"`) |
| Host of an open room has no connected socket | 120 s | The host role passes to the connected player with the lowest join order (`host_changed` to the room, `rooms_updated` to the lobby). The old host stays a member and returns as a regular player. If no other player is connected, nothing changes. Reconnecting within the 120 s keeps the role |

Bidding is the only turn with a timer (above). The game waits for a player to declare trump or play a card; a player who is disconnected is handled by the reconnection window, and a player's last card is played for them (`card_played`, `auto_played`).
