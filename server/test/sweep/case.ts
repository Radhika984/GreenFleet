/**
 * Offline false-alarm sweep: one case (a random seed × an air temperature). See sweep.ts.
 *
 * The real simulator vans (SimVan, Battery, ChargePoints), the real ingest (Ingest: OCV fit,
 * voltage sag, idle and plug state, minute aggregates) and the real detector (Detector,
 * Baselines, RuleStore) run on a simulated clock: no wall time, no MQTT, no database. The
 * ingest and detector receive exactly the messages the simulator would publish.
 *
 * What is NOT the product: the dispatcher below. The server's operations module plans
 * routes on the OSM road graph in MongoDB; here a synthetic dispatcher drives the vans
 * through straight-line legs whose per-segment speeds follow the graph's road classes
 * (seed/graph.ts DEFAULT_SPEED_KPH), so the sweep can force the edge cases on purpose:
 * highway stretches, stop-and-go, drive-then-charge (depot bay and public hub), long idles,
 * depot returns. Public hubs are sweep fixtures, never shown anywhere.
 */
import { appendFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { project, rng, type Leg, type Telemetry, type VanEventMsg } from '@greenfleet/shared';
import { ChargePoints, SimVan } from '@greenfleet/simulator';
import { Bus, type Detection, type DetectionKind } from '../../src/core/bus.js';
import { fixedClock } from '../../src/core/clock.js';
import { createLogger } from '../../src/core/log.js';
import { Baselines } from '../../src/modules/anomaly/baselines.js';
import { Detector, HOT_MODULE_C } from '../../src/modules/anomaly/detector.js';
import { RuleStore } from '../../src/modules/rules/store.js';
import { Ingest } from '../../src/modules/telemetry/ingest.js';
import { generateHistory } from '../../src/seed/history.js';
import { vanProfiles } from '../../src/seed/profiles.js';

export interface CaseOptions {
  seed: number;
  /** Daily mean air temperature (°C); the day swings ±3 °C around it (min 03:00, max 15:00 IST). */
  airC: number;
  vans: number;
  warmupH: number;
  scoredH: number;
  /** Fault phase: one injection every `faultEveryMin` on a random van, held `faultHoldMin`, then cleared. */
  faultH: number;
  faultEveryMin: number;
  faultHoldMin: number;
  /**
   * Start from baselines bootstrapped from the seeded history (30 days of minutes before the
   * sweep's start, as `npm run seed` writes them), as a freshly seeded database does; default
   * true. False: start from empty baselines.
   */
  seedHistory?: boolean;
  /** Called every simulated hour with a one-line fleet summary (debugging). */
  progress?: (line: string) => void;
}

const TRACE = process.env.SWEEP_TRACE
  ? {
      file: process.env.SWEEP_TRACE,
      seed: Number(process.env.SWEEP_TRACE_CASE!.split(':')[0]),
      air: Number(process.env.SWEEP_TRACE_CASE!.split(':')[1]),
      from: Date.parse(process.env.SWEEP_TRACE_FROM!),
      to: Date.parse(process.env.SWEEP_TRACE_TO!),
    }
  : null;

type Profile = 'city' | 'highway' | 'stopgo' | 'hubber' | 'longidle' | 'depot';
const ANOMALY: DetectionKind[] = ['battery_heat', 'pack_hot', 'discharge_high', 'voltage_sag'];

export interface FalseAlarm {
  v: string;
  kind: DetectionKind;
  phase: 'warmup' | 'scored' | 'fault';
  at: string;
  profile: Profile;
  facts: Record<string, unknown>;
  /** The van's last 15 minutes, one entry per 30 s: state, km/h, kW, pack °C, thermal mode. */
  trace: string[];
}

export interface FaultRun {
  v: string;
  profile: Profile;
  module: number;
  at: string;
  state: string;
  thermalMode: string | null;
  spd: number;
  kw: number;
  alarmS: number | null;
  trigger: string | null;
  maxModuleC: number;
  derated: boolean;
  clearedDuringProtection: boolean;
  /** The alarm cleared while the fault was still active (it may raise again). */
  clearedWhileActive: boolean;
  /** A heat alarm was already open on the van when the fault was injected (a false alarm). */
  alreadyOpen: boolean;
  /** Minutes from clearing the fault to the alarm clearing (null: not within the watch). */
  clearMin: number | null;
}

export interface CaseResult {
  seed: number;
  airC: number;
  vanDays: number;
  /** Heat (z or forecast), discharge and sag alarms on vans with no fault. */
  falseAlarms: FalseAlarm[];
  /**
   * "High pack temperature" (guard with z below the rule's z) on vans with no fault: a warning
   * on a pack that really is hot, counted separately, not as a false alarm.
   */
  guardOnly: FalseAlarm[];
  rules: Record<'low_charge' | 'idle' | 'telemetry_delay', number>;
  faults: FaultRun[];
  stats: {
    ticks: number;
    wallS: number;
    /** Minutes of the scored window per thermal mode, over all vans. */
    modeMinutes: Record<string, number>;
    /** Per mode and load (e.g. "charge/drive"): β range over the vans, its source counts and the fleet R². */
    beta: Record<string, { min: number; max: number; van: number; fleet: number; none: number; held: number; fleetR2: number | null }>;
    hubCharges: number;
    bayCharges: number;
    highwayLegs: number;
    stopGoLegs: number;
    longIdles: number;
    maxSpeedKph: number;
    errors: number;
    /** Minutes of seeded history replayed into the baselines before the warm-up (0: none). */
    seededMinutes: number;
  };
}

const IST_MS = 5.5 * 3_600_000;
/** 00:00 IST, 2 Dec 2026. */
const START = Date.parse('2026-12-01T18:30:00Z');
const DEPOT = project(28.66585, 77.35115);
/** Public hubs (sweep fixtures): offsets from the depot in metres, 15 kW DC (sweep assumption). */
const HUBS = [
  { id: 'sweep-hub-1', dx: 3200, dy: 1800 },
  { id: 'sweep-hub-2', dx: -2500, dy: 2600 },
  { id: 'sweep-hub-3', dx: 4800, dy: -1500 },
  { id: 'sweep-hub-4', dx: 1200, dy: 4200 },
];
const HUB_KW = 15;
const BAY_KW = 7.4; // factors.depotBayPower
const SPEED = {
  city: [25, 25, 30, 35, 40, 50], // residential, tertiary, secondary, primary
  highway: [60, 70, 80], // trunk, motorway
  stopgo: [15, 20, 25],
};

const hourIst = (t: number) => (((t + IST_MS) % 86_400_000) + 86_400_000) % 86_400_000 / 3_600_000;
const iso = (t: number) => new Date(t + IST_MS).toISOString().slice(5, 16).replace('T', ' ') + ' IST';
const r1 = (n: number) => Math.round(n * 10) / 10;

export async function runCase(o: CaseOptions): Promise<CaseResult> {
  mongoose.set('bufferCommands', false); // timeline writes fail at once: no database in the sweep
  const wall0 = Date.now();
  let seededMinutes = 0;
  const r = rng(`sweep:${o.seed}:${o.airC}`);
  const rand = () => r.next();
  let now = START;
  const clock = fixedClock(new Date(now));
  let errors = 0;
  const log = createLogger((line) => {
    if (line.includes('"level":"error"') && !line.includes('van event write failed')) errors++;
  }, 'warn');
  const bus = new Bus();
  const ingest = new Ingest({ bus, log, clock, depot: { x: DEPOT[0], y: DEPOT[1] }, keepRaw: false });
  const baselines = new Baselines(log, clock);
  baselines.save = async () => undefined; // nothing persisted
  const rules = new RuleStore(log);
  bus.on('telemetry', (t) => ingest.onTelemetry(t)); // the ingest first, as in runtime.ts
  if (o.seedHistory !== false) {
    const h = generateHistory(new Date(START), vanProfiles(new Date(START)).slice(0, o.vans));
    seededMinutes = await baselines.replay(h.minutes, h.events);
  }
  const detector = new Detector({ bus, ingest, baselines, rules, log, clock });
  detector.start();

  const airAt = (t: number) => o.airC + 3 * Math.sin((2 * Math.PI * (hourIst(t) - 9)) / 24);
  const chargers = new ChargePoints(HUBS.map((h) => ({ chargerId: h.id, connectors: 2 })), rand, now);

  // ---- fleet --------------------------------------------------------------------------------
  const profiles: Profile[] = [];
  for (let i = 0; i < o.vans; i++) {
    profiles.push(i < 3 ? 'depot' : (['city', 'city', 'highway', 'stopgo', 'hubber', 'longidle'] as const)[i % 6]!);
  }
  interface OpsVan {
    van: SimVan;
    profile: Profile;
    wakeAt: number | null;
    action: (() => void) | null;
    tripsToday: number;
    day: number;
    shiftAt: number;
    bay: number | null;
    trace: string[];
  }
  const fleet = new Map<string, OpsVan>();
  const stats = { hubCharges: 0, bayCharges: 0, highwayLegs: 0, stopGoLegs: 0, longIdles: 0, maxSpeedKph: 0 };
  let routeN = 0;

  // The dispatcher's reactions run after the tick, as commands reach the simulator over MQTT;
  // reacting inside the van's emit let the van's own code overwrite the new state.
  const reactions: (() => void)[] = [];
  const emitFor = (code: string) => (type: VanEventMsg['type'], data: Record<string, string | number | boolean | null> = {}) => {
    const msg = { v: 1, id: code, t: now, type, data } as VanEventMsg;
    ingest.onEvent(msg);
    reactions.push(() => onEvent(code, type, data));
  };

  for (let i = 0; i < o.vans; i++) {
    const code = `EV-${String(i + 1).padStart(2, '0')}`;
    const van = new SimVan(
      { code, x: DEPOT[0] + r.range(-40, 40), y: DEPOT[1] + r.range(-40, 40), hdg: 0, soc: r.range(40, 95), odo: r.range(2000, 30000), kwhPerKm: r.range(0.128, 0.145), capacityKwh: 21.3 },
      airAt(now),
      rand,
    );
    fleet.set(code, { van, profile: profiles[i]!, wakeAt: null, action: null, tripsToday: 0, day: -1, shiftAt: 0, bay: null, trace: [] });
  }

  // ---- legs -----------------------------------------------------------------------------------
  const line = (from: [number, number], to: [number, number], segM: [number, number], speeds: readonly number[]) => {
    const points: [number, number][] = [from];
    const sp: number[] = [];
    const len = Math.hypot(to[0] - from[0], to[1] - from[1]);
    let d = 0;
    let s = speeds[Math.floor(rand() * speeds.length)]!;
    while (d < len) {
      d = Math.min(len, d + r.range(segM[0], segM[1]));
      const f = d / len;
      points.push([from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f]);
      if (rand() < 0.35) s = speeds[Math.floor(rand() * speeds.length)]!; // road class changes now and then
      sp.push(s);
    }
    return { points, speeds: sp };
  };
  /** A point dist metres from p, kept within 8 km of the depot. */
  const toward = (p: [number, number], dist: number): [number, number] => {
    for (let k = 0; k < 400; k++) {
      if (k > 0 && k % 40 === 0) dist *= 0.8; // near the edge: a shorter stretch
      const a = rand() * 2 * Math.PI;
      const q: [number, number] = [p[0] + dist * Math.cos(a), p[1] + dist * Math.sin(a)];
      if (Math.hypot(q[0] - DEPOT[0], q[1] - DEPOT[1]) < 8000) return q;
    }
    throw new Error(`toward: no point ${dist} m from ${p} within 8 km of the depot`);
  };
  const dropLeg = (from: [number, number], n: number, kind: 'city' | 'highway' | 'stopgo'): { legs: Leg[]; end: [number, number] } => {
    const parcels = r.int(1, 4);
    const dwellS = 60 + 45 * parcels; // PLAN.dwellBaseS + dwellPerParcelS × parcels
    if (kind === 'highway') {
      stats.highwayLegs++;
      const mid = toward(from, r.range(4000, 9000));
      const a = line(from, mid, [300, 900], SPEED.highway);
      const end = toward(mid, r.range(300, 900));
      const b = line(mid, end, [100, 300], SPEED.city);
      return { legs: [{ kind: 'drop', dropN: n, points: [...a.points, ...b.points.slice(1)], speeds: [...a.speeds, ...b.speeds], dwellS }], end };
    }
    if (kind === 'stopgo') {
      // Congested arterial: 100–300 m at 15–25 km/h between near-stops (signals, jams): a
      // 3–10 m crawl at 1 km/h, 11–36 s. (The simulator gives only drops a dwell.)
      stats.stopGoLegs++;
      const points: [number, number][] = [from];
      const speeds: number[] = [];
      let p = from;
      const stops = r.int(4, 9);
      for (let k = 0; k < stops; k++) {
        const q = toward(p, r.range(100, 300));
        const l = line(p, q, [80, 150], SPEED.stopgo);
        points.push(...l.points.slice(1));
        speeds.push(...l.speeds);
        const c = toward(q, r.range(3, 10));
        points.push(c);
        speeds.push(1);
        p = c;
      }
      const end = toward(p, r.range(150, 400));
      const l = line(p, end, [80, 150], SPEED.stopgo);
      points.push(...l.points.slice(1));
      speeds.push(...l.speeds);
      return { legs: [{ kind: 'drop', dropN: n, points, speeds, dwellS }], end };
    }
    const end = toward(from, r.range(400, 2000));
    const l = line(from, end, [100, 350], SPEED.city);
    return { legs: [{ kind: 'drop', dropN: n, points: l.points, speeds: l.speeds, dwellS }], end };
  };

  const send = (ov: OpsVan, purpose: 'drops' | 'charge' | 'depot', legs: Leg[]) => {
    ov.van.setRoute({ routeId: `sw-${++routeN}`, purpose, legs }, emitFor(ov.van.code), chargers);
    if (ov.bay !== null) ov.bay = null;
  };
  const pos = (ov: OpsVan): [number, number] => [ov.van.x, ov.van.y];
  const depotLeg = (from: [number, number]): Leg => {
    const l = line(from, [DEPOT[0], DEPOT[1]], [150, 400], SPEED.city);
    return { kind: 'depot', points: l.points, speeds: l.speeds, dwellS: 0 };
  };
  const hubOf = (from: [number, number]) => {
    let best = HUBS[0]!;
    let bd = Infinity;
    for (const h of HUBS) {
      const d = Math.hypot(DEPOT[0] + h.dx - from[0], DEPOT[1] + h.dy - from[1]);
      if (d < bd) [best, bd] = [h, d];
    }
    return { id: best.id, at: [DEPOT[0] + best.dx, DEPOT[1] + best.dy] as [number, number] };
  };

  const startTrip = (ov: OpsVan) => {
    ov.tripsToday++;
    const legs: Leg[] = [];
    let p = pos(ov);
    const drops = r.int(6, 12);
    for (let n = 1; n <= drops && legs.length < 34; n++) {
      const x = rand();
      const kind = ov.profile === 'highway' ? (x < 0.3 ? 'highway' : 'city') : ov.profile === 'stopgo' ? (x < 0.6 ? 'stopgo' : 'city') : x < 0.06 ? 'highway' : x < 0.12 ? 'stopgo' : 'city';
      const d = dropLeg(p, n, kind);
      if (legs.length + d.legs.length > 38) break;
      legs.push(...d.legs);
      p = d.end;
    }
    ingest.setDrops(ov.van.code, { total: drops, done: 0, onTime: 0 });
    if (ov.profile === 'hubber') {
      // Drive, then charge at a public hub (15 kW), then back to the depot.
      const h = hubOf(p);
      const l = line(p, h.at, [150, 400], SPEED.city);
      legs.push({ kind: 'hub', points: l.points, speeds: l.speeds, dwellS: 0 });
      send(ov, 'charge', legs);
    } else {
      legs.push(depotLeg(p));
      send(ov, 'drops', legs);
    }
  };

  const wake = (ov: OpsVan, inS: number, fn: () => void) => {
    ov.wakeAt = now + inS * 1000;
    ov.action = fn;
  };
  const inShift = (ov: OpsVan) => now >= ov.shiftAt && hourIst(now) < 18.5;

  const requestBay = (ov: OpsVan) => {
    if (ov.van.state === 'charging' || ov.van.state === 'queued') return; // already on a bay
    ov.bay = null;
    const taken = new Set([...fleet.values()].filter((x) => x !== ov).map((x) => x.bay).filter((b) => b !== null));
    const bay = chargers.bays.find((b) => b.hw === 'ok' && b.plugged === null && !taken.has(b.n));
    if (!bay) {
      ov.van.park(emitFor(ov.van.code), chargers);
      // No free bay: during the shift a van with ≥ 30 % goes back to work, otherwise it retries.
      wake(ov, 300, () => (inShift(ov) && ov.profile !== 'depot' && ov.van.battery.soc >= 30 ? startTrip(ov) : requestBay(ov)));
      return;
    }
    ov.bay = bay.n;
    stats.bayCharges++;
    ov.van.startCharging({ where: 'bay', bayN: bay.n, powerKw: BAY_KW, targetPct: 100 }, emitFor(ov.van.code), chargers);
  };

  const atDepot = (ov: OpsVan) => {
    const soc = ov.van.battery.soc;
    const night = !inShift(ov);
    if (soc < 55 || (night && soc < 95)) return requestBay(ov); // drive, then charge at the depot
    ov.van.park(emitFor(ov.van.code), chargers);
    if (night) return; // parked overnight: a long idle
    if (ov.profile === 'longidle' && ov.tripsToday === 1) {
      stats.longIdles++;
      return wake(ov, r.range(2, 4) * 3600, () => (inShift(ov) ? startTrip(ov) : undefined)); // 2–4 h parked
    }
    wake(ov, 600, () => (inShift(ov) ? startTrip(ov) : undefined)); // reload, 10 min
  };

  function onEvent(code: string, type: VanEventMsg['type'], data: Record<string, unknown>) {
    const ov = fleet.get(code)!;
    switch (type) {
      case 'plan_complete':
        if (data.purpose === 'charge') {
          stats.hubCharges++;
          const h = hubOf(pos(ov));
          ov.van.startCharging({ where: 'hub', chargerId: h.id, powerKw: HUB_KW, targetPct: 90 }, emitFor(code), chargers);
        } else atDepot(ov);
        break;
      case 'charge_complete':
        if (ov.bay !== null) ov.bay = null;
        if (Math.hypot(ov.van.x - DEPOT[0], ov.van.y - DEPOT[1]) > 200) send(ov, 'depot', [depotLeg(pos(ov))]);
        else if (inShift(ov) && ov.profile !== 'depot') wake(ov, 120, () => startTrip(ov));
        break;
      case 'drop_delivered': {
        const live = ingest.vans.get(code);
        if (live) ingest.setDrops(code, { total: live.day.dropsTotal, done: live.day.dropsDone + 1, onTime: 0 });
        // Low on charge mid-trip: drive on to the nearest public hub (drive-then-charge).
        if (ov.van.battery.soc < 22 && ov.profile !== 'hubber') {
          const h = hubOf(pos(ov));
          const l = line(pos(ov), h.at, [150, 400], SPEED.city);
          send(ov, 'charge', [{ kind: 'hub', points: l.points, speeds: l.speeds, dwellS: 0 }]);
        }
        break;
      }
    }
  }

  /** Every 5 s: shift starts and timed actions. */
  const dispatch = () => {
    const day = Math.floor((now + IST_MS) / 86_400_000);
    for (const ov of fleet.values()) {
      if (ov.day !== day) {
        ov.day = day;
        ov.tripsToday = 0;
        ov.shiftAt = now - (hourIst(now) - 8) * 3_600_000 + r.range(0, 60) * 60_000; // 08:00–09:00
      }
      if (ov.wakeAt !== null && now >= ov.wakeAt) {
        const fn = ov.action!;
        ov.wakeAt = null;
        ov.action = null;
        fn();
        continue;
      }
      const st = ov.van.state;
      const atBase = Math.hypot(ov.van.x - DEPOT[0], ov.van.y - DEPOT[1]) < 200;
      if (ov.profile === 'depot' || !inShift(ov)) {
        // Parked at the depot (the depot vans all day, the others overnight): charge below 60 %.
        if (st === 'idle' && atBase && ov.van.battery.soc < 60 && ov.wakeAt === null) requestBay(ov);
        if (ov.profile === 'depot') continue;
      }
      if (inShift(ov) && ov.tripsToday === 0 && atBase && ov.wakeAt === null) {
        if (st === 'idle' || (st === 'charging' && ov.van.battery.soc >= 60)) startTrip(ov);
      }
    }
  };

  // ---- detections ---------------------------------------------------------------------------
  const scoredFrom = START + o.warmupH * 3_600_000;
  const faultFrom = scoredFrom + o.scoredH * 3_600_000;
  const end = faultFrom + o.faultH * 3_600_000;
  const phaseOf = (t: number): FalseAlarm['phase'] => (t < scoredFrom ? 'warmup' : t < faultFrom ? 'scored' : 'fault');
  /** Vans with an active fault, or cleared less than 60 min ago and not yet cleared by the detector. */
  const faulty = new Map<string, FaultRun & { injectedAt: number; clearedAt: number | null; alarmed: boolean; closed: boolean }>();
  const falseAlarms: FalseAlarm[] = [];
  const guardOnly: FalseAlarm[] = [];
  const ruleCounts = { low_charge: 0, idle: 0, telemetry_delay: 0 };
  const faults: FaultRun[] = [];

  bus.on('detection', (d: Detection) => {
    if (!ANOMALY.includes(d.kind)) {
      if (now >= scoredFrom && now < faultFrom) ruleCounts[d.kind as keyof typeof ruleCounts]++;
      return;
    }
    const f = faulty.get(d.v);
    if (f && !f.closed) {
      if (d.kind === 'battery_heat' && !f.alarmed) {
        f.alarmed = true;
        f.alarmS = Math.round((d.at - f.injectedAt) / 1000);
        f.trigger = String(d.facts.trigger ?? '');
      }
      return; // the faulty van: expected
    }
    const ov = fleet.get(d.v)!;
    const keep = ['trigger', 'mode', 'z', 'ruleZ', 'caughtC', 'fleetMedianC', 'excessC', 'adjExcessC', 'loadDiffDriveKw', 'loadDiffChargeKw', 'betaDriveCPerKw', 'betaDriveSource', 'betaChargeCPerKw', 'betaChargeSource', 'loadAdjC', 'forecastSteadyC', 'medianScope', 'medianVans', 'guardC', 'limitC', 'ambientC', 'trendCPerMin', 'forecastAt', 'baseline', 'value', 'mean', 'sd'];
    (d.kind === 'pack_hot' ? guardOnly : falseAlarms).push({
      v: d.v, kind: d.kind, phase: phaseOf(d.at), at: iso(d.at), profile: ov.profile,
      facts: Object.fromEntries(Object.entries(d.facts).filter(([k]) => keep.includes(k))),
      trace: [...ov.trace],
    });
  });
  bus.on('detectionCleared', (c) => {
    const f = faulty.get(c.v);
    if (!f || c.kind !== 'battery_heat' || f.closed) return;
    const live = ingest.vans.get(c.v)!;
    if (live.derating || Math.max(...live.last.mt) >= HOT_MODULE_C) f.clearedDuringProtection = true;
    if (f.clearedAt !== null) {
      f.clearMin = r1((c.at - f.clearedAt) / 60_000);
      f.closed = true;
    } else f.clearedWhileActive = true;
  });

  // ---- clock --------------------------------------------------------------------------------
  const modeMinutes: Record<string, number> = { drive: 0, idle: 0, charge: 0 };
  let ticks = 0;
  let nextFault = faultFrom + 10 * 60_000;
  const codes = [...fleet.keys()];
  while (now < end) {
    now += 1000;
    clock.set(new Date(now));
    ticks++;
    const air = airAt(now);
    if (ticks % 5 === 0) dispatch();
    for (const ov of fleet.values()) {
      const emit = emitFor(ov.van.code);
      ov.van.tick(1, air, emit, chargers);
      const t: Telemetry = ov.van.telemetry(now);
      if (t.spd > stats.maxSpeedKph) stats.maxSpeedKph = t.spd;
      bus.emit('telemetry', t);
    }
    chargers.tick(1, now);
    for (let fn = reactions.shift(); fn; fn = reactions.shift()) fn();
    if (ticks % 5 === 0) ingest.takeMinutes(false);
    if (ticks % 30 === 0) {
      detector.checkDelays();
      for (const [code, ov] of fleet) {
        const st = detector.state(code);
        const t = ov.van;
        ov.trace.push(`${hourIst(now).toFixed(2)}h ${t.state} ${r1(t.spd)}km/h ${r1(t.kw)}kW ${r1(t.battery.packC)}°C ${st?.mode ?? '-'}`);
        if (ov.trace.length > 30) ov.trace.shift();
      }
    }
    // Investigation trace (module ⑩): SWEEP_TRACE=<file> SWEEP_TRACE_CASE=<seed>:<air> SWEEP_TRACE_FROM/TO=<ISO>
    // writes, every 10 s in the window, the pack-temperature comparison group of each thermal mode.
    if (TRACE && TRACE.seed === o.seed && TRACE.air === o.airC && now >= TRACE.from && now <= TRACE.to && ticks % 10 === 0) {
      const rows = [...fleet.keys()].map((code) => ({ code, st: detector.state(code), van: fleet.get(code)!.van })).filter((x) => x.st);
      for (const m of ['charge', 'drive', 'idle'] as const) {
        const g = rows.filter((x) => x.st!.mode === m);
        if (m !== 'charge' && g.length >= 5) continue;
        const desc = g
          .sort((a, b) => a.van.battery.packC - b.van.battery.packC)
          .map((x) => `${x.code}:${r1(x.van.battery.packC)}/${x.van.state.slice(0, 3)}/${r1(x.van.kw)}/z${x.st!.z.packExcess === null ? '-' : x.st!.z.packExcess.toFixed(2)}/med${r1(x.st!.medianC)}/adj${r1(x.st!.loadAdjC)}`)
          .join(' ');
        appendFileSync(TRACE.file, `${iso(now)} ${m} n${g.length} ${desc}\n`);
      }
    }
    if (o.progress && ticks % 3600 === 0) {
      const states = new Map<string, number>();
      for (const ov of fleet.values()) states.set(ov.van.state, (states.get(ov.van.state) ?? 0) + 1);
      const waits = [...fleet.values()].filter((x) => x.wakeAt !== null).length;
      const soc = [...fleet.values()].map((x) => Math.round(x.van.battery.soc));
      const fb = (m: 'drive' | 'idle' | 'charge') => {
        const b = baselines.beta('*', m);
        return `${m} d ${b.drive.source}:${b.drive.beta.toFixed(2)} c ${b.charge.source}:${b.charge.beta.toFixed(2)}/n${Math.round(b.n)}`;
      };
      o.progress(`${iso(now)} ${[...states].map(([k, v]) => `${k} ${v}`).join(', ')}; waits ${waits}; soc ${Math.min(...soc)}–${Math.max(...soc)}; fleet β ${fb('drive')} ${fb('idle')} ${fb('charge')}`);
    }
    if (ticks % 60 === 0 && now >= scoredFrom && now < faultFrom) {
      for (const code of codes) {
        const m = detector.state(code)?.mode;
        if (m) modeMinutes[m] = (modeMinutes[m] ?? 0) + 1;
      }
    }

    // Fault phase.
    if (now >= faultFrom) {
      for (const [code, f] of faulty) {
        if (f.closed) continue;
        const van = fleet.get(code)!.van;
        f.maxModuleC = Math.max(f.maxModuleC, van.battery.hottestC);
        if (ingest.vans.get(code)!.derating) f.derated = true;
        if (f.clearedAt === null && now - f.injectedAt >= o.faultHoldMin * 60_000) {
          van.clearHeat();
          f.clearedAt = now;
        }
        if (f.clearedAt !== null && now - f.clearedAt > 60 * 60_000) f.closed = true; // watch ended
        if (f.clearedAt !== null && !f.alarmed) f.closed = true; // never alarmed: nothing to clear
      }
      if (now >= nextFault && now < end - 70 * 60_000) {
        nextFault += o.faultEveryMin * 60_000;
        const free = codes.filter((c) => !faulty.has(c) || faulty.get(c)!.closed);
        const code = free[Math.floor(rand() * free.length)]!;
        const ov = fleet.get(code)!;
        const module = r.int(0, 11);
        const st = detector.state(code);
        const run = {
          v: code, profile: ov.profile, module, at: iso(now), state: ov.van.state, thermalMode: st?.mode ?? null, spd: r1(ov.van.spd), kw: r1(ov.van.kw),
          alarmS: null, trigger: null, maxModuleC: ov.van.battery.hottestC, derated: false, clearedDuringProtection: false, clearedWhileActive: false, alreadyOpen: st?.open.battery_heat ?? false, clearMin: null,
          injectedAt: now, clearedAt: null, alarmed: false, closed: false,
        };
        faulty.set(code, run);
        faults.push(run);
        ov.van.injectHeat(module);
      }
    }
  }

  // β per mode at the end.
  const beta: CaseResult['stats']['beta'] = {};
  for (const mode of ['drive', 'idle', 'charge'] as const) {
    const fleetFit = baselines.beta('*', mode);
    for (const part of ['drive', 'charge'] as const) {
      const bs = codes.map((c) => baselines.beta(c, mode)[part]);
      beta[`${mode}/${part}`] = {
        min: Math.round(Math.min(...bs.map((b) => b.beta)) * 100) / 100, max: Math.round(Math.max(...bs.map((b) => b.beta)) * 100) / 100,
        van: bs.filter((b) => b.source === 'van').length, fleet: bs.filter((b) => b.source === 'fleet').length, none: bs.filter((b) => b.source === 'none').length,
        held: bs.filter((b) => b.held).length,
        fleetR2: fleetFit.r2 === null ? null : Math.round(fleetFit.r2 * 100) / 100,
      };
    }
  }

  return {
    seed: o.seed,
    airC: o.airC,
    vanDays: (o.vans * o.scoredH) / 24,
    falseAlarms,
    guardOnly,
    rules: ruleCounts,
    faults: faults.map(({ v, profile, module, at, state, thermalMode, spd, kw, alarmS, trigger, maxModuleC, derated, clearedDuringProtection, clearedWhileActive, alreadyOpen, clearMin }) => ({
      v, profile, module, at, state, thermalMode, spd, kw, alarmS, trigger, maxModuleC: r1(maxModuleC), derated, clearedDuringProtection, clearedWhileActive, alreadyOpen, clearMin,
    })),
    stats: { ticks, wallS: Math.round((Date.now() - wall0) / 1000), modeMinutes, beta, ...stats, maxSpeedKph: r1(stats.maxSpeedKph), errors, seededMinutes },
  };
}

// Child process entry (forked by sweep.ts): run one case and send the result back.
if (process.send && process.argv[2] === '--case') {
  const opts = JSON.parse(process.argv[3]!) as CaseOptions;
  try {
    const res = await runCase(opts);
    process.send({ ok: true, res }, () => process.exit(0));
  } catch (err) {
    process.send({ ok: false, err: String((err as Error).stack ?? err) }, () => process.exit(1));
  }
}
