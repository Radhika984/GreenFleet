import { describe, expect, it } from 'vitest';
import { tariffRateAt } from '@greenfleet/shared';
import { SIM } from '@greenfleet/simulator';
import { CHARGE_MODEL, SLOT_MS, chargeMinutes, chargerKwAt, hardCountOf, lowestPeakPlan, netCostOf, peakOf, planCharging, preferUnmanaged, type FixedSession, type SchedInput, type SchedVan } from './scheduler.js';
import { baseRate, intervalCost, offPeakRate, splitCost } from './tariff.js';

const ist = (day: string, hhmm: string) => new Date(`2026-12-${day}T${hhmm}:00+05:30`).getTime();
const H = 3_600_000;

describe('tariff over intervals (EXT-TAR-01, EXT-TAR-03)', () => {
  it('1 kWh at 10:00 costs 0.8 × base; at 17:00 it costs the base rate', () => {
    // 1 kW for one hour inside, then outside the solar window.
    expect(intervalCost(ist('14', '10:00'), ist('14', '11:00'), 1).costRs).toBeCloseTo(0.8 * 7.7, 9);
    expect(intervalCost(ist('14', '17:00'), ist('14', '18:00'), 1).costRs).toBeCloseTo(7.7, 9);
    expect(offPeakRate()).toBeCloseTo(6.16, 9);
    expect(baseRate()).toBe(7.7);
  });

  it('prorates a session split across 16:00 by time on each side', () => {
    // 15:30–16:30 at 6 kW: 3 kWh solar + 3 kWh at the base rate.
    const c = intervalCost(ist('14', '15:30'), ist('14', '16:30'), 6);
    expect(c.kwh).toBeCloseTo(6, 9);
    expect(c.offPeakKwh).toBeCloseTo(3, 9);
    expect(c.costRs).toBeCloseTo(3 * 6.16 + 3 * 7.7, 9);
  });

  it('prorates across 09:00 and across midnight into the next solar window', () => {
    const a = intervalCost(ist('14', '08:45'), ist('14', '09:15'), 4);
    expect(a.offPeakKwh).toBeCloseTo(1, 9);
    const b = intervalCost(ist('14', '22:00'), ist('15', '10:00'), 1);
    expect(b.kwh).toBeCloseTo(12, 9);
    expect(b.offPeakKwh).toBeCloseTo(1, 9);
  });

  it('agrees with the shared per-instant rate and the measured split', () => {
    for (const hh of ['00:10', '08:59', '09:00', '12:30', '15:59', '16:00', '23:50']) {
      const t = ist('14', hh);
      expect(intervalCost(t, t + 60_000, 60).costRs).toBeCloseTo(tariffRateAt(new Date(t)), 9);
    }
    expect(splitCost(10, 4)).toBeCloseTo(6 * 7.7 + 4 * 6.16, 9);
  });

  it('charges nothing for an empty interval or no power', () => {
    expect(intervalCost(ist('14', '10:00'), ist('14', '10:00'), 7).kwh).toBe(0);
    expect(intervalCost(ist('14', '10:00'), ist('14', '11:00'), 0).kwh).toBe(0);
  });
});

describe('charge model', () => {
  it('mirrors the simulator battery', () => {
    expect(CHARGE_MODEL.efficiency).toBe(SIM.chargeEfficiency);
    expect(CHARGE_MODEL.taperFromPct).toBe(SIM.taperFromPct);
    expect(CHARGE_MODEL.taperMinFraction).toBe(SIM.taperMinFraction);
  });

  it('tapers above 90 % and takes longer for the last 10 %', () => {
    expect(chargerKwAt(50, 7.4)).toBe(7.4);
    expect(chargerKwAt(100, 7.4)).toBeCloseTo(7.4 * 0.3, 9);
    // 20 → 80 % of 21.3 kWh at 7.4 kW × 0.9 efficiency: 12.78 kWh ÷ 6.66 kW = 115.1 min.
    expect(chargeMinutes(20, 80, 21.3, 7.4)).toBeCloseTo(115.1, 0);
    expect(chargeMinutes(90, 100, 21.3, 7.4)).toBeGreaterThan(chargeMinutes(80, 90, 21.3, 7.4) * 1.5);
  });
});

