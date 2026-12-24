import { createServer, type Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import request from 'supertest';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unproject } from '@greenfleet/shared';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/core/auth.js';
import { runningClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Audit } from '../src/models/audit.js';
import { Org } from '../src/models/org.js';
import { User } from '../src/models/user.js';
import { Charger } from '../src/modules/chargers/model.js';
import { ChargingSession } from '../src/modules/charging/model.js';
import { Incident, Push } from '../src/modules/incidents/model.js';
import { CHART_AFTER_MS, listItem, measuredArrival, mergeSeries, shortResolution } from '../src/modules/incidents/service.js';
import { Route } from '../src/modules/ops/model.js';
import { VanEvent } from '../src/modules/telemetry/model.js';
import { Van } from '../src/modules/vans/model.js';
import { startRuntime, type Runtime } from '../src/runtime.js';
import { Notification } from '../src/modules/notifications/model.js';
import { Login } from '../src/modules/auth/model.js';
import { DemoState } from '../src/modules/demo/model.js';
import { gid, seedWorld, type World } from './fixtures/world.js';
import { startTestDb } from './mongo.js';

/**
 * Module ⑤ end to end: a real injected cooling fault on EV-07 → the detector (module ③) → an
 * incident → Autopilot scores the real hubs (module ④) and reroutes → driver push → the
 * simulated phone confirms (timed) → the van arrives, cooling returns → the incident resolves.
 * Then approvals (Autopilot off), the 409 race, override, re-send after a simulator re-init,
 * driver reports and the REST rules.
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
const sockets: Socket[] = [];
const seen: { event: string; payload: unknown; at: number }[] = [];

/** Fixed clock: every run starts on Wed 13 Mar 2030, 07:00 IST and runs with real time, so time-of-day behaviour (air temperature, shifts, tariff) is the same on every run. */
const clock = runningClock('2030-03-13T07:00:00+05:30');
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

async function timeScale(code: string, scale: number) {
  await rt.broker.publishCmd(code, { v: 1, cmdId: `ts-${code}-${scale}`, type: 'time_scale', data: { scale } });
}

beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
  world = await seedWorld();
  for (const [i, node] of [gid(6, 6), gid(10, 3)].entries()) {
    const r = Math.floor((node - 500_000) / 100);
    const c = (node - 500_000) % 100;
    const x = 2000 + c * 120;
    const y = 1500 + r * 120;
    await Charger.create({
      orgId: world.orgId, source: 'osm', sourceId: `node/${900 + i}`, name: `Test Hub ${i + 1}`, displayName: `Test Hub ${i + 1} · Test Nagar`,
      ...unproject(x, y), x, y, nodeId: node, snapM: 0, connectors: 2, powerKw: null, licence: 'ODbL', seededAt: new Date(),
    });
  }
  const disp = await User.create({ orgId: world.orgId, email: 'dispatch@test.local', name: 'Priya Nair', role: 'dispatcher' });
  dispatcherId = String(disp._id);
  const ev07 = (await Van.findOne({ code: 'EV-07' }).lean())!;
  const drv = await User.create({ _id: ev07.driverId!, orgId: world.orgId, email: 'arjun@test.local', name: 'Arjun Verma', role: 'driver', vanId: ev07._id });
  driverId = String(drv._id);

  app = createApp({
    env: { NODE_ENV: 'test', CLIENT_ORIGIN: 'http://localhost:5173', STORAGE_LIMIT_MB: 512 } as never,
    log, version: 'test', auth: { jwtSecret: SECRET }, incidents: () => rt?.incidents ?? null, apiLimitPerMin: 10_000,
  });
  http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  port = (http.address() as { port: number }).port;
  rt = await startRuntime({
    http, log, clock,
    mqtt: { bind: '127.0.0.1', port: 0, user: 'simulator', pass: PASS },
    jwtSecret: SECRET, deviceToken: DEVICE, clientOrigin: 'http://localhost:5173', aroundTheClock: true, seed: 'incidents',
    simulator: { mongoUri: db.uri, serverUrl: `http://127.0.0.1:${port}`, seed: 'incidents-sim', phoneDelayMs: () => 400 },
  });
  // A dispatcher socket records what the web app would receive.
  const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: cookie(dispatcherId, 'dispatcher') } });
  sockets.push(s);
  s.onAny((event: string, payload: unknown) => {
    if (event.startsWith('incident:') || event === 'org:autopilot' || event === 'notification:new') seen.push({ event, payload, at: Date.now() });
  });
  await until(() => s.connected, 5_000, 50);
  await until(() => rt.ingest.vans.size === world.vans.length && rt.chargerStatus.hubIds().length === 2, 20_000);
}, 300_000);

