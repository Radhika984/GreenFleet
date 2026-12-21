import { writeFileSync } from 'node:fs';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Bus } from '../src/core/bus.js';
import { DemoFaults } from '../src/modules/demo/faults.js';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/core/auth.js';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Audit } from '../src/models/audit.js';
import { User } from '../src/models/user.js';
import { Baselines, type HistoryBucket, type ReplayMinute } from '../src/modules/anomaly/baselines.js';
import { BACKTEST_DAYS, backtestText } from '../src/modules/rules/backtest.js';
import { demoLabels } from '../src/modules/rules/labels.js';
import { GUARD_AIR_C } from '../src/modules/rules/model.js';
import { RulesService } from '../src/modules/rules/service.js';
import { RuleStore } from '../src/modules/rules/store.js';
import { AirMin, EpisodeLabel, TelemetryMin, VanEvent } from '../src/modules/telemetry/model.js';
import { generateHistory, REAL_EVENT_C } from '../src/seed/history.js';
import { vanProfiles } from '../src/seed/profiles.js';
import { startTestDb } from './mongo.js';

/**
 * Module ⑩: Settings › Alert rules (EXT-ANM-03, EXT-SET-01…06, EXT-SET-10) on a database seeded
 * exactly as `npm run seed` seeds it (31 days of per-minute history with its abnormal episodes,
 * their ground-truth labels, normal variation and the fleet air), on a fixed clock.
 */

const SECRET = 'test-jwt-secret-'.padEnd(40, 'x');
const clock = fixedClock(new Date('2030-03-13T12:00:00+05:30'));
const orgId = new Types.ObjectId();
let dispatcherId = '';
const cookie = (role: 'dispatcher' | 'driver', sub = new Types.ObjectId().toString()) =>
  `${SESSION_COOKIE}=${jwt.sign({ sub, role, jti: new Types.ObjectId().toString() }, SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`;

const log = createMemoryLogger();
const store = new RuleStore(log);
const deps = {
  orgId, clock, log, rules: store,
  pipeline: () => ({ broker: true, simulator: 'online' as const, simulatorSince: null, vanDelayChecksFrom: null, vansReporting: 27, messagesPerS: 30, invalid: 2, lastMessageAt: null }),
  env: { OCM_API_KEY: 'k-not-shown', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs', STORAGE_LIMIT_MB: 512 },
  sourcesPath: 'test/fixtures/sources.json',
} satisfies ConstructorParameters<typeof RulesService>[0];
const svc = new RulesService(deps);
const app = createApp({
  env: { NODE_ENV: 'test', CLIENT_ORIGIN: 'http://localhost:5173', STORAGE_LIMIT_MB: 512 } as never,
  log, version: 'test', auth: { jwtSecret: SECRET }, apiLimitPerMin: 10_000, rules: () => svc,
});
const history = generateHistory(clock.now(), vanProfiles(clock.now()));

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
  await TelemetryMin.insertMany(history.minutes);
  await AirMin.insertMany(history.air);
  await VanEvent.insertMany(history.events);
  await EpisodeLabel.insertMany(history.labels);
  const u = await User.create({ email: 'd@example.test', name: 'Asha Dispatcher', role: 'dispatcher', status: 'active', orgId });
  dispatcherId = u._id.toString();
}, 180_000);
afterAll(async () => {
  await db?.stop();
});

/** A replay takes about 2 min on its own; 3× that, so a busy machine never fails it. */
const BACKTEST_TEST_MS = 360_000;

