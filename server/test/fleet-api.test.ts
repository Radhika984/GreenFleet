import { createServer, type Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AREA, AREA_SIZE_M, localDay, localMidnight, project, unproject } from '@greenfleet/shared';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/core/auth.js';
import { runningClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Audit } from '../src/models/audit.js';
import { Org } from '../src/models/org.js';
import { User } from '../src/models/user.js';
import { Charger } from '../src/modules/chargers/model.js';
import { dueLabel, isTimeZone, median } from '../src/modules/fleet/service.js';
import { Incident, Push } from '../src/modules/incidents/model.js';
import { MapLayer } from '../src/modules/map/model.js';
import { MapService } from '../src/modules/map/service.js';
import { pathData, simplifyLine, type Pt } from '../src/seed/geometry.js';
import { tolerance } from '../src/seed/layers.js';
import { DayPlan, Route } from '../src/modules/ops/model.js';
import { AlertRule, DEFAULT_RULES } from '../src/modules/rules/model.js';
import { HealthMonthly, TelemetryMin, VanEvent } from '../src/modules/telemetry/model.js';
import { Van } from '../src/modules/vans/model.js';
import { DEMO_MAX_VANS } from '../src/modules/vans/service.js';
import { startRuntime, type Runtime } from '../src/runtime.js';
import { gid, seedWorld, type World } from './fixtures/world.js';
import { startTestDb } from './mongo.js';

