import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { SpectatorView } from '../context/GameContext';
import { AVATAR_SIZE, Avatar } from './Avatar';

/**
 * The spectators' heads around the table, like an audience in the stands (docs/product/ui-ux-flows.md,
 * "Who is watching"). Purely decorative: the Watching list in the header names them. Each head is
 * placed in the space outside the felt, clear of every seat chip and of the space beside the
 * bottom seat (the viewer's, above their hand), and as far as possible from the seats and the
 * other heads. A head that finds no room is left out; it is still in the Watching list.
 */

const R = AVATAR_SIZE.stand / 2;
/** Space kept between a head and a seat chip, the felt's rail or another head. */
const CLEAR = 8;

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
      if (dHeads < 2 * R + CLEAR) return;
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

export function Stands({ spectators, layoutKey }: { spectators: SpectatorView[]; /** Changes when the seats change. */ layoutKey: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [spots, setSpots] = useState<{ x: number; y: number }[]>([]);
  const count = spectators.length;

  useLayoutEffect(() => {
    const table = ref.current?.parentElement;
    if (!table) return;
    const place = () => {
      const g = measure(table);
      setSpots(g ? placeStands(g, count) : []);
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(table);
    return () => ro.disconnect();
  }, [count, layoutKey]);

  return (
    <div className="stands" ref={ref} aria-hidden="true">
      {spots.map((p, i) => {
        const s = spectators[i];
        if (!s) return null;
        const style = { left: p.x, top: p.y, '--bob-delay': `${-i * 0.7}s` } as CSSProperties;
        return (
          <span key={s.userId} className="stand" style={style} title={`${s.displayName} (watching)`}>
            <span className="stand-bob">
              <Avatar config={s.avatarConfig} size={AVATAR_SIZE.stand} />
            </span>
          </span>
        );
      })}
    </div>
  );
}