describe('backtest on the seeded 31 days (EXT-SET-02, A5)', () => {
  // The scored window: the last 30 days; the day before only teaches the baselines.
  const scoredFrom = clock.now().getTime() - BACKTEST_DAYS * 86_400_000;
  const scoredLabels = history.labels.filter((l) => l.from.getTime() >= scoredFrom);

  it('replays the history, scores the last 30 days after the warm-up day, and judges alerts by the labels', async () => {
    const res = await request(app).post('/api/rules/backtest').set('Cookie', cookie('dispatcher')).send({ z: 3, limitC: 50, windowMin: 15 }).expect(200);
    const b = res.body;
    expect(b.days).toBe(30);
    // Real events: the labelled episodes that reached ≥ 46 °C; early warnings: the others.
    expect(b.realEvents).toBe(scoredLabels.filter((l) => l.peakC >= REAL_EVENT_C).length);
    expect(b.earlyWarnings).toBe(scoredLabels.filter((l) => l.peakC < REAL_EVENT_C).length);
    expect(b.realEvents).toBeGreaterThan(0);
    expect(b.caught + b.missed).toBe(b.realEvents);
    expect(b.missed).toBe(0);
    expect(b.warned).toBeLessThanOrEqual(b.earlyWarnings);
    expect(b.falseAlarms).toBeLessThan(b.alerts);
    expect(b.text).toBe(backtestText(b, 50));
    expect(b.hotDay).not.toBeNull();
    expect(b.hotDay.realEvents).toBe(b.realEvents);
    writeFileSync('data/backtest-seeded.json', JSON.stringify(b, null, 2));
  }, BACKTEST_TEST_MS);

  it('the sensitivity matters: z 2.5 flags normal variation, z 3.5 misses mild early warnings (one replay)', async () => {
    const at = async (z: number) => (await request(app).post('/api/rules/backtest').set('Cookie', cookie('dispatcher')).send({ z, limitC: 50, windowMin: 15 }).expect(200)).body;
    const [a, b, c] = [await at(2.5), await at(3), await at(3.5)];
    expect(a.alerts).toBeGreaterThan(b.alerts);
    expect(b.alerts).toBeGreaterThan(c.alerts);
    expect(a.falseAlarms).toBeGreaterThan(b.falseAlarms);
    expect(b.falseAlarms).toBeGreaterThan(c.falseAlarms);
    expect(a.warned).toBeGreaterThan(c.warned);
    expect(new Set([a.text, b.text, c.text]).size).toBe(3);
    expect(a.realEvents).toBe(c.realEvents);
    for (const r of [a, b, c]) expect(r.missed).toBe(0);
    writeFileSync('data/backtest-seeded-all.json', JSON.stringify([a, b, c], null, 2));
  }, BACKTEST_TEST_MS);

  it('a replay never blocks the server: timers keep firing while a month is scored', async () => {
    const h = store.get('battery_heat').params;
    let worst = 0;
    let last = performance.now();
    const t = setInterval(() => { worst = Math.max(worst, performance.now() - last); last = performance.now(); }, 5);
    await svc.backtest(3, 51, h.windowMin!); // a limit no test asked for: a real replay
    clearInterval(t);
    // It was one 22 s block. The bound is generous (a loaded laptop), but far below what a visitor notices as a freeze.
    expect(worst).toBeLessThan(1500);
  }, BACKTEST_TEST_MS);

  it('the start-up priming is reused by the first request: one replay, not two; saving a rule keeps it', async () => {
    const replays = () => log.lines.filter((l) => l.msg === 'backtest replayed').length;
    const before = replays();
    const fresh = new RulesService(deps);
    fresh.prime();
    const h = store.get('battery_heat').params;
    const ask = () => fresh.backtest(h.z as 2.5 | 3 | 3.5, h.limitC!, h.windowMin!);
    expect((await ask()).days).toBe(30);
    expect(replays()).toBe(before + 1);
    // The replay depends on the history, the limit and the window only, so a saved rule answers at once.
    await fresh.save([{ key: 'telemetry_delay', enabled: true, params: { min: 3 } }], { id: dispatcherId, name: 'Asha Dispatcher' });
    expect((await ask()).days).toBe(30);
    expect(replays()).toBe(before + 1);
  }, BACKTEST_TEST_MS);

  it('validates the request and requires a dispatcher', async () => {
    await request(app).post('/api/rules/backtest').set('Cookie', cookie('dispatcher')).send({ z: 2.7, limitC: 50, windowMin: 15 }).expect(400);
    await request(app).post('/api/rules/backtest').set('Cookie', cookie('dispatcher')).send({ z: 3, limitC: 70, windowMin: 15 }).expect(400);
    await request(app).post('/api/rules/backtest').set('Cookie', cookie('driver')).send({ z: 3, limitC: 50, windowMin: 15 }).expect(403);
    await request(app).post('/api/rules/backtest').send({ z: 3, limitC: 50, windowMin: 15 }).expect(401);
  });
});

