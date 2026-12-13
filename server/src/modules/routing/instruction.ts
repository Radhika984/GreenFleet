import type { PathResult } from './graph.js';

/**
 * Turn instruction for the Driver app (EXT-DRV-02): the next change of street on the route
 * after the van's position, with the turn direction from the route geometry and the OSM
 * street name. Projected coordinates have y pointing south, so a positive cross product of
 * the heading before and after the turn is a right turn.
 */

export type Turn = 'straight' | 'slight_left' | 'slight_right' | 'left' | 'right' | 'sharp_left' | 'sharp_right' | 'u_turn' | 'arrive';

export interface Instruction {
  turn: Turn;
  /** Street after the turn (OSM name, else its ref), null when unnamed or on arrival. */
  street: string | null;
  /** Metres from the van to the turn. */
  inM: number;
  /** Route metres left to the destination. */
  remainingM: number;
  /** e.g. "Turn left onto GT Road", "Continue onto NH 9", "Arrive at destination". */
  text: string;
}

const VERB: Record<Exclude<Turn, 'arrive'>, string> = {
  straight: 'Continue', slight_left: 'Bear left', slight_right: 'Bear right', left: 'Turn left', right: 'Turn right',
  sharp_left: 'Turn sharp left', sharp_right: 'Turn sharp right', u_turn: 'Make a U-turn',
};

function turnOf(a: [number, number], b: [number, number], c: [number, number]): Exclude<Turn, 'arrive'> {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const vx = c[0] - b[0];
  const vy = c[1] - b[1];
  const ang = (Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy) * 180) / Math.PI; // + = right (y south)
  const m = Math.abs(ang);
  if (m < 20) return 'straight';
  if (m >= 165) return 'u_turn';
  const side = ang > 0 ? 'right' : 'left';
  if (m < 60) return `slight_${side}`;
  if (m < 130) return side;
  return `sharp_${side}`;
}

/** Index of the route segment nearest to the position, and the distance along the route to it. */
function locate(points: readonly [number, number][], x: number, y: number): { seg: number; alongM: number } {
  let best = { seg: 0, d: Infinity, alongM: 0 };
  let acc = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const [ax, ay] = points[i]!;
    const [bx, by] = points[i + 1]!;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
    const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
    if (d < best.d) best = { seg: i, d, alongM: acc + t * Math.sqrt(len2) };
    acc += Math.sqrt(len2);
  }
  return { seg: best.seg, alongM: best.alongM };
}

function cumulative(points: readonly [number, number][]): number[] {
  const out = [0];
  for (let i = 1; i < points.length; i++) out.push(out[i - 1]! + Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![1] - points[i - 1]![1]));
  return out;
}

export function nextInstruction(path: Pick<PathResult, 'points' | 'streets' | 'streetStarts'>, x: number, y: number): Instruction {
  const pts = path.points;
  const cum = cumulative(pts);
  const total = cum[cum.length - 1]!;
  const { seg, alongM } = locate(pts, x, y);
  const remainingM = Math.max(0, total - alongM);
  // The next street change strictly ahead of the van's segment, skipping a "change" to the
  // same name (OSM splits a street into several ways).
  const current = path.streets[Math.max(0, path.streetStarts.filter((s) => s <= seg).length - 1)];
  for (let j = 0; j < path.streetStarts.length; j++) {
    const k = path.streetStarts[j]!;
    if (k <= seg || k <= 0 || k >= pts.length - 1) continue;
    const st = path.streets[j]!;
    if (current && st.name === current.name && st.ref === current.ref) continue;
    const turn = turnOf(pts[k - 1]!, pts[k]!, pts[k + 1]!);
    const street = st.name ?? st.ref;
    const verb = VERB[turn];
    const text = street ? `${verb} onto ${street}` : turn === 'straight' ? 'Continue straight' : verb;
    return { turn, street, inM: Math.round(Math.max(0, cum[k]! - alongM)), remainingM: Math.round(remainingM), text };
  }
  return { turn: 'arrive', street: null, inM: Math.round(remainingM), remainingM: Math.round(remainingM), text: 'Arrive at destination' };
}
