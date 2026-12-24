import { createServer, type Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import request from 'supertest';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDay, localMidnight, unproject } from '@greenfleet/shared';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/core/auth.js';
import { runningClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Audit } from '../src/models/audit.js';
import { AlertRule, DEFAULT_RULES } from '../src/modules/rules/model.js';
import { Org } from '../src/models/org.js';
import { User } from '../src/models/user.js';
import { Bay, Charger } from '../src/modules/chargers/model.js';
import { ChargingSession } from '../src/modules/charging/model.js';
import { peakOf, type SchedResult } from '../src/modules/charging/scheduler.js';
import { costNoteFor, peakNoteFor, hubContext } from '../src/modules/charging/service.js';
import { Incident, Push } from '../src/modules/incidents/model.js';
import { DayPlan, Route } from '../src/modules/ops/model.js';
import { Van } from '../src/modules/vans/model.js';
import { startRuntime, type Runtime } from '../src/runtime.js';
import { gid, seedWorld, type World } from './fixtures/world.js';
import { startTestDb } from './mongo.js';

/**
 * Module ⑧ end to end on the real simulator: the charging plan (smart and unmanaged), the
 * switch and the policy re-planning for real, the simulator following the plan, the bay tiles,
 * the public hubs, the socket events and the cover van for a work order.
 */

const SECRET = 'test-jwt-secret-'.padEnd(40, 'x');
const DEVICE = 'device-token-'.padEnd(32, 'd');
const PASS = 'mqtt-pass-'.padEnd(20, 'p');

let db: Awaited<ReturnType<typeof startTestDb>>;
let http: Server;
let port: number;
let rt: Runtime;
let world: World;
let app: ReturnType<typeof createApp>;
let dispatcherId: string;
let driverId: string;
const log = createMemoryLogger();
/**
 * A fixed clock: every run starts on Wednesday 13 Mar 2030 at 07:00 IST, before
 * the solar window, so the smart plan and the branches that depend on the time of day are the same on
 * every run. It runs with real time (the simulator ticks in real time) and jumps forward when a test
 * needs a planned slot to come. The date is in the future so no TTL index removes this run's data.
 */
const clock = runningClock('2030-03-13T07:00:00+05:30');
const nowMs = () => clock.now().getTime();
const IST = 5.5 * 3_600_000;
const hourIst = (t: number) => new Date(t + IST).getUTCHours() + new Date(t + IST).getUTCMinutes() / 60;
const sockets: Socket[] = [];
const seen: { event: string; payload: unknown }[] = [];

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms: number, step = 200): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(step);
  }
  return false;
}
const cookie = (sub: string, role: 'dispatcher' | 'driver', vanId?: string) =>
  `${SESSION_COOKIE}=${jwt.sign({ sub, role, ...(vanId ? { vanId } : {}), jti: new Types.ObjectId().toString() }, SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`;
const D = () => cookie(dispatcherId, 'dispatcher');
/** The time in the peak note (hh:mm IST). */
const noteAt = (iso: string | null) => (iso === null ? null : new Date(Date.parse(iso) + 5.5 * 3_600_000).toISOString().slice(11, 16));

beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
  world = await seedWorld();
  // The clock jumps hours forward in this file: a van at a drop would look idle and every van silent for
  // that long. Those rules are tested elsewhere (detector, pipeline), so they are off here.
  await AlertRule.insertMany(
    DEFAULT_RULES.filter((r) => r.key === 'idle' || r.key === 'telemetry_delay').map((r) => ({ ...r, orgId: world.orgId, enabled: false })),
  );
  for (const [i, node] of [gid(6, 6), gid(10, 3)].entries()) {
    const r = Math.floor((node - 500_000) / 100);
    const c = (node - 500_000) % 100;
    const x = 2000 + c * 120;
    const y = 1500 + r * 120;
    await Charger.create({
      orgId: world.orgId, source: 'osm', sourceId: `node/${900 + i}`, name: `Test Hub ${i + 1}`, displayName: `Test Hub ${i + 1} · Test Nagar`,
      ...unproject(x, y), x, y, nodeId: node, snapM: 0, connectors: i === 0 ? 2 : null, powerKw: null, placeLabel: 'Test Nagar', roadName: i === 0 ? 'Row 6' : null,
      licence: 'ODbL', seededAt: clock.now(),
    });
  }
  const disp = await User.create({ orgId: world.orgId, email: 'dispatch@test.local', name: 'Priya Nair', role: 'dispatcher' });
  dispatcherId = String(disp._id);
  const ev07 = (await Van.findOne({ code: 'EV-07' }).lean())!;
  const drv = await User.create({ _id: ev07.driverId!, orgId: world.orgId, email: 'arjun@test.local', name: 'Arjun Verma', role: 'driver', vanId: ev07._id });
  driverId = String(drv._id);

  app = createApp({
    env: { NODE_ENV: 'test', CLIENT_ORIGIN: 'http://localhost:5173', STORAGE_LIMIT_MB: 512 } as never,
    log, version: 'test', auth: { jwtSecret: SECRET }, apiLimitPerMin: 10_000,
    incidents: () => rt?.incidents ?? null, work: () => rt ?? null, charging: () => rt?.charging ?? null,
  });
  http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  port = (http.address() as { port: number }).port;
  rt = await startRuntime({
    http, log, clock,
    mqtt: { bind: '127.0.0.1', port: 0, user: 'simulator', pass: PASS },
    jwtSecret: SECRET, deviceToken: DEVICE, clientOrigin: 'http://localhost:5173', aroundTheClock: true, seed: 'charging',
    simulator: { mongoUri: db.uri, serverUrl: `http://127.0.0.1:${port}`, seed: 'charging-sim', phoneDelayMs: () => 50 },
  });
  const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: D() } });
  sockets.push(s);
  s.onAny((event: string, payload: unknown) => {
    if (event === 'plan:update' || event === 'bays:update') seen.push({ event, payload });
  });
  await until(() => s.connected, 5_000, 50);
  await until(() => rt.ingest.vans.size === world.vans.length, 20_000);
  // Telemetry from every van, then a plan made from it.
  await rt.charging.replan('test start');
}, 300_000);

afterAll(async () => {
  for (const s of sockets) s.disconnect();
  await rt?.stop();
  await db?.stop();
}, 60_000);

describe('access', () => {
  it('needs a dispatcher; drivers get 403; bad bodies get 400', async () => {
    await request(app).get('/api/charging/plan').expect(401);
    await request(app).get('/api/charging/bays').set('Cookie', cookie(driverId, 'driver', 'EV-07')).expect(403);
    await request(app).put('/api/charging/smart').set('Cookie', D()).send({ enabled: 'yes' }).expect(400);
    await request(app).put('/api/charging/smart').set('Cookie', D()).send({ enabled: true, extra: 1 }).expect(400);
    await request(app).put('/api/charging-policy').set('Cookie', D()).send({ targetPct: 120, preferSolar: true, maxBays: 8, maxKw: 59.2 }).expect(400);
  });
});

