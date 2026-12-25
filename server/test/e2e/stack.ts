/**
 * The Playwright back end: the real server on an in-memory MongoDB replica set, seeded by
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
 *   POST /demo-reset gives every test a clean van state (one stack serves them all; client/e2e/helpers.ts
 *   calls it before each test). It drops the auto-inject timers of earlier pages, runs the real daily
 *   demo reset, forgets the last injection time, and removes the heat an earlier fault left. The product
 *   lets a pack cool by itself (about 16 min); a test cannot wait for that, so here a van that had a
 *   fault, or is hotter than its own load explains, goes to its normal temperature, and its recent readings leave
 *   the detector's chart and forecast. It then checks every van on fresh telemetry and answers 500,
 *   naming the vans, if one still holds a fault, a demo pace, leftover heat or an overheating incident.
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
import { Incident } from '../../src/modules/incidents/model.js';
import { DEMO_STATE_ID, DemoState } from '../../src/modules/demo/model.js';
import { DESIGN_START } from '../../src/modules/ops/operations.js';
import { airTempC, SIM, startSimulator, type Simulator } from '@greenfleet/simulator';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestDb } from '../mongo.js';
import { removeLeftovers } from '../mongoDirs.js';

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
// Leftover in-memory MongoDB folders (over 1 h old, not in use) from runs that were killed.
const pre = removeLeftovers();
if (pre.removed.length) console.info(`[e2e] removed ${pre.removed.length} leftover in-memory MongoDB folders`);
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
// A test-only set-password link (a made-up address, never the real ADMIN_EMAIL) for the Set password page tests.
const org = (await Org.findOne({}, { _id: 1 }).lean())!;
// Several, so the test can run again against a back end that is kept running (GF_E2E_REUSE).
const adminInviteUrls: string[] = [];
for (let i = 1; i <= 16; i++) {
  const a = await seedAdmin({ email: `admin${i}@e2e.greenfleet.test`, orgId: org._id, clientOrigin, clock, log });
  if (a.status === 'link') adminInviteUrls.push(a.url);
}
export const E2E_STATE = process.env.GF_E2E_STATE ?? join(tmpdir(), 'greenfleet-e2e-state.json');
// The server clock (fixed start, running): the browser tests set their own clock to it, so ages and the
// live clock agree with the server's times. offsetMs = server now − real now.
writeFileSync(E2E_STATE, JSON.stringify({ adminInviteUrls, clockOffsetMs: clock.now().getTime() - Date.now() }));
console.info(`[e2e] seeded in ${((Date.now() - t0) / 1000).toFixed(1)} s`);


let runtime: Runtime | null = null;
let sim: Simulator | null = null;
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
});
// The same in-process simulator the runtime would start, started here so /demo-reset can reach its vans.
sim = await startSimulator({
  mqttUrl: `mqtt://127.0.0.1:${runtime.broker.port}`, mqttUser: env.MQTT_SIM_USER, mqttPass: env.MQTT_SIM_PASS,
  serverUrl: `http://127.0.0.1:${port}`, deviceToken: env.SIM_DEVICE_TOKEN, mongoUri: db.uri, log,
  now: () => clock.now().getTime(), seed: 'e2e',
});
authService.setEndSockets((jti) => runtime?.realtime.endSession(jti));
const controlPort = Number(process.env.GF_E2E_CONTROL_PORT ?? port + 1);
const IDLE_CHANCE = SIM.idleChance;
/** A module this far above what the van's 8-minute load explains is leftover fault heat. */
const HEAT_MARGIN_C = 3;
/** The demo van's charge after a reset, at least: its seeded start, from which it can always leave on a trip. */
const DEMO_MIN_SOC = DESIGN_START['EV-07']!.soc;
interface WatchView { ewD: number | null; ewC: number | null; cur: { t: number } | null; temps: unknown[]; chart: unknown[] }
const watches = () => (runtime!.detector as unknown as { watches: Map<string, WatchView> }).watches;
/** What each module settles at under the van's 8-minute average load (the simulator's own model). */
const settledC = (code: string): number[] => {
  const van = sim!.vans.get(code)!;
  const w = watches().get(code);
  const load = w?.ewD != null && w.ewC != null ? w.ewD + 0.5 * w.ewC : Math.abs(van.telemetry(clock.now().getTime()).kw);
  const b = van.battery as unknown as { target(i: number, kw: number, airC: number): number };
  return van.battery.modules.map((_, i) => b.target(i, load, airTempC(clock.now())));
};
const overC = (code: string): number => {
  const s = settledC(code);
  return Math.max(...sim!.vans.get(code)!.battery.modules.map((c, i) => c - s[i]!));
};
/** Vans that had a fault since the last reset: even 1 °C left over can raise a late alarm (z ≥ 3), so they are always cooled. */
const faulted = new Set<string>();
const until = async (what: string, ok: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error(`clean van state: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const demoReset = async () => {
  const timers = (runtime!.demo as unknown as { timers: Set<NodeJS.Timeout> }).timers;
  for (const t of timers) clearTimeout(t);
  timers.clear();
  for (const v of sim!.vans.values()) if (v.battery.faultModule !== null) faulted.add(v.code);
  const out = await runtime!.demo!.reset();
  for (const v of out.faults) faulted.add(v);
  await DemoState.updateOne({ _id: DEMO_STATE_ID }, { $set: { lastInjectAt: null } });
  const vans = () => [...sim!.vans.values()];
  await until('the simulated vans are not ready', () => vans().length >= 30);
  await until('a fault or a demo pace is still active', () => vans().every((v) => v.battery.faultModule === null && v.ts === 1));
  const cooled: { van: string; hottestC: number; overC: number }[] = [];
  for (const v of vans()) {
    const over = overC(v.code);
    if (over <= HEAT_MARGIN_C && !faulted.has(v.code)) continue;
    cooled.push({ van: v.code, hottestC: v.battery.hottestC, overC: over });
    // To the middle of the normal range the detector has for this van now, so nothing of it scores as abnormal.
    const s = settledC(v.code);
    const last = (watches().get(v.code) as unknown as { last: { mode: 'drive' | 'charge' | 'idle'; medianC: number; loadAdjC: number } | null } | undefined)?.last;
    const band = last ? runtime!.baselines.band(v.code, last.mode, last.medianC, last.loadAdjC) : null;
    const by = band ? (band.lo + band.hi) / 2 - s.reduce((a, c) => a + c, 0) / s.length : 0;
    s.forEach((c, i) => (v.battery.modules[i] = c + by));
  }
  // Two ticks, so a reading sent before the cooling is not the one checked; then the old readings go.
  const wait = async () => {
    const from = clock.now().getTime() + 1000;
    await until('no fresh telemetry', () => vans().every((v) => (watches().get(v.code)?.cur?.t ?? 0) >= from));
  };
  if (cooled.length > 0) await wait();
  for (const c of cooled) {
    const w = watches().get(c.van)!;
    w.temps.length = 0;
    w.chart.length = 0;
    // An alarm raised between the reset and the cooling belongs to the old fault: it ends with it.
    runtime!.detector.release(c.van, 'battery_heat');
    const inc = runtime!.incidents as unknown as { findOpen(v: string, t: string): object | null; resolve(r: object, at: Date, why: string): Promise<void>; serial(v: string, f: () => Promise<void>): Promise<void> };
    await inc.serial(c.van, async () => {
      const late = inc.findOpen(c.van, 'battery_heat');
      if (late) await inc.resolve(late, clock.now(), 'Demo reset');
    });
  }
  faulted.clear();
  if (runtime!.incidents.heatIncidentOpen()) {
    const open = await Incident.find({ state: 'open', type: 'battery_heat' }, { code: 1, vanId: 1, injected: 1, detectedAt: 1, facts: 1 }).lean();
    throw new Error(`clean van state: an overheating incident is still open: ${JSON.stringify(open)}`);
  }
  const hot = vans().map((v) => ({ van: v.code, over: overC(v.code) })).filter((v) => v.over > HEAT_MARGIN_C);
  if (hot.length > 0) throw new Error(`clean van state: heat left in ${JSON.stringify(hot)}`);
  // The demo van must be able to leave on a trip when a test injects on it: 30× incidents in earlier
  // tests drain it, and below a trip's energy the injection waits 2 minutes and gives up.
  const demoVan = sim!.vans.get('EV-07');
  if (demoVan && demoVan.battery.soc < DEMO_MIN_SOC - 1) {
    log.warn('e2e: demo van charge restored', { van: 'EV-07', socPct: Math.round(demoVan.battery.soc), toPct: DEMO_MIN_SOC });
    demoVan.battery.soc = DEMO_MIN_SOC;
  }
  return { ...out, cooled };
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
  // The Playwright teardown stops the stack here (client/e2e/global-teardown.ts): on Windows the
  // webServer is killed without running the SIGTERM handler, which left the database folder behind.
  if (req.method === 'POST' && url.pathname === '/shutdown') {
    res.writeHead(202).end();
    stop();
    return;
  }
  if (req.method !== 'POST' || url.pathname !== '/demo-reset' || !runtime?.demo) {
    res.writeHead(404).end();
    return;
  }
  void demoReset()
    .then((out) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out)))
    .catch((err: unknown) => res.writeHead(500).end(String(err)));
});
await new Promise<void>((r) => control.listen(controlPort, '127.0.0.1', () => r()));
console.info(`[e2e] READY on http://127.0.0.1:${port} (clock ${at})`);

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  rmSync(seedDir, { recursive: true, force: true });
  void (sim?.stop() ?? Promise.resolve()).then(() => runtime?.stop()).finally(() => void db.stop().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 20_000).unref();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
