/** Driver map framing (design-lock §7.3): the route from the van to its target, clear of the turn box and the ETA pill. */

export type Pt = [number, number];
/** Centre in map metres and pixels per metre. */
export interface Frame { x: number; y: number; s: number }

const PAD = 24;
const TOP = 64;
const BOTTOM = 40;
export const MIN_SPAN_M = 600;

/** Fits the points in a w × h card: 24 px around, 64 px more at the top, 40 px more at the bottom, never closer than a 600 m span. */
export function fitRoute(points: Pt[], w: number, h: number): Frame {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const iw = Math.max(1, w - 2 * PAD);
  const ih = Math.max(1, h - 2 * PAD - TOP - BOTTOM);
  const s = Math.min(iw / Math.max(1, x1 - x0), ih / Math.max(1, y1 - y0), w / MIN_SPAN_M);
  // The usable box's centre sits (TOP − BOTTOM) / 2 px below the card's centre.
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 - (TOP - BOTTOM) / 2 / s, s };
}

export const toScreen = (f: Frame, w: number, h: number, x: number, y: number): Pt => [(x - f.x) * f.s + w / 2, (y - f.y) * f.s + h / 2];

/** The part of the route still ahead of the van: the route is refreshed every few seconds, the van moves every second. */
export function ahead(path: Pt[], x: number, y: number): Pt[] {
  let best = { i: 0, d: Infinity };
  for (let i = 0; i + 1 < path.length; i++) {
    const [ax, ay] = path[i]!;
    const [dx, dy] = [path[i + 1]![0] - ax, path[i + 1]![1] - ay];
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
    const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
    if (d < best.d - 0.5) best = { i, d };
  }
  return [[x, y], ...path.slice(best.i + 1)];
}

/** Detail level of the OSM layers for a scale: every street close up, the main ones on a long route. */
export const zoomFor = (s: number): number => (s >= 0.18 ? 3 : s >= 0.12 ? 2 : s >= 0.08 ? 1 : 0);

/** One step of the glide from the drawn frame to the wanted one (scale eases by ratio, so zooming looks even). */
export function glide(a: Frame, b: Frame, k: number): Frame {
  return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, s: a.s * (b.s / a.s) ** k };
}

/** "in 400 m", "in 1.2 km": rounded as a driver reads it. */
export function inText(m: number): string {
  if (m >= 1000) return `in ${(m / 1000).toFixed(1)} km`;
  return m < 15 ? 'now' : `in ${m < 100 ? Math.round(m / 10) * 10 : Math.round(m / 50) * 50} m`.replace('in 1000 m', 'in 1.0 km');
}

/** "6 min · 1.6 km", with " · 30×" while an incident van runs in demo time (design-lock §5.10). */
export const etaText = (min: number, distM: number, timeScale: number): string =>
  `${min} min · ${(distM / 1000).toFixed(1)} km${timeScale > 1 ? ` · ${timeScale}×` : ''}`;