describe('replay of the minute history (Baselines.replay)', () => {
  const hour = (h: string, v: string, kw: number, t: number, seeded: boolean): HistoryBucket & { seeded: boolean } => ({
    v, h: new Date(h), seeded, slim: { t: Array(60).fill(t * 10), kw: Array(60).fill(kw * 10), sag: Array(60).fill(0) },
  });
  it('a van parked overnight starts the next shift with its loads decayed, not last evening\'s', async () => {
    const seen: ReplayMinute[] = [];
    const b = new Baselines(createMemoryLogger(), clock);
    // EV-01 drives hard until 20:00 (14:30 UTC); EV-02 stands. Next morning both stand.
    const buckets = [
      hour('2030-03-11T13:30:00Z', 'EV-01', 12, 30, true), hour('2030-03-11T13:30:00Z', 'EV-02', 0, 20, true),
      hour('2030-03-12T02:30:00Z', 'EV-01', 0, 20, true), hour('2030-03-12T02:30:00Z', 'EV-02', 0, 20, true),
    ];
    await b.replay(buckets, [], (m) => seen.push(m));
    const morning = seen.find((m) => m.v === 'EV-01' && m.start === Date.parse('2030-03-12T02:30:00Z'))!;
    expect(seen.find((m) => m.v === 'EV-01' && m.start === Date.parse('2030-03-11T14:29:00Z'))!.tMode).toBe('drive');
    // 12.5 h parked: the 8-minute driving load is ~0, so the van is idle like the other one.
    expect(morning.tMode).toBe('idle');
    expect(Math.abs(morning.loadDiff?.d ?? 99)).toBeLessThan(0.01);
  });

  it("a van's first minute in the history starts from parked loads, not from that minute's kW", async () => {
    const seen: ReplayMinute[] = [];
    const b = new Baselines(createMemoryLogger(), clock);
    // Both vans appear for the first time at 08:00; EV-01 sets off at 10 kW, EV-02 stands.
    await b.replay([hour('2030-03-12T02:30:00Z', 'EV-01', 10, 20, true), hour('2030-03-12T02:30:00Z', 'EV-02', 0, 20, true)], [], (m) => seen.push(m));
    const first = seen.find((m) => m.v === 'EV-01' && m.start === Date.parse('2030-03-12T02:30:00Z'))!;
    // One minute of 10 kW into an 8-minute average: 10 × (1 − e^(−1/8)) ≈ 1.18 kW, not 10.
    const ld = first.loadDiff!.d; // EV-01 vs the median of the two
    expect(Math.abs(ld)).toBeLessThan(1);
  });

  it('an hour with live and seeded minutes uses only the live ones', async () => {
    const seen: ReplayMinute[] = [];
    const b = new Baselines(createMemoryLogger(), clock);
    await b.replay([hour('2030-03-12T04:30:00Z', 'EV-01', 6, 30, false), hour('2030-03-12T04:30:00Z', 'EV-02', 6, 20, true), hour('2030-03-12T05:30:00Z', 'EV-02', 6, 20, true)], [], (m) => seen.push(m));
    expect(new Set(seen.filter((m) => m.start < Date.parse('2030-03-12T05:30:00Z')).map((m) => m.v))).toEqual(new Set(['EV-01']));
    // An hour with seeded minutes only is used as it is.
    expect(new Set(seen.filter((m) => m.start >= Date.parse('2030-03-12T05:30:00Z')).map((m) => m.v))).toEqual(new Set(['EV-02']));
  });
});

