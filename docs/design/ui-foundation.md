# Wizard — UI Foundation Brief

## Design Philosophy

Wizard is a classic card game with real depth — the UI should feel like a premium digital card game, not a generic SaaS dashboard. Think **a medieval hall at night: illuminated-manuscript frames, gold leaf, heraldic blue and crimson around a royal-blue table** — but fully modern: clean hierarchy, smooth transitions, and legible at a glance. The ornament lives on frames, buttons, the logo and the cards; bids, scores and status lines stay plain and readable.

**Three principles to hold throughout the build:**

1. **The game is the hero.** Every non-game screen (lobby, auth, admin) should feel like a quiet anteroom to the table. Reduce visual noise outside the game board so the board itself feels like an event.
2. **State is always visible.** Your flows are event-driven and real-time. The UI must never leave a player wondering whose turn it is, what the trump suit is, or how many tricks they need. Information hierarchy > decoration.
3. **Feedback is immediate.** Cards dim when unplayable. Bids lock in with a satisfying confirmation. Trick resolution has a brief animation beat. Small moments of polish make a card game feel alive.

## Color System

The palette is medieval heraldry in the colours of the original Wizard card box: azure (royal blue), gules (crimson), or (gold leaf) and argent (vellum white), with navy as the night. It takes the box's colours only, never its logo lettering or card illustrations. Keep it dark-first, because the game is played in the evening, in short bursts, often on a phone: a navy hall with gilt-framed panels around a bright blue table.

All tokens below are defined once in `client/src/styles/tokens.css`; component rules use the variables, never raw values. The accent keeps the token name `--accent-gold`.

**Light variant and theme choice.** Players choose Device (the default), Light or Dark on the Profile page; the choice is per device, in `localStorage` (`wizard:theme`, absent = Device). `client/public/theme-init.js`, a blocking same-origin script in `<head>` (the CSP allows no inline scripts), puts the resolved theme on `<html data-theme>` before first paint, follows the device's setting live while the choice is Device, and sets the browser-chrome `theme-color`. `tokens.css` keys the light palette on `[data-theme='light']`, with a `prefers-color-scheme: light` fallback for the moment before the script runs; the two light blocks must stay in step. Dark is the default theme. The light palette swaps the same roles for vellum panels on parchment (`--bg-base: #ece3cc`, `--bg-surface: #faf4e4`, `--bg-elevated: #f1e7cf`, text `#1d1a2e` / `#5b5470`). Bright gold can't be read as text on vellum, so the flat accent darkens to an ink gold `#7a5a10` (white text on a flat gold fill); gold leaf keeps its bright gradient with dark text. Feedback colours darken the same way. The blue table stays the same in both.

**Background layers (dark-first)**

- `--bg-base: #0b1a3a` — deep navy, the page
- `--bg-surface: #12285a` — slightly lighter, for panels and modals
- `--bg-elevated: #1a3570` — inputs, button plaques, active elements
- `--bg-notice: #3a3416` — banners and one-off notices (a gold tint)

**Gold**

- `--accent-gold: #e2b53e` — flat gilt for text, borders, active state and flat fills; navy text on it (`--text-on-accent: #0b1a3a`, 8.9:1)
- `--accent-gold-hover: #f0c95a` — lighter on hover
- The logo uses its own gold leaf (`--logo-gilt-*`): the same as `--gilt` on navy, darker in light mode (`#9a6f15` → `#5e450b`, ≥ 3:1 on parchment) where bright gilt would vanish.
- Gold leaf: `--gilt-hi: #f6dc8a` → `--gilt: #d9ad3c` → `--gilt-lo: #8f6a1c`, a vertical gradient for primary buttons, the logo and the turn pill, edged in `--gilt-edge: #3a2a08`. Text sits on the middle stop: `--text-on-gilt: #1b1406` (8.7:1 on `--gilt`)
- `--gold-rule: #c99a2e` — the double rule around panels, modals and secondary buttons
- `--drop-cap: #ff6a5c` — the illuminated first letter of a panel heading (large text; 5:1 on `--bg-surface`)

**Table**

- `--felt: #1a56b8` — royal-blue felt with a faint gold lozenge (diamond) pattern (`--felt-line`)
- `--rail: #3a2414` — dark wood rail; `--rail-trim: #d9ad3c` — the gilt band around it
- `--felt-text: #ffffff`; `--felt-red: #ffd4cf` — a red suit named on the felt (≥ 4.5:1)

**Suit colors** (use sparingly — on card faces and trump indicators only)

- `--suit-spades: #eef3ff` — near-white
- `--suit-hearts: #ff6a5c` — crimson, lightened for dark surfaces
- `--suit-diamonds: #ff6a5c` — same red (standard)
- `--suit-clubs: #eef3ff` — near-white
- `--suit-trump-indicator: #e2b53e` — gold border/glow when suit is trump

