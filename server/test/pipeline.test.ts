import { createServer, type Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pipelineSchema, project, unproject } from '@greenfleet/shared';
import { runningClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Types } from 'mongoose';
import { Bay, Charger } from '../src/modules/chargers/model.js';
import { Org } from '../src/models/org.js';
import { Van } from '../src/modules/vans/model.js';
import { DayPlan, Route } from '../src/modules/ops/model.js';
import { TelemetryRaw } from '../src/modules/telemetry/model.js';
import { Push } from '../src/modules/incidents/model.js';
import { SESSION_COOKIE } from '../src/realtime/io.js';
import { startRuntime, type Runtime } from '../src/runtime.js';
import { gid, seedWorld, type World } from './fixtures/world.js';
import { HUB_POWER_WHEN_UNKNOWN_KW } from '@greenfleet/shared';
import { startTestDb } from './mongo.js';

/**
 * Module ② end to end: simulator → MQTT (aedes, ACL) → ingest → MongoDB, operations →
 * commands → simulator, and socket.io out to a dispatcher, for ~15 s of real time.
 */

const SECRET = 'test-jwt-secret-'.padEnd(40, 'x');
const DEVICE = 'device-token-'.padEnd(32, 'd');
const PASS = 'mqtt-pass-'.padEnd(20, 'p');

let db: Awaited<ReturnType<typeof startTestDb>>;
let http: Server;
let port: number;
let rt: Runtime;
let world: World;
let hubsAtFirstVan = -1;
const log = createMemoryLogger();
const sockets: Socket[] = [];

/** Fixed clock: every run starts on Wed 13 Mar 2030, 07:00 IST and runs with real time, so time-of-day behaviour (air temperature, shifts, tariff) is the same on every run. */
const clock = runningClock('2030-03-13T07:00:00+05:30');
const nowMs = () => clock.now().getTime();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(200);
  }
  return false;
}

function client(opts: { cookie?: string; auth?: Record<string, string> }): Socket {
  const s = ioClient(`http://127.0.0.1:${port}`, {
    transports: ['websocket'],
    reconnection: false,
    ...(opts.cookie ? { extraHeaders: { cookie: opts.cookie } } : {}),
    ...(opts.auth ? { auth: opts.auth } : {}),
  });
  sockets.push(s);
  return s;
}

beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
  world = await seedWorld();
  // Module ②'s rules: vans charge as they return (unmanaged). Smart scheduling (module ⑧) has its own test.
  await Org.updateOne({ _id: world.orgId }, { $set: { 'smartCharging.enabled': false } });
  // Two public chargers on the grid (module ④): real-shaped records, unknown power.
  for (const [i, node] of [gid(6, 6), gid(10, 3)].entries()) {
    const nd = rt0Node(node);
    await Charger.create({
      orgId: world.orgId, source: 'osm', sourceId: `node/${900 + i}`, name: `Test Hub ${i + 1}`, displayName: `Test Hub ${i + 1} · Test Nagar`,
      lat: nd.lat, lon: nd.lon, x: nd.x, y: nd.y, nodeId: node, snapM: 0, connectors: 2, powerKw: null, licence: 'ODbL', seededAt: new Date(),
    });
  }
  http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  port = (http.address() as { port: number }).port;
  rt = await startRuntime({
    http, log, clock,
    mqtt: { bind: '127.0.0.1', port: 0, user: 'simulator', pass: PASS },
    jwtSecret: SECRET, deviceToken: DEVICE, clientOrigin: 'http://localhost:5173', aroundTheClock: true, seed: 'pipeline',
    simulator: { mongoUri: db.uri, serverUrl: `http://127.0.0.1:${port}`, seed: 'pipeline-sim', phoneDelayMs: () => 50 },
  });
  // Hubs known when the first telemetry arrives, < 10 s after start (the periodic snapshot).
  const t0 = Date.now();
  while (rt.ingest.vans.size === 0 && Date.now() - t0 < 10_000) await wait(50);
  hubsAtFirstVan = rt.chargerStatus.hubIds().length;
}, 300_000);

function rt0Node(id: number) {
  const r = Math.floor((id - 500_000) / 100);
  const c = (id - 500_000) % 100;
  const x = 2000 + c * 120;
  const y = 1500 + r * 120;
  return { x, y, ...unprojectXY(x, y) };
}
function unprojectXY(x: number, y: number) {
  return unproject(x, y);
}

afterAll(async () => {
  for (const s of sockets) s.disconnect();
  await rt?.stop();
  await db?.stop();
}, 60_000);