describe('the plan (EXT-CHS-02…04, EXT-TAR-03)', () => {
  it('stores the smart plan, shows today’s rows and computes cost, peak and solar share with the saving', async () => {
    const r = await request(app).get('/api/charging/plan').set('Cookie', D()).expect(200);
    expect(r.body.smart).toBe(true);
    expect(Date.parse(r.body.now)).toBeGreaterThan(nowMs() - 60 * 60_000);
    expect(Date.parse(r.body.now)).toBeLessThanOrEqual(nowMs());
    const st = r.body.stats;
    for (const k of ['costRs', 'savingRs', 'monthlyRs', 'peakKw', 'solarHoursPct']) expect(typeof st[k]).toBe('number');
    expect(st.monthlyRs).toBe(st.savingRs * 30);
    expect(st.solarHoursPct).toBeGreaterThanOrEqual(0);
    expect(st.solarHoursPct).toBeLessThanOrEqual(100);
    // "spread across the day" only when smart's peak is really below unmanaged; the wordings: hubs.test.ts.
    expect(st.peakNote).toBe(peakNoteFor(true, st.peakCompare.smartKw, st.peakCompare.unmanagedKw, noteAt(st.peakAt)));
    // Never worse than unmanaged: the same inputs and the same window.
    expect(st.peakCompare.smartKw).toBeLessThanOrEqual(st.peakCompare.unmanagedKw);
    expect(st.peakCompare.smartKw).toBeGreaterThanOrEqual(st.peakKw);
    expect(st.tariff.baseRs).toBe(7.7);
    expect(Number.isInteger(st.savingRs)).toBe(true);
    expect(st.costNote).toBe(costNoteFor(true, st.savingRs)); // both wordings: hubs.test.ts
    // Rows are the stored sessions of today, each with a kind the timeline knows.
    const today = localDay(clock.now());
    const stored = await ChargingSession.countDocuments({ date: today, status: { $in: ['active', 'done', 'planned'] } });
    expect(r.body.rows).toHaveLength(stored);
    for (const row of r.body.rows) {
      expect(['depot', 'hub', 'urgent']).toContain(row.kind);
      expect(Date.parse(row.end)).toBeGreaterThanOrEqual(Date.parse(row.start));
    }
    // Planned sessions are the active plan's (one version), at a depot bay, never two on one bay at once.
    const planned = await ChargingSession.find({ status: 'planned', source: 'plan' }).lean();
    expect(new Set(planned.map((p) => p.planVersion)).size).toBeLessThanOrEqual(1);
    for (const p of planned) expect(p.mode).toBe('smart');
    for (const a of planned)
      for (const b of planned)
        if (a !== b && a.bayN !== null && a.bayN === b.bayN) expect(a.plannedEnd! <= b.plannedStart! || b.plannedEnd! <= a.plannedStart!).toBe(true);
  });

  it('vans plugged in are active sessions, measured from the van (EV-16 starts at 22 % on the depot)', async () => {
    expect(await until(async () => !!(await ChargingSession.findOne({ vanId: 'EV-16', status: 'active' }).lean()), 20_000)).toBe(true);
    const s = (await ChargingSession.findOne({ vanId: 'EV-16', status: 'active' }).lean())!;
    expect(s).toMatchObject({ where: 'bay', source: 'ops', movable: false });
    expect(s.fromPct).toBeLessThan(30);
    const r = await request(app).get('/api/charging/plan').set('Cookie', D()).expect(200);
    expect(r.body.rows.some((x: { vanCode: string; status: string; kind: string }) => x.vanCode === 'EV-16' && x.status === 'active' && x.kind === 'depot')).toBe(true);
  }, 30_000);

  it('a van that plugs in after the plan was made (replan still pending) never shows a row ending before it starts', async () => {
    // Regression (full-suite run, 13 Dec 2026): an active session newer than the plan had no fixed entry,
    // so its row ended at the plan's time, before its own start.
    const startAt = new Date(nowMs() + 3_000);
    const doc = await ChargingSession.create({
      orgId: world.orgId, date: localDay(clock.now()), vanId: 'EV-RACE', where: 'bay', bayN: null, actualStart: startAt,
      status: 'active', source: 'ops', movable: false, fromPct: 40, toPct: 80, createdAt: clock.now(),
    });
    try {
      const r = await request(app).get('/api/charging/plan').set('Cookie', D()).expect(200);
      const row = r.body.rows.find((x: { vanCode: string }) => x.vanCode === 'EV-RACE');
      expect(row).toBeDefined();
      expect(Date.parse(row.start)).toBe(startAt.getTime());
      expect(Date.parse(row.end)).toBeGreaterThanOrEqual(Date.parse(row.start));
    } finally {
      await ChargingSession.deleteOne({ _id: doc._id });
    }
  });
});