/**
 * Phase 7: the organization, fleet, vans, map, chargers and Driver app endpoints
 * (docs/data-api.md §6.2, §6.3, §6.7) end to end on the real runtime and simulator: success,
 * validation, authorisation (dispatcher / driver / own van / read-only), persistence, audits and
 * the values computed from live telemetry and stored history.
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
let driver12Id: string;
const log = createMemoryLogger();
const clock = runningClock('2030-03-13T10:00:00+05:30');
const nowMs = () => clock.now().getTime();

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
const DR = () => cookie(driverId, 'driver', 'EV-07');

const MONTHS = ['2029-12', '2030-01', '2030-02', '2030-03'];
const SOH: Record<string, number[]> = { 'EV-07': [96, 95.5, 95, 94], 'EV-12': [98, 97.8, 97.5, 97], 'EV-03': [92, 91, 90, 89], 'EV-16': [97, 97, 96.5, 96], 'EV-09': [99, 99, 98.8, 98.5] };

beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
  world = await seedWorld();
  // Idle and telemetry-delay incidents are tested elsewhere; here they would only add noise.
  await AlertRule.insertMany(
    DEFAULT_RULES.filter((r) => r.key === 'idle' || r.key === 'telemetry_delay').map((r) => ({ ...r, orgId: world.orgId, enabled: false })),
  );
  const node = gid(6, 6);
  const r = Math.floor((node - 500_000) / 100);
  const c = (node - 500_000) % 100;
  await Charger.create({
    orgId: world.orgId, source: 'osm', sourceId: 'node/901', name: 'Test Hub 1', displayName: 'Test Hub 1 · Test Nagar',
    ...unproject(2000 + c * 120, 1500 + r * 120), x: 2000 + c * 120, y: 1500 + r * 120, nodeId: node, snapM: 0, connectors: 2, powerKw: null,
    placeLabel: 'Test Nagar', roadName: 'Row 6', licence: 'ODbL', seededAt: clock.now(),
  });
  // Map layers: two chunks of one layer, and a second zoom.
  await MapLayer.create({ zoom: 0, layer: 'major', chunk: 0, paths: ['M0 0L10 10'] });
  await MapLayer.create({ zoom: 0, layer: 'major', chunk: 1, paths: ['M10 10L20 20'] });
  await MapLayer.create({ zoom: 0, layer: 'parks', chunk: 0, paths: ['M1 1L2 2Z'] });
  await MapLayer.create({ zoom: 1, layer: 'minor', chunk: 0, paths: ['M5 5L6 6'] });
  // 4 months of battery health per van (the 13-month seed in production).
  await HealthMonthly.insertMany(
    Object.entries(SOH).flatMap(([v, s]) => MONTHS.map((m, i) => ({ v, m, soh: s[i]!, cycles: 100 + i * 20, seeded: i < 3 }))),
  );
  const disp = await User.create({ orgId: world.orgId, email: 'dispatch@test.local', name: 'Priya Nair', role: 'dispatcher' });
  dispatcherId = String(disp._id);
  const ev07 = (await Van.findOne({ code: 'EV-07' }).lean())!;
  const drv = await User.create({ _id: ev07.driverId!, orgId: world.orgId, email: 'arjun@test.local', name: 'Arjun Verma', role: 'driver', vanId: ev07._id });
  driverId = String(drv._id);
  const ev12 = (await Van.findOne({ code: 'EV-12' }).lean())!;
  const d12 = await User.create({ _id: ev12.driverId!, orgId: world.orgId, email: 'pooja@test.local', name: 'Pooja Nair', role: 'driver', vanId: ev12._id });
  driver12Id = String(d12._id);
  await Org.updateOne({ _id: world.orgId }, { $set: { dispatchPhone: '+911200000000' } });

  app = createApp({
    env: { NODE_ENV: 'test', CLIENT_ORIGIN: 'http://localhost:5173', STORAGE_LIMIT_MB: 512 } as never,
    log, version: 'test', auth: { jwtSecret: SECRET }, apiLimitPerMin: 10_000,
    incidents: () => rt?.incidents ?? null, work: () => rt ?? null, charging: () => rt?.charging ?? null,
    fleet: () => (rt ? { fleet: rt.fleet, map: rt.map, driver: rt.driver, charging: rt.charging } : null),
  });
  http = createServer();
  await new Promise<void>((res) => http.listen(0, '127.0.0.1', () => res()));
  port = (http.address() as { port: number }).port;
  rt = await startRuntime({
    http, log, clock,
    mqtt: { bind: '127.0.0.1', port: 0, user: 'simulator', pass: PASS },
    jwtSecret: SECRET, deviceToken: DEVICE, clientOrigin: 'http://localhost:5173', aroundTheClock: true, seed: 'fleet-api',
    simulator: { mongoUri: db.uri, serverUrl: `http://127.0.0.1:${port}`, seed: 'fleet-api-sim', phoneDelayMs: () => 60_000 },
  });
  await until(() => rt.ingest.vans.size === world.vans.length, 20_000);
}, 300_000);

afterAll(async () => {
  await rt?.stop();
  await db?.stop();
}, 60_000);

describe('helpers', () => {
  it('median, due labels and time zones', () => {
    expect(median([])).toBe(null);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(dueLabel(null)).toBe('—');
    expect(dueLabel(0)).toBe('Now');
    expect(dueLabel(1)).toBe('in 1 day');
    expect(dueLabel(12)).toBe('in 12 days');
    expect(isTimeZone('Asia/Kolkata')).toBe(true);
    expect(isTimeZone('Mars/Olympus')).toBe(false);
  });
});

describe('authentication and roles', () => {
  const dOnly = [
    ['get', '/api/org'], ['patch', '/api/org'], ['get', '/api/fleet/summary'], ['get', '/api/vans'], ['get', '/api/vans/EV-07/health'],
    ['get', '/api/vans/EV-07/temperature-today'], ['get', '/api/vans/EV-07/trips'], ['get', '/api/vans/EV-07/maintenance'], ['get', '/api/chargers'],
  ] as const;
  const anyRole = [['get', '/api/vans/EV-07'], ['get', '/api/map/meta'], ['get', '/api/map/layers'], ['get', '/api/driver/state'], ['get', '/api/driver/today']] as const;

  it('every endpoint needs a session (401)', async () => {
    for (const [m, p] of [...dOnly, ...anyRole]) await request(app)[m](p).expect(401);
  });

  it('dispatcher-only endpoints refuse a driver (403)', async () => {
    for (const [m, p] of dOnly) {
      const res = await request(app)[m](p).set('Cookie', DR()).send(m === 'patch' ? { name: 'x' } : undefined);
      expect(res.status, `${m} ${p}`).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('a driver reads their own van and its Driver app, never another van', async () => {
    await request(app).get('/api/vans/EV-07').set('Cookie', DR()).expect(200);
    const other = await request(app).get('/api/vans/EV-12').set('Cookie', DR()).expect(403);
    expect(other.body.error.code).toBe('FORBIDDEN');
    await request(app).get('/api/vans/EV-99').set('Cookie', DR()).expect(404);
    await request(app).get('/api/driver/state').set('Cookie', DR()).expect(200);
    await request(app).get('/api/driver/state?van=EV-12').set('Cookie', DR()).expect(403);
    await request(app).get('/api/driver/today?van=EV-12').set('Cookie', DR()).expect(403);
  });

  it('a driver session without a van gets 403 on the Driver app', async () => {
    const res = await request(app).get('/api/driver/state').set('Cookie', cookie(driver12Id, 'driver')).expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('a dispatcher opens any van read-only, must name it, and gets 404 for an unknown van', async () => {
    const s = await request(app).get('/api/driver/state?van=EV-12').set('Cookie', D()).expect(200);
    expect(s.body.readOnly).toBe(true);
    expect(s.body.van.code).toBe('EV-12');
    expect(s.body.timeScale, 'real time outside a demo incident').toBe(1);
    if (s.body.position) expect(s.body.position).toMatchObject({ x: expect.any(Number), y: expect.any(Number), hdg: expect.any(Number), status: expect.any(String) });
    const missing = await request(app).get('/api/driver/state').set('Cookie', D()).expect(400);
    expect(missing.body.error.code).toBe('VALIDATION');
    await request(app).get('/api/driver/state?van=EV-99').set('Cookie', D()).expect(404);
    await request(app).get('/api/driver/today?van=EV-99').set('Cookie', D()).expect(404);
  });
});

describe('validation', () => {
  it('rejects malformed codes, unknown query fields and out-of-range values (400)', async () => {
    for (const p of [
      '/api/vans/ev-7', '/api/vans/EV-07/health?months=0', '/api/vans/EV-07/health?months=25', '/api/vans/EV-07/health?months=abc',
      '/api/vans/EV-07/trips?date=2030-02-30', '/api/vans/EV-07/trips?date=13-03-2030', '/api/vans/EV-07/trips?extra=1',
      '/api/map/layers?zoom=4', '/api/org?x=1', '/api/fleet/summary?x=1', '/api/vans?x=1', '/api/chargers?x=1', '/api/map/meta?x=1', '/api/vans/EV-07?x=1', '/api/map/layers?zoom=-1', '/api/driver/state?van=EV7', '/api/vans/EV-07/maintenance?x=1',
    ]) {
      const res = await request(app).get(p).set('Cookie', D());
      expect(res.status, p).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION');
    }
  });

  it('unknown vans are 404 on every van endpoint', async () => {
    for (const p of ['/api/vans/EV-99', '/api/vans/EV-99/health', '/api/vans/EV-99/temperature-today', '/api/vans/EV-99/trips', '/api/vans/EV-99/maintenance']) {
      const res = await request(app).get(p).set('Cookie', D());
      expect(res.status, p).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
  });
});

describe('GET /org and PATCH /org (EXT-SET-04)', () => {
  it('returns the name, the depot with its road snap and the time zone', async () => {
    const r = await request(app).get('/api/org').set('Cookie', D()).expect(200);
    expect(r.body).toMatchObject({ name: 'Test fleet', timeZone: 'Asia/Kolkata', depot: { name: 'Test depot' } });
    expect(r.body.depot.snappedTo).toMatchObject({ nodeId: world.depotNodeId, distM: 0 });
  });

  it('renames and changes the time zone, persisted and audited; a no-op writes nothing', async () => {
    const r = await request(app).patch('/api/org').set('Cookie', D()).send({ name: 'GreenFleet Test', timeZone: 'Asia/Calcutta' }).expect(200);
    expect(r.body).toMatchObject({ name: 'GreenFleet Test', timeZone: 'Asia/Calcutta' });
    const org = (await Org.findById(world.orgId).lean())!;
    expect(org.name).toBe('GreenFleet Test');
    const audit = (await Audit.findOne({ action: 'org.update' }).sort({ at: -1 }).lean())!;
    expect(audit.actor).toMatchObject({ type: 'user' });
    expect(String(audit.actor!.id)).toBe(dispatcherId);
    expect(audit.before).toMatchObject({ name: 'Test fleet', timeZone: 'Asia/Kolkata' });
    expect(audit.after).toMatchObject({ name: 'GreenFleet Test', timeZone: 'Asia/Calcutta' });
    const n = await Audit.countDocuments({ action: 'org.update' });
    await request(app).patch('/api/org').set('Cookie', D()).send({ name: 'GreenFleet Test' }).expect(200);
    expect(await Audit.countDocuments({ action: 'org.update' })).toBe(n);
    await request(app).patch('/api/org').set('Cookie', D()).send({ timeZone: 'Asia/Kolkata' }).expect(200);
  });

  it('sets and clears the dispatch number (Call dispatch, EXT-DRV-05)', async () => {
    const r = await request(app).patch('/api/org').set('Cookie', D()).send({ dispatchPhone: '+91 120 400 0000' }).expect(200);
    expect(r.body.dispatchPhone).toBe('+91 120 400 0000');
    expect((await Org.findById(world.orgId).lean())!.dispatchPhone).toBe('+91 120 400 0000');
    for (const bad of ['call me', '12', '+91 120 400 0000 0000 00']) {
      const res = await request(app).patch('/api/org').set('Cookie', D()).send({ dispatchPhone: bad });
      expect(res.status, bad).toBe(400);
    }
    const cleared = await request(app).patch('/api/org').set('Cookie', D()).send({ dispatchPhone: '' }).expect(200);
    expect(cleared.body.dispatchPhone).toBe(null);
    const s = await request(app).get('/api/driver/state').set('Cookie', DR()).expect(200);
    expect(s.body.dispatchPhone).toBe(null);
    await request(app).patch('/api/org').set('Cookie', D()).send({ dispatchPhone: '+911200000000' }).expect(200);
  });

  it('rejects an empty body, unknown fields, blank names, bad zones and a depot outside the area', async () => {
    for (const body of [{}, { colour: 'red' }, { name: '' }, { name: 'x'.repeat(81) }, { depot: { lat: 28.6 } }, { depot: { lat: '28.6', lon: 77.3 } }, { timeZone: 5 }]) {
      const res = await request(app).patch('/api/org').set('Cookie', D()).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const tz = await request(app).patch('/api/org').set('Cookie', D()).send({ timeZone: 'Mars/Olympus' }).expect(400);
    expect(tz.body.error.fields).toHaveProperty('timeZone');
    const out = await request(app).patch('/api/org').set('Cookie', D()).send({ depot: { lat: AREA.n + 0.05, lon: AREA.e } }).expect(422);
    expect(out.body.error.code).toBe('OUT_OF_AREA');
    expect((await Org.findById(world.orgId).lean())!.depot?.nodeId).toBe(world.depotNodeId);
  });
});

describe('GET /fleet/summary (EXT-CMD-14) and GET /vans (EXT-FLT-01…06)', () => {
  it('summarises the live fleet: counts, KPIs, health median and vans due for service', async () => {
    const r = await request(app).get('/api/fleet/summary').set('Cookie', D()).expect(200);
    const b = r.body;
    expect(b.counts.all).toBe(5);
    const lg = b.legend;
    expect(lg.moving + lg.charging + lg.watch + lg.critical + lg.depot).toBe(5);
    expect(b.kpis.onRoad).toBe(lg.moving + lg.watch + lg.critical);
    expect(b.kpis.charging).toBe(lg.charging);
    expect(b.kpis.atDepot).toBe(lg.depot);
    const lives = [...rt.ingest.vans.values()];
    const meanSoc = lives.reduce((a, l) => a + l.last.soc, 0) / lives.length;
    expect(Math.abs(b.kpis.fleetSocPct - meanSoc)).toBeLessThanOrEqual(1.5); // telemetry moves between the two reads
    expect(b.kpis.rangeKm).toBeGreaterThan(0);
    expect(b.kpis.drops.total).toBeGreaterThanOrEqual(b.kpis.drops.done);
    expect(typeof b.kpis.co2TodayKg).toBe('number');
    expect(Math.abs(b.kpis.co2TodayKg - rt.carbon.today().netKg)).toBeLessThanOrEqual(1);
    // Latest SoH per van 94, 97, 89, 96, 98.5 → median 96.
    expect(b.healthMedian).toBe(96);
    expect(Number.isInteger(b.dueForService)).toBe(true);
  });

  it('lists every van with live values, its driver and next service', async () => {
    const r = await request(app).get('/api/vans').set('Cookie', D()).expect(200);
    expect(r.body.map((v: { code: string }) => v.code)).toEqual(['EV-03', 'EV-07', 'EV-09', 'EV-12', 'EV-16']);
    const ev07 = r.body.find((v: { code: string }) => v.code === 'EV-07');
    expect(ev07).toMatchObject({ id: 'EV-07', plate: 'UP16 T 1000', driver: 'Arjun Verma', sohPct: 94 });
    expect(ev07.socPct).toBeGreaterThan(0);
    expect(ev07.rangeKm).toBeGreaterThan(0);
    expect(typeof ev07.packC).toBe('number');
    expect(ev07.nextService.label).toMatch(/^(Now|in \d+ days?)$/);
    expect(typeof ev07.now).toBe('string');
    expect(ev07.stale).toBe(false);
    const ev09 = r.body.find((v: { code: string }) => v.code === 'EV-09');
    expect(ev09.driver).toBe(null);
    for (const v of r.body) expect(['moving', 'charging', 'depot', 'watch', 'critical']).toContain(v.status);
  });

  it('a van that stops reporting says for how long, in the table and on its page (design-lock §5.9)', async () => {
    const live = rt.ingest.vans.get('EV-03')!;
    const before = live.recvAt;
    const get = async () => ({
      row: (await request(app).get('/api/vans').set('Cookie', D()).expect(200)).body.find((v: { code: string }) => v.code === 'EV-03'),
      page: (await request(app).get('/api/vans/EV-03').set('Cookie', D()).expect(200)).body,
    });
    for (const v of Object.values(await get())) expect(v).toMatchObject({ stale: false, staleMin: null });
    try {
      live.recvAt = clock.now().getTime() - 7.5 * 60_000;
      for (const v of Object.values(await get())) expect(v).toMatchObject({ stale: true, staleMin: 7 });
    } finally {
      live.recvAt = before;
    }
  });

  it('a van with an open incident shows it as its status text', async () => {
    const inc = await Incident.create({
      orgId: world.orgId, code: 'INC-9001', vanId: 'EV-16', type: 'low_charge', severity: 'warning', state: 'open', managedBy: 'alert',
      ruleKey: 'low_charge', openedAt: clock.now(), detectedAt: clock.now(), facts: {}, events: [],
    });
    const r = await request(app).get('/api/vans').set('Cookie', D()).expect(200);
    expect(r.body.find((v: { code: string }) => v.code === 'EV-16').statusText).toBe('Low charge');
    await Incident.deleteOne({ _id: inc._id });
  });
});

describe('GET /vans/:code and its tabs (EXT-VEH-01…07)', () => {
  it('returns the header, live stats, 12 modules with the hottest, and the odometer', async () => {
    const r = await request(app).get('/api/vans/EV-07').set('Cookie', D()).expect(200);
    const v = r.body;
    expect(v).toMatchObject({ code: 'EV-07', plate: 'UP16 T 1000', model: 'Tata Ace EV', capacityKwh: 21.3, driver: { name: 'Arjun Verma' } });
    expect(v.modules).toHaveLength(12);
    const max = Math.max(...v.modules);
    expect(v.hottest.c).toBe(max);
    expect(v.modules[v.hottest.module - 1]).toBe(max);
    expect(v.hottest.blink).toBe(max >= 43);
    expect(v.odo).toBeGreaterThanOrEqual(10_000);
    expect(v.kmToday).toBeGreaterThanOrEqual(0);
    expect(v.sohPct).toBe(94);
    expect(v.inServiceSince).toBe('2025-03-01T00:00:00.000Z');
    expect(typeof v.statusText).toBe('string');
    if (v.band) expect(v.band.hi).toBeGreaterThan(v.band.lo);
  });

  it('health: the van against the fleet median each month, oldest first, limited by ?months', async () => {
    const r = await request(app).get('/api/vans/EV-03/health').set('Cookie', D()).expect(200);
    expect(r.body.months.map((m: { month: string }) => m.month)).toEqual(MONTHS);
    expect(r.body.months[3]).toMatchObject({ sohPct: 89, fleetMedianPct: 96, seeded: false });
    expect(r.body.months[0]).toMatchObject({ sohPct: 92, fleetMedianPct: 97, seeded: true });
    expect(r.body.cycles).toBe(160);
    const two = await request(app).get('/api/vans/EV-03/health?months=2').set('Cookie', D()).expect(200);
    expect(two.body.months.map((m: { month: string }) => m.month)).toEqual(['2030-02', '2030-03']);
  });

  it('temperature today: per-minute pack °C since local midnight from the stored minutes', async () => {
    const midnight = localMidnight(localDay(clock.now()));
    const h = new Date(midnight.getTime() + 3 * 3_600_000); // 03:00 IST is a whole UTC half-hour, so the bucket starts 30 min before
    const hour = new Date(Math.floor(h.getTime() / 3_600_000) * 3_600_000);
    const t = Array.from({ length: 60 }, (_, i) => (i < 30 ? null : 300 + i));
    await TelemetryMin.create({ v: 'EV-12', h: hour, n: 30, slim: { t, kw: t.map(() => 0), sag: t.map(() => null) } as never, expireAt: new Date(nowMs() + 86_400_000) });
    // Yesterday's minute is not today's.
    await TelemetryMin.create({ v: 'EV-12', h: new Date(midnight.getTime() - 7_200_000), n: 1, slim: { t: [350], kw: [0], sag: [null] } as never, expireAt: new Date(nowMs() + 86_400_000) });
    const r = await request(app).get('/api/vans/EV-12/temperature-today').set('Cookie', D()).expect(200);
    const pts = r.body.points as [number, number][];
    const mine = pts.filter(([at]) => at >= hour.getTime() && at < hour.getTime() + 3_600_000);
    expect(mine).toHaveLength(30);
    expect(mine[0]).toEqual([hour.getTime() + 30 * 60_000, 33]);
    for (const [at] of pts) expect(at).toBeGreaterThanOrEqual(midnight.getTime());
    for (let i = 1; i < pts.length; i++) expect(pts[i]![0]).toBeGreaterThan(pts[i - 1]![0]);
    expect(r.body.incidentCode).toBe(null);
  });

  it('trips: a trip cut short counts only the drops it delivered', async () => {
    const day = '2030-03-10';
    const start = localMidnight(day).getTime() + 9 * 3_600_000;
    const drop = (n: number, atMin: number | null) => ({
      n, nodeId: 1, x: 0, y: 0, parcels: 1, due: new Date(start), trip: 1, status: atMin === null ? 'pending' : 'delivered', deliveredAt: atMin === null ? null : new Date(start + atMin * 60_000),
    });
    // Drop 1 on the first trip, drop 2 on the trip after the reroute, drop 3 never.
    const plan = await DayPlan.create({ v: 'EV-03', d: day, seq: 9, shift: { start: new Date(start), end: null }, drops: [drop(1, 10), drop(2, 90), drop(3, null)], state: 'done' });
    const base = { v: 'EV-03', createdBy: 'operations', planId: plan._id, trip: 1, from: 'Depot', to: 'Test Nagar', lengthM: 5_000, active: false, startOdo: 100, endOdo: 105, kwh: 0.7, etaAt: new Date(start) };
    await Route.create({ ...base, routeId: 'R-C1', purpose: 'drops', drops: [1, 2, 3], startedAt: new Date(start), endedAt: new Date(start + 20 * 60_000) });
    await Route.create({ ...base, routeId: 'R-C2', purpose: 'reroute', drops: [], startedAt: new Date(start + 20 * 60_000), endedAt: new Date(start + 40 * 60_000) });
    await Route.create({ ...base, routeId: 'R-C3', purpose: 'drops', drops: [2, 3], startedAt: new Date(start + 80 * 60_000), endedAt: new Date(start + 100 * 60_000) });
    const r = await request(app).get(`/api/vans/EV-03/trips?date=${day}`).set('Cookie', D()).expect(200);
    expect(r.body.trips.map((t: { drops: number }) => t.drops)).toEqual([1, 0, 1]);
  });

  it('trips: routes of the day with distance, energy and efficiency; in progress shown as such', async () => {
    const day = '2030-03-12';
    const start = localMidnight(day).getTime() + 9 * 3_600_000;
    const base = { v: 'EV-03', createdBy: 'operations', planId: null, trip: 1, drops: [1, 2, 3], geom: undefined, targetId: null };
    await Route.create({ ...base, routeId: 'R-T1', purpose: 'drops', from: 'Depot', to: 'Test Nagar', lengthM: 10_000, startedAt: new Date(start), etaAt: new Date(start + 1_800_000), endedAt: new Date(start + 1_900_000), active: false, startOdo: 100, endOdo: 110, kwh: 1.4 });
    await Route.create({ ...base, routeId: 'R-T2', purpose: 'drops', from: 'Test Nagar', to: 'Sample Vihar', lengthM: 10_000, startedAt: new Date(start + 3_600_000), etaAt: new Date(start + 5_000_000), endedAt: new Date(start + 5_000_000), active: false, startOdo: 110, endOdo: 120, kwh: 2.0 });
    await Route.create({ ...base, routeId: 'R-T3', purpose: 'depot', drops: [], from: 'Sample Vihar', to: 'Depot', lengthM: 0, startedAt: new Date(start + 7_200_000), etaAt: new Date(start + 7_200_000), active: false });
    const r = await request(app).get(`/api/vans/EV-03/trips?date=${day}`).set('Cookie', D()).expect(200);
    expect(r.body.date).toBe(day);
    expect(r.body.trips).toHaveLength(2); // the zero-length route is not a trip
    const [a, b] = r.body.trips;
    expect(a).toMatchObject({ from: 'Depot', to: 'Test Nagar', km: 10, kwh: 1.4, kwhPerKm: 0.14, drops: 3, inProgress: false });
    expect(b).toMatchObject({ km: 10, kwh: 2, kwhPerKm: 0.2, inProgress: false });
    // 0.2 kWh/km is more than 10 % above the van's 14-day baseline (0.138 before data).
    expect(b.high).toBe(true);
    expect(a.high).toBe(r.body.baselineKwhPerKm * 1.1 < 0.14);
    // Today: the running simulator's own routes, the active one in progress.
    expect(await until(async () => !!(await Route.findOne({ v: 'EV-07', active: true, lengthM: { $gt: 0 } }).lean()), 20_000)).toBe(true);
    const today = await request(app).get('/api/vans/EV-07/trips').set('Cookie', D()).expect(200);
    expect(today.body.date).toBe(localDay(clock.now()));
    const live = today.body.trips.find((t: { inProgress: boolean }) => t.inProgress);
    expect(live).toBeTruthy();
    expect(live.kwh).toBe(null);
    expect(live.kwhPerKm).toBe(null);
    const empty = await request(app).get('/api/vans/EV-03/trips?date=2029-01-01').set('Cookie', D()).expect(200);
    expect(empty.body.trips).toEqual([]);
  }, 40_000);

  it('maintenance: the documented rules, the cooling check from recurring heat, and the history', async () => {
    const before = await request(app).get('/api/vans/EV-16/maintenance').set('Cookie', D()).expect(200);
    expect(before.body.predicted.map((p: { key: string }) => p.key).sort()).toEqual(['brakes', 'service', 'tyres']);
    const tyres = before.body.predicted.find((p: { key: string }) => p.key === 'tyres');
    expect(tyres.title).toBe('Tyre rotation');
    expect(tyres.reason).toMatch(/^Every 10,000 km · [\d,]+ km to go$/);
    expect(before.body.predicted.find((p: { key: string }) => p.key === 'brakes').due).toMatch(/^~[\d,]+ km$/);
    // Three heat events in 30 days → "Now", raised by the latest heat incident.
    await Incident.create({
      orgId: world.orgId, code: 'INC-9002', vanId: 'EV-16', type: 'battery_heat', severity: 'critical', state: 'resolved', managedBy: 'autopilot',
      ruleKey: 'battery_heat', openedAt: new Date(nowMs() - 86_400_000), detectedAt: new Date(nowMs() - 86_400_000), resolvedAt: new Date(nowMs() - 80_000_000), facts: {}, events: [],
    });
    await VanEvent.insertMany([
      { v: 'EV-16', type: 'heat_event', at: new Date(nowMs() - 86_400_000) },
      { v: 'EV-16', type: 'battery_warm', at: new Date(nowMs() - 5 * 86_400_000) },
      { v: 'EV-16', type: 'battery_warm', at: new Date(nowMs() - 9 * 86_400_000) },
    ]);
    const after = await request(app).get('/api/vans/EV-16/maintenance').set('Cookie', D()).expect(200);
    const cooling = after.body.predicted[0];
    expect(cooling).toMatchObject({ key: 'cooling', title: 'Battery cooling check', urgent: true, due: 'Now' });
    expect(cooling.reason).toBe('Raised by INC-9002. Third heat event in 30 days, so the pattern is unlikely to be a one-off.');
    const hist = after.body.history;
    expect(hist[0]).toMatchObject({ title: 'Battery overheating', tone: 'critical', incidentCode: 'INC-9002' });
    expect(hist.filter((h: { title: string }) => h.title === 'Battery warm, self-resolved')).toHaveLength(2);
    for (let i = 1; i < hist.length; i++) expect(hist[i].at <= hist[i - 1].at).toBe(true);
  });
});

describe('map and chargers (EXT-MAP-01…04, EXT-OCM-02)', () => {
  it('meta: the area, the projection, its size in metres and the depot', async () => {
    const r = await request(app).get('/api/map/meta').set('Cookie', DR()).expect(200);
    expect(r.body.bbox).toEqual({ s: AREA.s, w: AREA.w, n: AREA.n, e: AREA.e });
    expect(r.body.size.w).toBeCloseTo(AREA_SIZE_M.w, 0);
    expect(r.body.size.h).toBeCloseTo(AREA_SIZE_M.h, 0);
    expect(r.body.size.w / r.body.size.h).toBeCloseTo(1.346, 2); // 0.115° × cos 28.64° ÷ 0.075°
    const depot = rt.graph.xyOf(world.depotNodeId);
    expect(r.body.depot.x).toBeCloseTo(depot.x, 0);
    expect(r.body.zooms.map((z: { level: number }) => z.level)).toEqual([0, 1]);
    expect(r.body.attribution).toBe('© OpenStreetMap contributors');
    // The projection given reproduces shared/project.
    const [x] = project(28.65, 77.4);
    expect((77.4 - AREA.w) * r.body.projection.k).toBeCloseTo(x, 3);
  });

  it('layers: every chunk of a zoom, with a strong ETag and 304 on a match', async () => {
    const r = await request(app).get('/api/map/layers?zoom=0').set('Cookie', D()).expect(200);
    expect(r.body.zoom).toBe(0);
    expect(r.body.layers.major).toEqual(['M0 0L10 10', 'M10 10L20 20']);
    expect(r.body.layers.parks).toEqual(['M1 1L2 2Z']);
    expect(r.body.layers.minor).toEqual([]);
    expect(r.body.layers.labels.map((l: { text: string }) => l.text)).toContain('Test Nagar');
    const etag = r.headers.etag as string;
    expect(etag).toMatch(/^"map-0-[0-9a-f]{20}"$/);
    await request(app).get('/api/map/layers?zoom=0').set('Cookie', D()).set('If-None-Match', etag).expect(304);
    const z1 = await request(app).get('/api/map/layers?zoom=1').set('Cookie', DR()).expect(200);
    expect(z1.body.layers.minor).toEqual(['M5 5L6 6']);
    expect(z1.headers.etag).not.toBe(etag);
    const z3 = await request(app).get('/api/map/layers?zoom=3').set('Cookie', D()).expect(200);
    expect(z3.body.layers.major).toEqual([]);
  });

  it('in-use: the active routes as zoom-0 paths, for dispatchers only', async () => {
    const t = new Date();
    const base = { v: 'EV-98', createdBy: 'operations', purpose: 'drops' as const, from: 'Depot', to: 'Test Nagar', lengthM: 500, startedAt: t, etaAt: t };
    await Route.create({ ...base, routeId: 'R-USE-1', active: true, geom: [[100, 100], [100.2, 150], [100, 200], [400, 200]] });
    await Route.create({ ...base, routeId: 'R-USE-2', active: false, endedAt: t });
    const r = await request(app).get('/api/map/in-use').set('Cookie', D()).expect(200);
    // Simplified at one screen pixel of zoom 0 (about 14 m): the 0.2 m bend goes, the corner stays.
    expect(r.body.paths).toContain('M100 100l0 100 300 0');
    expect(r.body.paths.every((d: string) => d.startsWith('M'))).toBe(true);
    await request(app).get('/api/map/in-use').set('Cookie', DR()).expect(403);
    // A van parked with no route: the streets meeting at the road node nearest to it.
    await Route.deleteMany({ routeId: /^R-USE-/ });
    const at = rt.graph.xyOf(world.depotNodeId);
    const parked = await new MapService({ graph: rt.graph, positions: () => [{ x: at.x + 3, y: at.y - 2 }] }).inUse();
    const arcs = rt.graph.adj[rt.graph.idx(world.depotNodeId)]!;
    expect(arcs.length).toBeGreaterThan(0);
    for (const a of arcs) {
      const d = pathData([simplifyLine(rt.graph.edges[a.edge]!.geom as Pt[], tolerance(0))], false);
      expect(d).not.toBe('');
      expect(parked.paths).toContain(d);
    }
    expect(parked.paths.length).toBeGreaterThan(0);
  });

  it('chargers: the real hub, its estimated live state and position', async () => {
    expect(await until(() => rt.chargerStatus.hubIds().length > 0, 20_000)).toBe(true);
    const r = await request(app).get('/api/chargers').set('Cookie', D()).expect(200);
    expect(r.body).toHaveLength(1);
    expect(r.body[0]).toMatchObject({ name: 'Test Hub 1 · Test Nagar', connectors: 2, location: 'Row 6', estimated: true });
    const doc = (await Charger.findOne({ sourceId: 'node/901' }).lean())!;
    expect(r.body[0].x).toBeCloseTo(doc.x, 0);
    expect(r.body[0].free).toBeGreaterThanOrEqual(0);
    expect(r.body[0].queue).toBeGreaterThanOrEqual(0);
  }, 30_000);
});

describe('Driver app (EXT-DRV-01…07)', () => {
  it('messages: only those sent to the van\'s current driver (a replacement driver never sees the previous one\'s)', async () => {
    await request(app).post('/api/messages').set('Cookie', D()).send({ vanCode: 'EV-07', text: 'For Arjun only.' }).expect(200);
    const view = async () => (await request(app).get('/api/driver/state?van=EV-07').set('Cookie', D()).expect(200)).body.messages as { text: string }[];
    expect((await view()).map((m) => m.text)).toContain('For Arjun only.');
    const ev07 = (await Van.findOne({ code: 'EV-07' }).lean())!;
    await Van.updateOne({ _id: ev07._id }, { $set: { driverId: new Types.ObjectId() } });
    try {
      expect((await view()).map((m) => m.text)).not.toContain('For Arjun only.');
    } finally {
      await Van.updateOne({ _id: ev07._id }, { $set: { driverId: ev07.driverId } });
    }
    expect((await view()).map((m) => m.text)).toContain('For Arjun only.');
  }, 30_000);

  it('state: the van, tiles, the dispatch number, unread messages, and the route to the next drop', async () => {
    await request(app).post('/api/messages').set('Cookie', D()).send({ vanCode: 'EV-07', text: 'Please call the depot.' }).expect(200);
    expect(await until(async () => !!(await Route.findOne({ v: 'EV-07', active: true, purpose: 'drops' }).lean()), 30_000)).toBe(true);
    const r = await request(app).get('/api/driver/state').set('Cookie', DR()).expect(200);
    const s = r.body;
    expect(s.readOnly).toBe(false);
    expect(s.van).toMatchObject({ code: 'EV-07', plate: 'UP16 T 1000', firstName: 'Arjun', sohPct: 94 });
    expect(s.van.nextService.label).toMatch(/, (now|in \d+ days?)$/);
    expect(s.dispatchPhone).toBe('+911200000000');
    expect(s.messages[0]).toMatchObject({ from: 'Priya Nair', text: 'Please call the depot.' });
    expect(s.tiles.socPct).toBeGreaterThan(0);
    expect(s.tiles.hot).toBe(s.tiles.packC >= 40);
    expect(s.alert).toBe(null);
    expect(s.route).not.toBe(null);
    {
      expect(['drop', 'depot']).toContain(s.route.target.kind);
      expect(s.route.instruction.text).toMatch(/^(Continue|Bear|Turn|Make a U-turn|Arrive)/);
      expect(s.route.distanceM).toBeGreaterThan(0);
      expect(s.route.etaMin).toBeGreaterThanOrEqual(1);
      expect(s.route.paths[0].length).toBeGreaterThanOrEqual(2);
    }
  }, 40_000);

  it('a reroute: the alert card, the charger as target, the pending push, then "Navigating" after the app confirms', async () => {
    rt.bus.emit('detection', {
      kind: 'battery_heat', v: 'EV-07', at: nowMs(),
      facts: { caughtC: 43.1, marginC: 6.9, limitC: 50, z: 3.4, trigger: 'z', baseline: 'van', forecastAt: nowMs() + 240_000, trendCPerMin: 1.9 },
    });
    expect(await until(async () => !!(await Incident.findOne({ vanId: 'EV-07', type: 'battery_heat', state: 'open', 'reroute.pushId': { $ne: null } }).lean()), 20_000)).toBe(true);
    const inc = (await Incident.findOne({ vanId: 'EV-07', type: 'battery_heat', state: 'open' }).lean())!;
    const s = (await request(app).get('/api/driver/state').set('Cookie', DR()).expect(200)).body;
    expect(s.alert).toMatchObject({ incidentCode: inc.code, tone: 'critical', title: 'Battery running hot' });
    expect(s.alert.body).toMatch(/^(Head to (?!Return).+|Return to the depot) now\./);
    expect(s.pendingPushId).toBe(inc.reroute!.pushId);
    expect(s.navigating).toBe(null);
    const route = (await Route.findOne({ routeId: inc.reroute!.routeId }).lean())!;
    expect(s.route.target.kind).toBe(route.targetId === 'depot' ? 'depot' : 'hub');
    expect(s.route.target.name).toBe(route.to);
    const push = (await Push.findOne({ pushId: inc.reroute!.pushId }).lean())!;
    const arriveAt = (push.payload as { route: { arriveAt: string } }).route.arriveAt;
    if (Date.parse(arriveAt) > nowMs()) expect(s.route.arriveAt).toBe(new Date(Date.parse(arriveAt)).toISOString());
    // Today shows the charging stop first.
    const today = (await request(app).get('/api/driver/today').set('Cookie', DR()).expect(200)).body;
    expect(today.items[0]).toMatchObject({ kind: 'charge', title: `Charging stop · ${route.targetId === 'depot' ? 'Depot' : route.to}` });
    // The driver taps Start navigation (driver:ack from the app).
    await rt.incidents.ack(inc.reroute!.pushId!, 'EV-07', 'driver app', clock.now());
    const after = (await request(app).get('/api/driver/state').set('Cookie', DR()).expect(200)).body;
    expect(after.pendingPushId).toBe(null);
    expect(after.navigating).toMatchObject({ arriveAt });
    // The dispatcher's read-only view shows the same state.
    const ro = (await request(app).get('/api/driver/state?van=EV-07').set('Cookie', D()).expect(200)).body;
    expect(ro).toMatchObject({ readOnly: true, alert: { incidentCode: inc.code } });
  }, 40_000);

  it('today: drops of the active plan, pending first by number, delivered last; counts match', async () => {
    const r = await request(app).get('/api/driver/today?van=EV-12').set('Cookie', D()).expect(200);
    const drops = r.body.items.filter((i: { kind: string }) => i.kind === 'drop');
    expect(r.body.total).toBe(drops.length);
    expect(r.body.done).toBe(drops.filter((d: { status: string }) => d.status === 'delivered').length);
    const firstClosed = drops.findIndex((d: { status: string }) => d.status !== 'pending');
    if (firstClosed >= 0) for (const d of drops.slice(firstClosed)) expect(d.status).not.toBe('pending');
    for (const d of drops) {
      expect(d.dueText).toMatch(/^\d{2}:\d{2}$/);
      expect(d.parcels).toBeGreaterThanOrEqual(1);
    }
    const mine = await request(app).get('/api/driver/today').set('Cookie', cookie(driver12Id, 'driver', 'EV-12')).expect(200);
    expect(mine.body.total).toBe(r.body.total);
  });
});

describe('PATCH /org moves the depot (Q9): snapped to a road, bays move with it, the live pipeline follows', () => {
  it('moves the depot inside the area, snaps it, re-places parked vans and audits it', async () => {
    const target = gid(3, 3);
    const xy = rt.graph.xyOf(target);
    const ll = unproject(xy.x + 20, xy.y + 10); // a point near the node, not on it
    const r = await request(app).patch('/api/org').set('Cookie', D()).send({ depot: { lat: ll.lat, lon: ll.lon } }).expect(200);
    expect(r.body.depot.snappedTo.nodeId).toBe(target);
    expect(r.body.depot.snappedTo.distM).toBeGreaterThan(0);
    expect(r.body.depot.snappedTo.distM).toBeLessThan(40);
    expect((await Org.findById(world.orgId).lean())!.depot?.nodeId).toBe(target);
    const audit = (await Audit.findOne({ action: 'org.update' }).sort({ at: -1 }).lean())!;
    expect((audit.after as { depot: { nodeId: number } }).depot.nodeId).toBe(target);
    // The map meta and the ingest's depot follow at once.
    const meta = await request(app).get('/api/map/meta').set('Cookie', D()).expect(200);
    expect(meta.body.depot.x).toBeCloseTo(xy.x, 0);
    // A van parked at the old depot (EV-09 has no driver) is placed at the new one.
    const moved = (audit.after as { vansMoved: string[] }).vansMoved;
    expect(moved).toContain('EV-09');
    expect(await until(() => {
      const l = rt.ingest.vans.get('EV-09');
      return !!l && Math.hypot(l.x - xy.x, l.y - xy.y) < 50;
    }, 20_000)).toBe(true);
    expect(rt.ingest.atDepot(rt.ingest.vans.get('EV-09')!)).toBe(true);
  }, 40_000);

  it('a reroute to a depot bay keeps its route id with a path to the new depot; a pending depot stop gets the new depot node', async () => {
    const oldNode = (await Org.findById(world.orgId).lean())!.depot!.nodeId!;
    type Opt = Parameters<Runtime['ops']['reroute']>[1];
    const depotOpt = (code: string, afterDrop: Opt['afterDrop']): Opt => {
      const l = rt.ingest.vans.get(code)!;
      const p = rt.graph.shortestPath(rt.graph.nearest(l.x, l.y)!.osmId, oldNode)!;
      return { kind: 'depot', chargerId: null, name: 'Depot', powerKw: 7.4, path: { points: p.points, speeds: p.speeds, lengthM: p.lengthM, durationS: p.durationS }, nodeId: oldNode, afterDrop };
    };
    expect(await until(() => !!rt.ingest.vans.get('EV-16') && !!rt.ingest.vans.get('EV-03'), 20_000)).toBe(true);
    const { routeId } = await rt.ops.reroute('EV-16', depotOpt('EV-16', null), 'test');
    await rt.ops.reroute('EV-03', depotOpt('EV-03', { n: 999, nodeId: oldNode }), 'test');
    expect(rt.ops.pendingStop('EV-03')).toMatchObject({ afterDrop: 999 });

    const target = gid(6, 6);
    const ll = unproject(rt.graph.xyOf(target).x, rt.graph.xyOf(target).y);
    await request(app).patch('/api/org').set('Cookie', D()).send({ depot: { lat: ll.lat, lon: ll.lon } }).expect(200);
    const nxy = rt.graph.xyOf(target);
    // EV-16: the same route id (the incident and the driver app follow it), now ending at the new depot.
    const route = (await Route.findOne({ v: 'EV-16', active: true }).lean())!;
    expect(route.routeId).toBe(routeId);
    expect(route.purpose).toBe('reroute');
    const end = route.geom!.at(-1)! as unknown as [number, number];
    expect(Math.hypot(end[0]! - nxy.x, end[1]! - nxy.y)).toBeLessThan(1);
    // EV-03: still waits for its drop, then goes to the new depot.
    const pending = (rt.ops as unknown as { vans: Map<string, { pending: { opt: { nodeId: number } } | null }> }).vans.get('EV-03')!.pending!;
    expect(pending.opt.nodeId).toBe(target);
    expect(rt.ops.pendingStop('EV-03')).toMatchObject({ afterDrop: 999 });
  }, 40_000);

  it('a demo session may not change the organization; the vans it adds are marked and capped at 40', async () => {
    const demoD = `${SESSION_COOKIE}=${jwt.sign({ sub: dispatcherId, role: 'dispatcher', jti: new Types.ObjectId().toString(), demo: true }, SECRET, { algorithm: 'HS256', expiresIn: '1h' })}`;
    const before = (await Org.findById(world.orgId).lean())!;
    const r = await request(app).patch('/api/org').set('Cookie', demoD).send({ name: 'Taken over' }).expect(403);
    expect(r.body.error.code).toBe('DEMO_LOCKED');
    expect((await Org.findById(world.orgId).lean())!.name).toBe(before.name);
    await request(app).get('/api/org').set('Cookie', demoD).expect(200); // reading is fine
    const added = await request(app).post('/api/vans').set('Cookie', demoD).send({ plate: 'UP16 EV 7001', model: 'Tata Ace EV', driverId: null }).expect(201);
    expect((await Van.findOne({ code: added.body.van.code }).lean())!.demoAdded).toBe(true);
    const n = await Van.countDocuments({ orgId: world.orgId });
    await Van.insertMany(Array.from({ length: DEMO_MAX_VANS - n }, (_, i) => ({
      orgId: world.orgId, code: `EV-${800 + i}`, plate: `UP16 EV ${8000 + i}`, model: 'Tata Ace EV', capacityKwh: 21.3, driverId: null, inServiceSince: new Date(), odoKmAtSeed: 0,
    })));
    try {
      const full = await request(app).post('/api/vans').set('Cookie', demoD).send({ plate: 'UP16 EV 7002', model: 'Tata Ace EV', driverId: null }).expect(403);
      expect(full.body.error).toEqual({ code: 'DEMO_LOCKED', message: `The demo fleet is full (${DEMO_MAX_VANS} vans). Vans added in the demo are removed every night at 03:00.` });
      // A normal dispatcher is not capped, and their van is not marked.
      const own = await request(app).post('/api/vans').set('Cookie', D()).send({ plate: 'UP16 EV 7003', model: 'Tata Ace EV', driverId: null }).expect(201);
      expect((await Van.findOne({ code: own.body.van.code }).lean())!.demoAdded).toBe(false);
    } finally {
      await Van.deleteMany({ code: /^EV-8\d\d$/ });
    }
  }, 40_000);
});