describe('module ② pipeline (simulator → MQTT → ingest → ops → socket.io)', () => {
  it('initialises every van and receives 1 Hz telemetry from all of them', async () => {
    expect(await until(() => rt.ingest.vans.size === world.vans.length, 10_000)).toBe(true);
    const p = rt.pipeline();
    expect(p).toMatchObject({ broker: true, simulator: 'online', vansReporting: world.vans.length, invalid: 0 });
    // The simulator gate for per-van "Telemetry delayed": checks resume 2 min after it came online.
    expect(Date.parse(p.vanDelayChecksFrom!) - Date.parse(p.simulatorSince!)).toBe(120_000);
    expect(pipelineSchema.parse(p)).toEqual(p);
  }, 20_000);

  it('plans deliveries, sends routes and assigns depot bays', async () => {
    // Drivers on the road get a plan and an active drops route; low vans at the depot get a bay.
    expect(await until(async () => (await Route.countDocuments({ active: true })) >= 3, 15_000)).toBe(true);
    const plans = await DayPlan.find().lean();
    expect(plans.length).toBeGreaterThanOrEqual(2);
    for (const p of plans) {
      expect(p.drops.length).toBeGreaterThanOrEqual(15);
      expect(p.drops.length).toBeLessThanOrEqual(20);
    }
    const routes = await Route.find({ active: true }).lean();
    for (const r of routes) {
      expect(r.geom!.length).toBeGreaterThan(1);
      expect(r.lengthM).toBeGreaterThan(0);
      expect(r.etaAt.getTime()).toBeGreaterThan(r.startedAt.getTime());
    }
    // EV-16 (22 %) and EV-09 (46 %, no driver) start at the depot and need charge.
    expect(await until(async () => (await Bay.countDocuments({ state: 'charging' })) === 2, 15_000)).toBe(true);
    expect(await until(() => rt.ingest.counts().charging === 2, 10_000)).toBe(true);
    expect(rt.ops.phases()['EV-16']).toBe('charging');
    // EXT-SIM-03: never two vans in one bay, never one van in two bays.
    const taken = (await Bay.find({ vanId: { $ne: null } }).lean()).map((b) => String(b.vanId));
    expect(new Set(taken).size).toBe(taken.length);
  }, 40_000);

  it('adds a new van to the running simulation within 10 s (EXT-SIM-05)', async () => {
    await Van.create({
      orgId: world.orgId, code: 'EV-31', plate: 'UP16 T 9999', model: 'Tata Ace EV', capacityKwh: 21.3,
      driverId: new Types.ObjectId(), inServiceSince: new Date(), odoKmAtSeed: 0,
    });
    const t0 = Date.now();
    await rt.ops.addVan('EV-31');
    expect(await until(() => rt.ingest.vans.has('EV-31'), 10_000)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(rt.ingest.vans.get('EV-31')!.last.soc).toBe(100);
    world.vans.push({ code: 'EV-31', driver: true });
  }, 20_000);

  it('streams positions to a dispatcher within 2 s; drivers and phones are scoped', async () => {
    const dispatcherToken = jwt.sign({ sub: 'u1', role: 'dispatcher' }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });
    const dispatcher = client({ cookie: `${SESSION_COOKIE}=${dispatcherToken}` });
    const t0 = Date.now();
    const first = await new Promise<{ id: string; x: number; y: number; status: string }[]>((resolve, reject) => {
      dispatcher.once('fleet:positions', resolve);
      dispatcher.once('connect_error', reject);
      setTimeout(() => reject(new Error('no positions within 2 s')), 2000);
    });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(first.map((p) => p.id).sort()).toEqual(world.vans.map((v) => v.code).sort());

    // A dispatcher can watch one van's live tiles.
    dispatcher.emit('van:watch', { vanId: 'EV-07' });
    const tile = await new Promise<{ id: string; soc: number; mt: number[] }>((resolve) => dispatcher.once('van:update', resolve));
    expect(tile.id).toBe('EV-07');
    expect(tile.mt).toHaveLength(12);

    // A driver gets only their own van; no fleet positions.
    const driverToken = jwt.sign({ sub: 'u2', role: 'driver', vanId: 'EV-12' }, SECRET, { algorithm: 'HS256', expiresIn: '1h' });
    const driver = client({ cookie: `${SESSION_COOKIE}=${driverToken}` });
    let driverSawFleet = false;
    driver.on('fleet:positions', () => (driverSawFleet = true));
    const own = await new Promise<{ id: string }>((resolve) => driver.once('van:update', resolve));
    expect(own.id).toBe('EV-12');

    // Bad credentials are refused.
    const forged = jwt.sign({ sub: 'x', role: 'dispatcher' }, 'another-secret-'.padEnd(40, 'z'));
    for (const bad of [client({ cookie: `${SESSION_COOKIE}=${forged}` }), client({ auth: { deviceToken: 'wrong', vanCode: 'EV-07', device: 'x' } }), client({})]) {
      const err = await new Promise<Error>((resolve) => bad.once('connect_error', resolve));
      expect(err.message).toBe('unauthorized');
    }

    // A device-token phone acknowledges a push for its own van only; the device name comes from
    // its token, not the payload; the first confirmation is the timed one (module ⑤).
    await Push.create({ pushId: 'p-1', vanId: 'EV-03', kind: 'message', sentAt: clock.now() });
    await Push.create({ pushId: 'p-2', vanId: 'EV-07', kind: 'message', sentAt: clock.now() });
    const phone = client({ auth: { deviceToken: DEVICE, vanCode: 'EV-03', device: 'test phone' } });
    const reply = await phone.timeout(2000).emitWithAck('driver:ack', { pushId: 'p-1', device: 'spoofed name' });
    expect(reply).toMatchObject({ ok: true, firstAck: true });
    expect(await phone.timeout(2000).emitWithAck('driver:ack', { pushId: 'p-1', device: 'x' })).toMatchObject({ ok: true, firstAck: false });
    expect(await phone.timeout(2000).emitWithAck('driver:ack', { pushId: 'p-2', device: 'x' })).toEqual({ ok: false });
    const p1 = (await Push.findOne({ pushId: 'p-1' }).lean())!;
    expect(p1.firstAckDevice).toBe('test phone');
    expect(p1.acks).toHaveLength(2);
    expect((await Push.findOne({ pushId: 'p-2' }).lean())!.acks).toHaveLength(0);
    await wait(1200);
    expect(driverSawFleet).toBe(false);
  }, 20_000);

  it('persists ≥ 99 % of received telemetry, and every position is on a road', async () => {
    await wait(3000);
    // Read the count before draining: every message received up to here is then either
    // written or in the raw buffer, and drain() writes the buffer. (Reading it after the
    // drain counted a tick that arrived during the flush and was still buffered: 1 in ~6
    // runs under load, 6 of ~80 messages.)
    const { received } = rt.ingest.getStats();
    await rt.ingest.drain();
    const stats = rt.ingest.getStats();
    const stored = await TelemetryRaw.countDocuments();
    const diag = JSON.stringify({ receivedBeforeDrain: received, ...stats, stored, broker: rt.broker.stats() });
    expect(received, diag).toBeGreaterThanOrEqual(world.vans.length * 8);
    expect(stats.rawFailed, diag).toBe(0);
    expect(stored / received, diag).toBeGreaterThanOrEqual(0.99);

    // Every stored position lies on a graph edge (within 2 m; coordinates are rounded to 1e-6°).
    const edges = rt.graph.edges.map((e) => e.geom);
    const distToRoad = (x: number, y: number) => {
      let best = Infinity;
      for (const g of edges)
        for (let i = 1; i < g.length; i++) {
          const [ax, ay] = g[i - 1] as [number, number];
          const [bx, by] = g[i] as [number, number];
          const dx = bx - ax;
          const dy = by - ay;
          const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
          best = Math.min(best, Math.hypot(x - (ax + t * dx), y - (ay + t * dy)));
        }
      return best;
    };
    const raw = await TelemetryRaw.find({}, { lat: 1, lon: 1 }).lean();
    let worst = 0;
    for (const r of raw) {
      const [x, y] = project(r.lat!, r.lon!);
      worst = Math.max(worst, distToRoad(x, y));
    }
    expect(worst).toBeLessThan(2);
    // Vans on a drops route really moved.
    const moved = [...rt.ingest.vans.values()].filter((v) => v.day.km > 0.02);
    expect(moved.length).toBeGreaterThanOrEqual(2);
  }, 30_000);
});

