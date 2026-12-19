import { createServer, type Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import request from 'supertest';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demoTimeNote, unproject } from '@greenfleet/shared';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/core/auth.js';
import { runningClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Audit } from '../src/models/audit.js';
import { User } from '../src/models/user.js';
import { Login } from '../src/modules/auth/model.js';
import { Bay, Charger } from '../src/modules/chargers/model.js';
import { DEMO_STATE_ID, DemoState, DemoVan } from '../src/modules/demo/model.js';
import { DEMO_MODULE } from '../src/modules/demo/service.js';
import { Incident } from '../src/modules/incidents/model.js';
import { PACE_NOTE } from '../src/modules/incidents/service.js';
import { Van } from '../src/modules/vans/model.js';
import { ChargingService } from '../src/modules/charging/service.js';
import { DEFAULT_RULES } from '../src/modules/rules/model.js';
import { Push } from '../src/modules/incidents/model.js';
import { Route } from '../src/modules/ops/model.js';
import { DEMO_KEEP } from '../src/modules/ops/operations.js';
import { ChargingSession } from '../src/modules/charging/model.js';
import { startRuntime, type Runtime } from '../src/runtime.js';
import { gid, seedWorld, type World } from './fixtures/world.js';
import { startTestDb } from './mongo.js';

/**
 * Module ⑪ end to end with DEMO_MODE on, on the real simulator, broker and pipeline: two
 * dispatchers open Command at the same moment → one real injection on EV-07 (while it drives) →
 * the detector and Autopilot run unchanged → demo time 30× on EV-07 only, marked in the timeline,
 * the policy line and the methodology → Shift + O refused while the incident is open → a simulator
 * reconnect re-applies the fault and the pacing → the daily reset closes it ("Demo reset"),
 * audited. The rules themselves (cooldowns, waits, schedule, restart) are in demo.test.ts.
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
const dispatchers: string[] = [];
let driverId: string;
const log = createMemoryLogger();
const sockets: Socket[] = [];
const seen: { event: string; payload: unknown }[] = [];

const clock = runningClock('2030-03-13T07:00:00+05:30');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms: number, step = 200): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(step);
  }
  return false;
}
const token = (sub: string, role: 'dispatcher' | 'driver', jti: string, vanId?: string) =>
  jwt.sign({ sub, role, ...(vanId ? { vanId } : {}), jti }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });
const cookie = (sub: string, role: 'dispatcher' | 'driver', vanId?: string) => `${SESSION_COOKIE}=${token(sub, role, new Types.ObjectId().toString(), vanId)}`;
const ts = (code: string) => rt.ingest.vans.get(code)?.last.ts ?? null;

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
  for (const [n, email] of [['Priya Nair', 'priya@test.local'], ['Rahul Mehta', 'rahul@test.local']] as const) {
    dispatchers.push(String((await User.create({ orgId: world.orgId, email, name: n, role: 'dispatcher' }))._id));
  }
  const ev07 = (await Van.findOne({ code: 'EV-07' }).lean())!;
  driverId = String((await User.create({ _id: ev07.driverId!, orgId: world.orgId, email: 'arjun@test.local', name: 'Arjun Verma', role: 'driver', vanId: ev07._id }))._id);

  app = createApp({
    env: { NODE_ENV: 'test', CLIENT_ORIGIN: 'http://localhost:5173', STORAGE_LIMIT_MB: 512 } as never,
    log, version: 'test', auth: { jwtSecret: SECRET }, apiLimitPerMin: 10_000,
    incidents: () => rt?.incidents ?? null, carbon: () => rt?.carbon ?? null, demo: () => rt?.demo ?? null,
  });
  http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  port = (http.address() as { port: number }).port;
  rt = await startRuntime({
    http, log, clock,
    mqtt: { bind: '127.0.0.1', port: 0, user: 'simulator', pass: PASS },
    jwtSecret: SECRET, deviceToken: DEVICE, clientOrigin: 'http://localhost:5173', aroundTheClock: true, seed: 'demo',
    demo: { enabled: true, timing: { autoDelayMs: 300 } },
    simulator: { mongoUri: db.uri, serverUrl: `http://127.0.0.1:${port}`, seed: 'incidents-sim', phoneDelayMs: () => 400 },
  });
  await until(() => rt.ingest.vans.size === world.vans.length && rt.chargerStatus.hubIds().length === 2, 20_000);
  await request(app).put('/api/org/autopilot').set('Cookie', cookie(dispatchers[0]!, 'dispatcher')).send({ enabled: true }).expect(200);
}, 300_000);

afterAll(async () => {
  for (const s of sockets) s.disconnect();
  await rt?.stop();
  await db?.stop();
}, 60_000);

describe('DEMO_MODE on, end to end', () => {
  let code = '';

  it('a first start after 03:00 runs that day\'s reset (nothing to reset), audited once', async () => {
    expect(await until(async () => (await Audit.countDocuments({ action: 'demo.reset' })) === 1, 5_000)).toBe(true);
    const a = (await Audit.findOne({ action: 'demo.reset' }).lean())!;
    expect(a.after).toEqual({ day: '2030-03-13', incidents: [], faults: [], paced: [], restored: [], vansRemoved: [] });
    expect((await DemoState.findById(DEMO_STATE_ID).lean())!.lastResetDay).toBe('2030-03-13');
  });

  it('two dispatchers open Command at the same moment: one real injection on EV-07, while it drives', async () => {
    expect(await until(() => (rt.ingest.vans.get('EV-07')?.last.spd ?? 0) > 3 && !rt.ops.initialisingFleet, 60_000)).toBe(true);
    const jtis = ['jti-priya', 'jti-rahul'];
    for (const [i, jti] of jtis.entries()) {
      await Login.create({ jti, userId: new Types.ObjectId(dispatchers[i]), method: 'demo', remember: false, createdAt: clock.now(), expiresAt: new Date(clock.now().getTime() + 3_600_000) });
      const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: `${SESSION_COOKIE}=${token(dispatchers[i]!, 'dispatcher', jti)}` } });
      s.onAny((event: string, payload: unknown) => {
        if (event === 'demo:pace') seen.push({ event, payload });
      });
      sockets.push(s);
    }
    expect(await until(() => sockets.every((s) => s.connected), 5_000, 50)).toBe(true);
    for (const s of sockets) s.emit('command:opened', {});
    expect(await until(async () => (await Audit.countDocuments({ action: 'demo.inject' })) === 1, 130_000, 200)).toBe(true);
    // Both reload Command: still once per sign-in.
    for (const s of sockets) s.emit('command:opened', {});
    await wait(1_500);
    expect(await Audit.countDocuments({ action: 'demo.inject' })).toBe(1);
    expect(rt.faults.isInjected('EV-07')).toBe(true);
    expect(rt.faults.vans()).toEqual(['EV-07']);
    for (const jti of jtis) expect((await Login.findOne({ jti }).lean())!.autoInjectDone).toBe(true);
    const a = (await Audit.findOne({ action: 'demo.inject' }).lean())!;
    expect(a).toMatchObject({ actor: { type: 'system' }, target: { type: 'van', id: 'EV-07' }, after: { source: 'auto', module: DEMO_MODULE + 1 } });
    expect(dispatchers).toContain((a.after as { signedInUser: string }).signedInUser);
    expect(await DemoVan.findOne({ v: 'EV-07' }).lean()).toMatchObject({ fault: { module: DEMO_MODULE } });
  }, 200_000);

  it('the pipeline runs unchanged; then demo time 30× on EV-07 only, in the timeline, the policy line and the methodology', async () => {
    expect(await until(async () => !!(await Incident.findOne({ vanId: 'EV-07', type: 'battery_heat' }).lean()), 120_000, 500)).toBe(true);
    code = (await Incident.findOne({ vanId: 'EV-07', type: 'battery_heat' }).lean())!.code;
    expect(await until(async () => !!((await Incident.findOne({ code }).lean())!.facts as { demoPace?: unknown }).demoPace, 15_000)).toBe(true);
    const inc = (await Incident.findOne({ code }).lean())!;
    expect(inc).toMatchObject({ injected: true, managedBy: 'autopilot', state: 'open' });
    expect(inc.reroute?.routeId).toBeTruthy();
    const pace = (inc.facts as { demoPace: { scale: number; from: Date; to: Date | null } }).demoPace;
    expect(pace).toMatchObject({ scale: 30, to: null });
    // From the reroute: the note sits right after it in the timeline.
    const note = inc.events.find((e) => e.kind === 'note' && e.text === PACE_NOTE.on.text)!;
    expect(note.sub).toBe(PACE_NOTE.on.sub);
    expect(new Date(note.at).getTime()).toBeGreaterThanOrEqual(new Date(inc.events.find((e) => e.kind === 'reroute')!.at).getTime());
    // The decision time is a real measurement, not scaled.
    const dms = (inc.facts as { decisionMs: number }).decisionMs;
    expect(Number.isFinite(dms) && dms > 0).toBe(true); // recorded, unscaled; the 2 s bound is in decision-time.slow.test.ts
    const d = await request(app).get(`/api/incidents/${code}`).set('Cookie', cookie(dispatchers[0]!, 'dispatcher')).expect(200);
    expect(d.body.policyText).toBe('Injected demo fault · demo time 30×');
    // Only the incident van runs on demo time.
    expect(await until(() => ts('EV-07') === 30, 10_000)).toBe(true);
    for (const [v, l] of rt.ingest.vans) if (v !== 'EV-07') expect(l.last.ts).toBe(1);
    expect(seen).toContainEqual({ event: 'demo:pace', payload: { vanId: 'EV-07', scale: 30 } });
    // The estimated arrival is rescaled to demo time everywhere: the push, the
    // "planned" row, the route and the charging session agree, and imply a 30× speed.
    const paced = (await Incident.findOne({ code }).lean())!;
    const planned = paced.events.find((e) => e.kind === 'planned')!;
    const push = (await Push.findOne({ pushId: paced.reroute!.pushId! }).lean())!;
    expect((push.payload as { route: { arriveAt: string } }).route.arriveAt).toBe(new Date(planned.at).toISOString());
    const route = (await Route.findOne({ routeId: paced.reroute!.routeId! }).lean())!;
    const kmh = (r: { lengthM: number; startedAt: Date; etaAt: Date }) => r.lengthM / 1000 / ((r.etaAt.getTime() - r.startedAt.getTime()) / 3_600_000);
    expect(kmh(route)).toBeGreaterThan(150); // 30× a city speed; at 1× it stays under 120 km/h
    expect(Math.abs(new Date(planned.at).getTime() - route.etaAt.getTime())).toBeLessThan(60_000);
    const session = (await ChargingSession.findOne({ incidentCode: code, source: 'urgent' }).lean())!;
    expect(session.plannedStart!.getTime()).toBeGreaterThanOrEqual(new Date(planned.at).getTime());
    expect(session.plannedStart!.getTime() - new Date(planned.at).getTime()).toBeLessThan(60 * 60_000);
    expect(await DemoVan.findOne({ v: 'EV-07' }).lean()).toMatchObject({ pace: 30 });
    const carbon = await request(app).get('/api/carbon').set('Cookie', cookie(dispatchers[0]!, 'dispatcher')).expect(200);
    // The design's four cards stay; demo time is one line inside the card.
    expect(carbon.body.factors).toHaveLength(4);
    expect(carbon.body.methodNotes).toEqual([demoTimeNote(30)]);
  }, 160_000);

  it('Shift + O is refused while the overheating incident is open; dispatchers only; bad input 400', async () => {
    const r = await request(app).post('/api/demo/inject').set('Cookie', cookie(dispatchers[1]!, 'dispatcher')).send({ vanCode: 'EV-03' }).expect(409);
    expect(r.body.error.code).toBe('INCIDENT_OPEN');
    await request(app).post('/api/demo/inject').send({}).expect(401);
    await request(app).post('/api/demo/inject').set('Cookie', cookie(driverId, 'driver', 'EV-07')).send({}).expect(403);
    await request(app).post('/api/demo/inject').set('Cookie', cookie(dispatchers[1]!, 'dispatcher')).send({ vanCode: 'EV7' }).expect(400);
    expect(await Audit.countDocuments({ action: 'demo.inject' })).toBe(1);
  });

  it('a simulator reconnect re-applies the fault and the demo time to EV-07 only', async () => {
    const mark = log.lines.length;
    expect(rt.broker.disconnectSimulator()).toBe(1);
    expect(await until(() => log.lines.slice(mark).some((l) => l.msg === 'demo fault re-applied after simulator re-init' && l.van === 'EV-07'), 30_000)).toBe(true);
    // Written after the fault's line, once one more command is sent: wait for it too (it raced under load).
    expect(await until(() => log.lines.slice(mark).some((l) => l.msg === 'demo pacing re-applied after simulator re-init' && l.van === 'EV-07' && l.scale === 30), 10_000)).toBe(true);
    expect(await until(() => ts('EV-07') === 30, 15_000)).toBe(true);
    for (const [v, l] of rt.ingest.vans) if (v !== 'EV-07') expect(l.last.ts).toBe(1);
    expect((await Incident.findOne({ code }).lean())!.state).toBe('open');
  }, 60_000);

  it('the daily reset closes it with "Demo reset", clears the fault, returns EV-07 to normal time, audited', async () => {
    const out = await rt.demo!.reset();
    expect(out.incidents).toEqual([code]);
    expect(out.faults).toEqual(['EV-07']);
    const inc = (await Incident.findOne({ code }).lean())!;
    expect(inc).toMatchObject({ state: 'resolved', resolution: 'Demo reset' });
    expect((inc.facts as { demoPace: { to: Date | null } }).demoPace.to).not.toBe(null);
    const kinds = inc.events.map((e) => `${e.kind}:${e.text}`);
    expect(kinds.slice(-2)).toEqual([`note:${PACE_NOTE.off.text}`, 'resolved:Resolved']);
    expect(rt.faults.vans()).toEqual([]);
    expect(await DemoVan.countDocuments()).toBe(0);
    expect(await until(() => ts('EV-07') === 1, 10_000)).toBe(true);
    expect(await until(() => seen.some((s) => (s.payload as { scale: number }).scale === 1), 2_000)).toBe(true);
    const a = (await Audit.findOne({ action: 'demo.reset' }).sort({ at: -1 }).lean())!;
    expect(a.after).toMatchObject({ incidents: [code], faults: ['EV-07'] });
    const d = await request(app).get(`/api/incidents/${code}`).set('Cookie', cookie(dispatchers[0]!, 'dispatcher')).expect(200);
    expect(d.body.policyText).toBe('Injected demo fault · demo time 30×'); // it did run on demo time
  }, 30_000);

  it('the daily reset also restores what a demo session may change and removes the vans it added', async () => {
    const user = { id: dispatchers[0]!, name: 'Visitor', requestId: null };
    await rt.rulesService.save([{ key: 'battery_heat', enabled: true, action: 'alert', params: { z: 2.5 } }, { key: 'idle', enabled: false, params: {} }], user);
    await rt.incidents.setAutopilot(false, user);
    await rt.charging.setSmart(false, user);
    await rt.charging.setPolicy({ ...rt.charging.getPolicy(), targetPct: 60 }, user);
    const { van } = await rt.vanService.add({ plate: 'UP16 EV 7101', model: 'Tata Ace EV', driverId: null }, { id: dispatchers[0]!, requestId: null, demo: true });
    expect(await until(() => rt.ingest.vans.has(van.code), 15_000)).toBe(true);

    const out = await rt.demo!.reset();
    expect(out.restored).toEqual(['alert rules', 'autopilot', 'smart charging', 'charging policy']);
    expect(out.vansRemoved).toEqual([van.code]);
    expect(JSON.stringify((await rt.rulesService.list()).rules)).toBe(JSON.stringify(DEFAULT_RULES));
    expect(rt.incidents.autopilotState.enabled).toBe(true);
    expect(rt.charging.smart()).toBe(true);
    expect(rt.charging.getPolicy()).toEqual(ChargingService.defaultPolicy(8, rt.charging.bayPowerKw));
    expect(await Van.exists({ code: van.code })).toBeNull();
    expect(rt.ops.vans.has(van.code)).toBe(false);
    expect(rt.ingest.vans.has(van.code)).toBe(false);
    // Each restore is audited as the system, and the reset lists them.
    const ap = (await Audit.findOne({ action: 'org.autopilot' }).sort({ at: -1 }).lean())!;
    expect(ap.actor).toEqual({ type: 'system', id: null });
    const a = (await Audit.findOne({ action: 'demo.reset' }).sort({ at: -1 }).lean())!;
    expect(a.after).toMatchObject({ restored: out.restored, vansRemoved: [van.code] });
    // A second run has nothing left to restore.
    expect(await rt.demo!.reset()).toMatchObject({ restored: [], vansRemoved: [] });
  }, 40_000);
  it('EV-07 kept on delivery trips: charging at a bay when a dispatcher signs in, it drives within seconds and the overheat is injected at once', async () => {
    // EV-07 plugged in at a depot bay (operations' own charge step), the last injection long ago.
    const opsAny = rt.ops as unknown as { serial(c: string, f: () => Promise<void>): Promise<void>; requestBay(ov: unknown): Promise<void>; vans: Map<string, unknown> };
    await opsAny.serial('EV-07', () => opsAny.requestBay(opsAny.vans.get('EV-07')));
    expect(await until(() => !!rt.ingest.vans.get('EV-07')?.plugged && (rt.ingest.vans.get('EV-07')?.last.spd ?? 1) < 1, 15_000)).toBe(true);
    expect(rt.ops.phases()['EV-07']).toBe('charging');
    const bay = (await Bay.findOne({ state: 'charging', vanId: (await Van.findOne({ code: 'EV-07' }).lean())!._id }).lean())!;
    expect(bay).toBeTruthy();
    await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { lastInjectAt: null } });
    // The demo only injects when no overheating incident is open anywhere. EV-07's
    // pack is still hot from the first injection, and a busy machine can see its alarm re-open as a
    // real (non-injected) incident: wait until none is open, as a visitor would find it.
    expect(await until(() => !rt.incidents.heatIncidentOpen(), 180_000, 500)).toBe(true);
    const before = await Audit.countDocuments({ action: 'demo.inject' });

    const jti = 'jti-keep-driving';
    await Login.create({ jti, userId: new Types.ObjectId(dispatchers[0]), method: 'demo', remember: false, createdAt: clock.now(), expiresAt: new Date(clock.now().getTime() + 3_600_000) });
    const s = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: `${SESSION_COOKIE}=${token(dispatchers[0]!, 'dispatcher', jti)}` } });
    sockets.push(s);
    expect(await until(() => s.connected, 5_000, 50)).toBe(true);
    const t0 = Date.now();
    s.emit('command:opened', {});
    // Driving within seconds: on a delivery trip, unplugged, its bay freed.
    // At most one hand-over first: a van standing at its next drop delivers it (DEMO_KEEP.dwellS, 20 s), then drives.
    const drove = await until(() => (rt.ingest.vans.get('EV-07')?.last.spd ?? 0) > 1 && !rt.ingest.vans.get('EV-07')?.plugged, (DEMO_KEEP.dwellS + 10) * 1000, 100);
    if (!drove) console.info('[keep-driving] NOT DRIVING', JSON.stringify({ phase: rt.ops.phases()['EV-07'], live: rt.ingest.vans.get('EV-07')?.last, logs: log.lines.filter((l) => l.van === 'EV-07' || String(l.msg).startsWith('demo')).slice(-12) }));
    expect(drove).toBe(true);
    const drivingAfterS = (Date.now() - t0) / 1000;
    expect(rt.ops.phases()['EV-07']).toBe('trip');
    // EV-07 no longer holds the bay (another van waiting may take it at once).
    const ev07 = (await Van.findOne({ code: 'EV-07' }).lean())!._id;
    expect(String((await Bay.findOne({ n: bay.n }).lean())!.vanId ?? '')).not.toBe(String(ev07));
    expect(await Bay.countDocuments({ vanId: ev07 })).toBe(0);
    expect(log.lines.some((l) => l.msg === 'demo van dispatched' && l.van === 'EV-07' && l.was === 'charging')).toBe(true);
    // The injection follows at once (auto delay here 300 ms). The incident then opens as the
    // detector sees it: this fixture has no seeded baselines, so by the
    // absolute guard (about 2.5 min from a cool pack), with room for one simulator reconnect, which
    // re-initialises the van and restarts the heating (the 60 s card on the seeded data is Playwright's).
    expect(await until(async () => (await Audit.countDocuments({ action: 'demo.inject' })) === before + 1, (DEMO_KEEP.dwellS + 15) * 1000, 200)).toBe(true);
    const injectedAfterS = (Date.now() - t0) / 1000;
    const opened = await until(() => rt.incidents.heatIncidentOpen(), 240_000, 200);
    if (!opened) console.info('[keep-driving] DIAG', JSON.stringify({ det: rt.detector.state('EV-07'), live: rt.ingest.vans.get('EV-07')?.last, phase: rt.ops.phases()['EV-07'], plans: log.lines.filter((l) => l.msg === 'charging plan' || l.msg?.toString().startsWith('simulator fell')).map((l) => `${l.t} ${l.reason ?? ''} ${l.ms ?? l.skipped}`), logs: log.lines.slice(-25).map((l) => `${l.t} ${l.msg} ${l.van ?? ''}`) }));
    expect(opened).toBe(true);
    console.info(`[keep-driving] EV-07 driving ${drivingAfterS.toFixed(1)} s after Command opened; injected at ${injectedAfterS.toFixed(1)} s; incident at ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }, 520_000);
});
