/**
 * Where a map callout goes (the reroute-target label and the critical van's tag), so it is never cut
 * off by the map card's edge. Found in the group 2 screenshots: a target at the map's left edge drew
 * "eturn to depot", and EV-07's tag at the edge of a 390 px map showed only "V-".
 */

export const EDGE = 8;

/**
 * Left edge of a box `width` wide placed beside an anchor at `x` on a map `mapW` wide.
 * It takes the preferred side, the other side if the preferred one does not fit, and otherwise
 * slides along the map so it stays whole (a box wider than the map starts at the margin).
 */
export function besideX(x: number, width: number, mapW: number, gap: number, prefer: 'left' | 'right', blocked: (lx: number) => boolean = () => false): number {
  const leftX = x - gap - width;
  const rightX = x + gap;
  const inside = (lx: number) => lx >= EDGE && lx + width <= mapW - EDGE;
  const [first, second] = prefer === 'left' ? [leftX, rightX] : [rightX, leftX];
  // A side that fits and covers nothing, then a side that fits, then slide along the map.
  for (const lx of [first, second]) if (inside(lx) && !blocked(lx)) return lx;
  for (const lx of [first, second]) if (inside(lx)) return lx;
  return Math.max(EDGE, Math.min(first, mapW - EDGE - width));
}

export interface Box { x0: number; y0: number; x1: number; y1: number }
export const hits = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

const overlapArea = (a: Box, b: Box) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));

/**
 * Where a two-line callout (the reroute-target label) goes beside an anchor at (x, y) on a map
 * mapW × mapH: the box is `width` wide and spans ty − 19 … ty + 9 around its baseline `ty`.
 * Tried in order, nearest first: the preferred side at the anchor's height, the other side, then
 * centred on the anchor (kept inside the map), each at the anchor's height and then 28, 48, 68 and
 * 88 px above or below. The first spot inside the map that covers no obstacle (charger tiles, the
 * depot marker and caption, labels already placed) wins (found in review: two target
 * labels drawn over each other and over the Depot caption; on a 390 px map two hubs beside the
 * depot left no room at its own height). If none is free, the spot covering the least wins.
 */
export function placeCallout(x: number, y: number, width: number, mapW: number, mapH: number, gap: number, prefer: 'left' | 'right', obstacles: Box[]): { lx: number; ty: number; box: Box } {
  const box = (lx: number, ty: number): Box => ({ x0: lx - 2, y0: ty - 19, x1: lx + width + 2, y1: ty + 9 });
  const clampY = (ty: number) => Math.max(EDGE + 19, Math.min(ty, mapH - EDGE - 10));
  const left = x - gap - width;
  const right = x + gap;
  const centred = Math.max(EDGE, Math.min(x - width / 2, mapW - EDGE - width));
  const sides = prefer === 'left' ? [left, right] : [right, left];
  let best: { lx: number; ty: number; box: Box; cover: number } | null = null;
  for (const dy of [0, -28, 28, -48, 48, -68, 68, -88, 88]) {
    const ty = y + dy;
    if (ty !== clampY(ty)) continue;
    // Centred only above or below the anchor's own tile (at its height it would cover it).
    for (const lx of Math.abs(dy) >= 28 ? [...sides, centred] : sides) {
      if (lx < EDGE || lx + width > mapW - EDGE) continue;
      const b = box(lx, ty);
      const cover = obstacles.reduce((n, o) => n + overlapArea(b, o), 0);
      if (cover === 0) return { lx, ty, box: b };
      if (!best || cover < best.cover) best = { lx, ty, box: b, cover };
    }
  }
  if (best) return { lx: best.lx, ty: best.ty, box: best.box };
  const ty = clampY(y);
  const lx = besideX(x, width, mapW, gap, prefer, (l) => obstacles.some((o) => hits(box(l, ty), o)));
  return { lx, ty, box: box(lx, ty) };
}

