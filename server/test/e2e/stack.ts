/**
 * The Playwright back end (Phase 8): the real server on an in-memory MongoDB replica set, seeded by
 * the real seed from the cached OpenStreetMap and Open Charge Map downloads in server/data/ (git-
 * ignored; run `npm run seed` once to create them), with DEMO_MODE on, the simulator in process
 * and a fixed clock, so every run starts from the same state. Not a test file; started by
 * client/playwright.config.ts. Never touches the developer's MongoDB.
 *
 * The clock is in the future (as in the server tests) because MongoDB's TTL indexes expire by real
 * time: a past clock would let them delete fresh telemetry and invites at once.
 *
 *   GF_E2E_PORT (default 4100)  GF_E2E_AT (default 2030-03-13T14:30:00+05:30)
 *   GF_E2E_CONTROL_PORT (default 4101): test-only control on 127.0.0.1, never part of the product.
 *   POST /demo-reset runs the real daily demo reset and forgets the last injection time, so each
 *   browser project's interview-demo test starts from a clean demo state (one stack serves them all).
 *   A Command page opened just before may still have its auto-inject timer (6 s) running: the reset
 *   runs again after 7 s, so nothing injected by an earlier test is left behind.
 *   POST /pace?on=0 (on=1 to undo) keeps an injected incident's van in real time instead of 30×, so
 *   the Driver app's Start navigation test has minutes, not seconds, before the van arrives. The 30×
 *   drive itself is tested on Command and in the server suite.
 *   POST /sim-idle?on=1 (on=0 to undo) makes every simulated driver idle at their next drop (the
 *   simulator's idle chance 4 % → 100 %), so the Idle card test does not wait on a random event.
 */
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../src/app.js';
import { parseEnv } from '../../src/config/env.js';
import { runningClock } from '../../src/core/clock.js';
import { createLogger } from '../../src/core/log.js';
import { runMigrations } from '../../src/db/migrations.js';
import { syncAllIndexes } from '../../src/db/mongo.js';
import { migrations } from '../../src/migrations/index.js';
import { AuthService } from '../../src/modules/auth/service.js';
import { startRuntime, type Runtime } from '../../src/runtime.js';
import { runSeed } from '../../src/seed/run.js';
import { seedAdmin } from '../../src/seed/admin.js';
import { Org } from '../../src/models/org.js';
import { DEMO_STATE_ID, DemoState } from '../../src/modules/demo/model.js';
import { SIM } from '@greenfleet/simulator';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestDb } from '../mongo.js';

export const E2E_DEMO = {
  dispatcherEmail: 'dispatcher@demo.greenfleet.test',
  dispatcherPassword: 'demo-dispatcher-pass',
  driverEmail: 'driver@demo.greenfleet.test',
  driverPassword: 'demo-driver-pass',
};

const port = Number(process.env.GF_E2E_PORT ?? 4100);
const at = process.env.GF_E2E_AT ?? '2030-03-13T14:30:00+05:30';
const clientOrigin = process.env.GF_E2E_ORIGIN ?? 'http://127.0.0.1:5174';
const dataDir = fileURLToPath(new URL('../../data', import.meta.url));
const ocmFile = `${dataDir}/ocm.json`;
if (!existsSync(`${dataDir}/osm`) || !existsSync(ocmFile)) {
  console.error('[e2e] server/data/ has no cached OSM / OCM downloads. Run `npm run seed` once (it downloads and caches them).');
  process.exit(1);
}

// The seed writes sources.json into its data directory; seed from a temporary copy so the committed
// server/data/sources.json is never touched by a test run.
// Windows ends the process without running the stop handler, so earlier copies are removed here.
for (const d of readdirSync(tmpdir())) if (d.startsWith('greenfleet-e2e-data-')) rmSync(join(tmpdir(), d), { recursive: true, force: true });
const seedDir = mkdtempSync(join(tmpdir(), 'greenfleet-e2e-data-'));
cpSync(`${dataDir}/osm`, `${seedDir}/osm`, { recursive: true });
cpSync(ocmFile, `${seedDir}/ocm.json`);
const log = createLogger(undefined, (process.env.GF_E2E_LOG as 'info' | 'warn' | undefined) ?? 'warn');
const db = await startTestDb();
const secret = 'e2e-jwt-secret-'.padEnd(48, 'x');
const env = parseEnv({
  NODE_ENV: 'test', PORT: String(port), MONGODB_URI: db.uri, JWT_SECRET: secret, CLIENT_ORIGIN: clientOrigin,
  MQTT_SIM_PASS: 'e2e-mqtt-pass-'.padEnd(20, 'p'), SIM_DEVICE_TOKEN: 'e2e-device-'.padEnd(32, 'd'), SIMULATOR_MODE: 'inprocess',
  DEMO_MODE: 'true', DEMO_DISPATCHER_EMAIL: E2E_DEMO.dispatcherEmail, DEMO_DISPATCHER_PASSWORD: E2E_DEMO.dispatcherPassword,
  DEMO_DRIVER_EMAIL: E2E_DEMO.driverEmail, DEMO_DRIVER_PASSWORD: E2E_DEMO.driverPassword, MQTT_PORT: '1883', MQTT_BIND: '127.0.0.1', // env check only; the broker below binds port 0 (any free port)
});