describe('Smart scheduling switch (EXT-CHS-03): re-plans for real, audited, followed by the simulator', () => {
  // EV-09 (no driver, 46 % on a bay) covers both branches of "follows its planned slot" on every run (owner,
  // 14 Dec 2026): parked before the slot, plugged in when the slot comes. A 50 % target makes its need one
  // short visit, so that charge also ends inside the test.
  it('a van without a driver stays parked before its planned slot (07:00 IST, the solar window ahead)', async () => {
    await request(app).put('/api/charging-policy').set('Cookie', D()).send({ ...POLICY, targetPct: 50 }).expect(200);
    await rt.charging.replan('test');
    expect(hourIst(nowMs())).toBeLessThan(9);
    const slot = (await nextSlot('EV-09'))!;
    expect(slot).not.toBeNull();
    // Smart puts it in the cheaper solar hours, so it is not due now.
    expect(hourIst(slot.plannedStart!.getTime())).toBeGreaterThanOrEqual(9);
    expect(hourIst(slot.plannedEnd!.getTime())).toBeLessThanOrEqual(16);
    expect(slot.toPct).toBeLessThanOrEqual(50);
    await wait(OPS_TICK_MS * 2);
    expect(rt.ops.phases()['EV-09']).toBe('parked');
    expect(await ChargingSession.exists({ vanId: 'EV-09', status: 'active' })).toBeNull();
  }, 30_000);

  it('when its slot comes it plugs in for that slot, charges to the slot target and parks again', async () => {
    const slot = (await nextSlot('EV-09'))!;
    clock.jumpTo(slot.plannedStart!);
    expect(await until(() => ['charging', 'waiting_bay'].includes(rt.ops.phases()['EV-09']!), 20_000)).toBe(true);
    // The planned session itself becomes the active one: claimed by the van, no longer movable.
    expect(await until(async () => (await ChargingSession.findById(slot._id).lean())?.status === 'active', 20_000)).toBe(true);
    const active = (await ChargingSession.findById(slot._id).lean())!;
    expect(active.dispatchedAt).not.toBeNull();
    expect(active.movable).toBe(false);
    // At 30× the visit ends in seconds: the van stops at the slot's target and parks.
    await rt.broker.publishCmd('EV-09', { v: 1, cmdId: 'ts-ev09-30', type: 'time_scale', data: { scale: 30 } });
    try {
      expect(await until(async () => (await ChargingSession.findById(slot._id).lean())?.status === 'done', 60_000, 500)).toBe(true);
    } finally {
      await rt.broker.publishCmd('EV-09', { v: 1, cmdId: 'ts-ev09-1', type: 'time_scale', data: { scale: 1 } });
    }
    expect(await until(() => rt.ops.phases()['EV-09'] === 'parked', 20_000)).toBe(true);
    expect(rt.ingest.vans.get('EV-09')!.last.soc).toBeGreaterThanOrEqual(slot.toPct! - 1);
  }, 120_000);

  it('turning it off re-plans as unmanaged, is audited, reaches the socket, and a parked van below target − 5 % plugs in at once', async () => {
    const from = seen.length;
    const v0 = rt.charging.current!.version;
    const r = await request(app).put('/api/charging/smart').set('Cookie', D()).send({ enabled: false }).expect(200);
    expect(r.body.smart).toBe(false);
    expect(r.body.planVersion).toBeGreaterThan(v0);
    expect(r.body.stats.costNote).toBe('unmanaged: everyone plugs in after shift');
    expect(r.body.stats.peakNote).toMatch(/^all vans at \d\d:\d\d$/);
    expect((await Org.findById(world.orgId).lean())!.smartCharging!.enabled).toBe(false);
    const a = (await Audit.findOne({ action: 'org.smart_charging' }).sort({ at: -1 }).lean())!;
    expect(a).toMatchObject({ actor: { type: 'user', id: dispatcherId }, before: { enabled: true }, after: { enabled: false } });
    // The new plan's sessions (a top-up a van already set off for stays as it was).
    for (const p of await ChargingSession.find({ status: 'planned', source: 'plan', dispatchedAt: null }).lean()) expect(p.mode).toBe('unmanaged');
    expect(await until(() => seen.slice(from).some((x) => x.event === 'plan:update' && (x.payload as { smart: boolean }).smart === false), 3_000)).toBe(true);
    // EV-09 sits at the 50 % target, so the unmanaged rule leaves it parked; with the target back at 100 % it
    // is below target − 5 % and plugs in at once.
    await wait(OPS_TICK_MS * 2);
    expect(rt.ops.phases()['EV-09']).toBe('parked');
    await request(app).put('/api/charging-policy').set('Cookie', D()).send(POLICY).expect(200);
    expect(await until(() => ['charging', 'waiting_bay'].includes(rt.ops.phases()['EV-09']!), 20_000)).toBe(true);
    expect(await until(async () => !!(await ChargingSession.findOne({ vanId: 'EV-09', status: 'active' }).lean()), 20_000)).toBe(true);
  }, 40_000);

  it('turning it back on re-plans as smart; urgent sessions never move', async () => {
    const start = new Date(nowMs() + 40 * 60_000);
    const urgent = await ChargingSession.create({
      orgId: world.orgId, date: localDay(start), vanId: 'EV-03', where: 'hub', chargerId: null, plannedStart: start, plannedEnd: new Date(start.getTime() + 30 * 60_000),
      urgent: true, movable: false, toPct: 100, powerKw: 7.4, status: 'planned', source: 'urgent', reason: 'heat', label: 'Test Nagar · heat', createdAt: clock.now(),
    });
    const r = await request(app).put('/api/charging/smart').set('Cookie', D()).send({ enabled: true }).expect(200);
    expect(r.body.smart).toBe(true);
    const after = (await ChargingSession.findById(urgent._id).lean())!;
    expect(after.plannedStart!.getTime()).toBe(start.getTime());
    expect(after.status).toBe('planned');
    const row = r.body.rows.find((x: { vanCode: string; kind: string }) => x.vanCode === 'EV-03' && x.kind === 'urgent');
    expect(localDay(start)).toBe(localDay(clock.now())); // the fixed clock keeps the stop on today's timeline
    expect(row).toMatchObject({ label: 'Test Nagar · heat', movable: false });
    for (const p of await ChargingSession.find({ status: 'planned', source: 'plan', dispatchedAt: null }).lean()) expect(p.mode).toBe('smart');
    await ChargingSession.updateOne({ _id: urgent._id }, { $set: { status: 'cancelled' } });
  }, 30_000);
});