/** Whether the span [a, a + aw] overlaps [b, b + bw]. */
export const overlaps = (a: number, aw: number, b: number, bw: number): boolean => a < b + bw && b < a + aw;

let ctx: CanvasRenderingContext2D | null | undefined;
const widths = new Map<string, number>();

/** Rendered width of one line of text in the given CSS font, measured once (an estimate without a canvas). */
export function textWidth(text: string, font: string, estimatePerChar: number): number {
  const key = `${font}|${text}`;
  const known = widths.get(key);
  if (known !== undefined) return known;
  if (ctx === undefined) ctx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
  let w = text.length * estimatePerChar;
  if (ctx) {
    ctx.font = font;
    w = ctx.measureText(text).width;
  }
  // Fonts may still be loading on the first frames: keep a measure only once they are ready.
  if (typeof document === 'undefined' || !document.fonts || document.fonts.status === 'loaded') widths.set(key, w);
  return w;
}

/**
 * The smallest move of the map's content (dx, dy in px, within `lim`) that leaves every marker
 * (a square of ±`half` px round each point) clear of the overlays: none of them under the filter bar,
 * the zoom buttons, the legend or the attribution, and, given the map's size, none
 * cut by its edge (wholly outside is fine). Without a clear move, the one covering the fewest markers;
 * ties go to the smaller move.
 */
export function clearShift(
  points: [number, number][], half: number, overlays: Box[],
  lim: { dx0: number; dx1: number; dy0: number; dy1: number }, step = 4, map?: { w: number; h: number },
): { dx: number; dy: number } {
  const covered = (dx: number, dy: number) => points.filter(([x, y]) => {
    const b = { x0: x + dx - half, y0: y + dy - half, x1: x + dx + half, y1: y + dy + half };
    const cut = !!map && hits(b, { x0: 0, y0: 0, x1: map.w, y1: map.h }) && (b.x0 < 0 || b.y0 < 0 || b.x1 > map.w || b.y1 > map.h);
    return cut || overlays.some((o) => hits(b, o));
  }).length;
  const axis = (a: number, b: number) => {
    const out = new Set<number>([0 >= a && 0 <= b ? 0 : a]);
    for (let v = Math.ceil(a / step) * step; v <= b; v += step) out.add(v);
    return [...out];
  };
  const cands = axis(lim.dx0, lim.dx1).flatMap((dx) => axis(lim.dy0, lim.dy1).map((dy) => ({ dx, dy, m: Math.abs(dx) + Math.abs(dy) })));
  cands.sort((a, b) => a.m - b.m);
  let best = { dx: 0, dy: 0, n: Infinity, m: Infinity };
  for (const c of cands) {
    const n = covered(c.dx, c.dy);
    if (n === 0) return { dx: c.dx, dy: c.dy };
    if (n < best.n) best = { ...c, n };
  }
  return { dx: best.dx, dy: best.dy };
}

/** Below this map width the van card is docked at the map's bottom: beside a van it would cover most of the map. */
export const VAN_CARD_DOCK_W = 520;

/**
 * Where the van card (a click on a van) goes on a map mapW × mapH: beside the van at (x, y), on its
 * right when that fits, else on its left, else slid along the map; vertically centred on the van and
 * kept between `top` (below the filter bar) and the bottom margin. On a map narrower than
 * VAN_CARD_DOCK_W it is docked across the bottom instead.
 */
export function vanCardPlace(x: number, y: number, w: number, h: number, mapW: number, mapH: number, top: number): { left: number; top: number; docked: boolean } {
  if (mapW < VAN_CARD_DOCK_W) return { left: 14, top: Math.max(EDGE, mapH - 14 - h), docked: true };
  const left = besideX(x, w, mapW, 22, 'right');
  const lo = Math.max(EDGE, top);
  const hi = mapH - EDGE - h;
  return { left, top: hi < lo ? Math.max(EDGE, hi) : Math.min(Math.max(y - h / 2, lo), hi), docked: false };
}
