import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import type { Telemetry } from '@greenfleet/shared';
import { Battery } from '@greenfleet/simulator';
import { Bus, type Detection } from '../src/core/bus.js';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { m001AlertRules } from '../src/migrations/001-alert-rules.js';
import { m002BaselinesExcess } from '../src/migrations/002-baselines-excess.js';
import { m003HeatAirOffsets } from '../src/migrations/003-heat-air-offsets.js';
import { Org } from '../src/models/org.js';
import { Baselines, FLEET } from '../src/modules/anomaly/baselines.js';
import { Detector, SIM_RECONNECT_GRACE_MS, CLEAR_SAMPLES, DEBOUNCE_SAMPLES, HOT_MODULE_C, heatTarget } from '../src/modules/anomaly/detector.js';
import { Baseline } from '../src/modules/anomaly/model.js';
import { BETA_MIN_N, MIN_BASELINE_N, ewKwStep } from '../src/modules/anomaly/stats.js';
import { AlertRule, DEFAULT_RULES, ensureDefaultRules } from '../src/modules/rules/model.js';
import { RuleStore } from '../src/modules/rules/store.js';
import type { Ingest, VanLive } from '../src/modules/telemetry/ingest.js';
import { TelemetryMin, VanEvent } from '../src/modules/telemetry/model.js';
import { clearDb, startTestDb } from './mongo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
}, 300_000);
afterAll(async () => {
  await db.stop();
});

const T0 = Date.parse('2026-12-09T04:00:00Z');
const V = 'EV-07';
const OTHERS = ['EV-01', 'EV-02', 'EV-03', 'EV-04', 'EV-05'];

/**
 * Fixture baseline for EV-07 driving: excess over the fleet median 0 °C with σ at its 0.5 °C
 * floor (so z = 2 × excess), discharge 6 kW / 36 km/h = 0.1667 kWh/km (σ floor 0.01), sag
 * 0.85 V/kW (σ floor 0.05). The fleet's baseline gets the same minutes.
 */
function minutes(v: string, n: number, excess: (i: number) => number = () => 0) {
  return Array.from({ length: n }, (_, i) => ({ v, start: T0 - (n - i) * 60_000, excess: excess(i), kw: 6, sag: 5.1, spd: 36 }));
}

function msg(id: string, t: number, over: Partial<Telemetry> = {}): Telemetry {
  return { v: 1, id, t, lat: 28.65, lon: 77.37, hdg: 90, spd: 36, soc: 60, tp: 30, mt: Array.from({ length: 12 }, () => 30), kw: 6, volt: 320, odo: 1000, ts: 1, ...over };
}

type Over = Partial<Telemetry>;

/**
 * Six vans: EV-07 under test and five others driving at 30 °C unless the test says otherwise.
 * feed() sends one 1 Hz sample of every van (the others first), as the ingest would apply it.
 */
function setup(opts: { baseline?: 'steady' | 'wide' | 'none'; others?: string[]; simulatorGate?: { onlineSince: () => number | null; graceMs: number } } = {}) {
  const others = opts.others ?? OTHERS;
  const bus = new Bus();
  const clock = fixedClock(new Date(T0));
  const log = createMemoryLogger();
  const baselines = new Baselines(log, clock);
  if (opts.baseline !== 'none') {
    const wide = opts.baseline === 'wide';
    for (const m of minutes(V, 150, wide ? (i) => (i % 2 ? -4 : 4) : undefined)) baselines.add(m);
  }
  const rules = new RuleStore(log);
  const lives = new Map<string, VanLive>();
  for (const code of [V, ...others]) {
    lives.set(code, {
      code, last: msg(code, T0), recvAt: T0, sag: 5.1, plugged: null, idleSince: null,
      day: { dropsTotal: 18, dropsDone: 10 },
    } as unknown as VanLive);
  }
  const live = lives.get(V)!;
  const ingest = { vans: lives, rangeKm: () => 42, staleMs: () => 180_000 } as unknown as Ingest;
  const detector = new Detector({ bus, ingest, baselines, rules, log, clock, ...(opts.simulatorGate ? { simulatorGate: opts.simulatorGate } : {}) });
  detector.start();
  const opened: Detection[] = [];
  const cleared: { kind: string; v: string; at: number; reason: string }[] = [];
  bus.on('detection', (d) => void opened.push(d));
  bus.on('detectionCleared', (c) => void cleared.push(c));
  let t = T0;
  const send = (code: string, over: Over, liveOver: Partial<VanLive> = {}) => {
    const m = msg(code, t, over);
    Object.assign(lives.get(code)!, { last: m, recvAt: t }, liveOver);
    bus.emit('telemetry', m);
    return m;
  };
  /** One second: the other vans (fleet sample, or per van), then EV-07. */
  const feed = (over: Over = {}, liveOver: Partial<VanLive> = {}, fleet: Over | ((code: string) => Over | null) = {}) => {
    t += 1000;
    clock.set(new Date(t));
    for (const code of others) {
      const o = typeof fleet === 'function' ? fleet(code) : fleet;
      if (o) send(code, o);
    }
    return send(V, over, liveOver);
  };
  const mine = () => opened.filter((d) => d.v === V);
  /** One message from one van at a given time (the others stay silent). */
  const sendAt = (code: string, at: number) => {
    t = at;
    clock.set(new Date(at));
    return send(code, {});
  };
  return { bus, clock, baselines, rules, live, detector, opened, mine, cleared, feed, sendAt, now: () => t };
}

beforeEach(clearDb);