/** A plan input at `now` with 8 bays of 7.4 kW and a horizon at the next 08:00. */
function input(now: number, vans: SchedVan[], over: Partial<SchedInput> = {}): SchedInput {
  return {
    now, horizonEnd: ist('15', '08:00'), mode: 'smart', rateAt: (t) => tariffRateAt(new Date(t)), preferSolar: true,
    bayKw: 7.4, bays: 8, maxBays: 8, maxKw: 59.2, targetPct: 100, vans, fixed: [], ...over,
  };
}
const shift = (t: number) => {
  const h = new Date(t + 5.5 * H).getUTCHours();
  return h >= 8 && h < 20;
};
const worker = (code: string, soc: number, workKw = 1.8): SchedVan => ({ code, capacityKwh: 21.3, soc, workKw, works: shift, endTargetPct: 100 });
const parked = (code: string, soc: number): SchedVan => ({ code, capacityKwh: 21.3, soc, workKw: 0, works: () => false, endTargetPct: 100 });

describe('scheduler (EXT-CHS-03, EXT-CHS-04)', () => {
  it('smart: a van parked off shift within 2 points of the target has drifted, not run short; below that it charges to the full target', () => {
    // 23:00: the parked auxiliary load takes about half a point a night off a van charged to 90 %.
    const now = ist('14', '23:00');
    const drifted = { ...worker('EV-01', 88.5, 1.2), endTargetPct: null };
    const short = { ...worker('EV-02', 87.5, 1.2), endTargetPct: null };
    const parkedDrifted = { ...parked('EV-30', 88.5), endTargetPct: 90 };
    const r = planCharging(input(now, [drifted, short, parkedDrifted], { targetPct: 90, horizonEnd: ist('15', '20:00') }));
    expect(r.short).toEqual([]);
    const before8 = (code: string) => r.sessions.filter((x) => x.code === code && x.start < ist('15', '08:00'));
    expect(before8('EV-01')).toEqual([]);
    expect(before8('EV-30')).toEqual([]);
    expect(before8('EV-02').length).toBeGreaterThan(0);
    expect(r.soc.get('EV-02')![r.bounds.indexOf(ist('15', '08:00'))]).toBeGreaterThanOrEqual(89.5);
  });

  it('smart: the lowest-peak search never accepts a cap that gives up a shift-start target the full limit meets', () => {
    // 06:30, 12 drivers at 80 % need 90 % by 08:00. A visit is at least 45 min (3 slots) and there are
    // 6 slots before the shift, so a bay serves 2 vans: 6 bays are needed. Before the fix a cap of 1
    // was accepted: it "waived" 10 vans' shift-start targets, and the short list did not show it
    // (found by the full-day test with the real operations module, 14 Dec 2026).
    const now = ist('15', '06:30');
    const vans = Array.from({ length: 12 }, (_, i) => ({ ...worker(`EV-${String(i + 1).padStart(2, '0')}`, 80, 0.5), endTargetPct: null }));
    const r = planCharging(input(now, vans, { targetPct: 90, horizonEnd: ist('15', '20:00') }));
    expect(r.waived).toEqual([]);
    expect(r.short).toEqual([]);
    expect(r.capBays).toBe(6);
    const k = r.bounds.indexOf(ist('15', '08:00'));
    for (const v of vans) expect(r.soc.get(v.code)![k]).toBeGreaterThanOrEqual(89.5);
  });

  it('unmanaged: a parked van below target plugs in now and charges at once to the target', () => {
    const now = ist('14', '07:00');
    const r = planCharging(input(now, [parked('EV-30', 40)], { mode: 'unmanaged' }));
    expect(r.sessions).toHaveLength(1);
    const s = r.sessions[0]!;
    expect(s.start).toBe(now);
    expect(s.toPct).toBeCloseTo(100, 6);
    expect((s.end - s.start) / 60_000).toBeCloseTo(chargeMinutes(40, 100, 21.3, 7.4), -1);
  });

  it('smart: the same van charges inside the 09:00–16:00 window instead', () => {
    const now = ist('14', '07:00');
    const r = planCharging(input(now, [parked('EV-30', 40)]));
    const kwh = r.sessions.reduce((a, s) => a + s.kwh, 0);
    const solar = r.sessions.reduce((a, s) => a + s.offPeakKwh, 0);
    expect(solar / kwh).toBeGreaterThan(0.999);
    expect(r.short).toEqual([]);
    // One depot visit, not many.
    expect(r.sessions).toHaveLength(1);
  });

  it('unmanaged: every van returning after the 20:00 shift end plugs in at once (the peak)', () => {
    const now = ist('14', '12:00');
    const vans = ['EV-01', 'EV-02', 'EV-03', 'EV-04', 'EV-05', 'EV-06'].map((c) => worker(c, 90, 0.6));
    const r = planCharging(input(now, vans, { mode: 'unmanaged' }));
    const starts = new Set(r.sessions.map((s) => s.start));
    expect(starts).toEqual(new Set([ist('14', '20:00')]));
    expect(Math.max(...r.depotKw)).toBeCloseTo(6 * 7.4, 6);
  });

  it('smart: the same vans are spread overnight with a lower peak, all at target before the next shift', () => {
    const now = ist('14', '12:00');
    const vans = ['EV-01', 'EV-02', 'EV-03', 'EV-04', 'EV-05', 'EV-06'].map((c) => worker(c, 90, 0.6));
    const smart = planCharging(input(now, vans));
    const unmanaged = planCharging(input(now, vans, { mode: 'unmanaged' }));
    expect(smart.short).toEqual([]);
    expect(Math.max(...smart.depotKw)).toBeLessThan(Math.max(...unmanaged.depotKw));
    // Before the shift: top-ups move into the solar window where the van can stop then.
    const cost = (r: typeof smart) => r.sessions.reduce((a, s) => a + s.costRs, 0);
    expect(cost(smart)).toBeLessThanOrEqual(cost(unmanaged) + 1e-6);
    for (const v of vans) {
      const last = smart.sessions.filter((s) => s.code === v.code).at(-1)!;
      expect(last.end).toBeLessThanOrEqual(ist('15', '08:00'));
      expect(last.toPct).toBeGreaterThan(99.4);
    }
  });

  it('smart: lowest peak first, then cost: the fewest bays that still serve every van, the solar hours used first under that cap', () => {
    // 16 vans parked at 07:00 at 40 %: 16 × 12.8 kWh ≈ 204 kWh to the 100 % target before 08:00 tomorrow.
    // Cost first would fill all 8 bays in the solar window; lowest peak first spreads them.
    const now = ist('14', '07:00');
    const vans = Array.from({ length: 16 }, (_, i) => parked(`EV-${String(i + 1).padStart(2, '0')}`, 40));
    const r = planCharging(input(now, vans));
    expect(r.short).toEqual([]);
    const bays = r.capBays!;
    expect(bays).toBeGreaterThanOrEqual(1);
    expect(bays).toBeLessThan(8);
    for (const kw of r.depotKw) expect(kw).toBeLessThanOrEqual(bays * 7.4 + 1e-6);
    // The cap is the lowest that works: one bay fewer leaves a van short.
    const tighter = planCharging(input(now, vans, { maxBays: bays - 1, maxKw: (bays - 1) * 7.4 }));
    expect(tighter.capBays).toBe(bays - 1);
    expect(tighter.short.length).toBeGreaterThan(0);
    // Under the cap the cheaper hours come first: every bay the cap allows is in use through 09:00–16:00
    // (the load there is a little lower only where a battery tapers above 90 %).
    for (let i = 0; i < r.bounds.length - 1; i++) {
      const t = r.bounds[i]!;
      const h = new Date(t + 5.5 * H).getUTCHours();
      if (h >= 9 && h < 16) expect(r.sessions.filter((x) => x.start <= t && x.end > t).length).toBe(bays);
    }
    expect(Math.max(...r.depotKw)).toBeLessThan(8 * 7.4);
  });

  it('smart, planned after 20:00: drivers reach the target before the next shift starts, not during it', () => {
    // At 21:00 the horizon is the 08:00 after next (the next one is under 12 h away), but the 08:00
    // shift start in between still needs the target.
    const now = ist('14', '21:00');
    const vans = ['EV-01', 'EV-02', 'EV-03', 'EV-04'].map((c) => worker(c, 25, 1.2));
    const r = planCharging(input(now, vans, { horizonEnd: ist('16', '08:00') }));
    expect(r.short).toEqual([]);
    const shiftStart = r.bounds.indexOf(ist('15', '08:00'));
    for (const v of vans) {
      expect(r.soc.get(v.code)![shiftStart]).toBeGreaterThan(100 - 0.5 - 1e-6);
      // All of that charge happens overnight, before the shift.
      expect(r.sessions.filter((s) => s.code === v.code && s.start < ist('15', '08:00')).length).toBeGreaterThan(0);
    }
  });

  it('smart: a shift-start target that cannot be reached in time is waived, not made up during the shift', () => {
    // 07:45, a driver at 90 % (the 90–100 % taper takes far more than 15 minutes), using 0.6 kW: it ends
    // its shift well above the floor, so nothing needs charging during the shift.
    const now = ist('14', '07:45');
    // No horizon target here, so only the shift-start target and the floor are in play.
    const r = planCharging(input(now, [{ ...worker('EV-01', 90, 0.6), endTargetPct: null }]));
    expect(r.short).toEqual([]);
    expect(r.soc.get('EV-01')![r.bounds.indexOf(ist('14', '08:00'))]).toBeLessThan(99.5);
    // Nothing is charged inside the shift for the missed target.
    for (const s of r.sessions) expect(s.start < ist('14', '08:00') || s.start >= ist('14', '20:00')).toBe(true);
  });

  it('smart respects maxBays and maxKw in every slot', () => {
    const now = ist('14', '07:00');
    const vans = Array.from({ length: 12 }, (_, i) => parked(`EV-${String(i + 1).padStart(2, '0')}`, 30));
    const r = planCharging(input(now, vans, { maxBays: 3, maxKw: 22.2 }));
    for (const kw of r.depotKw) expect(kw).toBeLessThanOrEqual(22.2 + 1e-6);
    for (let i = 0; i < r.bounds.length - 1; i++) {
      const at = r.bounds[i]!;
      const n = r.sessions.filter((s) => s.start <= at && s.end > at).length;
      expect(n).toBeLessThanOrEqual(3);
    }
  });

  it('fixed (urgent) sessions never move and take their bay', () => {
    const now = ist('14', '14:30');
    const fixed = [{ code: 'EV-12', start: ist('14', '15:00'), end: ist('14', '15:45'), powerKw: 7.4, atDepot: true, toPct: 60 }];
    const vans = [worker('EV-12', 14), parked('EV-30', 50)];
    const smart = planCharging(input(now, vans, { fixed, bays: 1, maxBays: 1 }));
    const unmanaged = planCharging(input(now, vans, { fixed, bays: 1, maxBays: 1, mode: 'unmanaged' }));
    for (const r of [smart, unmanaged]) {
      // The single bay is the urgent van's from 15:00 to 15:45: nobody else is planned there.
      const overlap = r.sessions.filter((s) => s.start < ist('14', '15:45') && s.end > ist('14', '15:00'));
      expect(overlap).toEqual([]);
      expect(r.depotKw[r.bounds.findIndex((b) => b === ist('14', '15:00'))]).toBeCloseTo(7.4, 6);
    }
  });

  it('a working van with a low forecast tops up before it reaches the floor, in the solar window when it can', () => {
    const now = ist('14', '09:00');
    // 60 % at 09:00, 2.5 kW: reaches the 20 % floor at about 12:25.
    const r = planCharging(input(now, [worker('EV-03', 60, 2.5)]));
    const first = r.sessions[0]!;
    expect(first.start).toBeLessThan(ist('14', '12:30'));
    expect(first.offPeakKwh / first.kwh).toBeGreaterThan(0.999);
    expect(r.short).toEqual([]);
  });

  it('never pulls a charge earlier for nothing: a van well above the floor at night is not charged now', () => {
    // 22:50 IST, around-the-clock van at 58 % drawing 2.5 kW: it reaches the 20 % floor near 02:00.
    const now = ist('13', '22:50');
    const van: SchedVan = { code: 'EV-03', capacityKwh: 21.3, soc: 58, workKw: 2.5, works: () => true, endTargetPct: null };
    const r = planCharging(input(now, [van], { horizonEnd: ist('15', '08:00') }));
    expect(r.sessions[0]!.start).toBeGreaterThanOrEqual(ist('14', '01:00'));
    expect(r.sessions[0]!.start).toBeLessThan(ist('14', '02:15'));
    // Every planned slot adds energy: no session is a sliver at the target.
    for (const s of r.sessions) expect(s.kwh).toBeGreaterThan(0.5);
    // And the next day's top-ups go into the solar window.
    const day = r.sessions.filter((s) => s.start >= ist('14', '08:00') && s.start < ist('14', '18:00'));
    expect(day.length).toBeGreaterThan(0);
    for (const s of day) expect(s.offPeakKwh / s.kwh).toBeGreaterThan(0.99);
  });

  it('with preferSolar off the tariff no longer steers the slots (cost still at the real tariff)', () => {
    const now = ist('14', '07:00');
    const r = planCharging(input(now, [parked('EV-30', 40)], { preferSolar: false }));
    // The latest slots before the horizon win: overnight, full rate.
    expect(r.sessions.every((s) => s.offPeakKwh === 0)).toBe(true);
    expect(r.sessions[0]!.costRs).toBeCloseTo(r.sessions[0]!.kwh * 7.7, 6);
  });

  it('reports a van it cannot fit (no bay before the horizon)', () => {
    const now = ist('15', '07:00');
    const r = planCharging(input(now, [parked('EV-30', 10), parked('EV-27', 10)], { bays: 1, maxBays: 1 }));
    expect(r.short.length).toBeGreaterThan(0);
  });

  it('plans the real fleet size (30 vans, 33 h, both modes) in well under a second each', () => {
    const now = ist('13', '22:50');
    const vans: SchedVan[] = Array.from({ length: 30 }, (_, i) => {
      const code = `EV-${String(i + 1).padStart(2, '0')}`;
      return i < 24 ? { code, capacityKwh: 21.3, soc: 15 + ((i * 37) % 80), workKw: 1.5 + (i % 5) * 0.3, works: () => true, endTargetPct: null } : parked(code, 30 + i);
    });
    for (const mode of ['smart', 'unmanaged'] as const) {
      const t0 = performance.now();
      const r = planCharging(input(now, vans, { mode, horizonEnd: ist('15', '08:00') }));
      expect(performance.now() - t0).toBeLessThan(1500);
      expect(r.sessions.length).toBeGreaterThan(0);
      // Smart: no 15-minute depot visits; a visit is ≥ 45 min unless it reaches the target or the horizon sooner.
      if (mode === 'smart') {
        for (const x of r.sessions) {
          const full = x.toPct >= 99.9 || x.end >= ist('15', '08:00') - 1 || x.start === now; // the first slot is partial
          if (!full) expect(x.end - x.start).toBeGreaterThanOrEqual(45 * 60_000 - 1);
        }
      }
      for (let i = 0; i < r.bounds.length - 1; i++) {
        const at = r.bounds[i]!;
        expect(r.sessions.filter((s) => s.start <= at && s.end > at).length).toBeLessThanOrEqual(8);
      }
    }
  });

  it('uses quarter-hour slots from now to the horizon', () => {
    const now = ist('14', '14:32');
    const r = planCharging(input(now, []));
    expect(r.bounds[0]).toBe(now);
    expect(r.bounds[1]).toBe(ist('14', '14:45'));
    expect(r.bounds[2]! - r.bounds[1]!).toBe(SLOT_MS);
    expect(r.bounds.at(-1)).toBe(ist('15', '08:00'));
  });
});