const OPS_TICK_MS = 5000;
const POLICY = { targetPct: 100, preferSolar: true, maxBays: 8, maxKw: 59.2 };
const nextSlot = (code: string) =>
  ChargingSession.findOne({ vanId: code, status: 'planned', source: 'plan', dispatchedAt: null }).sort({ plannedStart: 1 }).lean();

describe('Charging policy (EXT-SET-09)', () => {
  it('validates, saves, audits, sets the charge target and re-plans', async () => {
    const g = await request(app).get('/api/charging-policy').set('Cookie', D()).expect(200);
    expect(g.body).toEqual({ targetPct: 100, preferSolar: true, maxBays: 8, maxKw: 59.2 });
    const tooMany = await request(app).put('/api/charging-policy').set('Cookie', D()).send({ ...g.body, maxBays: 8, maxKw: 3 }).expect(400);
    expect(tooMany.body.error.code).toBe('VALIDATION');
    const v0 = rt.charging.current!.version;
    const p = { targetPct: 90, preferSolar: true, maxBays: 4, maxKw: 29.6 };
    const r = await request(app).put('/api/charging-policy').set('Cookie', D()).send(p).expect(200);
    expect(r.body).toEqual(p);
    expect((await Org.findById(world.orgId).lean())!.chargingPolicy).toMatchObject(p);
    expect(rt.ops.chargeTargetPct).toBe(90);
    expect(rt.charging.current!.version).toBeGreaterThan(v0);
    const a = (await Audit.findOne({ action: 'org.charging_policy' }).sort({ at: -1 }).lean())!;
    expect(a).toMatchObject({ before: { targetPct: 100 }, after: p });
    // The new plan respects the limits: in every quarter hour where it plans a session, ≤ 29.6 kW at the depot.
    const r2 = rt.charging.current!.smart;
    for (let i = 0; i < r2.depotKw.length; i++) {
      const planned = r2.sessions.some((x) => x.start < r2.bounds[i + 1]! && x.end > r2.bounds[i]!);
      if (planned) expect(r2.depotKw[i]).toBeLessThanOrEqual(29.6 + 1e-6);
    }
    for (const x of r2.sessions) expect(x.toPct).toBeLessThanOrEqual(90 + 1e-6);
    await request(app).put('/api/charging-policy').set('Cookie', D()).send({ targetPct: 100, preferSolar: true, maxBays: 8, maxKw: 59.2 }).expect(200);
  });
});

