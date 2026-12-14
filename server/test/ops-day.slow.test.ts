import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localMidnight, rng, type Cmd, type Telemetry, type VanEventMsg } from '@greenfleet/shared';
import { ChargePoints, SimVan } from '@greenfleet/simulator';
import { Bus } from '../src/core/bus.js';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Org } from '../src/models/org.js';
import { Bay } from '../src/modules/chargers/model.js';
import { ChargingSession } from '../src/modules/charging/model.js';
import { SLOT_MS } from '../src/modules/charging/scheduler.js';
import { ChargingService } from '../src/modules/charging/service.js';
import { MapLayer, RoadEdge, RoadNode } from '../src/modules/map/model.js';
import { DayPlan, Route } from '../src/modules/ops/model.js';
import { OPS, Operations } from '../src/modules/ops/operations.js';
import { Planner } from '../src/modules/ops/planner.js';
import { loadRoadGraph } from '../src/modules/routing/graph.js';
import { Ingest } from '../src/modules/telemetry/ingest.js';
import { VanState } from '../src/modules/telemetry/model.js';
import { Van } from '../src/modules/vans/model.js';
import { gid, gridInput, ORIGIN } from './fixtures/world.js';
import { startTestDb } from './mongo.js';

/**
 * Module ⑧: a full simulated day with the REAL operations module, in shift
 * mode (OPS_AROUND_THE_CLOCK=false: new delivery plans only 08:00–20:00), smart and unmanaged.
 *
 * Real: Operations (trips, depot returns, bay requests, the off-duty charging rule, its tick),
 * the Planner and road graph (a synthetic street grid in MongoDB), the simulator's own vans and
 * charge points (SimVan, Battery, ChargePoints: driving, dwelling, charging, events), the Ingest
 * (telemetry, plug state, kWh counters, route energy), the ChargingService and scheduler.
 *
 * Not the product, and why:
 * - MQTT is replaced by direct calls (commands to the vans, telemetry and events to the bus), so
 *   two days run in minutes. The simulator's command handling is copied from simulator/src/index.ts.
 * - The clock is fixed and stepped 5 s at a time (the ingest counts energy for gaps up to 5 s);
 *   operations' tick runs every step (its interval is 5 s), the charging plan every simulated
 *   15 minutes and after each plug-in or unplug (its timer and 1.5 s debounce are real-time).
 * - No detector or incidents (module ⑤'s low-charge reroutes are tested in incidents.test.ts):
 *   the vans follow operations' own rules only. Bay hardware faults are switched off
 *   (tested in charging.test.ts). Air temperature is a constant 24 °C.
 * - Operations' and the charging service's work runs on one queue (in production each van has its
 *   own chain), so the vans never interleave by database timing and every run makes the same day.
 *
 * Measured on the second day (36 h from noon the day before, which builds each mode's own
 * overnight state): depot load (the power the vans draw at the bays, from their telemetry), bays
 * in use against the plan's cap, and every driver van's charge when its shift starts.
 */

const DAY1 = '2030-03-12';
const DAY = '2030-03-13';
const MIN = 60_000;
const HOUR = 60 * MIN;
const STEP_S = 5;
const AIR_C = 24;
const POLICY = { targetPct: 90, preferSolar: true, maxBays: 8, maxKw: 59.2 };
const VANS = 30;
const DRIVERS = 24;

interface DayResult {
  /** Depot load per minute of the measured day, kW (charging power drawn at the bays). */
  kw: number[];
  /** Most bays in use at once on the measured day (simulator hardware). */
  baysMax: number;
  /** Minutes on the measured day with more vans at bays than the smart plan's cap (in force since they plugged in). */
  overCap: { at: string; atBays: number; cap: number }[];
  /** Each driver van's charge at 08:00 on the measured day. */
  atShiftStart: Map<string, number>;
  minSoc: number;
  trips: number;
  sessions: number;
  errors: number;
  /** Debug only (OPS_DAY_DEBUG): each van's state at a few moments, and time spent. */
  snaps: Record<string, string[]>;
  timing: Record<string, number>;
}