afterAll(async () => {
  for (const s of sockets) s.disconnect();
  await rt?.stop();
  await db?.stop();
}, 60_000);

describe('REST rules (module ⑤)', () => {
  it('requires a dispatcher session; drivers get 403; bad codes get 400; unknown incidents 404', async () => {
    await request(app).get('/api/incidents').expect(401);
    await request(app).get('/api/incidents').set('Cookie', cookie(driverId, 'driver', 'EV-07')).expect(403);
    await request(app).get('/api/incidents/NOPE').set('Cookie', cookie(dispatcherId, 'dispatcher')).expect(400);
    const r = await request(app).get('/api/incidents/INC-9999').set('Cookie', cookie(dispatcherId, 'dispatcher')).expect(404);
    expect(r.body.error.code).toBe('NOT_FOUND');
    await request(app).put('/api/org/autopilot').set('Cookie', cookie(dispatcherId, 'dispatcher')).send({ enabled: 'yes' }).expect(400);
    await request(app).put('/api/org/autopilot').set('Cookie', cookie(dispatcherId, 'dispatcher')).send({ enabled: true, extra: 1 }).expect(400);
  });

  it('until a real injected incident exists, the Login hero uses the latest seeded incident, flagged seeded', async () => {
    await Incident.create({
      orgId: world.orgId, code: 'INC-2390', vanId: 'EV-03', type: 'battery_heat', severity: 'critical', state: 'resolved', managedBy: 'autopilot',
      seeded: true, openedAt: new Date(nowMs() - 86_400_000), resolvedAt: new Date(nowMs() - 86_000_000), facts: { marginC: 7.04, decisionMs: 23.4 },
    });
    const r = await request(app).get('/api/public/login-hero').expect(200);
    expect(r.body).toEqual({ marginC: 7, decisionS: 0.023, incidentCode: 'INC-2390', seeded: true });
  });

  it('the Autopilot switch persists, is audited and reaches the dispatcher socket (EXT-CMD-05, EXT-AUT-03)', async () => {
    const r = await request(app).put('/api/org/autopilot').set('Cookie', cookie(dispatcherId, 'dispatcher')).send({ enabled: true }).expect(200);
    expect(r.body).toMatchObject({ enabled: true, by: 'Priya Nair' });
    expect((await Org.findById(world.orgId).lean())!.autopilot!.enabled).toBe(true);
    const a = await Audit.findOne({ action: 'org.autopilot' }).sort({ at: -1 }).lean();
    expect(a).toMatchObject({ actor: { type: 'user', id: dispatcherId }, after: { enabled: true } });
    expect(await until(() => seen.some((x) => x.event === 'org:autopilot'), 2_000)).toBe(true);
  });
});

describe('the incident chart goes on after the detection (Phase 8)', () => {
  it('appends only live points after the saved ones, up to the limit', () => {
    const saved: [number, number][] = [[10, 30], [20, 31]];
    expect(mergeSeries(saved, [[10, 99], [20, 99], [30, 32], [40, 33], [50, 34]], 40)).toEqual([[10, 30], [20, 31], [30, 32], [40, 33]]);
    expect(mergeSeries([], [[30, 32]], 40)).toEqual([[30, 32]]);
    expect(mergeSeries(saved, [], 40)).toEqual(saved);
  });
});

describe('the arrival of a slowed van (Phase 9)', () => {
  it('follows the speed really made; no ground covered gives no estimate', () => {
    expect(measuredArrival(6, 2, 60_000, 1_000_000)).toBe(1_000_000 + 180_000);
    expect(measuredArrival(-0.1, 2, 60_000, 1_000_000)).toBe(1_000_000);
    expect(measuredArrival(6, 0, 60_000, 1_000_000)).toBeNull();
  });
});

