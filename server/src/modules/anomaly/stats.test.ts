import { describe, expect, it } from 'vitest';
import { rng } from '@greenfleet/shared';
import { EwStat, FORECAST_MIN_SLOPE, HALF_LIFE_SAMPLES, MODE_GROUP_SETTLE_MS, ModeGroupSettle, dischargeOf, fleetMedian, forecast, modeOf, sagPerKwOf, type Mode } from './stats.js';

describe('baseline statistics (EXT-ANM-01)', () => {
  it('starts as a running mean and variance', () => {
    const s = new EwStat();
    for (const x of [28, 30, 32, 30]) s.add(x);
    expect(s.mean).toBeCloseTo(30, 9);
    expect(s.variance).toBeCloseTo(2, 9); // population variance of 28, 30, 32, 30
    expect(s.n).toBe(4);
  });

  it('forgets with a half-life of 3 days of minutes', () => {
    const s = new EwStat();
    for (let i = 0; i < 2 * HALF_LIFE_SAMPLES; i++) s.add(30); // fully warmed at 30
    for (let i = 0; i < HALF_LIFE_SAMPLES; i++) s.add(40); // one half-life at 40
    expect(s.mean).toBeCloseTo(35, 1); // halfway
  });

  it('z uses the standard-deviation floor on a steady signal', () => {
    const s = new EwStat();
    for (let i = 0; i < 200; i++) s.add(30);
    expect(s.sd('packExcess')).toBe(0.5);
    expect(s.z(31.5, 'packExcess')).toBe(3);
  });

  it('classifies mode and normalises discharge and sag', () => {
    expect(modeOf(-7.4, 0)).toBe('charge');
    expect(modeOf(5, 30)).toBe('drive');
    expect(modeOf(0.05, 0)).toBe('idle');
    expect(dischargeOf(11, 80)).toBeCloseTo(0.1375, 9);
    expect(dischargeOf(1, 5)).toBeNull();
    expect(sagPerKwOf(8.5, 10)).toBeCloseTo(0.85, 9);
    expect(sagPerKwOf(null, 10)).toBeNull();
    expect(sagPerKwOf(0.5, 1)).toBeNull();
  });
});