describe('battery anomaly (FR-02, EXT-ANM-01)', () => {
  it('z 2.9 for a minute raises nothing; z 3.0 raises after exactly 10 samples', async () => {
    const s = setup();
    for (let i = 0; i < 60; i++) s.feed({ tp: 31.45 });
    expect(s.opened).toEqual([]);
    expect(s.detector.state(V)!.z.packExcess).toBeCloseTo(2.9, 6);

    for (let i = 0; i < DEBOUNCE_SAMPLES - 1; i++) s.feed({ tp: 31.5 });
    expect(s.opened).toEqual([]);
    const tenth = s.feed({ tp: 31.5, mt: Array.from({ length: 12 }, (_, k) => (k === 6 ? 33.2 : 31.5)) });
    expect(s.opened).toHaveLength(1);
    const d = s.opened[0]!;
    expect(d).toMatchObject({ kind: 'battery_heat', v: V, at: tenth.t });
    expect(d.facts).toMatchObject({ trigger: 'z', z: 3, ruleZ: 3, guardC: 45, caughtC: 31.5, marginC: 18.5, limitC: 50, baseline: 'van', mode: 'drive', hottestModule: 7, hottestC: 33.2, fleetMedianC: 30, excessC: 1.5, medianScope: 'mode', medianVans: 6 });
    expect(d.chart!.band!.lo).toBeCloseTo(29, 6);
    expect(d.chart!.band!.hi).toBeCloseTo(31, 6);
    // Its last point is the detection's own reading (the chart otherwise keeps one every 10 s).
    expect(d.chart!.points[d.chart!.points.length - 1]).toEqual([tenth.t, 31.5]);

    // A still-hot van does not raise again.
    for (let i = 0; i < 30; i++) s.feed({ tp: 32 });
    expect(s.opened).toHaveLength(1);

    await s.detector.stop();
    const ev = await VanEvent.findOne({ v: V, type: 'heat_event' }).lean();
    expect(ev!.data).toMatchObject({ caughtC: 31.5, trigger: 'z' });
  });

  it('the sensitivity comes from the rule: z 2.5 alarms on what z 3.0 ignored', async () => {
    const s = setup();
    s.rules.set({ ...DEFAULT_RULES[0]!, params: { z: 2.5, limitC: 50, windowMin: 15 } });
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 31.45 });
    expect(s.opened.map((d) => d.kind)).toEqual(['battery_heat']);
    await s.detector.stop();
  });

  it('a rising trend raises by forecast before z does, and the forecast time is right (EXT-ANM-02)', async () => {
    const s = setup({ baseline: 'wide' }); // σ 4 °C: z stays far under 3 here
    let at = 0;
    // A pack heading for 62 °C with the 8-min time constant: 50 °C at 8·ln(32/12) = 7.85 min.
    const heading = (i: number) => 62 - 32 * Math.exp(-i / 60 / 8);
    for (let i = 1; i <= 120 && s.opened.length === 0; i++) {
      s.feed({ tp: heading(i) });
      at = i;
    }
    expect(s.opened).toHaveLength(1);
    const d = s.opened[0]!;
    expect(d.facts.trigger).toBe('forecast');
    expect(d.facts.z as number).toBeLessThan(2); // far from the z 3 that would raise it
    expect(at).toBe(61 + DEBOUNCE_SAMPLES - 1); // the forecast needs a 60 s span (samples 1…61), then the debounce
    expect(d.facts.forecastSteadyC as number).toBeCloseTo(62, 0);
    expect(Math.abs((d.facts.forecastAt as number) - (T0 + 8 * Math.log(32 / 12) * 60_000))).toBeLessThanOrEqual(30_000);
    await s.detector.stop();
  });

  it('under demo pacing (30×) the trend is the pack\'s real rate and the crossing is on the clock at that pace', async () => {
    // The same pack heading for 62 °C (τ 8 min), 300 s of van time: at 1× in 300 clock seconds, at 30× in 10.
    const heading = (vanS: number) => 62 - 32 * Math.exp(-vanS / 60 / 8);
    const real = setup({ baseline: 'wide' });
    for (let i = 1; i <= 300; i++) real.feed({ tp: heading(i) });
    const atReal = real.detector.series(V)!;
    const paced = setup({ baseline: 'wide' });
    for (let i = 1; i <= 10; i++) paced.feed({ tp: heading(i * 30), ts: 30 });
    const atPaced = paced.detector.series(V)!;

    // Rate per minute of van time, as at 1× (a fit on clock time would give about 30× this).
    expect(atReal.trendCPerMin!).toBeGreaterThan(0.5);
    expect(Math.abs(atPaced.trendCPerMin! - atReal.trendCPerMin!)).toBeLessThan(0.05 * atReal.trendCPerMin!);
    expect(atPaced.timeScale).toBe(30);
    expect(atReal.timeScale).toBe(1);
    // 50 °C at 8·ln(32/12) = 7.85 van minutes: 2.85 van minutes after the last sample.
    const leftVanMs = (8 * Math.log(32 / 12) - 5) * 60_000;
    expect(Math.abs(atReal.forecastAt! - (real.now() + leftVanMs))).toBeLessThanOrEqual(5_000);
    expect(Math.abs(atPaced.forecastAt! - (paced.now() + leftVanMs / 30))).toBeLessThanOrEqual(1_000);
    await real.detector.stop();
    await paced.detector.stop();
  });

  it('clears after 2 minutes back in range, and can raise again afterwards', async () => {
    const s = setup();
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 32 });
    for (let i = 0; i < CLEAR_SAMPLES - 1; i++) s.feed({ tp: 30 });
    expect(s.cleared).toEqual([]);
    s.feed({ tp: 30 });
    expect(s.cleared.map((c) => c.kind)).toEqual(['battery_heat']);
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 32 });
    expect(s.opened.map((d) => d.kind)).toEqual(['battery_heat', 'battery_heat']);
    await s.detector.stop();
  });

  it('records a self-resolving warm episode (z ≥ 2.5 for ≥ 60 s) for predicted maintenance', async () => {
    const s = setup();
    for (let i = 0; i < 90; i++) s.feed({ tp: 31.3 }); // z 2.6
    for (let i = 0; i < 60; i++) s.feed({ tp: 30 });
    expect(s.opened).toEqual([]);
    // A 30 s blip is too short to count.
    for (let i = 0; i < 30; i++) s.feed({ tp: 31.3 });
    for (let i = 0; i < 60; i++) s.feed({ tp: 30 });
    await s.detector.stop();
    const evs = await VanEvent.find({ v: V, type: 'battery_warm' }).lean();
    expect(evs).toHaveLength(1);
    expect(evs[0]!.data).toMatchObject({ peakC: 31.3, durationS: 90, selfResolved: true });
    expect(evs[0]!.at.getTime()).toBe(T0 + 1000);
  });

  it('the baseline learns the mean excess of each minute over the fleet median, except inside an episode', async () => {
    const s = setup();
    const st = () => s.baselines.raw(V, 'drive')!.packExcess;
    const n0 = st().n;
    const mean0 = st().mean;
    for (let i = 0; i < 4; i++) s.feed({ tp: 31 }); // excess 1 °C, minute T0
    s.bus.emit('minute', { v: V, start: T0, tp: 31, kw: 6, sag: 5.1, spd: 36 });
    expect(st().n).toBe(n0 + 1);
    expect(st().mean).toBeGreaterThan(mean0); // learnt +1 °C, not the absolute 31 °C
    expect(st().mean).toBeLessThan(mean0 + 1 / (n0 + 1) + 1e-9);
    while (s.now() < T0 + 60_000) s.feed({ tp: 30 });
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 33 });
    expect(s.mine().map((d) => d.kind)).toEqual(['battery_heat']);
    s.bus.emit('minute', { v: V, start: T0 + 60_000, tp: 31, kw: 6, sag: 5.1, spd: 36 });
    expect(st().n).toBe(n0 + 1);
    await s.detector.stop();
  });

  it('falls back to the fleet baseline until the van has 120 minutes', async () => {
    const s = setup({ baseline: 'none' });
    for (const m of minutes('EV-01', 150)) s.baselines.add(m);
    for (const m of minutes(V, MIN_BASELINE_N - 1, () => 10)) s.baselines.add(m);
    s.feed({ tp: 31.5 });
    expect(s.detector.state(V)!.baseline).toBe('fleet');
    s.baselines.add({ v: V, start: T0 + 120_000, excess: 10, kw: 6, sag: 5.1, spd: 36 });
    s.feed({ tp: 31.5 });
    expect(s.detector.state(V)!.baseline).toBe('van');
    await s.detector.stop();
  });

  it('raises discharge and voltage-sag detections against their own baselines', async () => {
    const s = setup();
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ kw: 9 }); // 0.25 kWh/km, z ≈ 8
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({}, { sag: 6.0 }); // 1.0 V/kW, z = 3
    expect(s.opened.map((d) => d.kind)).toEqual(['discharge_high', 'voltage_sag']);
    expect(s.opened.every((d) => d.facts.baseline === 'van')).toBe(true);
    await s.detector.stop();
  });
});

/**
 * Minutes that teach β_drive ≈ 1.1 °C/kW and β_charge ≈ half of it (the simulator: a kW of
 * charging heats the pack half as much): the driving load difference cycles −2…+2 kW, the
 * charging one −3…+3 kW on another period, and the excess follows both, with ±0.1 °C of
 * deterministic noise.
 */
function loadMinutes(v: string, n: number, beta = 1.1, tMode?: 'drive' | 'idle' | 'charge', betaC = beta / 2) {
  return Array.from({ length: n }, (_, i) => {
    const loadDiff = { d: (i % 5) - 2, c: ((i * 3 + 1) % 7) - 3 };
    return { v, start: T0 - (n - i) * 60_000, excess: beta * loadDiff.d + betaC * loadDiff.c + (i % 3 === 0 ? 0.1 : -0.05), kw: 6, sag: 5.1, spd: 36, loadDiff, tMode };
  });
}