These suit colours are for dark surfaces. Card faces are vellum, so faces use their own ink: `--card-face: #fbf6ea`, `--card-ink: #15120c` (spades, clubs) and `--card-red: #b3241c` (hearts, diamonds; 6.1:1 on vellum), with a thin inner rule `--card-rule`. Wizards have azure ink in a gilt ring with a gold glow (`--wizard-border`, `--wizard-ink: #1d4fa8`); Jesters the same azure ink in an azure ring with no gilt (`--jester-border`, `--jester-ink: #1d4fa8`), lettered E so they cannot be mistaken for a red Jack.

**Text**

- `--text-primary: #f3f6ff` — near-white, main text
- `--text-secondary: #9fb3d9` — muted periwinkle, labels and metadata
- `--text-disabled: #4b5f8a` — dimmed cards, inactive controls

**Feedback**

- `--color-success: #3fc27a` — exact bid hit, round won
- `--color-danger: #ff5a4e` — bid miss, invalid play (borders, rings and large marks)
- `--color-warning: #ff9f2e` — disconnect timer (2-minute countdown); orange so it doesn't read as gold
- `--color-danger-text: #ff8a80` — red text on dark surfaces (errors, field errors)
- `--color-danger-fill: #b3241c` → `--color-danger-fill-hi: #d23a2f` — the Danger button's crimson gradient (white text ≥ 4.8:1)
- `--color-info: #6fb6ff` — the info toast's accent
- `--turn: #6fb6ff` (light: azure `#1d4fa8`, 7.0:1 on vellum), with `--turn-glow` / `--turn-glow-dim` — the seat whose turn it is (border, avatar ring and its glow) and the bar on their scoreboard row; azure, so it stands apart from the gold border of your own seat. `--turn-halo` (navy; white in light) outlines the turn seat's border so the half that sits over the azure felt doesn't blend into it

**Border**

- `--border-subtle: #24407a` — dividers, card outlines at rest
- `--border-active: #e2b53e` — selected card, active input

## Typography & Spacing

**Fonts**

Three faces, from one family plus Inter:

- **Display: Cinzel Decorative** (Google Fonts, 700) — the logo, page titles (`h1`), the win screen and the illuminated first letter of panel headings. Carved Roman capitals with a few medieval flourishes.
- **Heading: Cinzel** (Google Fonts, 600/700) — section headings (`h2`), button labels, the "your turn" pill and Wizard/Jester card labels, where the decorative cut's flourishes would crowd small text.
- **UI: Inter** (Google Fonts) — everything else: body, chat, scores, names, inputs. Legible at small sizes.

```css
--font-display: 'Cinzel Decorative', 'Cinzel', Georgia, serif;
--font-heading: 'Cinzel', Georgia, serif;
--font-ui: 'Inter', system-ui, sans-serif;
```

**Type scale**

| Role | Size | Weight | Font |
| --- | --- | --- | --- |
| Logo / Win screen | 2.5rem | 700 | Cinzel Decorative |
| Page title | 1.5rem | 700 | Cinzel Decorative |
| Section heading | 1.25rem | 700 | Cinzel |
| Button label | 0.875rem | 700 | Cinzel |
| Body / chat | 1rem | 400 | Inter |
| Label / metadata | 0.875rem | 500 | Inter |
| Badge / tiny | 0.75rem | 600 | Inter |

**Spacing system**

Base unit: **8px**. Use only multiples: `4, 8, 12, 16, 24, 32, 48, 64px`. Assign to CSS variables:

```css
--space-1: 4px;
--space-2: 8px;
--space-3: 12px;
--space-4: 16px;
--space-6: 24px;
--space-8: 32px;
--space-12: 48px;
--space-16: 64px;
```

Rule of thumb: padding inside a card or panel = `--space-6`. Gap between sibling cards = `--space-4`. Page margins = `--space-8` on desktop, `--space-4` on mobile.

**Border radius**

- Cards: `8px` — a slight softening, not bubbly
- Buttons: no radius; cut corners instead (`--notch: 6px`, a `clip-path` octagon)
- Badges / chips: `999px` (pill)
- Modals / panels: `4px` — near-square, like a manuscript frame

## Core Components

Define these once, reuse everywhere. Build them as your first components before any screen.

**1. Button**

Buttons are plaques: cut corners (`clip-path`), labels in Cinzel 700, letter-spaced. The frame is drawn with inset shadows, since `clip-path` would cut a border's corners and any outline; focus shows as a 3px inset ring in the label colour.

