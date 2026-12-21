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