await runMigrations(migrations, log);
await syncAllIndexes(log);
const clock = runningClock(at);
const t0 = Date.now();
await runSeed({
  log, dataDir: seedDir, overpassUrl: 'http://offline.invalid', refresh: false, today: clock.now(), dispatchPhone: '+911200000000',
  ocmPois: (JSON.parse(readFileSync(ocmFile, 'utf8')) as { pois: never[] }).pois,
  demo: E2E_DEMO,
});
// A test-only set-password link (a made-up address, never the owner's ADMIN_EMAIL) for the Set password page tests.
const org = (await Org.findOne({}, { _id: 1 }).lean())!;
// Several, so the test can run again against a back end that is kept running (GF_E2E_REUSE).
const adminInviteUrls: string[] = [];
for (let i = 1; i <= 8; i++) {
  const a = await seedAdmin({ email: `admin${i}@e2e.greenfleet.test`, orgId: org._id, clientOrigin, clock, log });
  if (a.status === 'link') adminInviteUrls.push(a.url);
}
export const E2E_STATE = process.env.GF_E2E_STATE ?? join(tmpdir(), 'greenfleet-e2e-state.json');
// The server clock (fixed start, running): the browser tests set their own clock to it, so ages and the
// live clock agree with the server's times. offsetMs = server now − real now.
writeFileSync(E2E_STATE, JSON.stringify({ adminInviteUrls, clockOffsetMs: clock.now().getTime() - Date.now() }));
console.info(`[e2e] seeded in ${((Date.now() - t0) / 1000).toFixed(1)} s`);


let runtime: Runtime | null = null;
const authService = new AuthService({
  jwtSecret: secret, clock, log,
  demo: { enabled: true, dispatcherEmail: E2E_DEMO.dispatcherEmail, driverEmail: E2E_DEMO.driverEmail },
  dispatchPhone: env.DISPATCH_PHONE, clientOrigin,
});
const sessionValid = (s: { userId: string; role: string; jti: string | null }) => authService.sessionValid(s);
const app = createApp({
  env, log, version: 'e2e', health: { pipeline: () => runtime?.pipeline() ?? null },
  auth: { jwtSecret: secret, sessionValid },
  authRoutes: { service: authService, oauth: {}, oauthRedirectBase: env.OAUTH_REDIRECT_BASE },
  incidents: () => runtime?.incidents ?? null,
  work: () => runtime,
  charging: () => runtime?.charging ?? null,
  carbon: () => runtime?.carbon ?? null,
  rules: () => runtime?.rulesService ?? null,
  fleet: () => (runtime ? { fleet: runtime.fleet, map: runtime.map, driver: runtime.driver, charging: runtime.charging } : null),
  demo: () => runtime?.demo ?? null,
  apiLimitPerMin: 10_000,
});
const http = createServer(app);
await new Promise<void>((r) => http.listen(port, '127.0.0.1', () => r()));
runtime = await startRuntime({
  http, log, clock,
  mqtt: { bind: '127.0.0.1', port: 0, user: env.MQTT_SIM_USER, pass: env.MQTT_SIM_PASS },
  jwtSecret: secret, sessionValid, revokeUser: (id) => authService.revokeUser(id),
  deviceToken: env.SIM_DEVICE_TOKEN, clientOrigin, aroundTheClock: true, demo: { enabled: true },
  integrations: { env, sourcesPath: `${dataDir}/sources.json` },
  simulator: { mongoUri: db.uri, serverUrl: `http://127.0.0.1:${port}`, seed: 'e2e' },
});
authService.setEndSockets((jti) => runtime?.realtime.endSession(jti));
const controlPort = Number(process.env.GF_E2E_CONTROL_PORT ?? port + 1);
const IDLE_CHANCE = SIM.idleChance;
const demoReset = async () => {
  const out = await runtime!.demo!.reset();
  await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { lastInjectAt: null } });
  return out;
};
const control = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://control');
  if (req.method === 'POST' && url.pathname === '/sim-idle') {
    (SIM as { idleChance: number }).idleChance = url.searchParams.get('on') === '1' ? 1 : IDLE_CHANCE;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ idleChance: SIM.idleChance }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/pace' && runtime) {
    const deps = (runtime.incidents as unknown as { d: { demoPacing?: boolean } }).d;
    deps.demoPacing = url.searchParams.get('on') !== '0';
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ demoPacing: deps.demoPacing }));
    return;
  }
  if (req.method !== 'POST' || url.pathname !== '/demo-reset' || !runtime?.demo) {
    res.writeHead(404).end();
    return;
  }
  void demoReset()
    .then(() => new Promise((r) => setTimeout(r, 7_000)))
    .then(demoReset)
    .then((out) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out)))
    .catch((err: unknown) => res.writeHead(500).end(String(err)));
});
await new Promise<void>((r) => control.listen(controlPort, '127.0.0.1', () => r()));
console.info(`[e2e] READY on http://127.0.0.1:${port} (clock ${at})`);

const stop = () => {
  rmSync(seedDir, { recursive: true, force: true });
  void (runtime?.stop() ?? Promise.resolve()).finally(() => void db.stop().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
