import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inSolarWindow, localDay, localMidnight, rng } from '@greenfleet/shared';
import { Bus } from '../src/core/bus.js';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Org } from '../src/models/org.js';
import { Bay } from '../src/modules/chargers/model.js';
import { ChargingSession } from '../src/modules/charging/model.js';
import { SCHED, SLOT_MS, chargeFor } from '../src/modules/charging/scheduler.js';
import { ChargingService, type OpsView } from '../src/modules/charging/service.js';
import type { Ingest } from '../src/modules/telemetry/ingest.js';
import { startTestDb } from './mongo.js';

/**
 * Module ⑧: a full simulated day on an accelerated clock, like the sweep.
 *
 * Real: the charging service (a new plan every 15 simulated minutes and after every plug-in or
 * unplug, the planned sessions stored in MongoDB, isDue / takeDue, the sessions the vans make, and
 * the cost, peak and peak-time figures the Charging screen shows), the scheduler and the tariff.
 *
 * Not the product: the depot dispatcher below stands in for operations and the simulator, so a
 * day takes seconds. 30 vans (24 with a driver on the 08:00–20:00 shift, 6 without), 8 bays at
 * 7.4 kW. A working van uses the service's own working power (18 km/h × 0.12 kWh/km); a van at a
 * bay charges by the scheduler's charge model, which mirrors the simulator's battery
 * (scheduler.test.ts). The dispatcher follows the operations rules each mode plans for: smart, a
 * van charges when its planned slot comes (a driver before each hourly trip, at its own minute of
 * the hour, as operations checks before each trip); unmanaged, drivers plug in when their shift ends and a van
 * without a driver as soon as it is below target − 5 %; in both, a van at the planning floor
 * charges at once. All vans travel to the depot instantly; a van finding no free bay waits.
 *
 * Two days run; the second is measured, so it starts from each mode's own overnight charging.
 * Measured: the depot load per minute. Checked: the peak (quarter-hour average, as the screen
 * shows it) and its time, against what the service forecast that morning and reports that night.
 */

const DAY1 = '2030-03-12';
const DAY = '2030-03-13'; // the measured day, a Wednesday; fixed, so every run plans the same days
const MIN = 60_000;
const HOUR = 60 * MIN;
const BAY_KW = 7.4;
const CAP = 21.3;
// The service's working power when a van has no routes yet is 18 km/h × its kWh/km. 0.065 kWh/km gives
// 1.2 kW, about 14 kWh (66 % of the pack) over a 12-hour shift: a van charged overnight lasts its shift.
const KWH_PER_KM = 0.065;
const WORK_KW = KWH_PER_KM * 18;
const SHIFT = { start: 8, end: 20 };
const POLICY = { targetPct: 90, preferSolar: true, maxBays: 8, maxKw: 59.2 };

interface Van {
  code: string;
  id: Types.ObjectId;
  driver: boolean;
  soc: number;
  bayN: number | null;
  toPct: number;
  waiting: boolean;
}

interface DayResult {
  /** Measured depot load, kW, per minute of the day. */
  kw: number[];
  /** The Charging screen's figures at 07:00 (forecast) and at 23:45 (the day nearly over). */
  morning: { peakKw: number; peakAt: string | null; peakNote: string };
  night: { peakKw: number; peakAt: string | null; peakNote: string };
  minSoc: number;
  bayMinutesMax: number;
}

const hourOf = (t: number) => new Date(t + 5.5 * HOUR).getUTCHours();
const works = (driver: boolean, t: number) => driver && hourOf(t) >= SHIFT.start && hourOf(t) < SHIFT.end;

/** Quarter-hour averages of a per-minute series, keyed by the quarter's start. */
function quarters(kw: number[], midnight: number): { at: number; kw: number }[] {
  const out: { at: number; kw: number }[] = [];
  for (let q = 0; q < 96; q++) out.push({ at: midnight + q * SLOT_MS, kw: kw.slice(q * 15, q * 15 + 15).reduce((a, b) => a + b, 0) / 15 });
  return out;
}
/** The peak and its time as the screen defines them: the highest quarter, timed at the first quarter within 0.5 kW of it. */
function peakOf(qs: { at: number; kw: number }[]) {
  const kw = Math.max(...qs.map((q) => q.kw));
  return { kw, at: qs.find((q) => q.kw >= kw - 0.5)?.at ?? NaN };
}

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