describe('forecast (EXT-ANM-02)', () => {
  const ramp = (from: number, perMin: number, seconds: number, noise = 0, seed = 'f') => {
    const r = rng(seed);
    return Array.from({ length: seconds + 1 }, (_, i) => ({ t: 1_000_000 + i * 1000, c: from + (perMin * i) / 60 + (noise ? r.range(-noise, noise) : 0) }));
  };

  /** A settling pack: T(t) = T∞ − (T∞ − T0)·e^(−t/τ), τ = 8 min, 1 Hz, optional noise. */
  const settle = (from: number, steady: number, seconds: number, noise = 0, seed = 's') => {
    const r = rng(seed);
    return Array.from({ length: seconds + 1 }, (_, i) => ({ t: 1_000_000 + i * 1000, c: steady - (steady - from) * Math.exp(-i / 60 / 8) + (noise ? r.range(-noise, noise) : 0) }));
  };

  it('first-order: on a settling pack it finds the steady state and the crossing within ±30 s of the analytic time', () => {
    for (const [from, steady] of [[30, 58], [35, 62], [40, 55]] as const) {
      const s = settle(from, steady, 300, 0.1, `s${steady}`);
      const f = forecast(s, 50);
      const last = s[s.length - 1]!;
      const tNow = steady - (steady - from) * Math.exp(-300 / 60 / 8);
      const analytic = last.t + 8 * Math.log((steady - tNow) / (steady - 50)) * 60_000;
      expect(f.steadyC!).toBeCloseTo(steady, 0);
      expect(Math.abs(f.crossAt! - analytic)).toBeLessThanOrEqual(30_000);
    }
  });

  it('a pack that settles below the target never crosses, though its straight line would (the 38 °C highway case)', () => {
    const s = settle(41.4, 50.3, 300);
    const f = forecast(s, 54.4);
    expect(f.slopeCPerMin!).toBeGreaterThan(0.6); // a straight line would reach 54.4 °C in ~9 min
    expect(f.steadyC!).toBeCloseTo(50.3, 1);
    expect(f.crossAt).toBeNull();
  });

  it('a rise that keeps going (cooling failure, 6 °C/min) still crosses, minutes ahead', () => {
    const at40 = ramp(31, 6, 300).filter((p) => p.c <= 40); // 31 → 40 °C over 90 s
    const f = forecast(at40, 50);
    expect(f.crossAt).not.toBeNull();
    expect((f.crossAt! - at40[at40.length - 1]!.t) / 60_000).toBeLessThan(5);
  });

  it('uses only the last 5 minutes', () => {
    const flat = Array.from({ length: 600 }, (_, i) => ({ t: i * 1000, c: 30 }));
    const rising = Array.from({ length: 300 }, (_, i) => ({ t: 600_000 + i * 1000, c: 30 + (1.0 * i) / 60 }));
    const f = forecast([...flat, ...rising], 50);
    // The window's edge sample (one flat point) is inside; the slope stays within 0.1 %.
    expect(f.slopeCPerMin).toBeCloseTo(1.0, 3);
  });

  it('gives no crossing for a flat or slow trend, or with under a minute of data', () => {
    expect(forecast(ramp(40, FORECAST_MIN_SLOPE, 300), 50).crossAt).toBeNull();
    expect(forecast(ramp(40, 0, 300), 50).crossAt).toBeNull();
    expect(forecast(ramp(40, 3, 30), 50)).toEqual({ slopeCPerMin: null, crossAt: null, steadyC: null });
  });
});

describe('comparison group join hysteresis (module ⑩, proposed)', () => {
  const modes = (charge: number, drive = 20): Mode[] => [...Array<Mode>(charge).fill('charge'), ...Array<Mode>(drive).fill('drive')];
  it('a mode group becomes the comparison only after holding 5 vans for 8 minutes; below 5 it drops at once', () => {
    const g = new ModeGroupSettle();
    const t0 = 1_000_000;
    // Watching starts: groups that form in the first minutes (vans arriving) are taken as settled.
    expect(g.update(modes(3, 2), t0)).toEqual({ drive: false, charge: false, idle: false });
    expect(g.update(modes(3), t0 + 2000)).toEqual({ drive: true, charge: false, idle: false });
    // Later, the 5th van starts charging: not yet.
    const t1 = t0 + MODE_GROUP_SETTLE_MS + 60_000;
    expect(g.update(modes(5), t1).charge).toBe(false);
    expect(g.update(modes(6), t1 + MODE_GROUP_SETTLE_MS - 1).charge).toBe(false);
    expect(g.update(modes(5), t1 + MODE_GROUP_SETTLE_MS).charge).toBe(true);
    // One van leaves (4): all vans at once, as the owner's rule says; rejoining starts again.
    expect(g.update(modes(4), t1 + 2 * MODE_GROUP_SETTLE_MS).charge).toBe(false);
    expect(g.update(modes(5), t1 + 2 * MODE_GROUP_SETTLE_MS + 1000).charge).toBe(false);
  });

  it('fleetMedian uses all vans while the group is not settled', () => {
    const vans = [...Array.from({ length: 5 }, (_, i) => ({ tp: 20 + i, mode: 'charge' as Mode })), ...Array.from({ length: 6 }, () => ({ tp: 10, mode: 'drive' as Mode }))];
    expect(fleetMedian(vans, 'charge')).toMatchObject({ medianC: 22, scope: 'mode', n: 5 });
    expect(fleetMedian(vans, 'charge', false)).toMatchObject({ medianC: 10, scope: 'all', n: 11 });
  });
});
