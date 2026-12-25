import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runningClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Org } from '../src/models/org.js';
import { Incident } from '../src/modules/incidents/model.js';
import { startRuntime, type Runtime } from '../src/runtime.js';
import { seedWorld, type World } from './fixtures/world.js';
import { startTestDb } from './mongo.js';

/**
 * A server restart with incidents open: the detector's open alarms are kept
 * with the incidents and restored before the first sample is scored, so an open incident never
 * gets a second "detected" row; an alarm that really clears and opens again is a new incident.
 * Detections are the events the detector emits; no simulator, so every step is deterministic.
 */

const SECRET = 'test-jwt-secret-'.padEnd(40, 'x');
const DEVICE = 'device-token-'.padEnd(32, 'd');
const PASS = 'mqtt-pass-'.padEnd(20, 'p');

let db: Awaited<ReturnType<typeof startTestDb>>;
let world: World;
let rt: Runtime;
let log = createMemoryLogger();
const clock = runningClock('2030-03-13T10:00:00+05:30');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(50);
  }
  return false;
}

async function start(): Promise<Runtime> {
  log = createMemoryLogger();
  const http: Server = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  return startRuntime({
    http, log, clock,
    mqtt: { bind: '127.0.0.1', port: 0, user: 'simulator', pass: PASS },
    jwtSecret: SECRET, deviceToken: DEVICE, clientOrigin: 'http://localhost:5173', aroundTheClock: true, seed: 'restart',
  });
}

const heat = (v: string) => ({
  kind: 'battery_heat' as const, v, at: clock.now().getTime(),
  facts: { caughtC: 43.1, marginC: 6.9, limitC: 50, z: 3.4, trigger: 'z', baseline: 'van', forecastAt: clock.now().getTime() + 240_000, trendCPerMin: 1.9 },
});
const detectedRows = async (code: string) => (await Incident.findOne({ code }).lean())!.events.filter((e) => e.kind === 'detected');

beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
  world = await seedWorld();
  // Alert only, so the heat incident stays open without a route (no simulator here).
  await Org.updateOne({ _id: world.orgId }, { $set: { 'autopilot.enabled': false } });
  rt = await start();
}, 120_000);

afterAll(async () => {
  await rt?.stop();
  await db?.stop();
}, 60_000);

describe('open alarms across a server restart', () => {
  let heatCode = '';
  let idleCode = '';

  it('a second detection on an open incident of the same van and type adds no row', async () => {
    rt.bus.emit('detection', heat('EV-03'));
    expect(await until(async () => !!(await Incident.findOne({ vanId: 'EV-03', type: 'battery_heat', state: 'open' }).lean()))).toBe(true);
    heatCode = (await Incident.findOne({ vanId: 'EV-03', type: 'battery_heat', state: 'open' }).lean())!.code;
    rt.bus.emit('detection', { kind: 'idle', v: 'EV-05', at: clock.now().getTime(), facts: { idleSince: clock.now().getTime() - 700_000, min: 10, idleMin: 11.7 } });
    expect(await until(async () => !!(await Incident.findOne({ vanId: 'EV-05', type: 'idle', state: 'open' }).lean()))).toBe(true);
    idleCode = (await Incident.findOne({ vanId: 'EV-05', type: 'idle', state: 'open' }).lean())!.code;

    // The heat alarm clears and opens again while the incident is open: one row, alarm open again.
    rt.bus.emit('detectionCleared', { kind: 'battery_heat', v: 'EV-03', at: clock.now().getTime(), reason: 'temperature back in its normal range' });
    expect(await until(async () => (await Incident.findOne({ code: heatCode }).lean())!.resolve?.detectionOpen === false)).toBe(true);
    rt.bus.emit('detection', heat('EV-03'));
    expect(await until(() => log.lines.some((l) => l.msg === 'detection on an open incident' && l.code === heatCode))).toBe(true);
    expect(await detectedRows(heatCode)).toHaveLength(1);
    expect((await Incident.findOne({ code: heatCode }).lean())!.resolve?.detectionOpen).toBe(true);
    expect((await Incident.findOne({ code: heatCode }).lean())!.events.some((e) => e.text === 'Detected again')).toBe(false);
  });

  it('after a restart the detector holds the open alarms again, before any sample is scored', async () => {
    await rt.stop();
    rt = await start();
    const open = rt.detector.openDetections();
    expect(open).toContainEqual({ v: 'EV-03', kind: 'battery_heat' });
    expect(open).toContainEqual({ v: 'EV-05', kind: 'idle' });
    expect(log.lines.find((l) => l.msg === 'open alarms restored')).toMatchObject({ alarms: expect.arrayContaining(['EV-03:battery_heat', 'EV-05:idle']) });
    expect(rt.incidents.openCount()).toBe(2);
    // A detection reaching the open incident after the restart still adds no row.
    rt.bus.emit('detection', heat('EV-03'));
    expect(await until(() => log.lines.some((l) => l.msg === 'detection on an open incident' && l.code === heatCode))).toBe(true);
    expect(await detectedRows(heatCode)).toHaveLength(1);
  }, 60_000);

  it('a heat incident whose alarm had cleared before the restart is not restored as open', async () => {
    rt.bus.emit('detectionCleared', { kind: 'battery_heat', v: 'EV-03', at: clock.now().getTime(), reason: 'temperature back in its normal range' });
    expect(await until(async () => (await Incident.findOne({ code: heatCode }).lean())!.resolve?.detectionOpen === false)).toBe(true);
    await rt.stop();
    rt = await start();
    expect(rt.detector.openDetections()).not.toContainEqual({ v: 'EV-03', kind: 'battery_heat' });
    expect(rt.detector.openDetections()).toContainEqual({ v: 'EV-05', kind: 'idle' });
  }, 60_000);

  it('an alarm that really clears (its incident resolves) and opens again later is a new incident', async () => {
    rt.bus.emit('detectionCleared', { kind: 'idle', v: 'EV-05', at: clock.now().getTime(), reason: 'moving' });
    expect(await until(async () => (await Incident.findOne({ code: idleCode }).lean())!.state === 'resolved')).toBe(true);
    rt.bus.emit('detection', { kind: 'idle', v: 'EV-05', at: clock.now().getTime(), facts: { idleSince: clock.now().getTime() - 650_000, min: 10, idleMin: 10.8 } });
    expect(await until(async () => (await Incident.countDocuments({ vanId: 'EV-05', type: 'idle' })) === 2)).toBe(true);
    const again = (await Incident.findOne({ vanId: 'EV-05', type: 'idle', state: 'open' }).lean())!;
    expect(again.code).not.toBe(idleCode);
    expect(again.events.filter((e) => e.kind === 'detected')).toHaveLength(1);
  });
});