async function runDay(smart: boolean): Promise<DayResult> {
  await Promise.all([Org.deleteMany({}), Bay.deleteMany({}), ChargingSession.deleteMany({})]);
  const org = await Org.create({
    name: 'Day fleet', depot: { name: 'Depot', lat: 28.66585, lon: 77.35115, nodeId: 1 }, timeZone: 'Asia/Kolkata',
    autopilot: { enabled: true }, chargingPolicy: POLICY, smartCharging: { enabled: smart },
  });
  await Bay.insertMany(Array.from({ length: 8 }, (_, i) => ({ orgId: org._id, n: i + 1, state: 'free', powerKw: BAY_KW })));

  // The same fleet in both modes: start-of-day charge from a fixed seed.
  const r = rng('charging-day');
  const vans: Van[] = Array.from({ length: 30 }, (_, i) => ({
    code: `EV-${String(i + 1).padStart(2, '0')}`, id: new Types.ObjectId(), driver: i < 24,
    soc: Math.round(i < 24 ? 45 + r.next() * 45 : 30 + r.next() * 55), bayN: null, toPct: 0, waiting: false,
  }));
  const start = localMidnight(DAY1).getTime();
  const midnight = localMidnight(DAY).getTime();
  const clock = fixedClock(new Date(start));
  const bus = new Bus();
  const live = new Map(
    vans.map((v) => [v.code, {
      code: v.code, last: { soc: v.soc }, x: 0, y: 0, plugged: null as null | { where: string; bayN: number | null; chargerId: string | null },
      queued: false, kwhPerKm14d: KWH_PER_KM, capacityKwh: CAP, day: { d: DAY1, kwhCharged: 0, kwhOffPeak: 0 },
    }]),
  );
  const ingest = { vans: live, kwhPerKmOf: () => KWH_PER_KM, atDepot: () => true, rangeKm: () => 0 } as unknown as Ingest;
  const ops: OpsView = {
    vans: new Map(vans.map((v) => [v.code, { code: v.code, id: v.id, driver: v.driver, capacityKwh: CAP, phase: 'parked' }])),
    chargeTargetPct: POLICY.targetPct,
    setTargetPct(p) {
      this.chargeTargetPct = p;
    },
    works: (code, t) => works(vans.find((v) => v.code === code)!.driver, t),
    setCharging: () => undefined,
  };
  const svc = new ChargingService({
    orgId: org._id, clock, log: createMemoryLogger(), bus, ingest, ops, hubStatus: () => null, depot: { x: 0, y: 0 }, emit: () => undefined,
  });
  // Re-planning runs on the simulated clock below (every 15 minutes and after each plug-in or
  // unplug), not on the service's real-time debounce, so each run makes the same plans.
  (svc as unknown as { requestReplan: (reason: string) => void }).requestReplan = () => undefined;
  await svc.start();

  const bays = new Map<number, string | null>(Array.from({ length: 8 }, (_, i) => [i + 1, null]));
  const kw: number[] = [];
  let events = 0;
  let minSoc = 100;
  const plug = (v: Van, toPct: number) => {
    v.toPct = Math.min(100, toPct);
    if (v.soc >= v.toPct - 0.5) return;
    const free = [...bays.entries()].find(([, c]) => c === null)?.[0] ?? null;
    if (free === null) {
      v.waiting = true; // a van finding no free bay waits for one
      return;
    }
    v.waiting = false;
    bays.set(free, v.code);
    v.bayN = free;
    live.get(v.code)!.plugged = { where: 'bay', bayN: free, chargerId: null };
    bus.emit('vanEvent', { v: 1, id: v.code, t: clock.now().getTime(), type: 'plugged', data: { where: 'bay', bayN: free, soc: v.soc } });
    events++;
  };
  const unplug = (v: Van) => {
    bays.set(v.bayN!, null);
    v.bayN = null;
    live.get(v.code)!.plugged = null;
    bus.emit('vanEvent', { v: 1, id: v.code, t: clock.now().getTime(), type: 'unplugged', data: { soc: v.soc } });
    events++;
  };
  let morning: DayResult['morning'] | null = null;
  let night: DayResult['night'] | null = null;
  const figures = async () => {
    const p = (await svc.plan()).stats as { peakKw: number; peakAt: string | null; peakNote: string };
    return { peakKw: p.peakKw, peakAt: p.peakAt, peakNote: p.peakNote };
  };

  for (let m = 0; m < 48 * 60; m++) {
    const t = start + m * MIN;
    clock.set(new Date(t));
    if (t === midnight) for (const l of live.values()) l.day = { d: DAY, kwhCharged: 0, kwhOffPeak: 0 };
    if (m % 15 === 0) await svc.replan('quarter hour');
    if (t === midnight + 7 * HOUR) morning = await figures();
    if (t === midnight + 23 * HOUR + 45 * MIN) night = await figures();

    // Decisions at the start of the minute (the operations rules each mode plans for).
    for (const [i, v] of vans.entries()) {
      const working = works(v.driver, t);
      if (v.bayN !== null) continue;
      if (v.waiting || v.soc <= SCHED.floorPct) {
        plug(v, v.waiting ? v.toPct : POLICY.targetPct);
        continue;
      }
      if (smart) {
        // Each driver starts a trip every hour, at its own minute (trips are not in step across the fleet).
        const hourStart = working && m % 60 === (i * 7) % 60;
        if ((hourStart || !working) && svc.isDue(v.code, t, hourStart ? HOUR : 0)) {
          const due = await svc.takeDue(v.code, t, hourStart ? HOUR : 0);
          if (due) plug(v, due.toPct);
        }
      } else if (!v.driver ? v.soc < POLICY.targetPct - 5 : hourOf(t) === SHIFT.end && m % 60 === 0) {
        plug(v, POLICY.targetPct);
      }
    }
    // The service records each plug-in when it happens and re-plans (operations reports it within a second).
    if (events > 0) {
      events = 0;
      await svc.replan('plugged');
    }
    // The minute itself: charging at the bays, working on the road.
    let load = 0;
    for (const v of vans) {
      const l = live.get(v.code)!;
      if (v.bayN !== null) {
        const c = chargeFor(v.soc, MIN, CAP, BAY_KW, v.toPct);
        v.soc = c.soc;
        load += c.kwh * 60;
        l.day.kwhCharged += c.kwh;
        if (inSolarWindow(new Date(t))) l.day.kwhOffPeak += c.kwh;
      } else if (works(v.driver, t) && !v.waiting) {
        v.soc = Math.max(0, v.soc - ((WORK_KW / 60) / CAP) * 100);
      }
      l.last.soc = v.soc;
      if (t >= midnight) minSoc = Math.min(minSoc, v.soc);
    }
    if (t >= midnight) kw.push(load);
    // A van that reached its target unplugs at the end of the minute.
    clock.set(new Date(t + MIN));
    for (const v of vans) if (v.bayN !== null && v.soc >= v.toPct - 0.05) unplug(v);
    if (events > 0) {
      events = 0;
      await svc.replan('unplugged');
    }
  }
  clock.set(new Date(start + 48 * HOUR));
  await svc.replan('end of day');
  await svc.stop();
  const bayMinutesMax = Math.max(...kw.map((x) => Math.round(x / BAY_KW)));
  return { kw, morning: morning!, night: night!, minSoc, bayMinutesMax };
}

