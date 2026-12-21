import { describe, expect, it } from 'vitest';
import { healthChart, moduleFill, tempChart } from './charts';

const T0 = Date.parse('2030-03-13T08:00:00+05:30');
const MIN = 60_000;

describe('Vehicle charts', () => {
  it("health: the design's frame, 100 % on the top line and 90 % on the lowest", () => {
    const c = healthChart(Array.from({ length: 13 }, (_, i) => ({ month: `m${i}`, sohPct: 100 - i * 0.5, fleetMedianPct: 100 - i * 0.4 })));
    expect(c.ticks).toEqual([100, 95, 90]);
    expect(c.van.split(' ')[0]).toBe('40,12');
    expect(c.van.split(' ')[12]).toBe('420,70.8');
    expect(c.label!.y).toBeLessThan(c.y(100 - 9 * 0.4));
  });
  it('health: a worn pack lowers the scale instead of leaving the frame', () => {
    const c = healthChart([{ month: 'a', sohPct: 92, fleetMedianPct: null }, { month: 'b', sohPct: 83.5, fleetMedianPct: null }]);
    expect(c.lo).toBe(80);
    expect(c.y(83.5)).toBeLessThanOrEqual(110);
    expect(c.median).toBe('');
    expect(c.label).toBeNull();
  });
  it('temperature: 31–45° by default, stretched by hotter data, every point inside the frame', () => {
    const cool = tempChart(Array.from({ length: 300 }, (_, i) => [T0 + i * MIN, 33 + (i % 5)]), { lo: 32, hi: 38 });
    expect([cool.lo, cool.mid, cool.hi]).toEqual([31, 38, 45]);
    const hot = tempChart([[T0, 28.4], [T0 + 5 * MIN, 52.2]], null);
    expect([hot.lo, hot.hi]).toEqual([28, 53]);
    for (const p of [...cool.lines, ...hot.lines].join(' ').split(' ')) {
      const [x, y] = p.split(',').map(Number);
      expect(x).toBeGreaterThanOrEqual(40);
      expect(x).toBeLessThanOrEqual(620);
      expect(y).toBeGreaterThanOrEqual(24);
      expect(y).toBeLessThanOrEqual(120);
    }
  });
  it('temperature: a silent spell breaks the line instead of being bridged', () => {
    expect(tempChart([[T0, 33], [T0 + MIN, 33], [T0 + 30 * MIN, 34], [T0 + 31 * MIN, 34]], null).lines).toHaveLength(2);
  });
  it('no readings yet: no line and no marker', () => {
    const c = tempChart([], null);
    expect(c.lines).toEqual([]);
    expect(c.last).toBeNull();
  });
  it('module colours change at 40 and 43 °C', () => {
    expect([39.9, 40, 42.9, 43].map(moduleFill)).toEqual(['#2F7D68', '#B07E22', '#B07E22', '#D83F26']);
  });
});
