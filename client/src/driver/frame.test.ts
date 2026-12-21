import { describe, expect, it } from 'vitest';
import { ahead, etaText, fitRoute, glide, inText, MIN_SPAN_M, toScreen, zoomFor, type Pt } from './frame';

const W = 358;
const H = 270;

describe('driver map framing (design-lock §7.3)', () => {
  it('keeps every point of a route clear of the edges, the turn box and the ETA pill', () => {
    const routes: Pt[][] = [
      [[0, 0], [1600, 0]], [[0, 0], [0, 4000]], [[3000, 2000], [2500, 2600], [5200, 7000]], [[100, 100], [900, 160], [40, 2100]],
    ];
    for (const r of routes) {
      const f = fitRoute(r, W, H);
      for (const [x, y] of r) {
        const [sx, sy] = toScreen(f, W, H, x, y);
        expect(sx).toBeGreaterThanOrEqual(24 - 0.01);
        expect(sx).toBeLessThanOrEqual(W - 24 + 0.01);
        expect(sy).toBeGreaterThanOrEqual(88 - 0.01);
        expect(sy).toBeLessThanOrEqual(H - 64 + 0.01);
      }
    }
  });
  it('never zooms in closer than a 600 m span, a parked van included', () => {
    expect(W / fitRoute([[500, 500]], W, H).s).toBeCloseTo(MIN_SPAN_M);
    expect(W / fitRoute([[500, 500], [520, 510]], W, H).s).toBeCloseTo(MIN_SPAN_M);
  });
  it('draws only the route still ahead, never a shortcut past streets already driven', () => {
    const path: Pt[] = [[0, 0], [100, 0], [100, 100], [300, 100]];
    expect(ahead(path, 40, 2)).toEqual([[40, 2], [100, 0], [100, 100], [300, 100]]);
    expect(ahead(path, 101, 60)).toEqual([[101, 60], [100, 100], [300, 100]]);
    expect(ahead(path, 250, 100)).toEqual([[250, 100], [300, 100]]);
  });
  it('asks for more street detail the closer it is', () => {
    expect([0.59, 0.15, 0.1, 0.03].map(zoomFor)).toEqual([3, 2, 1, 0]);
  });
  it('glides to the wanted frame', () => {
    const a = { x: 0, y: 0, s: 0.1 };
    const b = { x: 100, y: 50, s: 0.4 };
    expect(glide(a, b, 0)).toEqual(a);
    const mid = glide(a, b, 0.5);
    expect(mid.x).toBe(50);
    expect(mid.s).toBeCloseTo(0.2);
    expect(glide(a, b, 1).s).toBeCloseTo(0.4);
  });
  it('writes distances and the arrival as designed', () => {
    expect([4, 43, 412, 990, 1240].map(inText)).toEqual(['now', 'in 40 m', 'in 400 m', 'in 1.0 km', 'in 1.2 km']);
    expect(etaText(6, 1600, 1)).toBe('6 min · 1.6 km');
    expect(etaText(1, 420, 30)).toBe('1 min · 0.4 km · 30×');
  });
});