describe('module ④: the van drives the chosen route to a real charger (EXT-RTE-03)', () => {
  it('the simulator reports every hub at start-up and on reconnect, not only every 10 s', async () => {
    // Start-up: recorded in beforeAll, from the runtime's start until the first van reported.
    expect(hubsAtFirstVan).toBe(2);
    // Reconnect: forget the hubs, drop the simulator's MQTT connection, and expect every hub
    // straight after it is back online (well before the next 10 s snapshot).
    rt.chargerStatus.onSim({ v: 1, t: nowMs(), bays: [], hubs: [] });
    const seen: { kind: 'online' | 'chargers'; at: number; hubs?: number }[] = [];
    const off1 = rt.bus.on('simStatus', (st) => {
      if (st.state === 'online') seen.push({ kind: 'online', at: Date.now() });
    });
    const off2 = rt.bus.on('simChargers', (c) => void seen.push({ kind: 'chargers', at: Date.now(), hubs: c.hubs.length }));
    expect(rt.broker.disconnectSimulator()).toBe(1);
    expect(await until(() => seen.some((x) => x.kind === 'online'), 10_000)).toBe(true);
    expect(await until(() => rt.chargerStatus.hubIds().length === 2, 3_000)).toBe(true);
    off1();
    off2();
    const online = seen.find((x) => x.kind === 'online')!;
    const first = seen.find((x) => x.kind === 'chargers' && x.at >= online.at - 50)!;
    expect(first.hubs).toBe(2);
    expect(first.at - online.at).toBeLessThan(1000);
  }, 30_000);

  it('scores the real hubs from live simulator state, reroutes EV-07, which follows the route and plugs in there', async () => {
    expect(await until(() => rt.chargerStatus.hubIds().length === 2, 15_000)).toBe(true);
    // The previous test reconnected the simulator, which re-initialises the fleet: wait until
    // EV-07 is back on a job (a reroute sent during the re-init would be replaced by it).
    expect(await until(() => !rt.ops.initialisingFleet && !['unknown', 'parked'].includes(rt.ops.phases()['EV-07']!), 20_000)).toBe(true);
    const live = rt.ingest.vans.get('EV-07')!;
    const res = rt.optimizer.options({
      van: { code: 'EV-07', x: live.x, y: live.y, soc: live.last.soc, kwhPerKm: live.kwhPerKm14d, capacityKwh: live.capacityKwh },
      now: nowMs(),
    })!;
    const hubs = res.options.filter((o) => o.kind === 'hub');
    expect(hubs.map((o) => o.name).sort()).toEqual(['Test Hub 1 · Test Nagar', 'Test Hub 2 · Test Nagar']); // only the real ones
    expect(res.widened).toBe(true); // 2 < 3 near
    const chosen = hubs[0]!;

    // Follow EV-07's telemetry from the reroute on, sped up so the test stays short (at 10× a slow-traffic
    // drive to the far hub took most of the budget under full-suite load), but by no more than leaves about
    // 20 one-hertz positions on the route (at a flat 30× a near hub was reached in 4 s, 13 Dec 2026).
    const scale = Math.max(1, Math.min(30, Math.floor(chosen.path.durationS / 20)));
    const positions: [number, number][] = [];
    const events: { type: string; data: Record<string, unknown> }[] = [];
    const offT = rt.bus.on('telemetry', (t) => {
      if (t.id === 'EV-07') positions.push(project(t.lat, t.lon));
    });
    const offE = rt.bus.on('vanEvent', (e) => {
      if (e.id === 'EV-07') events.push({ type: e.type, data: e.data });
    });
    await rt.broker.publishCmd('EV-07', { v: 1, cmdId: 'm4-ts', type: 'time_scale', data: { scale } });
    const { routeId } = await rt.ops.reroute('EV-07', { kind: 'hub', chargerId: chosen.chargerId, name: chosen.name, powerKw: HUB_POWER_WHEN_UNKNOWN_KW.value, path: chosen.path }, 'test');
    const route = await Route.findOne({ routeId }).lean();
    expect(route).toMatchObject({ purpose: 'reroute', targetId: chosen.chargerId, createdBy: 'test', active: true });
    expect(rt.ops.phases()['EV-07']).toBe('to_charger');

    const plugged = await until(() => events.some((e) => e.type === 'plugged' || e.type === 'queued'), 60_000);
    offT();
    offE();
    await rt.broker.publishCmd('EV-07', { v: 1, cmdId: 'm4-ts1', type: 'time_scale', data: { scale: 1 } });
    expect(plugged, JSON.stringify(events)).toBe(true);
    const at = events.find((e) => e.type === 'plugged' || e.type === 'queued')!;
    expect(at.data.chargerId).toBe(chosen.chargerId);
    // Every position after the reroute (bar the first, sent before the command applied) lies on
    // the chosen route's polyline, and the van ends at the charger's node.
    const pts = chosen.path.points;
    const distToRoute = (x: number, y: number) => {
      let best = Infinity;
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1]!;
        const [bx, by] = pts[i]!;
        const dx = bx - ax;
        const dy = by - ay;
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(x - (ax + t * dx), y - (ay + t * dy)));
      }
      return best;
    };
    const after = positions.slice(2);
    expect(after.length).toBeGreaterThan(3);
    expect(Math.max(...after.map(([x, y]) => distToRoute(x, y)))).toBeLessThan(2);
    const end = rt.graph.xyOf(chosen.nodeId);
    const last = after[after.length - 1]!;
    expect(Math.hypot(last[0] - end.x, last[1] - end.y)).toBeLessThan(2);
  }, 120_000);
});
