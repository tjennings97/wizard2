import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { SpectatorView } from '../context/GameContext';
import { AVATAR_SIZE, Avatar } from './Avatar';

/**
 * The spectators' heads around the table, like an audience in the stands (docs/product/ui-ux-flows.md,
 * "Who is watching"). Each head is placed in the space outside the felt, clear of every seat chip
 * and of the space beside the bottom seat (the viewer's, above their hand), and as far as possible
 * from the seats and the other heads. A head that finds no room is left out; it is still in the
 * Watching list. Hovering, tapping or focusing a head shows whose it is.
 */

const R = AVATAR_SIZE.stand / 2;
/** Space kept between a head and a seat chip, the felt's rail or another head. */
const CLEAR = 8;
/** Each head is a 44px touch target around the 28px avatar; targets never overlap. */
const HIT = 44;
/** A name shown by a tap hides itself after this long. */
const NAME_MS = 3000;

interface Rect {
  cx: number;
  cy: number;
  w: number;
  h: number;
}

export interface StandsGeometry {
  width: number;
  height: number;
  /** The felt, rail included. */
  felt: Rect;
  seats: Rect[];
}

/** Where up to `count` heads go (centres, in table px), in order. Pure, for the measured geometry. */
export function placeStands(g: StandsGeometry, count: number): { x: number; y: number }[] {
  if (count === 0 || g.width === 0 || g.height === 0) return [];
  const cx = g.width / 2;
  const cy = g.height / 2;
  const frx = g.felt.w / 2 + CLEAR + R;
  const fry = g.felt.h / 2 + CLEAR + R;
  const bottom = g.seats.reduce<Rect | null>((b, s) => (!b || s.cy > b.cy ? s : b), null);

  // Candidates on rings around the centre, out to the table's edge.
  const cand: { x: number; y: number }[] = [];
  for (let deg = 0; deg < 360; deg += 4) {
    const t = (deg * Math.PI) / 180;
    for (const f of [0.9, 0.95, 1, 1.05, 1.1, 1.16, 1.22, 1.3]) {
      const x = cx + Math.cos(t) * (g.width / 2 - R - 4) * f;
      const y = cy + Math.sin(t) * (g.height / 2 - R - 4) * f;
      if (x < R + 2 || x > g.width - R - 2 || y < R + 2 || y > g.height - R - 2) continue;
      const ex = (x - g.felt.cx) / frx;
      const ey = (y - g.felt.cy) / fry;
      if (ex * ex + ey * ey < 1) continue;
      if (bottom && y > bottom.cy - bottom.h && Math.abs(x - bottom.cx) < bottom.w * 1.4) continue;
      if (g.seats.some((s) => Math.abs(x - s.cx) < s.w / 2 + R + CLEAR && Math.abs(y - s.cy) < s.h / 2 + R + CLEAR)) continue;
      cand.push({ x, y });
    }
  }

  const placed: { x: number; y: number }[] = [];
  for (let k = 0; k < count; k++) {
    let best = -1;
    let score = -1;
    cand.forEach((c, i) => {
      const dHeads = placed.length ? Math.min(...placed.map((p) => Math.hypot(c.x - p.x, c.y - p.y))) : Infinity;
      if (dHeads < Math.max(2 * R + CLEAR, HIT)) return;
      const dSeats = g.seats.length ? Math.min(...g.seats.map((s) => Math.hypot(c.x - s.cx, c.y - s.cy))) : Infinity;
      // Far from seats and heads; a slight lean to the top half, away from the viewer's hand.
      const sc = Math.min(dHeads, dSeats * 1.6) + (c.y < cy ? 6 : 0);
      if (sc > score) {
        score = sc;
        best = i;
      }
    });
    if (best < 0) break;
    placed.push(cand[best]);
  }
  return placed;
}

/** The box of an absolutely placed element centred on its left/top (translate(-50%, -50%)), ignoring any transform. */
const centred = (el: HTMLElement): Rect => ({ cx: el.offsetLeft, cy: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight });

/** Measures the table this layer sits in. Seats and the felt use offset*, so entry animations don't move them. */
function measure(table: HTMLElement): StandsGeometry | null {
  const felt = table.querySelector<HTMLElement>('.felt');
  if (!felt) return null;
  const seats = [...table.querySelectorAll<HTMLElement>('.seat')].map(centred);
  return {
    width: table.clientWidth,
    height: table.clientHeight,
    felt: { cx: felt.offsetLeft + felt.offsetWidth / 2, cy: felt.offsetTop + felt.offsetHeight / 2, w: felt.offsetWidth, h: felt.offsetHeight },
    seats,
  };
}

export function Stands({
  spectators,
  me,
  layoutKey,
}: {
  spectators: SpectatorView[];
  me: string;
  /** Changes when the seats change. */
  layoutKey: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [spots, setSpots] = useState<{ x: number; y: number }[]>([]);
  // The head whose name a tap is showing (hover and focus show it through CSS).
  const [shown, setShown] = useState<string | null>(null);
  const count = spectators.length;

  useEffect(() => {
    if (!shown) return;
    const hide = () => setShown(null);
    const timer = setTimeout(hide, NAME_MS);
    // A tap anywhere else hides it.
    const away = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(`[data-stand="${CSS.escape(shown)}"]`)) hide();
    };
    document.addEventListener('pointerdown', away);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('pointerdown', away);
    };
  }, [shown]);
  useEffect(() => {
    if (shown && !spectators.some((s) => s.userId === shown)) setShown(null);
  }, [shown, spectators]);

  useLayoutEffect(() => {
    const table = ref.current?.parentElement;
    if (!table) return;
    const place = () => {
      const g = measure(table);
      setSpots(g ? placeStands(g, count) : []);
    };
    place();
    // The table, and each seat chip: chips grow as bids, tricks and reconnect countdowns appear.
    const ro = new ResizeObserver(place);
    ro.observe(table);
    for (const seat of table.querySelectorAll('.seat')) ro.observe(seat);
    return () => ro.disconnect();
  }, [count, layoutKey]);

  return (
    <div className="stands" ref={ref}>
      {spots.map((p, i) => {
        const s = spectators[i];
        if (!s) return null;
        const name = s.userId === me ? `${s.displayName} (you)` : s.displayName;
        const style = { left: p.x, top: p.y, '--bob-delay': `${-i * 0.7}s` } as CSSProperties;
        // The name goes on the side away from the table's edge it is nearest.
        const below = p.y < (ref.current?.clientHeight ?? 0) / 2;
        const cls = ['stand', below ? 'name-below' : 'name-above', shown === s.userId && 'show-name'].filter(Boolean).join(' ');
        return (
          <button
            key={s.userId}
            type="button"
            className={cls}
            style={style}
            data-stand={s.userId}
            aria-label={`${name}, watching`}
            onClick={() => setShown((was) => (was === s.userId ? null : s.userId))}
          >
            <span className="stand-bob" aria-hidden="true">
              <Avatar config={s.avatarConfig} size={AVATAR_SIZE.stand} />
            </span>
            <span className="stand-name" aria-hidden="true">
              {name}
            </span>
          </button>
        );
      })}
    </div>
  );
}