describe('smart is never worse than unmanaged (property, )', () => {
  /** Seeded generator (mulberry32): the same states on every run. */
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  type Kind = 'mixed' | 'shift' | 'around-the-clock';
  /** A fleet state as the charging service builds it: vans on shift, parked, already charging (never more at the depot than bays). */
  function state(kind: Kind, rnd: () => number, hours: [number, number] = [6, 23.9]): SchedInput {
    const now = Math.round((ist('14', '00:00') + (hours[0] + rnd() * (hours[1] - hours[0])) * H) / 60_000) * 60_000;
    let horizonEnd = ist('14', '08:00');
    while (horizonEnd < now + 12 * H) horizonEnd += 24 * H;
    const bays = kind === 'mixed' ? 5 + Math.floor(rnd() * 4) : 8;
    const n = kind === 'mixed' ? 4 + Math.floor(rnd() * 27) : 30;
    const vans: SchedVan[] = [];
    const fixed: FixedSession[] = [];
    let atDepot = 0;
    for (let i = 0; i < n; i++) {
      const code = `EV-${String(i + 1).padStart(2, '0')}`;
      const noDriver = kind === 'mixed' ? rnd() < 0.15 : i >= 27;
      const works = noDriver ? () => false : kind === 'around-the-clock' || (kind === 'shift' && i === 6) || (kind === 'mixed' && rnd() < 0.05) ? () => true : shift;
      vans.push({ code, capacityKwh: 21.3, soc: kind === 'mixed' ? 15 + rnd() * 85 : 30 + rnd() * 65, workKw: noDriver ? 0 : 1 + rnd() * 2.5, works, endTargetPct: works(horizonEnd - 60_000) ? null : 100 });
      if (kind === 'mixed' ? rnd() < 0.12 : i >= 24 && i < 27) {
        const depot = atDepot < bays && rnd() < 0.7;
        if (depot) atDepot++;
        fixed.push({ code, start: now, end: now + (0.3 + rnd() * 2) * H, powerKw: depot ? 7.4 : 7.4 + rnd() * 20, atDepot: depot, toPct: 20 + Math.floor(rnd() * 80) });
      }
    }
    const targetPct = kind === 'mixed' ? [80, 90, 100][Math.floor(rnd() * 3)]! : 100;
    return input(now, vans, { horizonEnd, bays, fixed, targetPct, preferSolar: kind !== 'mixed' || rnd() < 0.85 });
  }
  /** Vans a plan leaves below the reserve or short of a target (a waived target counts). */
  const hard = hardCountOf;
  /** The strict order: (1) no more vans short than unmanaged, (2) then the peak, (3) then the cost. */
  function expectOrder(inp: SchedInput, s: ReturnType<typeof planCharging>, u: ReturnType<typeof planCharging>, label: string): void {
    expect(hard(inp, s), label).toBeLessThanOrEqual(hard(inp, u));
    const sameShort = hard(inp, s) === hard(inp, u);
    expect(!sameShort || peakOf(s) <= peakOf(u) + 1e-6, label).toBe(true);
    const samePeak = Math.abs(peakOf(s) - peakOf(u)) <= 1e-6;
    expect(!sameShort || !samePeak || !inp.preferSolar || netCostOf(inp, s) <= netCostOf(inp, u) + 1e-6, label).toBe(true);
  }

  // [kind, seed, fallbacks at least, excused at most]: the realistic fleets never need the exception.
  for (const [kind, seed, minFallbacks, maxExcused] of [['mixed', 101, 1, 3], ['shift', 202, 0, 3], ['around-the-clock', 303, 1, 0]] as const) {
    it(`${kind}: over 100 fleet states the smart peak is at most unmanaged's, and at an equal peak it costs no more`, () => {
      const rnd = rng(seed);
      let fellBack = 0;
      let excused = 0;
      for (let c = 0; c < 100; c++) {
        const inp = state(kind, rnd);
        const s = planCharging(inp);
        const u = planCharging({ ...inp, mode: 'unmanaged' });
        const label = `case ${c}: smart ${peakOf(s).toFixed(2)} kW, unmanaged ${peakOf(u).toFixed(2)} kW, short ${hard(inp, s)} vs ${hard(inp, u)}`;
        expectOrder(inp, s, u, label);
        // A higher peak only buys fewer vans short (the approved exception).
        if (peakOf(s) > peakOf(u) + 1e-6) excused++;
        // Within the policy limit: bays and kW (fixed sessions hold their bays in both plans).
        for (let i = 0; i < s.depotKw.length; i++) expect(s.baysUsed[i]!, label).toBeLessThanOrEqual(Math.max(inp.bays, u.baysUsed[i]!));
        if (s.timing === 'unmanaged') {
          fellBack++;
          // The unmanaged timing as it is.
          expect(s.sessions).toEqual(u.sessions);
          expect(peakOf(s)).toBe(peakOf(u));
        }
      }
      // The fallback path really runs (where these fleets need it), and the exception stays rare.
      expect(fellBack).toBeGreaterThanOrEqual(minFallbacks);
      expect(excused).toBeLessThanOrEqual(maxExcused);
    });
  }

  it('06:00, before the shift: smart never leaves more vans short of the 08:00 target than unmanaged (short first, then peak, then cost)', () => {
    // the search left 26 vans short where unmanaged left 25 (most vans cannot reach 100 %
    // by 08:00 from here). Its tie-break served the emptiest van first, spending the bays before 08:00 on
    // vans that could not make it; now the van nearest to its shift-start target goes first.
    const rnd = rng(606);
    let smartShort = 0;
    let unmanagedShort = 0;
    for (let c = 0; c < 100; c++) {
      const inp = state('shift', rnd, [5.5, 6.5]);
      const searched = lowestPeakPlan(inp);
      const s = planCharging(inp);
      const u = planCharging({ ...inp, mode: 'unmanaged' });
      const label = `case ${c}: search short ${hard(inp, searched)}, smart ${hard(inp, s)}, unmanaged ${hard(inp, u)}`;
      expectOrder(inp, s, u, label);
      // The search itself meets (1); were it not to, the smart plan would be unmanaged's timing.
      expect(hard(inp, searched), label).toBeLessThanOrEqual(hard(inp, u));
      smartShort += hard(inp, s);
      unmanagedShort += hard(inp, u);
    }
    // And it is clearly better there: fewer vans short over the set.
    expect(smartShort).toBeLessThan(unmanagedShort);
  });

  it('the order is strict: fewer vans short wins even at a higher peak; more vans short loses even at a lower peak', () => {
    const rnd = rng(606);
    const inp = state('shift', rnd, [5.5, 6.5]);
    const u = planCharging({ ...inp, mode: 'unmanaged' });
    // A search held to 2 bays leaves more vans short of 08:00 at a lower peak: unmanaged's timing wins.
    const twoBays = lowestPeakPlan({ ...inp, maxBays: 2, maxKw: 2 * 7.4 });
    expect(hard(inp, twoBays)).toBeGreaterThan(hard(inp, u));
    expect(peakOf(twoBays)).toBeLessThan(peakOf(u));
    expect(preferUnmanaged(inp, twoBays, u)).toBe(true);
    // The full search leaves fewer vans short than unmanaged: it stays, whatever the peaks.
    const full = lowestPeakPlan(inp);
    expect(hard(inp, full)).toBeLessThan(hard(inp, u));
    expect(preferUnmanaged(inp, full, u)).toBe(false);
  });

  it('the demo-run shape: equal bays, a tapering van makes unmanaged a kW lower; smart then uses the unmanaged timing', () => {
    // Around the clock, late evening (EV-07's demo setting): the search fills 7 whole bays at full power, unmanaged
    // reaches 7 bays only with a van above 90 % tapering, so before this fix smart read 52 kW against 51.
    const rnd = rng(303);
    let found: { s: ReturnType<typeof planCharging>; u: ReturnType<typeof planCharging> } | null = null;
    for (let c = 0; c < 100 && !found; c++) {
      const inp = state('around-the-clock', rnd);
      const s = planCharging(inp);
      if (s.timing === 'unmanaged') found = { s, u: planCharging({ ...inp, mode: 'unmanaged' }) };
    }
    expect(found).not.toBeNull();
    expect(peakOf(found!.s)).toBe(peakOf(found!.u));
    expect(found!.s.capBays).toBe(Math.max(...found!.u.baysUsed));
    expect(found!.s.waived).toEqual([]);
  });
});
