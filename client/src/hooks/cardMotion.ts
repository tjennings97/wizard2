import { prefersReducedMotion } from './motion';

/**
 * Card movement on the board (docs/design/animation-transitions.md: card_played, trick_complete),
 * with the Web Animations API: a card is drawn at its final place, then animated from where it
 * came from (FLIP). Durations and curves are read from the tokens in styles/tokens.css.
 */

/** A box in page coordinates (stable across scrolling, unlike getBoundingClientRect). */
export interface PageRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function pageRect(el: Element): PageRect {
  const r = el.getBoundingClientRect();
  return { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height };
}

const centre = (r: PageRect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** A duration token (e.g. --duration-slow) in milliseconds. */
export function cssMs(name: string): number {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (v.endsWith('ms')) return parseFloat(v);
  if (v.endsWith('s')) return parseFloat(v) * 1000;
  return 0;
}

function cssEase(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || 'ease';
}

/** Whether to move cards at all: not under reduced motion, and only where WAAPI exists. */
export function canMoveCards(): boolean {
  return !prefersReducedMotion() && typeof Element !== 'undefined' && 'animate' in Element.prototype;
}

/** The pause that lets players read a finished trick, and how long the winner's ring holds. */
const TRICK_READ_MS = 400;
const RING_HOLD_MS = 600;

/**
 * The trick_complete sequence, in ms from the moment the trick is won (when the last card has
 * only just started to travel, or, if it was yours, set off as you tapped it): the card lands, a
 * pause, the winner's ring, the sweep to the winner, the fade.
 */
export function trickTimeline() {
  const fast = cssMs('--duration-fast');
  const flight = cssMs('--duration-card-travel');
  const land = cssMs('--duration-card-land');
  const dramatic = cssMs('--duration-dramatic');
  const landed = flight + land;
  const ring = landed + TRICK_READ_MS;
  const sweep = ring + fast + RING_HOLD_MS;
  const arrive = sweep + dramatic;
  return { fast, flight, land, dramatic, landed, ring, sweep, arrive, end: arrive + fast };
}

/**
 * Plays a card's arrival at its place on the table: from `from` (a hand card or a seat), it travels
 * there shrinking to 0.9, then lands with a small spring back to full size.
 */
export function travel(el: HTMLElement, from: PageRect): Animation | null {
  const to = pageRect(el);
  if (!to.w || !from.w) return null;
  const a = centre(from);
  const b = centre(to);
  const scale = Math.min(2, Math.max(0.4, from.w / to.w));
  const t = trickTimeline();
  return el.animate(
    [
      { transform: `translate(${a.x - b.x}px, ${a.y - b.y}px) scale(${scale})`, easing: cssEase('--ease-standard') },
      { transform: 'scale(0.9)', offset: t.flight / t.landed, easing: cssEase('--ease-spring') },
      { transform: 'none' },
    ],
    { duration: t.landed },
  );
}

/** A card with nowhere to travel from (its player has left): it settles in place. */
export function settle(el: HTMLElement): Animation {
  return el.animate(
    [
      { opacity: 0, transform: 'scale(0.85)' },
      { opacity: 1, transform: 'none' },
    ],
    { duration: cssMs('--duration-slow'), easing: cssEase('--ease-spring') },
  );
}

/**
 * Sweeps a trick card into the winner's seat after `delay`: it accelerates there over
 * --duration-dramatic, then fades over --duration-fast and stays hidden. `from` is the card's
 * resting place; with no `to` (the winner has left) it only fades.
 */
export function sweep(el: HTMLElement, from: PageRect, to: PageRect | null, delay: number): Animation {
  const t = trickTimeline();
  let moved = 'scale(0.6)';
  if (to) {
    const a = centre(from);
    const b = centre(to);
    moved = `translate(${b.x - a.x}px, ${b.y - a.y}px) scale(0.6)`;
  }
  // `forwards`, not `both`: until it starts, the card's own arrival must keep playing.
  return el.animate(
    [
      { transform: 'none', opacity: 1, easing: cssEase('--ease-accelerate') },
      { transform: moved, opacity: 1, offset: t.dramatic / (t.dramatic + t.fast), easing: cssEase('--ease-standard') },
      { transform: moved, opacity: 0 },
    ],
    { duration: t.dramatic + t.fast, delay, fill: 'forwards' },
  );
}

/**
 * FLIP for a card that moved inside the hand (a card before it was played): it slides from its
 * old place to the new one over --duration-normal.
 */
export function slide(el: HTMLElement, from: { x: number; y: number }, to: { x: number; y: number }): Animation | null {
  const dx = from.x - to.x;
  const dy = from.y - to.y;
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return null;
  return el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
    duration: cssMs('--duration-normal'),
    easing: cssEase('--ease-standard'),
  });
}