describe('load adjustment: a van working harder runs warmer, which is normal', () => {
  const mod = (c: number) => Array.from({ length: 12 }, () => c);

  it('fits β_drive and β_charge jointly by least squares per van and mode; falls back to the fleet, clamps to 0–2, logs the source', () => {
    const log = createMemoryLogger();
    const b = new Baselines(log, fixedClock(new Date(T0)));
    expect(b.beta(V, 'drive').drive).toMatchObject({ beta: 0, source: 'none' }); // nothing learnt yet
    for (const m of loadMinutes('EV-01', BETA_MIN_N)) b.add(m); // the fleet learns too
    const fleetOnly = b.beta(V, 'drive');
    expect(fleetOnly.drive.source).toBe('fleet');
    expect(fleetOnly.drive.beta).toBeCloseTo(1.1, 1);
    expect(fleetOnly.charge.beta).toBeCloseTo(0.55, 1);
    expect(fleetOnly.r2!).toBeGreaterThan(0.98);
    for (const m of loadMinutes(V, BETA_MIN_N, 0.9, undefined, 0.3)) b.add(m);
    expect(b.beta(V, 'drive')).toMatchObject({ drive: { source: 'van' }, charge: { source: 'van' } });
    expect(b.beta(V, 'drive').drive.beta).toBeCloseTo(0.9, 1);
    expect(b.beta(V, 'drive').charge.beta).toBeCloseTo(0.3, 1);
    // A van β outside 0–2 °C/kW is not used: the fleet's is; the other β is still the van's.
    for (const m of loadMinutes('EV-02', 4000, 3.5, undefined, 0.5)) b.add(m);
    expect(b.beta('EV-02', 'drive')).toMatchObject({ drive: { source: 'fleet' }, charge: { source: 'van' } });
    // A fleet fit outside the range is clamped (the fleet saw EV-02 too).
    const lone = new Baselines(log, fixedClock(new Date(T0)));
    for (const m of loadMinutes('EV-03', BETA_MIN_N, 3.5)) lone.add(m);
    expect(lone.beta('EV-04', 'drive').drive).toMatchObject({ beta: 2, source: 'fleet', clamped: true });
    expect(log.lines.some((l) => l.msg === 'load β source' && l.load === 'drive')).toBe(true);
  });

  it('when neither fit is precise any more, the last precise β is kept, not 0', () => {
    const log = createMemoryLogger();
    const b = new Baselines(log, fixedClock(new Date(T0)));
    for (const m of loadMinutes(V, 600, 1.1, 'idle')) b.add(m);
    const first = b.beta(V, 'idle');
    expect(first.charge).toMatchObject({ source: 'van', held: false });
    // 40,000 samples (7 days at 15 s) with no charging variation and a noisy excess: the fit loses precision.
    for (let i = 0; i < 40_000; i++) b.add({ v: V, start: T0 + i * 15_000, excess: (i % 2 ? 1 : -1) * 0.8, kw: 0.2, sag: null, spd: 0, loadDiff: { d: 0.3 * Math.sin(i / 9), c: 0 }, tMode: 'idle' });
    const later = b.beta(V, 'idle');
    expect(later.charge).toMatchObject({ source: 'van', held: true, beta: first.charge.beta });
    expect(later.charge.why).toMatch(/own β imprecise.*fleet β imprecise.*last precise own β kept$/);
    // Kept across a restart: see 'a kept (last precise) β survives a restart'.
    const line = log.lines.find((l) => l.msg === 'load β source' && l.mode === 'idle' && l.load === 'charge' && String(l.why).includes('kept'));
    expect(line).toBeDefined();
  });

  it('a held own β older than 14 days gives way to the fleet\'s last precise β; source and age are logged', () => {
    const log = createMemoryLogger();
    const b = new Baselines(log, fixedClock(new Date(T0)));
    // EV-07's charging β is precise at about 1.1; other vans give the fleet a different precise β.
    for (const m of loadMinutes(V, 600, 1.1, 'idle')) b.add(m);
    for (const m of loadMinutes('EV-02', 600, 0.4, 'idle')) b.add(m);
    const own = b.beta(V, 'idle').charge;
    expect(own).toMatchObject({ source: 'van', held: false });
    const fleetPrecise = b.beta('EV-02', 'idle').charge.beta;
    // Every van's and the fleet's fits then lose precision over 20 days (40,000 samples).
    const start = T0 + 600 * 60_000;
    for (let i = 0; i < 40_000; i++) {
      const at = start + i * 43_200;
      const noise = { excess: (i % 2 ? 1 : -1) * 0.8, kw: 0.2, sag: null, spd: 0, loadDiff: { d: 0.3 * Math.sin(i / 9), c: 0 }, tMode: 'idle' as const };
      b.add({ v: V, start: at, ...noise });
      // Before 14 days: the van's own held β.
      if (i === 20_000) expect(b.beta(V, 'idle').charge).toMatchObject({ source: 'van', held: true, beta: own.beta });
    }
    const later = b.beta(V, 'idle').charge;
    expect(later.source).toBe('fleet');
    expect(later.held).toBe(true);
    expect(later.beta).not.toBe(own.beta);
    expect(later.why).toMatch(/own held β older than 14 days; last precise fleet β kept$/);
    expect(later.heldAgeDays!).toBeGreaterThan(14);
    expect(fleetPrecise).toBeGreaterThan(0);
    const line = log.lines.filter((l) => l.msg === 'load β source' && l.van === V && l.load === 'charge').pop()!;
    expect(line).toMatchObject({ source: 'fleet', held: true });
    expect(line.heldAgeDays as number).toBeGreaterThan(14);
  });

  it('a load that never varied has no β of its own: the other is fitted alone (fix D)', () => {
    const b = new Baselines(createMemoryLogger(), fixedClock(new Date(T0)));
    for (const m of loadMinutes(V, 600)) b.add({ ...m, loadDiff: { d: m.loadDiff.d, c: 0 }, excess: 1.1 * m.loadDiff.d });
    const f = b.beta(V, 'drive');
    expect(f.drive).toMatchObject({ source: 'van' });
    expect(f.drive.beta).toBeCloseTo(1.1, 2);
    expect(f.charge).toMatchObject({ source: 'none', beta: 0 });
    expect(f.charge.why).toContain('load never varied');
  });

  it('a fit is used when β is precise (SE ≤ 0.1 °C/kW), however narrow the load spread; the reason is logged', () => {
    const log = createMemoryLogger();
    const b = new Baselines(log, fixedClock(new Date(T0)));
    // 0.4 kW spread (the fleet fit the 0.5 kW minimum threw away), 6,000 minutes, ±0.1 °C noise.
    for (let i = 0; i < 6000; i++) {
      const loadDiff = 0.4 * Math.sin(i / 7);
      b.add({ v: 'EV-01', start: T0 - (6000 - i) * 60_000, excess: 1.1 * loadDiff + (i % 3 === 0 ? 0.1 : -0.05), kw: 6, sag: 5.1, spd: 36, loadDiff: { d: loadDiff, c: 0 }, tMode: 'drive' });
    }
    const narrow = b.beta('EV-01', 'drive').drive;
    expect(narrow).toMatchObject({ source: 'van', why: 'own fit' });
    expect(narrow.beta).toBeCloseTo(1.1, 1);
    expect(narrow.se!).toBeLessThan(0.1);
    // Almost no spread and a noisy excess: imprecise, so the van uses the fleet's β and says why.
    for (let i = 0; i < 600; i++) {
      const loadDiff = 0.02 * Math.sin(i / 3);
      b.add({ v: 'EV-02', start: T0 - (600 - i) * 60_000, excess: (i % 2 ? 1 : -1) * 0.8, kw: 6, sag: 5.1, spd: 36, loadDiff: { d: loadDiff, c: 0 }, tMode: 'drive' });
    }
    const vague = b.beta('EV-02', 'drive').drive;
    expect(vague.source).toBe('fleet');
    expect(vague.why).toMatch(/^own β imprecise \(SE [\d.]+ > 0.1 °C\/kW\)$/);
    expect(b.beta('EV-03', 'drive').drive.why).toBe('no minutes yet');
    const line = log.lines.find((l) => l.msg === 'load β source' && l.van === 'EV-02' && l.load === 'drive');
    expect(line).toMatchObject({ mode: 'drive', source: 'fleet' });
    expect(String(line!.why)).toContain('imprecise');
    expect(b.betaSummary(['EV-01', 'EV-02']).drive).toMatchObject({ 'EV-01': { drive: { source: 'van' } }, 'EV-02': { drive: { source: 'fleet' } } });
  });

  it('β learnt from history leaves out the minutes around a heat episode, so fault heat cannot inflate it', async () => {
    // Six vans, 8 h of minute buckets: loads cycle 1–8 kW out of phase, pack = 25 + 1.1 × 8-min
    // load average (the simulator's relation), plus a +12 °C episode on EV-07 at high load.
    const vans = [V, ...OTHERS];
    const ew = new Map<string, number | null>(vans.map((v) => [v, null]));
    const H0 = T0 - 8 * 3_600_000;
    const ep = { from: H0 + 4 * 3_600_000, to: H0 + 5 * 3_600_000 };
    const docs = [];
    for (let h = 0; h < 8; h++) {
      for (const [k, v] of vans.entries()) {
        const t: number[] = [];
        const kw: number[] = [];
        for (let i = 0; i < 60; i++) {
          const m = h * 60 + i;
          const load = 4.5 + 3.5 * Math.sin((m + k * 17) / 9);
          const e = ewKwStep(ew.get(v) ?? null, load, 60);
          ew.set(v, e);
          const at = H0 + m * 60_000;
          const fault = v === V && at >= ep.from && at < ep.to ? 12 : 0;
          t.push(Math.round((25 + 1.1 * e + fault) * 10));
          kw.push(Math.round(load * 10));
        }
        docs.push({ v, h: new Date(H0 + h * 3_600_000), n: 60, slim: { t, kw, sag: t.map(() => 50) }, expireAt: new Date(T0 + 86_400_000), seeded: true });
      }
    }
    await TelemetryMin.insertMany(docs);
    await VanEvent.create({ v: V, type: 'heat_event', at: new Date(ep.from + 30 * 60_000), data: { peakC: 50.4 }, seeded: true });
    const log = createMemoryLogger();
    const b = new Baselines(log, fixedClock(new Date(T0)));
    await b.load();
    const done = log.lines.find((l) => l.msg === 'baselines bootstrapped from minute history')!;
    expect(done.skippedNearEpisodes as number).toBeGreaterThanOrEqual(60);
    const own = b.beta(V, 'drive').drive;
    expect(own.source).toBe('van');
    expect(own.beta).toBeGreaterThan(1.0); // learnt, not the simulator's constant
    expect(own.beta).toBeLessThan(1.2); // and not inflated by the episode
  });

  it('a van on a highway (7.3 kW, 5.3 °C above the median) does not alarm; without β it would', async () => {
    for (const withBeta of [true, false]) {
      const s = setup({ baseline: 'none' });
      for (const m of withBeta ? loadMinutes(V, 300) : minutes(V, 300)) s.baselines.add(m);
      const hot = 30 + 1.1 * (7.3 - 2.5);
      for (let i = 0; i < 300; i++) s.feed({ tp: hot, mt: mod(hot), kw: 7.3, spd: 55 }, { sag: 0.85 * 7.3 }, { tp: 30, mt: mod(30), kw: 2.5, spd: 20 });
      if (withBeta) {
        expect(s.mine()).toEqual([]);
        expect(s.detector.state(V)!.loadAdjC).toBeCloseTo(5.3, 0);
        expect(Math.abs(s.detector.state(V)!.z.packExcess!)).toBeLessThan(1);
      } else {
        expect(s.mine().map((d) => d.kind)).toContain('battery_heat'); // the M3 run 8 false alarm
      }
      await s.detector.stop();
    }
  });

  it('a real fault on a highway still alarms, with the load facts recorded', async () => {
    const s = setup({ baseline: 'none' });
    for (const m of loadMinutes(V, 300)) s.baselines.add(m);
    const base = 30 + 1.1 * (7.3 - 2.5);
    let i = 0;
    while (s.mine().length === 0 && i < 300) {
      i++;
      const c = base + (4 * i) / 60;
      s.feed({ tp: c, mt: mod(c), kw: 7.3, spd: 55 }, { sag: 0.85 * 7.3 }, { tp: 30, mt: mod(30), kw: 2.5, spd: 20 });
    }
    expect(s.mine()).toHaveLength(1);
    expect(s.mine()[0]!.facts).toMatchObject({ trigger: 'z', loadDiffDriveKw: 4.8, loadDiffChargeKw: 0, betaDriveSource: 'van' });
    expect(i).toBeLessThan(60);
    await s.detector.stop();
  });

  it('with the fault active, a highway van alarms within ±10 s of a city van (the simulator battery model)', async () => {
    const alarmAfter = async (kw: number, spd: number) => {
      const s = setup({ baseline: 'none' });
      for (const m of loadMinutes(V, 300)) s.baselines.add(m);
      const air = 24;
      let seed = 7;
      const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      const van = new Battery(21.3, 70, air, rand);
      const others = new Map(OTHERS.map((c) => [c, new Battery(21.3, 70, air, rand)]));
      for (let k = 0; k < 3600; k++) {
        van.step(kw, 1, air);
        for (const o of others.values()) o.step(2.5, 1, air);
      }
      const fleet = (code: string) => ({ tp: others.get(code)!.packC, mt: [...others.get(code)!.modules], kw: 2.5, spd: 20 });
      const sag = { sag: 0.85 * kw }; // the baseline's 0.85 V/kW: no voltage-sag anomaly
      // Settle the detector's 8-min load averages and baselines-in-use at the steady state.
      for (let k = 0; k < 600; k++) {
        van.step(kw, 1, air);
        for (const o of others.values()) o.step(2.5, 1, air);
        s.feed({ tp: van.packC, mt: [...van.modules], kw, spd }, sag, fleet);
      }
      expect(s.mine()).toEqual([]);
      van.injectHeat(6);
      for (let k = 1; k <= 300; k++) {
        van.step(kw * van.powerLimit, 1, air);
        for (const o of others.values()) o.step(2.5, 1, air);
        s.feed({ tp: van.packC, mt: [...van.modules], kw, spd }, sag, fleet);
        if (s.mine().length) {
          await s.detector.stop();
          return k;
        }
      }
      await s.detector.stop();
      return null;
    };
    const city = await alarmAfter(2.5, 20);
    const highway = await alarmAfter(7.3, 55);
    expect(city).not.toBeNull();
    expect(highway).not.toBeNull();
    expect(city!).toBeLessThanOrEqual(60);
    expect(Math.abs(highway! - city!)).toBeLessThanOrEqual(10);
  });
});