describe('bays and hubs (EXT-CHS-01, EXT-CHS-05)', () => {
  it('shows the 8 bays with live progress, the counts and the tariff text', async () => {
    const r = await request(app).get('/api/charging/bays').set('Cookie', D()).expect(200);
    expect(r.body.bays).toHaveLength(8);
    expect(r.body.tariffText).toBe('demo tariff ₹7.70/kWh');
    const sum = Object.values(r.body.counts as Record<string, number>).reduce((a, n) => a + n, 0);
    expect(sum).toBe(8);
    const db = await Bay.find().sort({ n: 1 }).lean();
    expect(r.body.bays.map((b: { state: string }) => b.state)).toEqual(db.map((b) => b.state));
    const charging = r.body.bays.filter((b: { state: string }) => b.state === 'charging');
    expect(charging.length).toBeGreaterThan(0);
    for (const b of charging) {
      expect(b.vanCode).toMatch(/^EV-\d\d$/);
      expect(b.soc).toBeLessThanOrEqual(b.toPct);
      expect(b.minutes).toBeGreaterThanOrEqual(0);
    }
  });

  it('a fault takes a bay out as "connector error"; reserved bays show the van and its arrival', async () => {
    const ev03 = (await Van.findOne({ code: 'EV-03' }).lean())!;
    const free = (await Bay.findOne({ state: 'free' }).sort({ n: -1 }).lean())!;
    await Bay.updateOne({ _id: free._id }, { $set: { state: 'reserved', vanId: ev03._id } });
    const r = await request(app).get('/api/charging/bays').set('Cookie', D()).expect(200);
    const tile = r.body.bays.find((b: { n: number }) => b.n === free.n);
    expect(tile).toMatchObject({ state: 'reserved', vanCode: 'EV-03' });
    expect(typeof tile.soc).toBe('number');
    expect(r.body.counts.reserved).toBeGreaterThanOrEqual(1);
    await Bay.updateOne({ _id: free._id }, { $set: { state: 'free', vanId: null } });
  });

  it('lists the real hubs with the estimated queue, nearest first, assumptions flagged', async () => {
    expect(await until(() => rt.chargerStatus.hubIds().length === 2, 15_000)).toBe(true);
    const r = await request(app).get('/api/charging/hubs').set('Cookie', D()).expect(200);
    // The test hubs are OSM records, so the caption and each hub name OSM and its licence.
    expect(r.body).toMatchObject({ source: 'OpenStreetMap', sourceText: 'from OpenStreetMap · queue is estimated', queueEstimated: true });
    // Charger assumptions on the Charging screen: the caption and each hub's tooltip.
    expect(r.body.assumptionsText).toBe('7.4 kW and 1 connector assumed where OpenStreetMap gives none');
    for (const h of r.body.hubs) expect(h).toMatchObject({ source: 'osm', sourceName: 'OpenStreetMap', licence: 'ODbL', sourceUrl: expect.stringMatching(/^https:\/\/www\.openstreetmap\.org\/node\/90[01]$/) });
    expect(r.body.hubs).toHaveLength(2);
    const [a, b] = r.body.hubs;
    expect(a.distanceKm).toBeLessThanOrEqual(b.distanceKm);
    const one = r.body.hubs.find((h: { name: string }) => h.name === 'Test Hub 1 · Test Nagar');
    expect(one).toMatchObject({ connectors: 2, connectorsAssumed: false, powerKw: 7.4, powerAssumed: true, location: 'Row 6' });
    const two = r.body.hubs.find((h: { name: string }) => h.name === 'Test Hub 2 · Test Nagar');
    expect(two).toMatchObject({ connectors: 1, connectorsAssumed: true, location: 'Test Nagar' });
    expect(one.assumptionTitle).toBe('Assumption: OpenStreetMap gives no power; 7.4 kW is used.');
    expect(two.assumptionTitle).toBe('Assumption: OpenStreetMap gives no connector count; 1 connector is used. Assumption: OpenStreetMap gives no power; 7.4 kW is used.');
    for (const h of r.body.hubs) {
      expect(typeof h.free).toBe('number');
      expect(typeof h.queue).toBe('number');
      expect(Array.isArray(h.arriving)).toBe(true);
      expect(h.context, 'the hub card says who arrives, who charges, or the wait').toBe(hubContext(h));
    }
  }, 30_000);

  it('pushes bays:update when a van plugs in or unplugs', async () => {
    expect(seen.some((x) => x.event === 'bays:update')).toBe(true);
  });
});