const errorLines: unknown[] = [];
const hhmm = (t: number) => new Date(t + 5.5 * HOUR).toISOString().slice(11, 16);

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
  // A 20 × 20 street grid, 150 m apart (2.85 km square), the depot at its corner.
  const g = gridInput(20, 150);
  await RoadNode.insertMany(g.nodes.map((nd) => ({ ...nd, loc: { type: 'Point', coordinates: [nd.lon, nd.lat] } })));
  await RoadEdge.insertMany(g.edges.map((e) => ({ ...e, wayId: e.from })));
  await MapLayer.create({
    zoom: 0, layer: 'labels', chunk: 0, paths: [],
    labels: [
      { text: 'North Zone', x: ORIGIN.x + 800, y: ORIGIN.y + 900, kind: 'place', angle: 0 },
      { text: 'South Zone', x: ORIGIN.x + 2000, y: ORIGIN.y + 2000, kind: 'place', angle: 0 },
    ],
  });
}, 120_000);
afterAll(async () => {
  await db?.stop();
});

async function runDay(smart: boolean): Promise<DayResult> {
  await Promise.all([Org.deleteMany({}), Bay.deleteMany({}), Van.deleteMany({}), VanState.deleteMany({}), ChargingSession.deleteMany({}), DayPlan.deleteMany({}), Route.deleteMany({})]);
  const depotNode = (await RoadNode.findById(gid(0, 0)).lean())!;
  const org = await Org.create({
    name: 'Shift fleet', depot: { name: 'Depot', lat: depotNode.lat, lon: depotNode.lon, nodeId: depotNode._id }, timeZone: 'Asia/Kolkata',
    autopilot: { enabled: true }, chargingPolicy: POLICY, smartCharging: { enabled: smart },
  });
  await Bay.insertMany(Array.from({ length: 8 }, (_, i) => ({ orgId: org._id, n: i + 1, state: 'free', powerKw: 7.4 })));
  await Van.insertMany(
    Array.from({ length: VANS }, (_, i) => ({
      orgId: org._id, code: `EV-${String(i + 1).padStart(2, '0')}`, plate: `UP16 T ${1000 + i}`, model: 'Tata Ace EV', capacityKwh: 21.3,
      driverId: i < DRIVERS ? new Types.ObjectId() : null, inServiceSince: new Date('2025-03-01'), odoKmAtSeed: 10_000 + i * 100,
    })),
  );

  // From noon on the first day: its afternoon and night build each mode's own overnight state.
  const start = localMidnight(DAY1).getTime() + 12 * HOUR;
  const midnight = localMidnight(DAY).getTime();
  const end = midnight + 24 * HOUR;
  const clock = fixedClock(new Date(start));
  const log = createMemoryLogger();
  const bus = new Bus((event, err) => log.error('bus listener failed', { event, err }));
  const graph = await loadRoadGraph();
  const labels = await MapLayer.findOne({ zoom: 0, layer: 'labels' }).lean();
  const r = rng(`ops-day:${smart}`);
  const rand = () => r.next();
  const planner = new Planner(graph, labels!.labels.map((l) => ({ text: l.text!, x: l.x!, y: l.y! })), rand);

  // The simulator's world, in process (command handling as in simulator/src/index.ts).
  const sim = new Map<string, SimVan>();
  const chargers = new ChargePoints([], rand, start);
  for (const b of chargers.bays) {
    b.hw = 'ok';
    b.repairAt = null;
  }
  const events: VanEventMsg[] = [];
  const emitFor = (code: string) => (type: VanEventMsg['type'], data: Record<string, string | number | boolean | null> = {}) => {
    events.push({ v: 1, id: code, t: clock.now().getTime(), type, data });
  };
  const handle = (code: string, cmd: Cmd): void => {
    const emit = emitFor(code);
    if (cmd.type === 'init' || cmd.type === 'add_van') {
      sim.get(code)?.park(emit, chargers);
      sim.set(code, new SimVan({ code, ...cmd.data }, AIR_C, rand));
      return;
    }
    const van = sim.get(code);
    if (!van) return;
    if (cmd.type === 'route') van.setRoute(cmd.data, emit, chargers);
    else if (cmd.type === 'charge') van.startCharging(cmd.data, emit, chargers);
    else if (cmd.type === 'park') van.park(emit, chargers);
    else if (cmd.type === 'time_scale') van.ts = cmd.data.scale;
  };

  const ingest = new Ingest({ bus, log, clock, depot: graph.xyOf(depotNode._id), keepRaw: false });
  bus.on('telemetry', (t) => ingest.onTelemetry(t)); // the ingest first, as in runtime.ts
  bus.on('vanEvent', (e) => ingest.onEvent(e));
  const ops = new Operations({ bus, sink: { publishCmd: async (v, c) => handle(v, c) }, ingest, graph, planner, log, clock, rand, aroundTheClock: false });
  await ops.start();
  clearInterval((ops as unknown as { timer: NodeJS.Timeout }).timer); // ticked on the simulated clock below
  const svc = new ChargingService({
    orgId: org._id, clock, log, bus, ingest, ops, hubStatus: () => null, depot: graph.xyOf(depotNode._id), emit: () => undefined,
  });
  let replanWanted = false;
  (svc as unknown as { requestReplan: (reason: string) => void }).requestReplan = () => {
    replanWanted = true;
  };
  await svc.start();
  clearInterval((svc as unknown as { timer: NodeJS.Timeout }).timer);
  // Determinism (standing test rule): in production each van's work runs on its own chain, so vans
  // interleave by database timing; they share one seeded random sequence and race for bays. Here
  // all of operations' and the charging service's work runs on one queue, in the order it was
  // submitted, so every run makes the same day.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (fn: () => Promise<void>) => (queue = queue.then(fn).catch((err: unknown) => log.error('queued work failed', { err })));
  (ops as unknown as { serial: (code: string, fn: () => Promise<void>) => Promise<void> }).serial = (code, fn) => {
    const v = ops.vans.get(code);
    if (!v) return Promise.resolve();
    return (v.chain = enqueue(fn));
  };
  (svc as unknown as { serial: (fn: () => Promise<void>) => Promise<void> }).serial = (fn) => {
    const p = enqueue(fn);
    (svc as unknown as { chain: Promise<void> }).chain = p;
    return p;
  };

  /** Waits until operations and the charging service have handled everything (events included). */
  const settle = async () => {
    for (let k = 0; k < 50; k++) {
      while (events.length > 0) bus.emit('vanEvent', events.shift()!);
      await ops.whenInitialised();
      await queue;
      if (events.length === 0) return;
    }
  };

  const result: DayResult = { kw: [], baysMax: 0, overCap: [], atShiftStart: new Map(), minSoc: 100, trips: 0, sessions: 0, errors: 0, snaps: {}, timing: {} };
  if (process.env.OPS_DAY_DEBUG) {
    // Debug only: every claim and bay request in the last hour before the measured day's shift.
    const trace = (result.snaps['trace'] = [] as string[]);
    const inWindow = () => clock.now().getTime() >= midnight + 7 * HOUR && clock.now().getTime() < midnight + 9 * HOUR;
    const st = () => (svc as unknown as { state: { smart: { capBays: number }; version: number } | null }).state;
    const takeDue = svc.takeDue.bind(svc);
    svc.takeDue = async (code, now, within) => {
      const r = await takeDue(code, now, within);
      if (inWindow()) trace.push(`${hhmm(now)} takeDue ${code} within=${within / 60000}m cap=${st()?.smart.capBays} v=${st()?.version} -> ${JSON.stringify(r)}`);
      return r;
    };
    const o = ops as unknown as { requestBay: (ov: { code: string }, to?: number) => Promise<void> };
    const rb = o.requestBay.bind(ops);
    o.requestBay = async (ov, to) => {
      if (inWindow()) trace.push(`${hhmm(clock.now().getTime())} requestBay ${ov.code} to=${to} soc=${ingest.vans.get(ov.code)?.last.soc.toFixed(1)} phase=${(ov as unknown as { phase: string }).phase}`);
      return rb(ov, to);
    };
  }
  bus.emit('simStatus', { v: 1, t: start, state: 'online', vans: VANS, version: 'test' });
  await settle();

  
  const debug = !!process.env.OPS_DAY_DEBUG;
  const snapAt = new Set([midnight - 3 * HOUR, midnight - HOUR, midnight + 3 * HOUR, midnight + 7 * HOUR + 55 * MIN, midnight + 21 * HOUR]);
  const timed = async <T>(k: string, f: () => Promise<T> | T): Promise<T> => {
    const t0 = performance.now();
    const v = await f();
    result.timing[k] = (result.timing[k] ?? 0) + performance.now() - t0;
    return v;
  };
  let minuteKw = 0;
  let minuteN = 0;
  let minuteOver: DayResult['overCap'][number] | null = null;
  const capNow = () => (svc as unknown as { state: { smart: { capBays: number } } | null }).state?.smart.capBays ?? 8;
  /** Per van at a bay: the highest plan cap in force since it plugged in (a later, lower cap does not unplug it). */
  const capSincePlug = new Map<string, number>();
  const tick = (ops as unknown as { tick: () => Promise<void> }).tick.bind(ops);
  for (let t = start; t < end; t += STEP_S * 1000) {
    clock.set(new Date(t));
    if ((t - start) % SLOT_MS === 0 || replanWanted) {
      replanWanted = false;
      await timed('replan', () => svc.replan('step'));
    }
    const capAtTick = capNow(); // the cap operations claims under in this step
    await timed('opsTick', async () => {
      await tick();
      await settle();
    });
    if (debug && snapAt.has(t)) {
      result.snaps[hhmm(t) + (t >= midnight ? ' d2' : ' d1')] = [...ops.vans.values()].map((ov) => {
        const l = ingest.vans.get(ov.code);
        const sv = sim.get(ov.code) as unknown as { state: string };
        return `${ov.code} ${ov.driver ? 'D' : '-'} ${ov.phase} sim=${sv?.state} soc=${l?.last.soc.toFixed(1)} depot=${l ? Math.round(Math.hypot(l.x - graph.xyOf(depotNode._id).x, l.y - graph.xyOf(depotNode._id).y)) : '?'}m due=${svc.isDue(ov.code, t, 12 * HOUR)}`;
      });
    }
    // The simulator's tick: every van moves or charges, then reports.
    let load = 0;
    const t0 = performance.now();
    for (const van of sim.values()) {
      van.tick(STEP_S * van.ts, AIR_C, emitFor(van.code), chargers);
      const tel: Telemetry = van.telemetry(t);
      bus.emit('telemetry', tel);
      if (van.pluggedAt?.where === 'bay' && tel.kw < 0) load += -tel.kw;
      if (t >= midnight) {
        result.minSoc = Math.min(result.minSoc, tel.soc);
        if (t === midnight + 8 * HOUR && ops.vans.get(van.code)!.driver) result.atShiftStart.set(van.code, tel.soc);
      }
    }
    chargers.tick(STEP_S, t);
    result.timing.sim = (result.timing.sim ?? 0) + performance.now() - t0;
    await timed('events', settle);
    if (replanWanted) {
      replanWanted = false;
      await timed('replan', () => svc.replan('event'));
    }
    const plugged = chargers.bays.flatMap((b) => (b.plugged !== null ? [b.plugged] : []));
    for (const code of [...capSincePlug.keys()]) if (!plugged.includes(code)) capSincePlug.delete(code);
    for (const code of plugged) capSincePlug.set(code, Math.max(capSincePlug.get(code) ?? capAtTick, capAtTick, capNow()));
    if (t >= midnight) {
      const atBays = plugged.length;
      result.baysMax = Math.max(result.baysMax, atBays);
      // The cap in force since the earliest of the vans now at bays plugged in: vans are claimed
      // under the plan of their moment, and a re-plan that lowers the cap lets them finish.
      const cap = Math.max(0, ...capSincePlug.values());
      if (smart && atBays > cap && !minuteOver) minuteOver = { at: hhmm(t), atBays, cap };
      minuteKw += load;
      minuteN++;
      if (minuteN === MIN / (STEP_S * 1000)) {
        result.kw.push(minuteKw / minuteN);
        if (minuteOver) result.overCap.push(minuteOver);
        minuteKw = 0;
        minuteN = 0;
        minuteOver = null;
      }
    }
  }
  await svc.stop();
  await ops.stop();
  result.trips = await Route.countDocuments({ purpose: 'drops', startedAt: { $gte: new Date(midnight) } });
  result.sessions = await ChargingSession.countDocuments({ status: { $in: ['active', 'done'] }, actualStart: { $gte: new Date(midnight) } });
  result.errors = log.lines.filter((e) => e.level === 'error').length;
  errorLines.push(...log.lines.filter((e) => e.level === 'error' || e.level === 'warn').slice(0, 20));
  return result;
}