describe('drive, then charge: the load is |kW| averaged over 8 min', () => {
  it('a van that drives at 3 kW, plugs in at −7.4 kW, then drives off, among cold idle vans, is never grouped with them and does not alarm (M3 run 9, EV-12)', async () => {
    const s = setup({ baseline: 'none' });
    // β from the simulator's pack model: 1.1 °C per kW of driving load; charging heats at half
    // the rate per kW (battery.ts), so β_charge = 0.55 in every mode.
    for (const m of loadMinutes(V, 300, 1.1, 'drive')) s.baselines.add(m);
    for (const m of loadMinutes(V, 300, 1.1, 'idle')) s.baselines.add(m);
    for (const m of loadMinutes(V, 300, 1.1, 'charge')) s.baselines.add(m);
    const air = 8;
    let seed = 11;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const van = new Battery(21.3, 60, air, rand);
    const others = new Map(OTHERS.map((c) => [c, new Battery(21.3, 70, air, rand)]));
    const sec = (kw: number, spd: number) => {
      van.step(kw, 1, air);
      for (const o of others.values()) o.step(0, 1, air);
      return s.feed(
        { tp: van.packC, mt: [...van.modules], kw, spd, amb: air },
        { sag: kw > 0 ? 0.85 * kw : null, plugged: kw < 0 ? ('depot' as never) : null },
        (code) => ({ tp: others.get(code)!.packC, mt: [...others.get(code)!.modules], kw: 0, spd: 0, amb: air }),
      );
    };
    for (let k = 0; k < 3600; k++) sec(3, 30); // an hour driving: the pack settles warm
    expect(s.detector.state(V)!.mode).toBe('drive');
    // The signed 8-min average passes through 0 on its way to charge (the EV-12 case), but the
    // van is idle only below 1 kW of |kW| average: never grouped with the
    // cold parked vans, in either direction.
    const modes = new Set<string>();
    let minLoadDiff = Infinity;
    for (let k = 0; k < 3600; k++) {
      sec(-7.4, 0); // plugged in
      const st = s.detector.state(V)!;
      modes.add(st.mode);
      if (st.loadDiff !== null) minLoadDiff = Math.min(minLoadDiff, st.loadDiff.d + st.loadDiff.c);
    }
    expect([...modes].sort()).toEqual(['charge', 'drive']);
    expect(minLoadDiff).toBeGreaterThan(2.5); // driving + charging load stays well above the parked vans'
    for (let k = 0; k < 1800; k++) {
      sec(4, 35); // unplugged, drives off
      modes.add(s.detector.state(V)!.mode);
    }
    expect(modes.has('idle')).toBe(false);
    expect(s.mine()).toEqual([]);
    await s.detector.stop();
  });
});