describe('a charging stop after the next drop (EXT-CMD-09)', () => {
  it('Approve plan on a low-charge incident for a van on a delivery trip: the depot bay is held at once, the stop comes after its next drop', async () => {
    // EV-03 starts at 58 % on the road, on a delivery trip. The low-charge detection is the one module ③
    // emits (the real one needs a van below 15 % with drops left, which EV-03 is not); the rest is the real
    // pipeline: the incident, its options, Approve plan, the push, the charging plan and the van.
    expect(await until(async () => {
      const r = await Route.findOne({ v: 'EV-03', active: true, purpose: 'drops' }).lean();
      return !!r && r.drops.length >= 2;
    }, 20_000)).toBe(true);
    const route = (await Route.findOne({ v: 'EV-03', active: true, purpose: 'drops' }).lean())!;
    const plan = (await DayPlan.findById(route.planId).lean())!;
    const next = plan.drops.filter((d) => d.status === 'pending' && route.drops.includes(d.n)).sort((a, b) => a.n - b.n)[0]!;
    const live = rt.ingest.vans.get('EV-03')!;
    rt.bus.emit('detection', {
      kind: 'low_charge', v: 'EV-03', at: nowMs(),
      facts: { soc: live.last.soc, pct: 15, dropsLeft: plan.drops.filter((d) => d.status === 'pending').length, rangeKm: Math.round(rt.ingest.rangeKm(live)) },
    });
    expect(await until(async () => ((await Incident.findOne({ vanId: 'EV-03', type: 'low_charge', state: 'open' }).lean())?.candidates.length ?? 0) > 0, 10_000)).toBe(true);
    const inc = (await Incident.findOne({ vanId: 'EV-03', type: 'low_charge', state: 'open' }).lean())!;
    expect(inc.managedBy).toBe('approval');
    const opts = await request(app).get(`/api/incidents/${inc.code}/options`).set('Cookie', D()).expect(200);
    expect(opts.body.depot).toMatchObject({ optionId: 'depot', kind: 'depot' });

    const r = await request(app).post(`/api/incidents/${inc.code}/approve`).set('Cookie', D()).send({ optionId: 'depot' }).expect(200);
    const routeId = r.body.incident.reroute.routeId as string;
    const afterDrop = r.body.incident.reroute.afterDrop as number;
    expect(afterDrop).toBe(next.n);
    const chosen = r.body.incident.candidates.find((c: { chosen: boolean }) => c.chosen);
    expect(chosen).toMatchObject({ optionId: 'depot', afterDrop: next.n });
    expect(typeof chosen.addsMin).toBe('number');
    expect(rt.ops.pendingStop('EV-03')).toEqual({ afterDrop: next.n, routeId });
    const push = (await Push.findOne({ pushId: r.body.incident.reroute.pushId }).lean())!;
    expect((push.payload as { route: { afterDrop: number } }).route.afterDrop).toBe(next.n);
    expect((push.payload as { alert: { body: string } }).alert.body).toBe(`Charge is low. Top up at the charger after drop ${next.n}.`);
    // Not sent yet: the van first delivers that drop. The depot bay is held now, with an urgent session that never moves.
    expect(await Route.findOne({ routeId }).lean()).toBeNull();
    const ev03 = (await Van.findOne({ code: 'EV-03' }).lean())!;
    const bay = (await Bay.findOne({ vanId: ev03._id }).lean())!;
    expect(bay.state).toBe('reserved');
    expect(r.body.incident.reroute.bayN).toBe(bay.n);
    const urgent = (await ChargingSession.findOne({ vanId: 'EV-03', urgent: true, status: 'planned' }).lean())!;
    expect(urgent).toMatchObject({ reason: 'low', incidentCode: inc.code, movable: false, source: 'urgent', label: `Bay ${bay.n} · low` });
    // A top-up, not a charge to the policy target: what the drops left and the way
    // back need, plus the reserve; the session and the incident agree (the rule itself: detour.test.ts).
    const toPct = (await Incident.findById(inc._id).lean())!.facts.toPct as number;
    expect(toPct).toBeGreaterThanOrEqual(15 + 5);
    expect(toPct).toBeLessThan(rt.ops.chargeTargetPct);
    expect(urgent.toPct).toBe(toPct);
    // The bay tile shows the van on its way.
    const tiles = await request(app).get('/api/charging/bays').set('Cookie', D()).expect(200);
    expect(tiles.body.bays.find((b: { n: number }) => b.n === bay.n)).toMatchObject({ state: 'reserved', vanCode: 'EV-03' });

    await rt.broker.publishCmd('EV-03', { v: 1, cmdId: 'ts-ev03-30', type: 'time_scale', data: { scale: 30 } });
    try {
      expect(await until(async () => !!(await Route.findOne({ routeId }).lean()), 90_000, 500)).toBe(true);
    } finally {
      await rt.broker.publishCmd('EV-03', { v: 1, cmdId: 'ts-ev03-1', type: 'time_scale', data: { scale: 1 } });
    }
    const sent = (await Route.findOne({ routeId }).lean())!;
    expect(sent).toMatchObject({ v: 'EV-03', purpose: 'reroute', targetId: 'depot', createdBy: dispatcherId });
    const drop = (await DayPlan.findById(route.planId).lean())!.drops.find((d) => d.n === next.n)!;
    expect(drop.status).toBe('delivered');
    expect(drop.deliveredAt!.getTime()).toBeLessThanOrEqual(sent.startedAt.getTime());
    // The bay stays held for it while it drives in.
    expect((await Bay.findOne({ n: bay.n }).lean())).toMatchObject({ state: 'reserved', vanId: ev03._id });
    expect(rt.ops.pendingStop('EV-03')).toBeNull();
  }, 120_000);
});

