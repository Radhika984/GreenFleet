import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unproject } from '@greenfleet/shared';
import { runningClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { User } from '../src/models/user.js';
import { Charger } from '../src/modules/chargers/model.js';
import { Incident } from '../src/modules/incidents/model.js';
import { Van } from '../src/modules/vans/model.js';
import { startRuntime, type Runtime } from '../src/runtime.js';
import { gid, seedWorld, type World } from './fixtures/world.js';
import { startTestDb } from './mongo.js';

/**
 * The 2 s bound on the measured decision time (detection → reroute sent), the time the Login hero
 * shows. A wall-clock bound fails only under machine load, so it lives in the slow suite, which runs
 * its files one at a time (vitest.slow.config.ts) and never alongside the 30-van tests or the sweep
 *. The normal suite only checks that the time is recorded. The measurement
 * itself is never changed or padded.
 */

const SECRET = 'test-jwt-secret-'.padEnd(40, 'x');
const DEVICE = 'device-token-'.padEnd(32, 'd');
const PASS = 'mqtt-pass-'.padEnd(20, 'p');
const LIMIT_MS = 2000;

let db: Awaited<ReturnType<typeof startTestDb>>;
let http: Server;
let rt: Runtime;
let world: World;
const log = createMemoryLogger();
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
  const ev07 = (await Van.findOne({ code: 'EV-07' }).lean())!;
  await User.create({ _id: ev07.driverId!, orgId: world.orgId, email: 'arjun@test.local', name: 'Arjun Verma', role: 'driver', vanId: ev07._id });
  http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  const port = (http.address() as { port: number }).port;
  rt = await startRuntime({
    http, log, clock,
    mqtt: { bind: '127.0.0.1', port: 0, user: 'simulator', pass: PASS },
    jwtSecret: SECRET, deviceToken: DEVICE, clientOrigin: 'http://localhost:5173', aroundTheClock: true, seed: 'decision-time',
    simulator: { mongoUri: db.uri, serverUrl: `http://127.0.0.1:${port}`, seed: 'decision-time-sim', phoneDelayMs: () => 400 },
  });
  await until(() => rt.ingest.vans.size === world.vans.length && rt.chargerStatus.hubIds().length === 2, 20_000);
}, 300_000);

afterAll(async () => {
  await rt?.stop();
  await db?.stop();
}, 60_000);

describe('decision time (slow suite, run alone)', () => {
  it(`Autopilot scores the chargers and sends the reroute within ${LIMIT_MS} ms of detection`, async () => {
    expect(await until(() => (rt.ingest.vans.get('EV-07')?.last.spd ?? 0) > 3 && !rt.ops.initialisingFleet, 60_000)).toBe(true);
    await rt.faults.inject('EV-07', 4);
    expect(await until(async () => !!(await Incident.findOne({ vanId: 'EV-07', type: 'battery_heat', 'reroute.routeId': { $ne: null } }).lean()), 120_000, 500)).toBe(true);
    const inc = (await Incident.findOne({ vanId: 'EV-07', type: 'battery_heat' }).lean())!;
    expect(inc.managedBy).toBe('autopilot');
    const ms = (inc.facts as { decisionMs: number }).decisionMs;
    console.log(`[decision-time] ${inc.code}: ${ms.toFixed(1)} ms (limit ${LIMIT_MS} ms)`);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThan(LIMIT_MS);
  }, 200_000);
});