describe('two loads: driving and charging heat the pack differently (fix D, )', () => {
  it('a van leaving a 15 kW hub, still in the charge group, is adjusted for its driving heat and does not alarm (sweep 5, hubber)', async () => {
    const s = setup({ baseline: 'none' });
    for (const mode of ['drive', 'idle', 'charge'] as const) for (const m of loadMinutes(V, 300, 1.1, mode)) s.baselines.add(m);
    const air = 21;
    let seed = 5;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const van = new Battery(21.3, 40, air, rand);
    const others = new Map(OTHERS.map((c) => [c, new Battery(21.3, 50, air, rand)]));
    const sec = (kw: number, spd: number) => {
      van.step(kw, 1, air);
      for (const o of others.values()) o.step(-7.4, 1, air); // the others charge at depot bays
      return s.feed(
        { tp: van.packC, mt: [...van.modules], kw, spd, amb: air },
        { sag: kw > 0 ? 0.85 * kw : null, plugged: kw < 0 ? ('hub' as never) : null },
        (code) => ({ tp: others.get(code)!.packC, mt: [...others.get(code)!.modules], kw: -7.4, spd: 0, amb: air }),
      );
    };
    for (let k = 0; k < 3600; k++) sec(-15, 0); // an hour at a 15 kW hub
    expect(s.detector.state(V)!.mode).toBe('charge');
    let mixed = 0;
    for (let k = 0; k < 1800; k++) {
      sec(7, 50); // drives off hard
      const st = s.detector.state(V)!;
      if (st.mode === 'charge' && st.loadDiff && st.loadDiff.d > 2) mixed++;
    }
    expect(mixed).toBeGreaterThan(60); // the case really happened: driving heat inside the charge group
    expect(s.mine()).toEqual([]);
    await s.detector.stop();
  });
});

describe('hot days: guard and forecast target follow the ambient sensor', () => {
  const mod = (c: number) => Array.from({ length: 12 }, () => c);

  it('guard = max(45, air + 14) and target = max(50, air + 17); fixed without a reading', () => {
    expect(heatTarget(45, 20, 14)).toBe(45); // December afternoon
    expect(heatTarget(50, 20, 17)).toBe(50);
    expect(heatTarget(45, 38, 14)).toBe(52);
    expect(heatTarget(50, 38, 17)).toBe(55);
    expect(heatTarget(45, null, 14)).toBe(45);
  });

  it('on a 38 °C day the guard is 52 °C (air + 14, ): a fleet at 51.9 °C does not alarm, at 52 °C it does', async () => {
    const s = setup();
    for (let i = 0; i < 60; i++) s.feed({ tp: 51.9, mt: mod(51.9), amb: 38 }, {}, { tp: 51.9, mt: mod(51.9), amb: 38 });
    expect(s.opened).toEqual([]);
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 52, mt: mod(52), amb: 38 }, {}, { tp: 52, mt: mod(52), amb: 38 });
    expect(s.mine().map((d) => d.kind)).toEqual(['pack_hot']);
    expect(s.mine()[0]!.facts).toMatchObject({ trigger: 'guard', guardC: 52, ambientC: 38 });
    await s.detector.stop();
  });

  it('a normal driving van on a 38 °C day does not alarm (it would have with the fixed 45 °C guard)', async () => {
    // The simulator's normal driving pack at 38 °C air: 38 + 4 + 1.1 × 5 kW ≈ 47.5 °C. EV-07
    // starts driving from parked (42 °C) and warms toward it with the 8 min time constant.
    const tp = (i: number) => 47.5 - 5.5 * Math.exp(-i / 480);
    for (const amb of [38, undefined]) {
      const s = setup();
      for (let i = 1; i <= 20 * 60; i++) s.feed({ tp: tp(i), mt: mod(tp(i)), amb }, {}, { tp: 47.5, mt: mod(47.5), amb });
      if (amb === 38) {
        expect(s.opened).toEqual([]);
        const f = s.detector.state(V)!.forecastAt; // levelling off: no crossing within the window
        expect(f === null || f - s.now() > 15 * 60_000).toBe(true);
      } else {
        // Fixed 45 / 50 °C: every van alarms (guard at 47.5 °C, a "High pack temperature"
        // warning; EV-07's warm-up may also cross by forecast, a heat alarm).
        expect(new Set(s.opened.map((d) => d.v))).toEqual(new Set([V, ...OTHERS]));
        expect(s.opened.every((d) => (d.kind === 'pack_hot' && d.facts.trigger === 'guard') || (d.kind === 'battery_heat' && d.facts.trigger === 'forecast'))).toBe(true);
      }
      await s.detector.stop();
    }
  });

  it('a real fault on a 38 °C day still alarms, and the facts carry the actual targets', async () => {
    const s = setup();
    let i = 0;
    while (s.mine().length === 0 && i < 300) {
      i++;
      const c = 47.5 + (4 * i) / 60; // +4 °C/min on the pack, as the injected fault
      s.feed({ tp: c, mt: mod(c), amb: 38 }, {}, { tp: 47.5, mt: mod(47.5), amb: 38 });
    }
    expect(s.mine()).toHaveLength(1);
    expect(s.mine()[0]!.facts).toMatchObject({ trigger: 'z', guardC: 52, limitC: 55, ambientC: 38 });
    expect(i).toBeLessThan(60);
    expect(s.opened).toHaveLength(1); // only the faulty van
    await s.detector.stop();
  });
});