describe('Autopilot: an injected overheat on EV-07, end to end', () => {
  let code = '';

  it('detects the real fault, reroutes to a scored real hub, pushes to the driver and times the first ack', async () => {
    // Inject only while EV-07 is driving (CLAUDE.md, demo mode).
    expect(await until(() => (rt.ingest.vans.get('EV-07')?.last.spd ?? 0) > 3 && !rt.ops.initialisingFleet, 60_000)).toBe(true);
    await rt.faults.inject('EV-07', 4);
    expect(await until(async () => !!(await Incident.findOne({ vanId: 'EV-07', type: 'battery_heat' }).lean()), 120_000, 500)).toBe(true);
    const opened = (await Incident.findOne({ vanId: 'EV-07', type: 'battery_heat' }).lean())!;
    code = opened.code;
    expect(opened).toMatchObject({ state: 'open', severity: 'critical', injected: true, ruleKey: 'battery_heat' });
    expect(code).toMatch(/^INC-\d{4}$/);
    expect(Number(code.slice(4))).toBeGreaterThan(2400); // numbers start at INC-2401
    // Battery overheating's "Who hears about it" is "Driver and on-duty dispatcher" (design default):
    // the bell row goes to the dispatcher signed in with the app open (module ⑩, Q4).
    expect(await until(async () => !!(await Notification.findOne({ refId: code, kind: 'incident_opened' }).lean()), 10_000, 200)).toBe(true);
    const bell = (await Notification.findOne({ refId: code, kind: 'incident_opened' }).lean())!;
    expect((bell.to ?? []).map(String)).toEqual([dispatcherId]);
    expect(await until(() => seen.some((x) => x.event === 'notification:new'), 2_000)).toBe(true);
    // Autopilot acts at once: a reroute route, a measured decision, the scored candidates.
    expect(await until(async () => !!(await Incident.findOne({ code, 'reroute.routeId': { $ne: null } }).lean()), 10_000)).toBe(true);
    const inc = (await Incident.findOne({ code }).lean())!;
    expect(inc.managedBy).toBe('autopilot');
    const f = inc.facts as Record<string, unknown>;
    expect(typeof f.decisionMs).toBe('number');
    expect(f.decisionMs as number).toBeGreaterThan(0);
    expect(Number.isFinite(f.decisionMs)).toBe(true); // recorded; the 2 s bound is in decision-time.slow.test.ts
    expect(f.candidatesScored).toBeGreaterThanOrEqual(2);
    expect(f.plate).toBe('UP16 T 1000');
    expect(f.driverName).toBe('Arjun Verma');
    const chosen = inc.candidates.filter((c) => c.chosen);
    expect(chosen).toHaveLength(1);
    // The candidates are sorted by score and are real chargers (or the depot).
    const scores = inc.candidates.map((c) => c.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    for (const c of inc.candidates) expect(c.kind === 'depot' || /^Test Hub [12] · Test Nagar$/.test(c.name)).toBe(true);
    const route = (await Route.findOne({ routeId: inc.reroute!.routeId! }).lean())!;
    expect(route).toMatchObject({ purpose: 'reroute', createdBy: 'autopilot', active: true });
    expect(typeof inc.costs?.detourMin).toBe('number');
    const audit = await Audit.findOne({ action: 'incident.reroute', 'target.id': code }).lean();
    expect(audit?.actor?.type).toBe('autopilot');
    // The van's status is critical on the map.
    expect(rt.ingest.positions().find((p) => p.id === 'EV-07')!.status).toBe('critical');
    // The simulated phone confirms; the first confirmation is timed server-side and names the device.
    expect(await until(async () => typeof ((await Incident.findOne({ code }).lean())!.facts as { ackMs?: unknown }).ackMs === 'number', 10_000)).toBe(true);
    const acked = (await Incident.findOne({ code }).lean())!;
    const push = (await Push.findOne({ pushId: acked.reroute!.pushId! }).lean())!;
    const af = acked.facts as { ackMs: number; ackDevice: string };
    expect(af.ackDevice).toBe('driver app (simulated)');
    expect(af.ackMs).toBe(push.firstAckAt!.getTime() - push.sentAt.getTime());
    expect(af.ackMs).toBeGreaterThanOrEqual(300); // the phone's 400 ms delay, never padded
    // Events in order: (rising), detected, reroute, planned, acknowledged.
    const kinds = acked.events.map((e) => e.kind);
    for (const k of ['detected', 'reroute', 'planned', 'acknowledged']) expect(kinds).toContain(k);
    expect(seen.some((x) => x.event === 'incident:upsert' && (x.payload as { code: string }).code === code)).toBe(true);
  }, 200_000);

  it('a later confirmation does not change the time (EXT-SIM-04)', async () => {
    const inc = (await Incident.findOne({ code }).lean())!;
    const before = (inc.facts as { ackMs: number }).ackMs;
    const r = await rt.incidents.ack(inc.reroute!.pushId!, 'EV-07', 'driver app', clock.now());
    expect(r?.firstAck).toBe(false);
    expect(((await Incident.findOne({ code }).lean())!.facts as { ackMs: number }).ackMs).toBe(before);
    expect((await Push.findOne({ pushId: inc.reroute!.pushId! }).lean())!.acks).toHaveLength(2);
  });

  it('an estimate that has passed is measured again, and agrees in the plan row, the push, the route and the charging session', async () => {
    const inc = (await Incident.findOne({ code }).lean())!;
    const routeId = inc.reroute!.routeId!;
    const before = (await ChargingSession.findOne({ incidentCode: code, source: 'urgent' }).lean())!;
    // As when the BMS slows the van: the planned time is over and the van is still on its way.
    const passed = new Date(nowMs() - 1000);
    await Route.updateOne({ routeId }, { $set: { etaAt: passed } });
    expect(await until(async () => (await Route.findOne({ routeId }).lean())!.etaAt.getTime() > passed.getTime(), 40_000)).toBe(true);
    let after = (await Incident.findOne({ code }).lean())!;
    // Written one after another: wait for the last of them.
    expect(await until(async () => (await ChargingSession.findOne({ _id: before._id }).lean())!.plannedStart!.getTime() !== before.plannedStart!.getTime(), 5_000, 50)).toBe(true);
    after = (await Incident.findOne({ code }).lean())!;
    const eta = (await Route.findOne({ routeId }).lean())!.etaAt;
    expect(after.reroute!.arrivedAt).toBeNull();
    expect(eta.getTime()).toBeGreaterThan(nowMs() - 5_000);
    expect(after.events.filter((e) => e.kind === 'planned').map((e) => new Date(e.at).getTime())).toEqual([eta.getTime()]);
    const push = (await Push.findOne({ pushId: after.reroute!.pushId! }).lean())!;
    expect((push.payload as { route: { arriveAt: string } }).route.arriveAt).toBe(eta.toISOString());
    const s = (await ChargingSession.findOne({ _id: before._id }).lean())!;
    expect(s.plannedStart!.getTime() - before.plannedStart!.getTime()).toBe(eta.getTime() - passed.getTime());
    expect(s.plannedEnd!.getTime() - s.plannedStart!.getTime()).toBe(before.plannedEnd!.getTime() - before.plannedStart!.getTime());
  }, 60_000);

  it('the van arrives, cooling returns, and the incident resolves only once no module is at 50 °C and the BMS has stopped derating', async () => {
    await timeScale('EV-07', 30); // pacing from reroute to close (injected incidents only)
    expect(await until(async () => !!(await Incident.findOne({ code, 'reroute.arrivedAt': { $ne: null } }).lean()), 90_000, 500)).toBe(true);
    expect(await until(async () => (await Incident.findOne({ code }).lean())!.state === 'resolved', 150_000, 500)).toBe(true);
    const inc = (await Incident.findOne({ code }).lean())!;
    expect(inc.resolve?.faultCleared).toBe(true);
    expect(inc.resolve?.hottestC as number).toBeLessThan(50);
    // The van's driver now, for a message; the one at the time stays in the facts.
    const view = await request(app).get(`/api/incidents/${code}`).set('Cookie', cookie(dispatcherId, 'dispatcher')).expect(200);
    expect(view.body.driverNow).toBe('Arjun Verma');
    // The chart: the measured line goes on past the detection, in time order, each time once; the fault
    // was forecast to cross the limit, by the detector's own forecast made after an early alarm.
    const chart = inc.chart as { points: [number, number][]; limitC: number; forecastAt: number | null; forecastMadeAt?: number };
    const times = chart.points.map(([t]) => t);
    const detectedMs = inc.detectedAt!.getTime();
    expect(chart.points.find(([t]) => t === detectedMs)?.[1]).toBeCloseTo(inc.facts!.caughtC as number, 1);
    expect(times.filter((t) => t > detectedMs).length).toBeGreaterThan(2);
    expect([...new Set(times)].sort((a, b) => a - b)).toEqual(times);
    expect(Math.max(...times)).toBeLessThanOrEqual(detectedMs + CHART_AFTER_MS);
    expect(chart.forecastAt).not.toBeNull();
    expect(chart.forecastAt!).toBeGreaterThan(detectedMs);
    const kinds = inc.events.map((e) => e.kind);
    expect(kinds).toContain('arrived');
    expect(kinds).toContain('fault_cleared');
    expect(kinds[kinds.length - 1]).toBe('resolved');
    expect(rt.ingest.vans.get('EV-07')!.derating).toBe(false);
    expect(seen.some((x) => x.event === 'incident:closed' && (x.payload as { id: string }).id === code)).toBe(true);
    expect(rt.incidents.attention('EV-07')).toBe(null);
    // At the charger it tops up only what it still needs, never to the policy target:
    // the session ends at the top-up, or at once when the van arrived with more than that.
    const toPct = inc.facts!.toPct as number;
    expect(toPct).toBeLessThan(rt.ops.chargeTargetPct);
    expect(await until(async () => (await ChargingSession.findOne({ incidentCode: code, source: 'urgent' }).lean())?.status === 'done', 60_000, 500)).toBe(true);
    const session = (await ChargingSession.findOne({ incidentCode: code, source: 'urgent' }).lean())!;
    expect(session.toPct!).toBeLessThanOrEqual(Math.max(toPct, session.fromPct!) + 1);
    await timeScale('EV-07', 1);
    // Login hero: the real injected incident's margin and measured decision time.
    const hero = await request(app).get('/api/public/login-hero').expect(200);
    const f = inc.facts as { marginC: number; decisionMs: number };
    expect(hero.body).toEqual({ marginC: Math.round(f.marginC * 10) / 10, decisionS: Math.round(f.decisionMs) / 1000, incidentCode: code, seeded: false });
    const list = await request(app).get('/api/incidents?state=resolved').set('Cookie', cookie(dispatcherId, 'dispatcher')).expect(200);
    expect(list.body.items[0]).toMatchObject({ code, title: 'Battery overheating', tone: 'ok', status: 'Resolved by Autopilot' });
  }, 260_000);
});

describe('approvals: Autopilot off (EXT-AUT-02), the 409 race, override, re-send after a simulator re-init', () => {
  let code = '';

  it('with Autopilot off, a heat incident waits for approval and no route is sent', async () => {
    await request(app).put('/api/org/autopilot').set('Cookie', cookie(dispatcherId, 'dispatcher')).send({ enabled: false }).expect(200);
    // A battery_heat detection (the same event module ③ emits), so this test does not wait for a second fault.
    const routesBefore = await Route.countDocuments({ v: 'EV-03', purpose: 'reroute' });
    rt.bus.emit('detection', {
      kind: 'battery_heat', v: 'EV-03', at: nowMs(),
      facts: { caughtC: 43.1, marginC: 6.9, limitC: 50, z: 3.4, trigger: 'z', baseline: 'van', forecastAt: nowMs() + 240_000, trendCPerMin: 1.9 },
    });
    expect(await until(async () => !!(await Incident.findOne({ vanId: 'EV-03', type: 'battery_heat', state: 'open' }).lean()), 5_000)).toBe(true);
    const inc = (await Incident.findOne({ vanId: 'EV-03', type: 'battery_heat', state: 'open' }).lean())!;
    code = inc.code;
    expect(await until(async () => ((await Incident.findOne({ code }).lean())!.candidates.length) > 0, 5_000)).toBe(true);
    const now = (await Incident.findOne({ code }).lean())!;
    expect(now.managedBy).toBe('approval');
    expect(now.reroute?.routeId ?? null).toBe(null);
    expect(now.events.map((e) => e.kind)).toContain('approval');
    expect(await Route.countDocuments({ v: 'EV-03', purpose: 'reroute' })).toBe(routesBefore);
    const att = await request(app).get('/api/incidents/attention').set('Cookie', cookie(dispatcherId, 'dispatcher')).expect(200);
    const card = att.body.find((c: { code: string }) => c.code === code);
    expect(card).toMatchObject({ severity: 'critical', status: 'Waiting for your approval' });
    expect(att.body[0].severity).toBe('critical'); // critical first
    const opts = await request(app).get(`/api/incidents/${code}/options`).set('Cookie', cookie(dispatcherId, 'dispatcher')).expect(200);
    expect(opts.body.options.length).toBeGreaterThanOrEqual(1);
    expect(opts.body.options.length).toBeLessThanOrEqual(3);
  }, 30_000);

  it('two concurrent approvals: exactly one wins, the other gets 409 STATE_CHANGED; the winner is audited', async () => {
    const [a, b] = await Promise.all([
      request(app).post(`/api/incidents/${code}/approve`).set('Cookie', cookie(dispatcherId, 'dispatcher')).send({}),
      request(app).post(`/api/incidents/${code}/approve`).set('Cookie', cookie(dispatcherId, 'dispatcher')).send({}),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((a.status === 409 ? a : b).body.error.code).toBe('STATE_CHANGED');
    const inc = (await Incident.findOne({ code }).lean())!;
    expect(inc.managedBy).toBe('dispatcher');
    expect((inc.facts as { handledByName: string }).handledByName).toBe('Priya Nair');
    expect(typeof (inc.facts as { decisionMs: unknown }).decisionMs).toBe('number');
    const route = (await Route.findOne({ routeId: inc.reroute!.routeId! }).lean())!;
    expect(route).toMatchObject({ purpose: 'reroute', createdBy: dispatcherId });
    expect(await Audit.countDocuments({ action: 'incident.approve', 'target.id': code })).toBe(1);
    // Approving again is a state change that already happened.
    const again = await request(app).post(`/api/incidents/${code}/approve`).set('Cookie', cookie(dispatcherId, 'dispatcher')).send({}).expect(409);
    expect(again.body.error.code).toBe('STATE_CHANGED');
  }, 30_000);

  it('override sends the van to the depot instead, audited with before and after', async () => {
    // The test depot has 8 bays and at most 3 in use, so the depot is a real option.
    await request(app).post(`/api/incidents/${code}/override`).set('Cookie', cookie(dispatcherId, 'dispatcher')).send({ optionId: 'depot' }).expect(200);
    const inc = (await Incident.findOne({ code }).lean())!;
    expect(inc.reroute?.optionId).toBe('depot');
    expect((await Route.findOne({ routeId: inc.reroute!.routeId! }).lean())!.targetId).toBe('depot');
    const a = (await Audit.findOne({ action: 'incident.override', 'target.id': code }).lean())!;
    expect(a.after).toMatchObject({ managedBy: 'dispatcher', optionId: 'depot' });
    await request(app).post(`/api/incidents/${code}/override`).set('Cookie', cookie(dispatcherId, 'dispatcher')).send({ optionId: 'hub:zzz' }).expect(422);
  }, 30_000);

  it('re-sends the active reroute after the simulator reconnects and re-initialises its vans', async () => {
    const before = (await Incident.findOne({ code }).lean())!;
    expect(before.reroute?.arrivedAt ?? null).toBe(null);
    expect(rt.broker.disconnectSimulator()).toBe(1);
    expect(await until(async () => (await Incident.findOne({ code }).lean())!.events.some((e) => e.text === 'Route re-sent'), 30_000, 300)).toBe(true);
    const after = (await Incident.findOne({ code }).lean())!;
    expect(after.reroute!.routeId).not.toBe(before.reroute!.routeId);
    expect((await Route.findOne({ routeId: after.reroute!.routeId! }).lean())!.active).toBe(true);
  }, 40_000);
});

describe('driver reports (EXT-DRV-08)', () => {
  it('a driver reports a problem with their van; a dispatcher view is read-only; bad input is 400', async () => {
    const r = await request(app).post('/api/driver/reports').set('Cookie', cookie(driverId, 'driver', 'EV-07')).send({ type: 'Warning light', note: 'Amber light on the dash' }).expect(200);
    const inc = (await Incident.findOne({ code: r.body.incidentCode }).lean())!;
    expect(inc).toMatchObject({ type: 'driver_report', vanId: 'EV-07', state: 'open', note: 'Amber light on the dash' });
    const audit = (await Audit.findOne({ action: 'incident.driver_report', 'target.id': inc.code }).lean())!;
    expect(audit.actor).toMatchObject({ type: 'user' });
    expect(String(audit.actor!.id)).toBe(driverId);
    const ro = await request(app).post('/api/driver/reports').set('Cookie', cookie(dispatcherId, 'dispatcher')).send({ type: 'Other', note: 'x' }).expect(403);
    expect(ro.body.error.code).toBe('READ_ONLY');
    await request(app).post('/api/driver/reports').set('Cookie', cookie(driverId, 'driver', 'EV-07')).send({ type: 'Engine', note: 'x' }).expect(400);
    await request(app).post('/api/driver/reports').set('Cookie', cookie(driverId, 'driver', 'EV-07')).send({ type: 'Other', note: '' }).expect(400);
    const list = await request(app).get('/api/incidents?state=open').set('Cookie', cookie(dispatcherId, 'dispatcher')).expect(200);
    expect(list.body.items.some((i: { code: string; title: string }) => i.code === inc.code && i.title === 'Driver report')).toBe(true);
    expect(list.body.counts.open).toBe(await Incident.countDocuments({ state: 'open' }));
  });
});

describe('low charge and the driver app', () => {
  it('a real low-charge detection on EV-12 waits for approval; Approve plan sends it to the chosen charger (EXT-CMD-09)', async () => {
    // EV-12 starts at 14 % with drops left (the design's start of day); the rule's action is "approve".
    expect(await until(async () => !!(await Incident.findOne({ vanId: 'EV-12', type: 'low_charge', state: 'open' }).lean()), 60_000, 500)).toBe(true);
    const inc = (await Incident.findOne({ vanId: 'EV-12', type: 'low_charge', state: 'open' }).lean())!;
    expect(inc.managedBy).toBe('approval');
    expect(inc.severity).toBe('warning');
    expect(await until(async () => ((await Incident.findOne({ code: inc.code }).lean())!.candidates.length) > 0, 5_000)).toBe(true);
    const opts = await request(app).get(`/api/incidents/${inc.code}/options`).set('Cookie', cookie(dispatcherId, 'dispatcher')).expect(200);
    const pick = opts.body.options[opts.body.options.length - 1].optionId as string; // "Choose another": not the default
    const before = await Route.findOne({ v: 'EV-12', active: true }, { purpose: 1, drops: 1 }).lean();
    const r = await request(app).post(`/api/incidents/${inc.code}/approve`).set('Cookie', cookie(dispatcherId, 'dispatcher')).send({ optionId: pick }).expect(200);
    expect(r.body.incident.reroute.optionId).toBe(pick);
    const chosen = r.body.incident.candidates.find((c: { chosen: boolean }) => c.chosen);
    expect(chosen.optionId).toBe(pick);
    const routeId = r.body.incident.reroute.routeId as string;

    // Module ⑧ (EXT-CMD-09): EV-12 is never on a delivery trip here (at 14 % no trip plus the way back fits
    // above the 10 % reserve, so operations sends it in to charge), so its stop goes now. The other branch,
    // a stop after the next drop, is tested on EV-03 in charging.test.ts (both every run).
    expect(before?.purpose ?? null).not.toBe('drops');
    const afterDrop = r.body.incident.reroute.afterDrop as number | null;
    expect(afterDrop).toBeNull();
    expect(chosen.afterDrop ?? null).toBeNull();
    expect(rt.ops.pendingStop('EV-12')).toBeNull();
    const push = (await Push.findOne({ pushId: r.body.incident.reroute.pushId }).lean())!;
    expect((push.payload as { alert: { body: string } }).alert.body).toBe('Charge is low. Top up at the charger now.');
    const sent = (await Route.findOne({ routeId }).lean())!;
    expect(sent).toMatchObject({ v: 'EV-12', purpose: 'reroute', createdBy: dispatcherId, active: true });
    // An urgent session in the charging plan that never moves.
    const urgent = (await ChargingSession.findOne({ vanId: 'EV-12', urgent: true, status: 'planned' }).lean())!;
    expect(urgent).toMatchObject({ reason: 'low', incidentCode: inc.code, movable: false, source: 'urgent' });
    expect(urgent.label).toMatch(/ · low$/);
    expect(rt.ingest.positions().find((p) => p.id === 'EV-12')!.status).toBe('watch');
  }, 150_000);

  it('Start navigation in the Driver app confirms the push as "driver app" (EXT-DRV-04)', async () => {
    const drv = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: cookie(driverId, 'driver', 'EV-07') } });
    sockets.push(drv);
    await until(() => drv.connected, 5_000, 50);
    await Push.create({ pushId: 'P-drv-1', vanId: 'EV-07', kind: 'message', sentAt: new Date(nowMs() - 1500) });
    const reply = await drv.timeout(3000).emitWithAck('driver:ack', { pushId: 'P-drv-1', device: 'ignored' });
    expect(reply).toMatchObject({ ok: true, firstAck: true });
    const p = (await Push.findOne({ pushId: 'P-drv-1' }).lean())!;
    expect(p.firstAckDevice).toBe('driver app');
    expect(p.firstAckAt!.getTime() - p.sentAt.getTime()).toBeGreaterThanOrEqual(1500);
    // Another van's push is refused.
    await Push.create({ pushId: 'P-drv-2', vanId: 'EV-12', kind: 'message', sentAt: clock.now() });
    expect(await drv.timeout(3000).emitWithAck('driver:ack', { pushId: 'P-drv-2', device: 'x' })).toEqual({ ok: false });
  });
});

