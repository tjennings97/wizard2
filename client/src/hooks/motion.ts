import { createContext, useContext, useEffect, useState } from 'react';

/**
 * Helpers for the game's event animations (docs/design/animation-transitions.md). The CSS does the
 * motion; these decide whether an element animates at all, and drive the one number animation
 * (score count-up) that CSS can't do.
 */

/** --duration-dramatic, for the score count-up (the one duration JS drives). */
export const COUNT_UP_MS = 600;

/**
 * False while the board shows a restored state (state_snapshot) rather than live events: then
 * nothing animates in ("Never animate during reconnection").
 */
export const MotionContext = createContext(true);

/**
 * Whether an element should play its entrance animation: decided once, when it mounts. Key the
 * element by what it shows so a change remounts it (and animates) while the board is live.
 */
export function useEnter(): boolean {
  const live = useContext(MotionContext);
  const [animate] = useState(live);
  return animate;
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Counts from 0 up (or down) to `target` over COUNT_UP_MS after `delayMs`, easing out. Returns the
 * value to show and whether it has finished. Shows `target` at once when not `enabled` or when the
 * user prefers reduced motion.
 */
export function useCountUp(target: number, delayMs: number, enabled: boolean): [number, boolean] {
  const [state, setState] = useState(() => (enabled && !prefersReducedMotion() ? { value: 0, done: false } : { value: target, done: true }));
  useEffect(() => {
    if (state.done) return;
    const start = performance.now() + delayMs;
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - start) / COUNT_UP_MS));
      const eased = 1 - (1 - t) ** 3;
      setState({ value: Math.round(target * eased), done: t >= 1 });
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // Runs once per mount: the row is keyed by its round, so a new result is a new count.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return [state.value, state.done];
}

/**
 * Keeps something mounted for `exitMs` after `open` goes false, so it can play its exit animation.
 * `leaving` is true during that time.
 */
export function usePresence(open: boolean, exitMs: number): { mounted: boolean; leaving: boolean } {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const t = setTimeout(() => setMounted(false), prefersReducedMotion() ? 0 : exitMs);
    return () => clearTimeout(t);
  }, [open, exitMs]);
  return { mounted: open || mounted, leaving: !open && mounted };
}