describe('a heat alarm stays open under BMS protection', () => {
  it('no clear while the BMS derates or any module is ≥ 50 °C; then the usual 2 minutes', async () => {
    const s = setup();
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 32 });
    expect(s.mine()).toHaveLength(1);
    // Pack back to normal (z 0), faulty module held at 65 °C by the BMS, derate reported.
    const held = Array.from({ length: 12 }, (_, k) => (k === 6 ? 65 : 30));
    for (let i = 0; i < CLEAR_SAMPLES * 3; i++) s.feed({ tp: 30, mt: held }, { derating: true });
    expect(s.cleared).toEqual([]);
    // Derate ended, but a module still at 50 °C: still open.
    const warm = Array.from({ length: 12 }, (_, k) => (k === 6 ? HOT_MODULE_C : 30));
    for (let i = 0; i < CLEAR_SAMPLES * 2; i++) s.feed({ tp: 30, mt: warm }, { derating: false });
    expect(s.cleared).toEqual([]);
    // Both ended: clears after exactly 2 minutes.
    const cool = Array.from({ length: 12 }, (_, k) => (k === 6 ? 49.9 : 30));
    for (let i = 0; i < CLEAR_SAMPLES - 1; i++) s.feed({ tp: 30, mt: cool });
    expect(s.cleared).toEqual([]);
    s.feed({ tp: 30, mt: cool });
    expect(s.cleared.map((c) => c.kind)).toEqual(['battery_heat']);
    await s.detector.stop();
  });

  it('migration 003 adds the air offsets to saved battery_heat rules, keeping saved values', async () => {
    await AlertRule.create({ orgId: new Types.ObjectId(), key: 'battery_heat', enabled: true, action: 'auto', audience: 'dispatcher', params: { z: 3, limitC: 50, windowMin: 15, guardC: 45, limitAirC: 20 } });
    await m003HeatAirOffsets.up(createMemoryLogger());
    const r = (await AlertRule.findOne({ key: 'battery_heat' }).lean())!;
    expect(r.params).toMatchObject({ guardAirC: 12, limitAirC: 20 });
  });
});

describe('relative to the fleet, with an absolute guard', () => {
  it('a van hotter than the fleet alarms on a cold night', async () => {
    const s = setup();
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 13.5 }, {}, { tp: 12 });
    expect(s.mine()).toHaveLength(1);
    expect(s.mine()[0]!.facts).toMatchObject({ trigger: 'z', caughtC: 13.5, fleetMedianC: 12, excessC: 1.5, z: 3 });
    expect(s.opened).toHaveLength(1);
    await s.detector.stop();
  });

  it('the whole fleet warming together (weather, time of day) raises nothing', async () => {
    const s = setup();
    for (let i = 1; i <= 16 * 60; i++) {
      const tp = 30 + (0.5 * i) / 60; // +0.5 °C/min for 16 min: 30 → 38 °C
      s.feed({ tp }, {}, { tp });
    }
    expect(s.opened).toEqual([]);
    expect(s.detector.state(V)!.z.packExcess).toBeCloseTo(0, 6);
    await s.detector.stop();
  });

  it('a fleet-wide warm-up that reaches 45 °C still alarms, through the guard, as "High pack temperature" (warning; )', async () => {
    const s = setup();
    for (let i = 0; i < 30; i++) s.feed({ tp: 44.9 }, {}, { tp: 44.9 });
    expect(s.opened).toEqual([]);
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 45 }, {}, { tp: 45 });
    expect(s.mine()).toHaveLength(1);
    expect(s.mine()[0]!.kind).toBe('pack_hot');
    expect(s.mine()[0]!.facts).toMatchObject({ trigger: 'guard', severity: 'warning', guardC: 45, caughtC: 45, excessC: 0, z: 0 });
    expect(s.opened.map((d) => d.v).sort()).toEqual([V, ...OTHERS].sort()); // every van
    expect(s.opened.every((d) => d.kind === 'pack_hot')).toBe(true);
    // It stays open while the pack is at the guard, even with z ≈ 0.
    for (let i = 0; i < CLEAR_SAMPLES + 10; i++) s.feed({ tp: 45 }, {}, { tp: 45 });
    expect(s.cleared).toEqual([]);
    // Two minutes below the guard clear it.
    for (let i = 0; i < CLEAR_SAMPLES; i++) s.feed({ tp: 44 }, {}, { tp: 44 });
    expect(s.cleared.filter((c) => c.v === V)).toMatchObject([{ kind: 'pack_hot', reason: 'pack below the guard' }]);
    await s.detector.stop();
  });

  it('a guard alarm with z ≥ 3 is a normal heat incident; a "High pack temperature" alarm escalates when z reaches 3', async () => {
    const hotAlone = setup();
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) hotAlone.feed({ tp: 46.5 }, {}, { tp: 45 }); // z = 3 and at the guard
    expect(hotAlone.mine().map((d) => d.kind)).toEqual(['battery_heat']);
    expect(hotAlone.mine()[0]!.facts).toMatchObject({ trigger: 'z', guardHot: true });
    await hotAlone.detector.stop();

    const s = setup();
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 45 }, {}, { tp: 45 });
    expect(s.mine().map((d) => d.kind)).toEqual(['pack_hot']);
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 46.5 }, {}, { tp: 45 });
    expect(s.mine().map((d) => d.kind)).toEqual(['pack_hot', 'battery_heat']);
    expect(s.cleared.filter((c) => c.v === V)).toMatchObject([{ kind: 'pack_hot', reason: 'escalated to a battery heat alarm' }]);
    expect(s.detector.state(V)!.open).toMatchObject({ battery_heat: true, pack_hot: false });
    await s.detector.stop();
  });

  it('uses the median of all reporting vans when fewer than 5 are in the mode, and leaves out silent vans', async () => {
    const s = setup();
    // Drive: EV-07 + EV-01/02 (3 vans) → all six: [20, 20, 20, 30, 30, 31.5] → 25 °C.
    const idle = (code: string) => (['EV-03', 'EV-04', 'EV-05'].includes(code) ? { tp: 20, kw: 0.05, spd: 0 } : { tp: 30 });
    s.feed({ tp: 31.5 }, {}, idle);
    expect(s.detector.state(V)!.medianC).toBe(25);
    // Five drivers → the drive median: [30, 30, 30, 30, 31.5] → 30 °C.
    s.feed({ tp: 31.5 }, {}, (code) => (code === 'EV-05' ? { tp: 20, kw: 0.05, spd: 0 } : { tp: 30 }));
    expect(s.detector.state(V)!.medianC).toBe(30);
    // EV-01…03 go silent for more than the telemetry-delay time: left out of the median.
    for (let i = 0; i < 181; i++) s.feed({ tp: 31.5 }, {}, (code) => (code === 'EV-04' || code === 'EV-05' ? { tp: 40 } : null));
    expect(s.detector.state(V)!.medianC).toBe(40); // [31.5, 40, 40] (all reporting, < 5)
    await s.detector.stop();
  });
});