describe('cover van (EXT-VEH-09)', () => {
  it('EV-09 (ready at the depot) covers EV-07’s usual morning drops; none when no van qualifies', async () => {
    // EV-07's delivered drops yesterday 08:00–10:00 (its usual morning) and their route km.
    const y = localDay(new Date(nowMs() - 86_400_000));
    const at = (h: number, m: number) => new Date(localMidnight(y).getTime() + (h * 60 + m) * 60_000);
    const drops = [0, 20, 40, 60, 80].map((m, i) => ({
      n: i + 1, nodeId: gid(2, i), x: 0, y: 0, parcels: 1, due: at(8, 10 + m), trip: 1, status: 'delivered', deliveredAt: at(8, 5 + m),
    }));
    const plan = await DayPlan.create({ v: 'EV-07', d: y, seq: 1, shift: { start: at(8, 0), end: at(10, 0) }, drops, state: 'done' });
    await Route.create({
      v: 'EV-07', routeId: 'R-test-cover', purpose: 'drops', planId: plan._id, trip: 1, from: 'Depot', to: 'Test Nagar', drops: [1, 2, 3, 4, 5],
      lengthM: 9000, startedAt: at(8, 0), etaAt: at(9, 50), endedAt: at(9, 55), createdBy: 'operations', active: false,
    });
    const draft = await request(app).get('/api/vans/EV-07/work-orders/draft?slot=tomorrow_0800').set('Cookie', D()).expect(200);
    expect(draft.body.slotId).toBe('tomorrow_0800');
    expect(draft.body.cover).toMatchObject({ vanCode: 'EV-09', offRoadH: 2 });
    expect(draft.body.cover.drops).toBeGreaterThanOrEqual(1);

    // When no van at the depot has the range for those drops (1.2 × their route km), there is no line.
    await Route.create({
      v: 'EV-07', routeId: 'R-test-long', purpose: 'drops', planId: plan._id, trip: 2, from: 'Depot', to: 'Far', drops: [6],
      lengthM: 5_000_000, startedAt: at(9, 0), etaAt: at(9, 30), endedAt: at(9, 40), createdBy: 'operations', active: false,
    });
    try {
      const none = await request(app).get('/api/vans/EV-07/work-orders/draft?slot=tomorrow_0800').set('Cookie', D()).expect(200);
      expect(none.body.cover).toBeNull();
    } finally {
      await Route.deleteOne({ routeId: 'R-test-long' });
    }
    // A van with no drops in the slot needs no cover.
    expect(await rt.charging.cover('EV-09', nowMs() + 3 * 86_400_000)).toBeNull();
  });
});

describe('peak figures: both modes over the same window, smart never above unmanaged', () => {
  it('late in the evening the note compares both modes from midnight to the next 08:00, and smart is not above unmanaged', async () => {
    const evening = localMidnight(localDay(clock.now())).getTime() + 21.5 * 3_600_000;
    clock.jumpTo(Math.max(evening, nowMs()));
    await rt.charging.replan('test evening');
    const r = await request(app).get('/api/charging/plan').set('Cookie', D()).expect(200);
    expect(r.body.smart).toBe(true);
    const st = r.body.stats;
    const plans = (rt.charging as unknown as { state: { smart: SchedResult; unmanaged: SchedResult } }).state;
    // The plan horizon (the next 08:00) is past midnight, and the compared peaks cover all of it: each
    // mode's is at least its own plan's peak (before the fix the comparison stopped at midnight).
    const eod = localMidnight(localDay(new Date(r.body.now))).getTime() + 86_400_000;
    expect(Date.parse(st.peakCompare.until)).toBe(plans.smart.bounds.at(-1)!);
    expect(Date.parse(st.peakCompare.until)).toBeGreaterThan(eod);
    expect(st.peakCompare.unmanagedKw).toBeGreaterThanOrEqual(Math.round(peakOf(plans.unmanaged)));
    expect(st.peakCompare.smartKw).toBeGreaterThanOrEqual(Math.round(peakOf(plans.smart)));
    expect(peakOf(plans.smart)).toBeLessThanOrEqual(peakOf(plans.unmanaged) + 1e-6);
    expect(st.peakCompare.smartKw).toBeLessThanOrEqual(st.peakCompare.unmanagedKw);
    // The figure on the tile stays today's: never above the compared window's peak.
    expect(st.peakKw).toBeLessThanOrEqual(st.peakCompare.smartKw);
    expect(st.peakNote).toBe(peakNoteFor(true, st.peakCompare.smartKw, st.peakCompare.unmanagedKw, noteAt(st.peakAt)));
  });
});