const quarters = (kw: number[]) => Array.from({ length: 96 }, (_, q) => kw.slice(q * 15, q * 15 + 15).reduce((a, b) => a + b, 0) / 15);

describe('a full simulated day with the real operations module, shift mode (EXT-CHS-03, EXT-CHS-04)', () => {
  let smart: DayResult;
  let unmanaged: DayResult;

  beforeAll(async () => {
    smart = await runDay(true);
    unmanaged = await runDay(false);
    // Diagnostics for a failing run (vitest silences the console): OPS_DAY_DEBUG=<file>.
    if (process.env.OPS_DAY_DEBUG) {
      const { writeFileSync } = await import('node:fs');
      const view = (r: DayResult) => ({ ...r, kw: quarters(r.kw).map((k, q) => `${hhmm(localMidnight(DAY).getTime() + q * SLOT_MS)} ${k.toFixed(1)}`), atShiftStart: Object.fromEntries(r.atShiftStart) });
      writeFileSync(process.env.OPS_DAY_DEBUG, JSON.stringify({ smart: view(smart), unmanaged: view(unmanaged), errorLines }, null, 1));
    }
  }, 900_000);

  it('the fleet really works: trips on the road, sessions at the depot, no errors', () => {
    for (const r of [smart, unmanaged]) {
      expect(r.trips).toBeGreaterThan(DRIVERS * 4);
      expect(r.sessions).toBeGreaterThan(DRIVERS / 2);
      expect(r.errors).toBe(0);
      expect(r.kw).toHaveLength(24 * 60);
    }
  });

  it('no driver van is left short when its shift starts (08:00): every one within the policy slack of the target', () => {
    // "Short" = more than 5 points below the target: the slack operations itself uses before it
    // plugs a parked van in again. A van charged to the target in the night loses about 2 points
    // by 08:00 to the parked auxiliary load (simulator physics), which the plan does not model.
    for (const r of [smart, unmanaged]) {
      expect(r.atShiftStart.size).toBe(DRIVERS);
      for (const soc of r.atShiftStart.values()) expect(soc).toBeGreaterThanOrEqual(POLICY.targetPct - 5);
    }
    expect(smart.minSoc).toBeGreaterThan(OPS.reservePct);
    expect(unmanaged.minSoc).toBeGreaterThan(OPS.reservePct);
  });

  it('bays: never more than the 8 the depot has; smart never has more vans at bays than the plan\'s cap they were claimed under', () => {
    expect(smart.baysMax).toBeLessThanOrEqual(8);
    expect(unmanaged.baysMax).toBeLessThanOrEqual(8);
    expect(smart.overCap).toEqual([]);
  });

  it('peak: unmanaged peaks when the shift ends (all 8 bays); smart cuts the peak and stays inside the policy limit', () => {
    const uq = quarters(unmanaged.kw);
    const sq = quarters(smart.kw);
    const uPeak = Math.max(...uq);
    const sPeak = Math.max(...sq);
    // Drivers come back after their last trip and plug in from 20:00: the evening reaches the day's
    // peak (the first quarters after midnight can tie it: the previous evening's charging running on).
    expect(Math.max(...uq.slice(20 * 4))).toBeCloseTo(uPeak, 6);
    expect(uq.slice(8 * 4, 20 * 4).every((k) => k < uPeak - 1)).toBe(true);
    expect(uPeak).toBeGreaterThan(8 * 7.4 * 0.95);
    expect(sPeak).toBeLessThanOrEqual(POLICY.maxKw);
    expect(sPeak).toBeLessThan(uPeak * 0.75);
  });
});