describe('thermal mode (pack temperature has memory)', () => {
  it('a van that has just stopped after driving is compared with driving vans, not with parked ones (real run 2)', async () => {
    // Real run 2: EV-19 and EV-14 raised false alarms seconds after stopping at a drop after
    // 10+ min of driving, against the colder idle-mode median of vans parked at the depot.
    const parked = ['EV-01', 'EV-02', 'EV-03', 'EV-04', 'EV-05'];
    const driving = ['EV-06', 'EV-08', 'EV-09', 'EV-10'];
    const s = setup({ others: [...parked, ...driving] });
    for (const m of minutes(V, 150)) s.baselines.add({ ...m, kw: 0.05, spd: 0 }); // an idle baseline too
    const fleet = (code: string) => (parked.includes(code) ? { tp: 24, kw: 0.05, spd: 0 } : { tp: 27.5 });
    for (let i = 0; i < 15 * 60; i++) s.feed({ tp: 27.5 }, {}, fleet);
    expect(s.detector.state(V)!.mode).toBe('drive');
    for (let i = 0; i < 120; i++) s.feed({ tp: 27.5, kw: 0, spd: 0 }, {}, fleet); // stopped at a drop
    expect(s.detector.state(V)!.mode).toBe('drive'); // still thermally driving
    expect(s.detector.state(V)!.medianC).toBe(27.5);
    expect(s.opened).toEqual([]);
    await s.detector.stop();
  });

  it('becomes idle once the load averaged over 8 minutes falls below 1 kW (≈ 14 min after a 6 kW drive)', async () => {
    const s = setup();
    for (let i = 0; i < 60; i++) s.feed({}, {}, {});
    let idleAfter = 0;
    while (s.detector.state(V)!.mode === 'drive') {
      s.feed({ kw: 0, spd: 0 }, {}, {});
      idleAfter++;
    }
    expect(s.detector.state(V)!.mode).toBe('idle');
    expect(idleAfter).toBe(Math.ceil(480 * Math.log(6)));
    await s.detector.stop();
  });
});

describe('threshold rules at their boundaries (EXT-ANM-03)', () => {
  it('low charge: below 15 % with drops left, not at 15 %, not when plugged in or with no drops left', async () => {
    const s = setup();
    s.feed({ soc: 15 });
    s.feed({ soc: 14.9 }, { plugged: { where: 'depot', bayN: 2, chargerId: null } });
    s.feed({ soc: 14.9 }, { plugged: null, day: { dropsTotal: 18, dropsDone: 18 } as VanLive['day'] });
    expect(s.opened).toEqual([]);
    s.feed({ soc: 14.9 }, { day: { dropsTotal: 18, dropsDone: 10 } as VanLive['day'] });
    expect(s.opened.map((d) => [d.kind, d.facts.soc, d.facts.dropsLeft, d.facts.rangeKm])).toEqual([['low_charge', 14.9, 8, 42]]);
    s.feed({ soc: 14.8 }, { plugged: { where: 'hub', bayN: null, chargerId: 'x' } });
    expect(s.cleared).toMatchObject([{ kind: 'low_charge', reason: 'charging' }]);
    await s.detector.stop();
  });

  it('idle: longer than 10 minutes, not at exactly 10', async () => {
    const s = setup();
    const since = s.now() + 1000;
    s.feed({ spd: 0, kw: 0.05 }, { idleSince: since });
    for (let i = 0; i < 599; i++) s.feed({ spd: 0, kw: 0.05 });
    expect(s.now() - since).toBe(599_000);
    s.feed({ spd: 0, kw: 0.05 }); // exactly 10:00
    expect(s.opened).toEqual([]);
    s.feed({ spd: 0, kw: 0.05 }); // 10:01
    expect(s.opened.map((d) => [d.kind, d.facts.idleMin])).toEqual([['idle', 10]]);
    s.feed({}, { idleSince: null });
    expect(s.cleared.map((c) => c.kind)).toEqual(['idle']);
    await s.detector.stop();
  });

  it('telemetry delayed: longer than 3 minutes, not at exactly 3; ends with the next message', async () => {
    const s = setup();
    s.feed();
    const last = s.now();
    s.clock.set(new Date(last + 180_000));
    s.detector.checkDelays();
    expect(s.opened).toEqual([]);
    s.clock.set(new Date(last + 180_001));
    s.detector.checkDelays();
    expect(s.mine().map((d) => [d.kind, d.facts.lastMessageAt])).toEqual([['telemetry_delay', last]]);
    expect(s.opened).toHaveLength(6); // every van went silent
    s.detector.checkDelays();
    expect(s.opened).toHaveLength(6);
    s.feed({}, {}, () => null); // only EV-07 resumes
    expect(s.cleared.map((c) => [c.kind, c.v])).toEqual([['telemetry_delay', V]]);
    await s.detector.stop();
  });

  describe('telemetry delayed and the simulator', () => {
    const GRACE = SIM_RECONNECT_GRACE_MS;

    it('simulator offline: no per-van incident, however long the vans are silent', async () => {
      const s = setup({ simulatorGate: { onlineSince: () => null, graceMs: GRACE } }); // offline
      s.feed();
      const last = s.now();
      for (const dt of [180_001, 600_000, 3_600_000]) {
        s.clock.set(new Date(last + dt));
        s.detector.checkDelays();
      }
      expect(s.opened).toEqual([]);
      await s.detector.stop();
    });

    it('simulator online: a single silent van gets an incident; the reporting vans do not', async () => {
      const s = setup({ others: ['EV-12', 'EV-03'], simulatorGate: { onlineSince: () => T0 - 3_600_000, graceMs: GRACE } });
      s.feed();
      const last = s.now();
      // EV-12 and EV-03 keep reporting every 10 s; EV-07 goes silent.
      for (let dt = 10_000; dt <= 180_000; dt += 10_000) {
        s.sendAt('EV-12', last + dt);
        s.sendAt('EV-03', last + dt);
      }
      s.clock.set(new Date(last + 180_001));
      s.detector.checkDelays();
      expect(s.opened.map((d) => [d.kind, d.v, d.facts.lastMessageAt])).toEqual([['telemetry_delay', V, last]]);
      await s.detector.stop();
    });

    it('reconnect: nothing opens during the 2-minute grace; after it, only a van still silent opens', async () => {
      let since: number | null = null;
      const s = setup({ others: ['EV-12'], simulatorGate: { onlineSince: () => since, graceMs: GRACE } });
      s.feed();
      const last = s.now();
      // Ten minutes of outage: nothing opens.
      s.clock.set(new Date(last + 600_000));
      s.detector.checkDelays();
      expect(s.opened).toEqual([]);
      // The simulator comes back; EV-12 reports again at once, EV-07 stays silent.
      since = last + 600_000;
      for (const dt of [1000, 30_000, 60_000, 90_000, GRACE - 1]) {
        s.sendAt('EV-12', since + dt);
        s.detector.checkDelays();
      }
      expect(s.opened).toEqual([]);
      s.sendAt('EV-12', since + GRACE);
      s.detector.checkDelays();
      expect(s.opened.map((d) => [d.kind, d.v])).toEqual([['telemetry_delay', V]]);
      // Going offline again pauses new delays.
      since = null;
      s.clock.set(new Date(last + 3_600_000));
      s.detector.checkDelays();
      expect(s.opened).toHaveLength(1);
      await s.detector.stop();
    });
  });

  it('a disabled Battery overheating rule never fires: not by z, the forecast or the guard (EXT-SET-01)', async () => {
    const s = setup();
    s.rules.set({ ...s.rules.get('battery_heat'), enabled: false });
    // z far above 3, a steep rise (forecast) and a pack at the guard, for 3 minutes.
    for (let i = 0; i < 180; i++) s.feed({ tp: 40 + i * 0.05, mt: Array.from({ length: 12 }, () => 40 + i * 0.05) });
    expect(s.mine().filter((d) => d.kind === 'battery_heat' || d.kind === 'pack_hot')).toEqual([]);
    expect(s.detector.state(V)!.z.packExcess).toBeGreaterThan(3);
    // Switched back on (Save reloads the store): the next readings alarm.
    s.rules.set({ ...s.rules.get('battery_heat'), enabled: true });
    for (let i = 0; i < DEBOUNCE_SAMPLES; i++) s.feed({ tp: 49, mt: Array.from({ length: 12 }, () => 49) });
    expect(s.mine().map((d) => d.kind)).toEqual(['battery_heat']);
    await s.detector.stop();
  });

  it('reads thresholds from the saved Alert rules', async () => {
    const org = await Org.collection.insertOne({ name: 'Test org' });
    expect(await ensureDefaultRules(org.insertedId)).toBe(4);
    await AlertRule.updateOne({ key: 'low_charge' }, { $set: { 'params.pct': 20 } });
    await AlertRule.updateOne({ key: 'idle' }, { $set: { enabled: false } });
    const s = setup();
    await s.rules.reload();
    s.feed({ soc: 19 }, { idleSince: T0 - 3_600_000 });
    expect(s.mine().map((d) => [d.kind, d.facts.pct])).toEqual([['low_charge', 20]]);
    await s.detector.stop();
  });
});