describe('module ⑤ decisions', () => {
  it('discharge and voltage-sag detections go on the van timeline only, never the incident list', async () => {
    const before = await Incident.countDocuments();
    rt.bus.emit('detection', { kind: 'voltage_sag', v: 'EV-16', at: nowMs(), facts: { metric: 'sagPerKw', z: 3.4, ruleZ: 3, mode: 'drive', baseline: 'van', kw: 6, spd: 30 } });
    expect(await until(async () => !!(await VanEvent.findOne({ v: 'EV-16', type: 'voltage_sag' }).lean()), 5_000)).toBe(true);
    expect(await Incident.countDocuments()).toBe(before);
    expect((await VanEvent.findOne({ v: 'EV-16', type: 'voltage_sag' }).lean())!.data).toMatchObject({ z: 3.4, open: true });
    rt.bus.emit('detectionCleared', { kind: 'voltage_sag', v: 'EV-16', at: nowMs(), reason: 'back in its normal range' });
    expect(await until(async () => (await VanEvent.findOne({ v: 'EV-16', type: 'voltage_sag' }).lean())!.data.open === false, 5_000)).toBe(true);
    expect(rt.incidents.attention('EV-16')).toBe(null);
  });

  it('messaging the driver acknowledges their open report; a work order from it resolves it and links the order', async () => {
    const r = await request(app).post('/api/driver/reports').set('Cookie', cookie(driverId, 'driver', 'EV-07')).send({ type: 'Tyre or brakes', note: 'Brakes squeal' }).expect(200);
    const code = r.body.incidentCode as string;
    expect(await rt.incidents.acknowledgeReports('EV-07', { id: dispatcherId, name: 'Priya Nair' })).toContain(code);
    let inc = (await Incident.findOne({ code }).lean())!;
    expect(inc.state).toBe('open');
    expect(inc.managedBy).toBe('dispatcher');
    expect((inc.facts as { acknowledgedBy: string }).acknowledgedBy).toBe('Priya Nair');
    expect(inc.events.map((e) => e.text)).toContain('Report acknowledged');
    // Acknowledging again changes nothing.
    expect(await rt.incidents.acknowledgeReports('EV-07', { id: dispatcherId, name: 'Priya Nair' })).not.toContain(code);
    await rt.incidents.resolveReportByWorkOrder(code, 'WO-0193', { id: dispatcherId, name: 'Priya Nair' });
    inc = (await Incident.findOne({ code }).lean())!;
    expect(inc).toMatchObject({ state: 'resolved', resolution: 'Work order WO-0193 created' });
    expect((inc.facts as { workOrderCode: string }).workOrderCode).toBe('WO-0193');
    await expect(rt.incidents.resolveReportByWorkOrder(code, 'WO-0194', { id: dispatcherId, name: 'Priya Nair' })).rejects.toMatchObject({ code: 'STATE_CHANGED' });
  });
});