describe('alert rules API (EXT-SET-01, 03, 04, 05, 06)', () => {
  it('the hot-day guard default is air + 14 °C', async () => {
    expect(GUARD_AIR_C).toBe(14);
    const res = await request(app).get('/api/rules').set('Cookie', cookie('dispatcher')).expect(200);
    expect(res.body.rules[0].params).toMatchObject({ guardC: 45, guardAirC: 14, limitAirC: 17 });
  });

  it('lists the design defaults and live data sources', async () => {
    const res = await request(app).get('/api/rules').set('Cookie', cookie('dispatcher')).expect(200);
    expect(res.body.rules.map((r: { key: string }) => r.key)).toEqual(['battery_heat', 'low_charge', 'idle', 'telemetry_delay']);
    expect(res.body.rules[0]).toMatchObject({ enabled: true, action: 'auto', params: { z: 3, limitC: 50, windowMin: 15 } });
    expect(res.body.dataSources).toEqual({ mqttConnected: 27, fleetSize: 0, osmDate: '2026-12-09', ocmKey: true, tariff: 'UPERC 2026-27' });
  });

  it('saves, audits and applies at once (the detector\'s rule store is reloaded)', async () => {
    const body = {
      rules: [
        { key: 'battery_heat', enabled: true, action: 'approve', audience: 'all_dispatchers', params: { z: 2.5, limitC: 48, windowMin: 20 } },
        { key: 'idle', enabled: false, params: { min: 12 } },
      ],
    };
    const res = await request(app).put('/api/rules').set('Cookie', cookie('dispatcher', dispatcherId)).send(body).expect(200);
    expect(res.body.savedAt).toBe(clock.now().toISOString());
    expect(store.get('battery_heat')).toMatchObject({ action: 'approve', audience: 'all_dispatchers', params: { z: 2.5, limitC: 48, windowMin: 20, guardC: 45 } });
    expect(store.get('idle')).toMatchObject({ enabled: false, action: 'alert', params: { min: 12 } });
    const a = await Audit.findOne({ action: 'rules.update' }).lean();
    expect(a).toBeTruthy();
    expect(Object.keys(a!.after as object).sort()).toEqual(['battery_heat', 'idle']);
    expect((a!.before as { idle: { enabled: boolean } }).idle.enabled).toBe(true);
    // Unchanged save: nothing new to audit.
    await request(app).put('/api/rules').set('Cookie', cookie('dispatcher', dispatcherId)).send(body).expect(200);
    expect(await Audit.countDocuments({ action: 'rules.update' })).toBe(1);
  });

  it('refuses an action on a rule without an action select (Q7), unknown settings and out-of-range values', async () => {
    const D = cookie('dispatcher', dispatcherId);
    await request(app).put('/api/rules').set('Cookie', D).send({ rules: [{ key: 'low_charge', enabled: true, action: 'auto', params: {} }] }).expect(400);
    await request(app).put('/api/rules').set('Cookie', D).send({ rules: [{ key: 'low_charge', enabled: true, params: { min: 5 } }] }).expect(400);
    await request(app).put('/api/rules').set('Cookie', D).send({ rules: [{ key: 'low_charge', enabled: true, params: { pct: 60 } }] }).expect(400);
    await request(app).put('/api/rules').set('Cookie', D).send({ rules: [{ key: 'idle', enabled: true, params: {} }, { key: 'idle', enabled: false, params: {} }] }).expect(400);
    await request(app).put('/api/rules').set('Cookie', cookie('driver')).send({ rules: [{ key: 'idle', enabled: true, params: {} }] }).expect(403);
    // requirements §4: telemetry delay 1–60 min, idle 1–120 min (one shared field).
    const late = await request(app).put('/api/rules').set('Cookie', D).send({ rules: [{ key: 'telemetry_delay', enabled: true, params: { min: 61 } }] }).expect(400);
    expect(JSON.stringify(late.body)).toContain('Use 1 to 60 minutes.');
    await request(app).put('/api/rules').set('Cookie', D).send({ rules: [{ key: 'telemetry_delay', enabled: true, params: { min: 60 } }] }).expect(200);
    await request(app).put('/api/rules').set('Cookie', D).send({ rules: [{ key: 'idle', enabled: true, params: { min: 120 } }] }).expect(200);
    // The fixed action itself is accepted.
    await request(app).put('/api/rules').set('Cookie', D).send({ rules: [{ key: 'low_charge', enabled: true, action: 'approve', params: { pct: 20 } }] }).expect(200);
    expect(store.get('low_charge').params.pct).toBe(20);
  });
});

describe('integrations (EXT-SET-10)', () => {
  it('reports keys as set / not set only, never their values', async () => {
    const res = await request(app).get('/api/integrations').set('Cookie', cookie('dispatcher')).expect(200);
    expect(res.body).toMatchObject({
      mqtt: { connected: 27, broker: true, simulator: 'online', invalidMsgs: 2 },
      osm: { date: '2026-12-09' },
      ocm: { keySet: true, stations: 0 },
      google: { configured: true },
      microsoft: { configured: false },
      tariff: { rate: 7.7 },
      storage: { limitMb: 512 },
    });
    expect(JSON.stringify(res.body)).not.toContain('k-not-shown');
  });
});

describe('live ground truth: injected demo faults are labelled', () => {
  it('a label opens at injection and closes when the simulator reports the fault cleared', async () => {
    const bus = new Bus();
    let t = Date.parse('2030-03-13T06:00:00Z');
    const faults = new DemoFaults({ bus, sink: { publishCmd: async () => undefined }, log: createMemoryLogger(), initialised: async () => undefined, now: () => t, labels: demoLabels(createMemoryLogger()) });
    await faults.start();
    await faults.inject('EV-11', 6);
    await vi.waitFor(async () => expect(await EpisodeLabel.findOne({ v: 'EV-11', source: 'demo' }).lean()).not.toBeNull());
    expect(await EpisodeLabel.findOne({ v: 'EV-11', source: 'demo' }).lean()).toMatchObject({ kind: 'injected', from: new Date(t), to: null, seeded: false });
    t += 9 * 60_000;
    bus.emit('vanEvent', { v: 1, id: 'EV-11', t, type: 'fault_cleared', data: {} });
    await vi.waitFor(async () => expect((await EpisodeLabel.findOne({ v: 'EV-11', source: 'demo' }).lean())!.to).toEqual(new Date(t)));
    faults.stop();
  });
});
