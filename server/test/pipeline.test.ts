import { createServer, type Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { project } from '@greenfleet/shared';
import { systemClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Types } from 'mongoose';
import { Bay } from '../src/modules/chargers/model.js';
import { Van } from '../src/modules/vans/model.js';
import { DayPlan, Route } from '../src/modules/ops/model.js';
import { TelemetryRaw } from '../src/modules/telemetry/model.js';
import { SESSION_COOKIE } from '../src/realtime/io.js';
import { startRuntime, type Runtime } from '../src/runtime.js';
import { seedWorld, type World } from './fixtures/world.js';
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
const log = createMemoryLogger();
const sockets: Socket[] = [];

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
  http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  port = (http.address() as { port: number }).port;
  rt = await startRuntime({
    http, log, clock: systemClock,
    mqtt: { bind: '127.0.0.1', port: 0, user: 'simulator', pass: PASS },
    jwtSecret: SECRET, deviceToken: DEVICE, clientOrigin: 'http://localhost:5173', aroundTheClock: true, seed: 'pipeline',
    simulator: { mongoUri: db.uri, serverUrl: `http://127.0.0.1:${port}`, seed: 'pipeline-sim', phoneDelayMs: () => 50 },
  });
}, 300_000);

afterAll(async () => {
  for (const s of sockets) s.disconnect();
  await rt?.stop();
  await db?.stop();
}, 60_000);

describe('module ② pipeline (simulator → MQTT → ingest → ops → socket.io)', () => {
  it('initialises every van and receives 1 Hz telemetry from all of them', async () => {
    expect(await until(() => rt.ingest.vans.size === world.vans.length, 10_000)).toBe(true);
    expect(rt.pipeline()).toMatchObject({ broker: true, simulator: 'online', vansReporting: world.vans.length, invalid: 0 });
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

    // A device-token phone acknowledges a push for its own van only (timing is module ⑤).
    const acks: { pushId: string; device: string; vanCode: string }[] = [];
    rt.bus.on('driverAck', (a) => void acks.push(a));
    const phone = client({ auth: { deviceToken: DEVICE, vanCode: 'EV-03', device: 'test phone' } });
    const reply = await phone.timeout(2000).emitWithAck('driver:ack', { pushId: 'p-1', device: 'spoofed name' });
    expect(reply).toEqual({ ok: true });
    expect(acks).toEqual([expect.objectContaining({ pushId: 'p-1', device: 'test phone', vanCode: 'EV-03' })]);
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