describe('default rules and migration', () => {
  it('ensureDefaultRules and migration 001 insert the 4 design defaults once, never overwriting edits', async () => {
    const a = await Org.collection.insertOne({ name: 'A' });
    await Org.collection.insertOne({ name: 'B' });
    await ensureDefaultRules(a.insertedId);
    await AlertRule.updateOne({ orgId: a.insertedId, key: 'battery_heat' }, { $set: { 'params.z': 3.5 } });
    await m001AlertRules.up(createMemoryLogger());
    await m001AlertRules.up(createMemoryLogger());
    expect(await AlertRule.countDocuments()).toBe(8);
    const heat = await AlertRule.findOne({ orgId: a.insertedId, key: 'battery_heat' }).lean();
    expect(heat!.params).toMatchObject({ z: 3.5, limitC: 50, windowMin: 15 });
    const keys = (await AlertRule.find({ orgId: a.insertedId }).lean()).map((r) => `${r.key}:${r.action}`).sort();
    expect(keys).toEqual(['battery_heat:auto', 'idle:alert', 'low_charge:approve', 'telemetry_delay:alert']);
  });
});

describe('a demo injection is a new episode (decisions D-002, 19 Dec 2026)', () => {
  it('release ends a held heat alarm silently, once; an unknown van or a closed alarm is a no-op', async () => {
    const s = setup();
    s.feed();
    expect(s.detector.restore([{ v: 'EV-07', kind: 'battery_heat', openedAt: s.now() }])).toBe(1);
    expect(s.detector.state('EV-07')!.open.battery_heat).toBe(true);
    expect(s.detector.release('EV-07', 'battery_heat')).toBe(true);
    expect(s.detector.state('EV-07')!.open.battery_heat).toBe(false);
    expect(s.cleared).toEqual([]); // silent: no clear event (the incident was already closed)
    expect(s.detector.release('EV-07', 'battery_heat')).toBe(false);
    expect(s.detector.release('EV-99', 'battery_heat')).toBe(false);
    expect(s.detector.openDetections()).toEqual([]);
  });
});

describe('baseline persistence (EXT-ANM-04)', () => {
  it('migration 002 removes baselines of the old absolute kind, so the next start rebuilds them', async () => {
    await Baseline.collection.insertOne({ v: V, mode: 'drive', packTemp: { mean: 30, variance: 4, n: 500 }, updatedAt: new Date() });
    await m002BaselinesExcess.up(createMemoryLogger());
    expect(await Baseline.countDocuments()).toBe(0);
  });

  it('a restart continues from the saved baselines, and old minutes are not counted twice', async () => {
    const clock = fixedClock(new Date(T0));
    const a = new Baselines(createMemoryLogger(), clock);
    for (const m of minutes(V, 200, (i) => (i % 5) - 2)) a.add(m);
    await a.save();
    const before = a.raw(V, 'drive')!.packExcess;

    const b = new Baselines(createMemoryLogger(), clock);
    expect(await b.load()).toEqual({ loaded: 2, bootstrapped: 0 }); // EV-07 and the fleet, drive mode
    const after = b.raw(V, 'drive')!.packExcess;
    expect(after.mean).toBeCloseTo(before.mean, 9);
    expect(after.variance).toBeCloseTo(before.variance, 9);
    expect(after.n).toBe(before.n);

    b.add(minutes(V, 200)[199]!); // a minute already folded in
    expect(b.raw(V, 'drive')!.packExcess.n).toBe(before.n);
    b.add({ v: V, start: T0, excess: 0, kw: 6, sag: 5.1, spd: 36 });
    expect(b.raw(V, 'drive')!.packExcess.n).toBe(before.n + 1);
  });

  it('a kept (last precise) β survives a restart', async () => {
    const clock = fixedClock(new Date(T0));
    const a = new Baselines(createMemoryLogger(), clock);
    for (const m of loadMinutes(V, 600, 1.1, 'idle')) a.add(m);
    const precise = a.beta(V, 'idle').charge.beta; // recorded as the last precise β
    for (let i = 0; i < 40_000; i++) a.add({ v: V, start: T0 + i * 15_000, excess: (i % 2 ? 1 : -1) * 0.8, kw: 0.2, sag: null, spd: 0, loadDiff: { d: 0.3 * Math.sin(i / 9), c: 0 }, tMode: 'idle' });
    await a.save();
    const b = new Baselines(createMemoryLogger(), clock);
    await b.load();
    expect(b.beta(V, 'idle').charge).toMatchObject({ source: 'van', held: true, beta: precise });
  });

  it('on a fresh database builds the baselines once from the stored minute history, against the fleet median of each minute', async () => {
    const h = new Date(T0 - 3_600_000);
    const col = (k: (i: number) => number | null) => Array.from({ length: 60 }, (_, i) => k(i));
    // Six vans driving (6 kW) in the same hour: EV-07 1 °C above the others, whose air warms through the hour.
    for (const code of [V, ...OTHERS]) {
      const hot = code === V ? 10 : 0;
      await TelemetryMin.collection.insertOne({
        v: code, h, n: 59, seeded: true, expireAt: new Date(T0 + 86_400_000),
        slim: { t: col((i) => (i === 0 ? null : 200 + i * 2 + hot)), kw: col(() => 60), sag: col(() => 51) },
      });
    }
    const b = new Baselines(createMemoryLogger(), fixedClock(new Date(T0)));
    expect(await b.load()).toEqual({ loaded: 0, bootstrapped: 6 * 59 });
    const st = b.raw(V, 'drive')!;
    // Each van's first minute in the history starts from parked loads (module ⑩): after one
    // minute at 6 kW its 8-minute average is 0.7 kW, so that minute is idle; driving from the 2nd.
    expect(st.packExcess.n).toBe(58);
    expect(b.raw(V, 'idle')!.packExcess.n).toBe(1);
    expect(st.packExcess.mean).toBeCloseTo(1, 9); // the 12 °C warming through the hour is gone
    expect(b.raw('EV-01', 'drive')!.packExcess.mean).toBeCloseTo(0, 9);
    expect(st.discharge.n).toBe(0); // seeded minutes carry no speed
    expect(st.sagPerKw.mean).toBeCloseTo(0.85, 6);
    expect(b.raw(FLEET, 'drive')!.packExcess.n).toBe(6 * 58);
    expect(await Baseline.countDocuments()).toBe(14);
    // The next start loads, it does not bootstrap again.
    expect((await new Baselines(createMemoryLogger(), fixedClock(new Date(T0))).load()).bootstrapped).toBe(0);
  });
});
