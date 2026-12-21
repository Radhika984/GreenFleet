import { describe, expect, it } from 'vitest';
import { perMonth, tickStep, tonnes, waterfall } from './waterfall';

describe('waterfall (18)', () => {
  it('draws the design\'s own numbers exactly where the design does', () => {
    const w = waterfall(9.57, 8.09, 1.48);
    expect(w.ticks).toEqual([{ y: 190, label: '0 t' }, { y: 130, label: '4 t' }, { y: 70, label: '8 t' }]);
    expect(w.diesel.y).toBeCloseTo(46.5, 0);
    expect(w.grid.y).toBe(w.diesel.y);
    expect(w.net.y).toBeCloseTo(167.9, 0);
    expect(w.grid.y + w.grid.h).toBeCloseTo(w.net.y, 0);
    expect(w.net.labelY).toBeCloseTo(158, 0);
  });
  it('keeps every bar inside the drawing at any size, with nice ticks', () => {
    for (const d of [0.003, 0.2, 1, 7.77, 10.6, 10.7, 13.3, 96, 480]) {
      const w = waterfall(d, d * 0.85, d * 0.15);
      expect(w.diesel.y).toBeGreaterThanOrEqual(29.9);
      expect(w.diesel.h, `${d} t is still readable`).toBeGreaterThan(60);
      expect(String(tickStep(d) / 10 ** Math.floor(Math.log10(tickStep(d)) + 1e-9))).toMatch(/^[1245](\.0000|$)/);
    }
    expect(waterfall(0.2, 0.17, 0.03).ticks.map((t) => t.label)).toEqual(['0 t', '0.1 t', '0.2 t']);
  });
  it('a negative net hangs below zero and stays negative (L3)', () => {
    const w = waterfall(5, 5.6, -0.6);
    expect(w.net.negative).toBe(true);
    expect(w.net.y).toBe(w.zero);
    expect(w.net.y + w.net.h).toBeCloseTo(190, 0);
    expect(w.grid.y + w.grid.h).toBeCloseTo(w.net.y + w.net.h, 0);
    expect(w.diesel.y).toBeGreaterThanOrEqual(29.9);
  });
  it('writes tonnes with a real minus, and averages the year to a month', () => {
    expect([tonnes(1.48), tonnes(-0.2), tonnes(-0.001), tonnes(0)]).toEqual(['1.48', '−0.20', '0.00', '0.00']);
    expect(perMonth(1000, 'month', 12)).toBe(1000);
    expect(perMonth(3652.5, 'ytd', 73.05)).toBeCloseTo(1521.875);
  });
});
