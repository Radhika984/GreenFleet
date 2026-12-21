import { describe, expect, it } from 'vitest';
import { PLOT, scales, tempAt, type ChartData } from './chart';

const MIN = 60_000;
const T0 = Date.UTC(2030, 2, 13, 8, 32); // 14:02 IST
/** The design's incident: 14:02 to 14:32, detected 14:31:56, forecast 50 °C at 14:35. */
const design: ChartData = { points: [[T0, 37.8], [T0 + 20 * MIN, 38.3], [T0 + 30 * MIN, 43.5]], band: { lo: 36, hi: 41 }, limitC: 50, forecastAt: T0 + 33 * MIN };

describe('Incident chart geometry', () => {
  it("puts the design's data at the design's coordinates", () => {
    const s = scales(design, T0 + 30 * MIN);
    expect(s.yTicks.map((v) => [v, Math.round(s.y(v))])).toEqual([[35, 164], [40, 128], [45, 92]]);
    expect(s.y(50)).toBe(56);
    expect([Math.round(s.y(41)), Math.round(s.y(36))]).toEqual([121, 157]); // the band's rect
    expect(s.x(T0)).toBe(40);
    expect(Math.round(s.x(T0 + 30 * MIN))).toBe(560);
    expect(s.x(T0 + 33 * MIN)).toBe(612); // the forecast reaches the limit at the frame's end
    expect(s.xLabels.map((l) => Math.round(l.x))).toEqual([40, 213, 387, 530, 594]);
  });

  it('a pack above the limit and a cold one both stay inside the frame', () => {
    const s = scales({ ...design, points: [[T0, 18.2], [T0 + 30 * MIN, 52.4], [T0 + 40 * MIN, 56]] }, T0 + 30 * MIN);
    for (const c of [18.2, 50, 56]) {
      expect(s.y(c)).toBeGreaterThanOrEqual(PLOT.top);
      expect(s.y(c)).toBeLessThanOrEqual(PLOT.bottom);
    }
    expect(s.yTicks.length).toBeLessThanOrEqual(6);
  });

  it('a van that has reported for only 6 minutes fills the frame; labels never collide', () => {
    for (const span of [6, 9, 14, 21, 25, 30]) {
      const det = T0 + span * MIN;
      const s = scales({ points: [[T0, 25], [det, 26]], band: null, limitC: 50, forecastAt: null }, det);
      expect(s.x(T0)).toBe(PLOT.left);
      const xs = s.xLabels.map((l) => l.x);
      for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBeGreaterThanOrEqual(40);
    }
  });

  it('a hot-day limit replaces the grid label next to it', () => {
    const s = scales({ ...design, limitC: 56 }, T0 + 30 * MIN);
    expect(s.yTicks).not.toContain(55);
  });
});

describe('tempAt', () => {
  it('reads between two points and at the ends', () => {
    const p: [number, number][] = [[0, 10], [10, 20]];
    expect([tempAt(p, -5), tempAt(p, 5), tempAt(p, 10), tempAt(p, 99), tempAt([], 1)]).toEqual([10, 15, 20, 20, null]);
  });
});