describe('DEMO_MODE off (module ⑪): no demo behaviour at all', () => {
  it('no Shift + O endpoint, no auto-inject on Command, no reset, no demo time on the injected incident', async () => {
    expect(rt.demo).toBe(null);
    await request(app).post('/api/demo/inject').set('Cookie', cookie(dispatcherId, 'dispatcher')).send({}).expect(404);
    const jti = 'jti-demo-off';
    await Login.create({ jti, userId: new Types.ObjectId(dispatcherId), method: 'password', remember: false, createdAt: clock.now(), expiresAt: new Date(nowMs() + 3_600_000) });
    const tok = jwt.sign({ sub: dispatcherId, role: 'dispatcher', jti }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });
    const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: `${SESSION_COOKIE}=${tok}` } });
    sockets.push(s);
    expect(await until(() => s.connected, 5_000, 50)).toBe(true);
    s.emit('command:opened', {});
    await wait(1_500);
    expect((await Login.findOne({ jti }).lean())!.autoInjectDone).toBe(false);
    expect(await Audit.countDocuments({ action: { $in: ['demo.inject', 'demo.reset'] } })).toBe(0);
    expect(await DemoState.countDocuments()).toBe(0);
    // The module ⑤ run injected a fault directly: it ran in real time, and says so.
    const inc = (await Incident.findOne({ injected: true }).lean())!;
    expect((inc.facts as { demoPace?: unknown }).demoPace).toBeUndefined();
    expect(inc.events.some((e) => e.kind === 'note' && /Demo time/.test(e.text))).toBe(false);
    // Its estimated arrival stayed in real time: the route implies a road speed, not 30×.
    const route = (await Route.findOne({ routeId: inc.reroute!.routeId! }).lean())!;
    expect(route.lengthM / 1000 / ((route.etaAt.getTime() - route.startedAt.getTime()) / 3_600_000)).toBeLessThan(120);
    const d = await request(app).get(`/api/incidents/${inc.code}`).set('Cookie', cookie(dispatcherId, 'dispatcher')).expect(200);
    expect(d.body.policyText).toBe('Injected demo fault');
  }, 20_000);
});

describe('resolved list items use short phrases, as the design list (visual review, 22 Dec 2026)', () => {
  it('maps the long resolutions to the short forms and keeps short ones', () => {
    expect(shortResolution('Charge back above the threshold')).toBe('topped up');
    expect(shortResolution('Temperature back to normal')).toBe('back to normal');
    expect(shortResolution('Cooling restored, pack back to normal')).toBe('cooling restored');
    expect(shortResolution('Work order WO-0193 created')).toBe('work order WO-0193');
    expect(shortResolution('Signal restored')).toBe('signal restored');
    expect(shortResolution(null)).toBe('resolved');
  });
  it('the list line uses it; the resolution itself is unchanged', () => {
    const src = { code: 'INC-2410', vanId: 'EV-21', type: 'low_charge', severity: 'warning', state: 'resolved', managedBy: 'autopilot', openedAt: new Date(), resolution: 'Charge back above the threshold' };
    const item = listItem(src as unknown as Parameters<typeof listItem>[0]);
    expect(item.sub).toBe('EV-21 · topped up');
    expect(item.status).toBe('Resolved by Autopilot');
    expect(src.resolution).toBe('Charge back above the threshold');
  });
});