- **Primary** — gold leaf (the `--gilt` gradient), dark text (`--text-on-gilt`), a dark gilt edge and a faint bevel. On hover a band of light (the glint) sweeps across once. Use for: Start Game, Continue.
- **Secondary** (the default) — a raised plaque (`--bg-elevated`) with a gold double rule (`--gold-rule`), gold text. Use for: Leave Room, Cancel.
- **Ghost** — no plaque, muted text (`--text-secondary`). Use for: View Scoreboard, toggle spectator.
- **Danger** — crimson gradient with a gold rule, white text, like a wax seal. Use for: Quit Game, Admin revoke.
- All buttons: `padding: 10px 20px`, `font-size: 0.875rem`, at least 44×44px. Press sinks the plaque 1px and darkens it, like a stamp; hover brightens gold and crimson plaques rather than swapping their colour, and turns a secondary plaque's fill (centre and frame spacer together, via `--plaque-fill`) to the opaque `--bg-plaque-hover`. A ghost button's hover fill is `--bg-hover` (`--bg-elevated` on navy; a darker parchment `#e5d9b8` in light, where `--bg-elevated` would barely differ from the page, still 4.5:1 under ink-gold text). Items in a menu (the account menu, the game's ⋯) use `--bg-menu-hover` instead (`#11264f` on navy, `#dccda5` in light), since the menu itself is `--bg-elevated`; Leave game keeps its warning colour while hovered. The lobby's account avatar also gets a 2px gold ring while hovered or while its menu is open, and an open menu's toggle stays gold while hovered.
- Not plaques: ghost and link buttons, the cards in a hand, avatar tiles and the toast's close button. They drop the cut corners, frame and press-darkening, and show a normal 2px gold focus outline.
- Disabled state: `opacity: 0.4`, `cursor: not-allowed`. Never remove the button from the DOM — just disable it.

**2. Card (playing card)**

The most important component in the app.

- Size: `80x112px` at rest. Scale to `60x84px` for tight hands (the hand below 900px).
- Front: vellum bg (`--card-face`) with a thin inner rule, suit symbol top-left and bottom-right, rank center-large.
- Back: royal blue with a gold lozenge pattern and a gilt double edge, all CSS (no image dependency).
- Playable: full opacity, lift on hover (`transform: translateY(-8px)`).
- Unplayable: `opacity: 0.35`, no hover, `cursor: not-allowed`.
- Tapped: one tap plays a card, with no confirm step. The card leaves the hand for the table at once, while the server confirms it; a refused card comes back and flashes red (animation-transitions.md, `card_played`). Selected, `border: 2px solid var(--accent-gold)` and lifted, is only the fallback for a tap with no trick on the table to join, or a play left unanswered while the connection is down.
- Wizard card: gilt ring with a gold glow, azure ink, label WIZARD in Cinzel, a star (✦) in the top-right corner.
- Jester card: azure ring and ink (the Wizard's ink, with a faint azure wash instead of the gilt ring and gold glow), a large E in Cinzel with E in the corners, label JESTER, a crescent (☾) in the top-right corner. The corner charge drops on small cards with the label.

**Hand (stacked fans)**

Up to 20 cards without scrolling, one tap to play (decided 2026-12-08; demo in the PR that built it):

- **Rows of 7** at every screen width, filled in order: 20 cards are 7, 7 and 6; 9 cards are 7 and 2. Each row is centred, on a gentle arc (outer cards tilted up to 4°, dipping 5px).
- **Left to right**, cards always overlap by a fifth of their width (each shows 48px of a 60px card, 64px of an 80px one), closing up only to fit a full row. On a 375px phone a full row shows 47px of each card, so every card is a tap target at least 44px wide. Below 375px (under the supported minimum) a full row may close up further rather than start a fourth row.
- **Rows** overlap from the bottom: each row covers the one above only below its centre rank, so the full letter or number shows. A covered card shows its top 56px (60×84) or 72px (80×112), about 3px below the rank's ink. 20 cards on a phone stand about 210px tall.
- Later cards lie on top (right over left, lower rows over upper). A card with keyboard focus comes to the front so its focus ring shows. Lift on hover works as for any card; the arc's tilt is the separate `rotate` property, so the slide when a card leaves (FLIP) and the lift compose with it.

**Panels and modals**

- Gold double rule (`4px double var(--gold-rule)`). Panels add a gilt diamond stud at each corner (one pseudo-element, masked to four diamonds). Modals scroll, which would clip studs, so they keep the rule only.
- A panel's or modal's opening `h2` starts with an illuminated capital: the first letter in Cinzel Decorative, 1.45em, `--drop-cap`.

**3. Input field**

- Bg: `--bg-elevated`, border: `--border-subtle`, radius `6px`, padding `10px 14px`.
- Focus: border → `--accent-gold`, glow `box-shadow: 0 0 0 3px var(--accent-gold-glow)`.
- Error: border `--color-danger`, message below in `0.75rem`.

**4. Player avatar chip**

Used in lobby, room player list, and game board seats.

- Circle `40px`, color/image from avatar spec.
- Username label below in `0.75rem --text-secondary`.
- Status ring: azure = current turn, green = connected, red = disconnected.
- Host crown icon overlaid top-right when player is host.

**5. Scoreboard row**

- Columns: Avatar+Name, Bid, Won, Delta, Cumulative.
- Active player row: `3px solid var(--accent-gold)` left border.
- Exact bid delta in `--color-success`; over/under in `--color-danger`.
- Sticky header, scrollable body when more than 5 players.

**6. Toast / notification**

- Top-center, slides in, auto-dismisses after 3s.
- Variants: info (blue), success (green), warning (orange), error (red).
- Use for: invalid card rejection, disconnect notice, host transfer alert.

## Screen-by-Screen Guidance

Key design decisions for each of your 10 flows, based on what matters most per screen.

**Auth (Flow 1)** Center-column layout, max-width `400px`. Dark bg with a faint gold lozenge pattern (CSS, not an image). Logo in gold-leaf Cinzel Decorative top-center. Single visible form at a time — Login, Register, or Reset, toggled by text links not tabs. The forced credential change screen should look like a warning: amber banner at top, same form layout below.

**Lobby (Flow 2)** Two-panel layout: room list (left, \~65%) + presence sidebar (right, \~35%). Room cards show: room name, host avatar, player count (e.g. "3/6"), and a Join button. A user already in a game sees those controls disabled, with the reason as visible text (not a tooltip: phones can't hover); a full or started room says so on its card. Room summaries carry no host name or avatar yet, so cards show the room code instead. Empty state: centered illustration + "No rooms open — create one?" CTA. Real-time updates animate in (fade/slide), don't flash the whole list.

**Room / Pre-Game (Flow 3)** Player list is the hero — show avatars large, in join order. Host sees controls in a panel on the right (round count selector + bid rule toggle + Start Game button). Non-host sees the same panel grayed with "Waiting for host…". Chat sits below the player list. The 10-minute room timeout should show a countdown badge once under 2 minutes remain.

**Trump Determination (Flow 4)** This is a quick transition moment, not a full screen. Show a modal or overlay: the flipped card large in the center, trump suit indicator updating. The dealer's suit-selection prompt is a simple 4-button grid (♠ ♥ ♦ ♣). Others see a spinner + "Waiting for dealer to choose trump." Resolve in under 2 seconds visually.

**Bidding Phase (Flow 5)** The game board stays visible behind a bidding panel. Show each player's seat and a "?" chip until their bid is locked. The active bidder sees a number picker (0 to N), large and touch-friendly; one tap on a number places the bid (no confirm button), and the picker waits, that number lit, until the server answers. Uneven rule (round 2 onward): grey out the forbidden number, with the reason as visible text under the picker (not a tooltip: phones can't hover). Scoreboard strip visible at top showing round number and bids so far.

**Trick Phase (Flow 6)** This is the core loop — invest design time here. Layout: player hand at the bottom, trick play area (table center), other players' seats around the edges showing card-back stacks (count visible). The active player's turn is announced with an azure candle-glow pulse on their seat + a gold-leaf "Your turn" pill that glows gold on the same rhythm. Played cards animate to the center table. Invalid play: card snaps back with a brief red flash + toast.

**Round End / Scoring (Flow 7)** Full-screen modal overlay (not navigation). Shows each player in a results table: bid, won, delta (colored), new cumulative. Animate the delta numbers counting up. "Next Round" happens automatically — show a 3-second countdown so players can read the scores before it clears.

**Game End (Flow 8)** Celebration moment — winner(s) get visual emphasis (gold crown, name in Cinzel Decorative, confetti burst). Full scoreboard below as a round-by-round table: one column per player, each cell the running total with bid/won and the round's change beneath it on phones (on one line from 640px), so four players fit at 375px. With more players the table scrolls sideways: the Round column stays in place, and a shadow at the edge shows there are more columns. The in-game scoreboard's Round by round view is the same table. 30-second countdown timer at the bottom: "Returning to lobby in 0:28…" with a Leave Now button for impatient players.

**Player Drop (Flow 9)** Disconnect state: that player's seat dims, a disconnect icon replaces their avatar, and a 2-minute timer badge counts down on their seat. If the game pauses for their turn, show a "Game paused — waiting for reconnect" banner. The continue-or-end prompt (2-player scenario) is a modal with a 60s countdown — both players must see it and respond.

**Admin Panel (Flow 10)** Simple and functional — this is not a showcase screen. White-ish surface on dark bg. Two tabs: Invites and Users. Invite table is clean data: code (monospace), label, status badge (pill: pending/accepted/expired/revoked), expiry, revoke button. New invite generation is a side panel or modal. Role upgrade requires a confirmation step — destructive actions always need two clicks.