describe('a full simulated day of the charging service (EXT-CHS-03, EXT-CHS-04)', () => {
  const midnight = localMidnight(DAY).getTime();
  const at = (iso: string | null) => (iso === null ? NaN : Date.parse(iso));
  let smart: DayResult;
  let unmanaged: DayResult;

  beforeAll(async () => {
    smart = await runDay(true);
    unmanaged = await runDay(false);
  }, 300_000);

  it('unmanaged: the peak is when the shift ends, as forecast that morning ("all vans at 20:00")', () => {
    const qs = quarters(unmanaged.kw, midnight);
    const peak = peakOf(qs);
    const hhmm = new Date(peak.at + 5.5 * HOUR).toISOString().slice(11, 16);
    expect(hhmm).toBe('20:00');
    expect(unmanaged.morning.peakNote).toBe('all vans at 20:00');
    expect(at(unmanaged.morning.peakAt)).toBe(peak.at);
    // The forecast peak matches the measured one within 1 kW (the screen rounds to whole kW).
    expect(Math.abs(unmanaged.morning.peakKw - peak.kw)).toBeLessThanOrEqual(1);
    // At night the figure comes from the sessions the vans really made: the same peak and time.
    expect(at(unmanaged.night.peakAt)).toBe(peak.at);
    expect(Math.abs(unmanaged.night.peakKw - peak.kw)).toBeLessThanOrEqual(1);
    expect(peak.kw).toBeLessThanOrEqual(8 * BAY_KW + 1e-6);
  });

  it('smart: lowest peak first: a much lower peak, inside the policy limit; the forecast that morning and the figure that night match the measured day', () => {
    const qs = quarters(smart.kw, midnight);
    const peak = peakOf(qs);
    const uPeak = peakOf(quarters(unmanaged.kw, midnight));
    expect(peak.kw).toBeLessThan(uPeak.kw / 2);
    expect(peak.kw).toBeLessThanOrEqual(POLICY.maxKw + 1e-6);
    expect(smart.morning.peakNote).toBe('spread across the day');
    // The screen shows the smart peak without a time; it must hold all day: forecast and measured within 1 kW.
    expect(Math.abs(smart.morning.peakKw - peak.kw)).toBeLessThanOrEqual(1);
    // That night the figure comes from the sessions the vans really made: same quarter hour, within 1 kW.
    expect(at(smart.night.peakAt)).toBe(peak.at);
    expect(Math.abs(smart.night.peakKw - peak.kw)).toBeLessThanOrEqual(1);
  });

  it('both days keep every van above the planning floor and never use more than the 8 bays', () => {
    expect(smart.minSoc).toBeGreaterThanOrEqual(SCHED.floorPct - 1);
    expect(unmanaged.minSoc).toBeGreaterThanOrEqual(SCHED.floorPct - 1);
    expect(smart.bayMinutesMax).toBeLessThanOrEqual(8);
    expect(unmanaged.bayMinutesMax).toBeLessThanOrEqual(8);
    expect(localDay(new Date(midnight))).toBe(DAY);
  });
});
