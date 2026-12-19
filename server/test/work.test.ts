import { createServer, type Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import request from 'supertest';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/core/auth.js';
import { runningClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Audit } from '../src/models/audit.js';
import { User } from '../src/models/user.js';
import { Incident, Push } from '../src/modules/incidents/model.js';
import { Message } from '../src/modules/messages/model.js';
import { Notification } from '../src/modules/notifications/model.js';
import { Van } from '../src/modules/vans/model.js';
import { normalisePlate } from '../src/modules/vans/service.js';
import { WorkOrder, Workshop, WorkshopQueue } from '../src/modules/workorders/model.js';
import { RETURN_MS, SHIFT_END_H } from '../src/modules/workorders/service.js';
import { DayPlan } from '../src/modules/ops/model.js';
import { localDay, localMidnight } from '@greenfleet/shared';
import { Counter } from '../src/models/counter.js';
import { startRuntime, type Runtime } from '../src/runtime.js';
import { seedWorld, type World } from './fixtures/world.js';
import { startTestDb } from './mongo.js';

/**
 * Module ⑦ with the real runtime and in-process simulator: messages (EXT-CMD-12), the bell
 * (EXT-CMD-06), search (EXT-SH-04), work orders (EXT-VEH-08) and Add vehicle (EXT-FLT-07,
 * EXT-SIM-05).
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
const orgEvents: { event: string; payload: Record<string, unknown> }[] = [];
const driverEvents: { event: string; payload: Record<string, unknown>; at: number }[] = [];

/** Fixed clock: every run starts on Wed 13 Mar 2030, 07:00 IST and runs with real time, so time-of-day behaviour (air temperature, shifts, tariff) is the same on every run. */
const clock = runningClock('2030-03-13T07:00:00+05:30');
const nowMs = () => clock.now().getTime();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms: number, step = 100): Promise<boolean> {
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
const Dr = () => cookie(driverId, 'driver', 'EV-07');

beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
  world = await seedWorld();
  await Workshop.create([
    { orgId: world.orgId, name: 'Tata Motors service, Sahibabad', kind: 'oem' },
    { orgId: world.orgId, name: 'Depot workshop', kind: 'depot' },
  ]);
  const disp = await User.create({ orgId: world.orgId, email: 'dispatch@test.local', name: 'Priya Nair', role: 'dispatcher' });
  dispatcherId = String(disp._id);
  const ev07 = (await Van.findOne({ code: 'EV-07' }).lean())!;
  const drv = await User.create({ _id: ev07.driverId!, orgId: world.orgId, email: 'arjun@test.local', name: 'Arjun Verma', role: 'driver', vanId: ev07._id });
  driverId = String(drv._id);
  await User.create({ orgId: world.orgId, email: 'neha@test.local', name: 'Neha Gupta', role: 'driver', vanId: null });

  http = createServer();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  port = (http.address() as { port: number }).port;
  rt = await startRuntime({
    http, log, clock,
    mqtt: { bind: '127.0.0.1', port: 0, user: 'simulator', pass: PASS },
    jwtSecret: SECRET, deviceToken: DEVICE, clientOrigin: 'http://localhost:5173', aroundTheClock: true, seed: 'work',
    simulator: { mongoUri: db.uri, serverUrl: `http://127.0.0.1:${port}`, seed: 'work-sim', phoneDelayMs: () => 300 },
  });
  app = createApp({
    env: { NODE_ENV: 'test', CLIENT_ORIGIN: 'http://localhost:5173', STORAGE_LIMIT_MB: 512 } as never,
    log, version: 'test', auth: { jwtSecret: SECRET }, incidents: () => rt?.incidents ?? null, work: () => rt ?? null, apiLimitPerMin: 10_000,
  });
  const org = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: D() } });
  org.onAny((event: string, payload: Record<string, unknown>) => orgEvents.push({ event, payload }));
  const drvSock = ioClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false, extraHeaders: { cookie: Dr() } });
  drvSock.on('driver:push', (payload: Record<string, unknown>) => driverEvents.push({ event: 'driver:push', payload, at: Date.now() }));
  sockets.push(org, drvSock);
  await until(() => org.connected && drvSock.connected, 5_000, 50);
  await until(() => rt.ingest.vans.size === world.vans.length, 20_000);
}, 300_000);

afterAll(async () => {
  for (const s of sockets) s.disconnect();
  await rt?.stop();
  await db?.stop();
}, 60_000);

describe('roles', () => {
  it('a driver gets 403 on module ⑦ dispatcher APIs; no cookie is 401', async () => {
    for (const [m, p] of [['get', '/api/notifications'], ['get', '/api/search?q=EV'], ['get', '/api/drivers'], ['get', '/api/vans/EV-07/work-orders/draft']] as const) {
      await request(app)[m](p).set('Cookie', Dr()).expect(403);
      await request(app)[m](p).expect(401);
    }
    await request(app).post('/api/messages').set('Cookie', Dr()).send({ vanCode: 'EV-07', text: 'hi' }).expect(403);
    await request(app).post('/api/vans').set('Cookie', Dr()).send({ plate: 'UP16 EV 0001', model: 'Tata Ace EV', driverId: null }).expect(403);
  });
});

describe('Message driver (EXT-CMD-12)', () => {
  it('reaches the driver socket within 2 s, persists, is audited, and acknowledges the driver\'s open report', async () => {
    const rep = await request(app).post('/api/driver/reports').set('Cookie', Dr()).send({ type: 'Warning light', note: 'Battery light on' }).expect(200);
    const sentAt = Date.now();
    const r = await request(app).post('/api/messages').set('Cookie', D()).send({ vanCode: 'EV-07', text: '  Take the next charger, please.  ' }).expect(200);
    expect(r.body).toMatchObject({ delivered: true });
    expect(await until(() => driverEvents.some((e) => e.payload.kind === 'message'), 2_000, 20)).toBe(true);
    const push = driverEvents.find((e) => e.payload.kind === 'message')!;
    expect(push.at - sentAt).toBeLessThan(2_000);
    expect(push.payload).toMatchObject({ alert: { title: 'Message from Priya Nair', body: 'Take the next charger, please.' }, message: { id: r.body.id, from: 'Priya Nair' } });
    const m = await Message.findById(r.body.id).lean();
    expect(m).toMatchObject({ vanId: 'EV-07', text: 'Take the next charger, please.', fromName: 'Priya Nair', readAt: null });
    expect(m!.deliveredAt).not.toBeNull();
    expect(await Audit.countDocuments({ action: 'message.send', 'target.id': 'EV-07' })).toBe(1);
    // The simulated phone confirms the push like any other.
    expect(await until(async () => !!(await Push.findOne({ pushId: m!.pushId, firstAckAt: { $ne: null } }).lean()), 5_000)).toBe(true);
    const inc = await Incident.findOne({ code: rep.body.incidentCode }).lean();
    expect(inc!.facts).toMatchObject({ acknowledgedBy: 'Priya Nair' });
    expect(inc!.events.some((e) => e.kind === 'acknowledged' && e.text === 'Report acknowledged')).toBe(true);
  });

  it('the driver marks it read (once is enough); a dispatcher\'s view is read-only; another van\'s is not found', async () => {
    const m = await Message.findOne({ vanId: 'EV-07' }).lean();
    await request(app).post(`/api/driver/messages/${m!._id}/read`).set('Cookie', D()).expect(403);
    await request(app).post(`/api/driver/messages/${m!._id}/read`).set('Cookie', Dr()).expect(204);
    const readAt = (await Message.findById(m!._id).lean())!.readAt;
    expect(readAt).not.toBeNull();
    await request(app).post(`/api/driver/messages/${m!._id}/read`).set('Cookie', Dr()).expect(204);
    expect((await Message.findById(m!._id).lean())!.readAt).toEqual(readAt);
    await request(app).post(`/api/driver/messages/${m!._id}/read`).set('Cookie', cookie(driverId, 'driver', 'EV-12')).expect(404);
    expect(await rt.messages.unreadFor('EV-07')).toEqual([]);
  });

  it('a van with no driver is 422 NO_DRIVER; empty or too long text is 400', async () => {
    const r = await request(app).post('/api/messages').set('Cookie', D()).send({ vanCode: 'EV-09', text: 'hello' }).expect(422);
    expect(r.body.error).toMatchObject({ code: 'NO_DRIVER', message: 'EV-09 has no driver assigned.' });
    await request(app).post('/api/messages').set('Cookie', D()).send({ vanCode: 'EV-07', text: '   ' }).expect(400);
    await request(app).post('/api/messages').set('Cookie', D()).send({ vanCode: 'EV-07', text: 'x'.repeat(501) }).expect(400);
    await request(app).post('/api/messages').set('Cookie', D()).send({ vanCode: 'EV-99', text: 'hi' }).expect(404);
  });
});

describe('Notifications bell (EXT-CMD-06)', () => {
  it('lists the latest events; the dot clears after Mark all read and comes back on a new event', async () => {
    const before = await request(app).get('/api/notifications').set('Cookie', D()).expect(200);
    expect(before.body.unread).toBeGreaterThan(0);
    expect(before.body.items.length).toBeLessThanOrEqual(8);
    const opened = before.body.items.find((i: { kind: string }) => i.kind === 'incident_opened');
    expect(opened).toMatchObject({ title: 'Driver report · EV-07', tone: 'watch', read: false });
    expect(opened.href).toMatch(/^\/incidents\/INC-\d{4}$/);
    expect(orgEvents.some((e) => e.event === 'notification:new')).toBe(true);

    const one = await request(app).post('/api/notifications/read').set('Cookie', D()).send({ ids: [opened.id] }).expect(200);
    expect(one.body.unread).toBe(before.body.unread - 1);
    expect((await request(app).post('/api/notifications/read').set('Cookie', D()).send({ ids: 'all' }).expect(200)).body).toEqual({ unread: 0 });
    // Read state is per dispatcher.
    const other = await User.create({ orgId: world.orgId, email: 'second@test.local', name: 'Second Dispatcher', role: 'dispatcher' });
    expect((await request(app).get('/api/notifications').set('Cookie', cookie(String(other._id), 'dispatcher')).expect(200)).body.unread).toBeGreaterThan(0);

    await request(app).post('/api/driver/reports').set('Cookie', Dr()).send({ type: 'Damage', note: 'Mirror cracked' }).expect(200);
    const after = await request(app).get('/api/notifications').set('Cookie', D()).expect(200);
    // The new report brings the dot back. The live pipeline may open other incidents meanwhile (a
    // real simulator runs), so the count is every event since Mark all read, not exactly 1.
    const items = after.body.items as { kind: string; title: string; read: boolean }[];
    expect(items.find((i) => i.kind === 'incident_opened' && i.title === 'Driver report · EV-07' && !i.read)).toBeTruthy();
    expect(after.body.unread).toBeGreaterThanOrEqual(1);
    expect(after.body.unread).toBe(items.filter((i) => !i.read).length);
    await request(app).post('/api/notifications/read').set('Cookie', D()).send({ ids: ['zzz'] }).expect(400);
  });
});

describe('Search (EXT-SH-04)', () => {
  const q = async (s: string) => (await request(app).get(`/api/search?q=${encodeURIComponent(s)}`).set('Cookie', D()).expect(200)).body as Record<string, unknown>[];

  it('finds a van by code, by plate digits and by plate without spaces', async () => {
    const byDigits = await q('1000');
    expect(byDigits[0]).toMatchObject({ type: 'van', kind: 'Vehicle', title: 'EV-07 · UP16 T 1000', href: '/vehicles/EV-07', at: null });
    expect(typeof byDigits[0]!.sub).toBe('string');
    expect((await q('up16t1000'))[0]).toMatchObject({ title: 'EV-07 · UP16 T 1000' });
    expect((await q('ev-12'))[0]).toMatchObject({ title: 'EV-12 · UP16 T 1001' });
  });

  it('finds a driver (opens their van) and an incident by code', async () => {
    expect(await q('arjun')).toEqual([{ type: 'driver', kind: 'Driver', title: 'Arjun Verma', sub: 'EV-07', tone: 'neutral', at: null, href: '/vehicles/EV-07' }]);
    // The driver report made above; a real low-charge incident (EV-12 starts low) may have opened before it.
    const inc = await Incident.findOne({ vanId: 'EV-07', type: 'driver_report' }).sort({ openedAt: 1 }).lean();
    const rows = await q(inc!.code);
    expect(rows[0]).toMatchObject({ type: 'incident', kind: 'Incident · Driver report', title: `${inc!.code} · EV-07`, href: `/incidents/${inc!.code}` });
    expect(typeof rows[0]!.at).toBe('string');
  });

  it('caps at 8, treats input as text, and rejects empty or long queries', async () => {
    expect((await q('UP16')).length).toBeLessThanOrEqual(8);
    expect(await q('(.*')).toEqual([]);
    expect(await q('nobody-here')).toEqual([]);
    await request(app).get('/api/search?q=').set('Cookie', D()).expect(400);
    await request(app).get(`/api/search?q=${'a'.repeat(65)}`).set('Cookie', D()).expect(400);
  });
});

describe('Work orders (EXT-VEH-08, A9)', () => {
  it('drafts with the next number, a task from the incident, the workshops and real slots', async () => {
    const report = await Incident.findOne({ vanId: 'EV-07', type: 'driver_report', state: 'open', 'facts.issue': 'Damage' }).lean();
    const d = await request(app).get(`/api/vans/EV-07/work-orders/draft?incident=${report!.code}`).set('Cookie', D()).expect(200);
    expect(d.body).toMatchObject({ nextCode: 'WO-0001', task: 'Damage inspection', cover: null });
    expect(d.body.workshops.map((w: { name: string }) => w.name)).toEqual(['Tata Motors service, Sahibabad', 'Depot workshop']);
    const ids = d.body.slots.map((s: { id: string }) => s.id);
    expect(ids).toContain('tomorrow_0800');
    expect(d.body.slots.find((s: { id: string }) => s.id === 'tomorrow_0800').label).toBe('Tomorrow 08:00');
    for (const s of d.body.slots) expect(new Date(s.at).getTime()).toBeGreaterThan(nowMs());
    // "After today's shift" both ways, on EV-09 (no driver, so operations never gives it a plan): with an
    // active plan it is the last drop due plus the way back, to the quarter hour; with none, 20:00.
    const midnight = localMidnight(localDay(clock.now())).getTime();
    const due = midnight + 10 * 3_600_000; // 10:00 today; the clock reads about 07:00
    const plan9 = await DayPlan.create({
      v: 'EV-09', d: localDay(clock.now()), seq: 1, shift: { start: new Date(midnight + 8 * 3_600_000), end: new Date(midnight + SHIFT_END_H * 3_600_000) }, state: 'active',
      drops: [{ n: 1, nodeId: world.depotNodeId, x: 0, y: 0, parcels: 1, due: new Date(due), trip: 1, status: 'pending' }],
    });
    try {
      const withPlan = await request(app).get('/api/vans/EV-09/work-orders/draft').set('Cookie', D()).expect(200);
      expect(withPlan.body.slots.find((s: { id: string }) => s.id === 'after_shift')).toEqual({
        id: 'after_shift', label: "After today's shift (10:30)", at: new Date(Math.ceil((due + RETURN_MS) / (15 * 60_000)) * (15 * 60_000)).toISOString(),
      });
    } finally {
      await DayPlan.deleteOne({ _id: plan9._id });
    }
    const noPlan = await request(app).get('/api/vans/EV-09/work-orders/draft').set('Cookie', D()).expect(200);
    expect(noPlan.body.slots.find((s: { id: string }) => s.id === 'after_shift')).toEqual({
      id: 'after_shift', label: `After today's shift (${SHIFT_END_H}:00)`, at: new Date(midnight + SHIFT_END_H * 3_600_000).toISOString(),
    });
    // Without an incident: the next predicted item, or empty.
    const plain = await request(app).get('/api/vans/EV-12/work-orders/draft').set('Cookie', D()).expect(200);
    expect(typeof plain.body.task).toBe('string');
    await request(app).get('/api/vans/EV-99/work-orders/draft').set('Cookie', D()).expect(404);
  });

  it('creates WO-0001: driver push, bell row, audit, and the report is resolved and linked', async () => {
    const report = await Incident.findOne({ vanId: 'EV-07', type: 'driver_report', state: 'open', 'facts.issue': 'Damage' }).lean();
    const d = (await request(app).get(`/api/vans/EV-07/work-orders/draft?incident=${report!.code}`).set('Cookie', D()).expect(200)).body;
    const n0 = driverEvents.length;
    const r = await request(app).post('/api/work-orders').set('Cookie', D())
      .send({ vanCode: 'EV-07', task: d.task, workshopId: d.workshops[0].id, slotId: 'tomorrow_0800', incidentCode: report!.code }).expect(201);
    expect(r.body).toMatchObject({ code: 'WO-0001', driverNotified: true, sentTo: { workshop: 'Tata Motors service, Sahibabad', at: r.body.createdAt } });
    // The workshop's in-app queue got it in the same transaction.
    expect(await WorkshopQueue.findOne({ code: 'WO-0001' }).lean()).toMatchObject({ vanId: 'EV-07', task: 'Damage inspection', slotLabel: 'Tomorrow 08:00', status: 'queued' });
    const wo = await WorkOrder.findOne({ code: 'WO-0001' }).lean();
    expect(wo).toMatchObject({ vanId: 'EV-07', task: 'Damage inspection', workshopName: 'Tata Motors service, Sahibabad', incidentCode: report!.code, slot: { id: 'tomorrow_0800', label: 'Tomorrow 08:00' } });
    expect(await until(() => driverEvents.slice(n0).some((e) => e.payload.kind === 'work_order'), 2_000, 20)).toBe(true);
    expect(driverEvents.slice(n0).find((e) => e.payload.kind === 'work_order')!.payload).toMatchObject({ alert: { title: 'Work order WO-0001' } });
    expect(await Notification.countDocuments({ kind: 'work_order', refId: 'WO-0001', href: '/vehicles/EV-07?tab=maintenance' })).toBe(1);
    expect(await Audit.countDocuments({ action: 'work_order.create', 'target.id': 'WO-0001' })).toBe(1);
    const resolved = await Incident.findOne({ code: report!.code }).lean();
    expect(resolved).toMatchObject({ state: 'resolved', resolution: 'Work order WO-0001 created', facts: expect.objectContaining({ workOrderCode: 'WO-0001' }) });

    const again = await request(app).post('/api/work-orders').set('Cookie', D()).send({ vanCode: 'EV-09', task: 'Tyre rotation', workshopId: d.workshops[1].id, slotId: 'tomorrow_0800' }).expect(201);
    expect(again.body).toMatchObject({ code: 'WO-0002', driverNotified: false });
    expect((await request(app).get('/api/vans/EV-07/work-orders/draft').set('Cookie', D()).expect(200)).body.nextCode).toBe('WO-0003');
  });

  it('a failed save rolls back the number: nothing is skipped (transaction)', async () => {
    const d = (await request(app).get('/api/vans/EV-07/work-orders/draft').set('Cookie', D()).expect(200)).body;
    const seq = (await Counter.findById('WO').lean())!.seq;
    const next = `WO-${String(seq + 1).padStart(4, '0')}`;
    // Something else already holds the next code, so inserting the order fails inside the transaction.
    const blocker = await WorkOrder.create({
      orgId: world.orgId, code: next, vanId: 'EV-12', task: 'Blocker', workshopId: new Types.ObjectId(d.workshops[0].id), workshopName: 'x',
      slot: { id: 'x', label: 'x', at: clock.now() }, createdAt: clock.now(),
    });
    const audits = await Audit.countDocuments({ action: 'work_order.create' });
    const queued = await WorkshopQueue.countDocuments();
    const body = { vanCode: 'EV-07', task: 'Brake pad check', workshopId: d.workshops[0].id, slotId: 'tomorrow_0800' };
    const r = await request(app).post('/api/work-orders').set('Cookie', D()).send(body).expect(409);
    expect(r.body.error.message).toBe("Couldn't save the work order. Try again.");
    expect((await Counter.findById('WO').lean())!.seq).toBe(seq);
    expect(await Audit.countDocuments({ action: 'work_order.create' })).toBe(audits);
    expect(await WorkshopQueue.countDocuments()).toBe(queued);
    await WorkOrder.deleteOne({ _id: blocker._id });
    const ok = await request(app).post('/api/work-orders').set('Cookie', D()).send(body).expect(201);
    expect(ok.body.code).toBe(next);
  });

  it('lists a van\'s orders with "Sent to", the workshops with queue counts, and each queue', async () => {
    const list = (await request(app).get('/api/vans/EV-07/work-orders').set('Cookie', D()).expect(200)).body as Record<string, unknown>[];
    expect(list[0]).toMatchObject({ code: 'WO-0003', task: 'Brake pad check', status: 'open', seeded: false, sentTo: { workshop: 'Tata Motors service, Sahibabad' } });
    expect(list.map((w) => w.code)).toEqual(['WO-0003', 'WO-0001']);
    const ws = (await request(app).get('/api/workshops').set('Cookie', D()).expect(200)).body as { id: string; name: string; queued: number }[];
    expect(ws).toEqual([
      expect.objectContaining({ name: 'Tata Motors service, Sahibabad', kind: 'oem', queued: 2 }),
      expect.objectContaining({ name: 'Depot workshop', kind: 'depot', queued: 1 }),
    ]);
    const q = (await request(app).get(`/api/workshops/${ws[0]!.id}/queue`).set('Cookie', D()).expect(200)).body;
    expect(q.workshop.name).toBe('Tata Motors service, Sahibabad');
    expect(q.queued.map((x: { code: string }) => x.code).sort()).toEqual(['WO-0001', 'WO-0003']);
    await request(app).get(`/api/workshops/${new Types.ObjectId()}/queue`).set('Cookie', D()).expect(404);
    await request(app).get('/api/workshops').set('Cookie', Dr()).expect(403);
    await request(app).get('/api/vans/EV-99/work-orders').set('Cookie', D()).expect(404);
  });

  it('rejects a bad workshop, slot, task, or an incident of another van', async () => {
    const d = (await request(app).get('/api/vans/EV-07/work-orders/draft').set('Cookie', D()).expect(200)).body;
    const base = { vanCode: 'EV-07', task: 'Brake pad check', workshopId: d.workshops[0].id, slotId: 'tomorrow_0800' };
    await request(app).post('/api/work-orders').set('Cookie', D()).send({ ...base, workshopId: new Types.ObjectId().toString() }).expect(400);
    await request(app).post('/api/work-orders').set('Cookie', D()).send({ ...base, slotId: 'next_week' }).expect(400);
    await request(app).post('/api/work-orders').set('Cookie', D()).send({ ...base, task: 'ab' }).expect(400);
    const other = await Incident.create({ orgId: world.orgId, code: 'INC-9001', vanId: 'EV-12', type: 'idle', severity: 'warning', state: 'open', managedBy: 'alert', openedAt: clock.now(), facts: {}, events: [] });
    await request(app).post('/api/work-orders').set('Cookie', D()).send({ ...base, incidentCode: other.code }).expect(400);
    expect(await WorkOrder.countDocuments()).toBe(3);
  });
});

describe('Add vehicle (EXT-FLT-07, EXT-SIM-05)', () => {
  it('normalises plates in the design\'s format', () => {
    expect(normalisePlate('up16 ev 4821')).toBe('UP16 EV 4821');
    expect(normalisePlate('UP16EV4821')).toBe('UP16 EV 4821');
    expect(normalisePlate('dl-1c-aa-1234')).toBe('DL1 CAA 1234');
    expect(normalisePlate('UP16 EV 48')).toBeNull();
    expect(normalisePlate('hello')).toBeNull();
  });

  it('adds EV-17 with a driver; it publishes telemetry within 10 s; audited; bell row; driver list updates', async () => {
    const free = (await request(app).get('/api/drivers?unassigned').set('Cookie', D()).expect(200)).body as { id: string; name: string; vanCode: string | null }[];
    expect(free.map((x) => x.name)).toEqual(['Neha Gupta']);
    const all = (await request(app).get('/api/drivers').set('Cookie', D()).expect(200)).body as { name: string; vanCode: string | null }[];
    expect(all).toContainEqual({ id: driverId, name: 'Arjun Verma', vanCode: 'EV-07' });

    const t0 = Date.now();
    const r = await request(app).post('/api/vans').set('Cookie', D()).send({ plate: 'up16 ev 4999', model: 'Tata Ace EV', driverId: free[0]!.id }).expect(201);
    expect(r.body.van).toMatchObject({ code: 'EV-17', plate: 'UP16 EV 4999', driver: { name: 'Neha Gupta' } });
    expect(await until(() => rt.ingest.vans.has('EV-17'), 10_000)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect((await User.findOne({ email: 'neha@test.local' }).lean())!.vanId).not.toBeNull();
    expect(await Audit.countDocuments({ action: 'van.add', 'target.id': 'EV-17' })).toBe(1);
    expect(await Notification.countDocuments({ kind: 'van_added', refId: 'EV-17', sub: 'UP16 EV 4999 · at the depot' })).toBe(1);
    expect((await request(app).get('/api/drivers?unassigned=true').set('Cookie', D()).expect(200)).body).toEqual([]);
    expect((await request(app).get('/api/search?q=4999').set('Cookie', D()).expect(200)).body[0]).toMatchObject({ title: 'EV-17 · UP16 EV 4999' });
  }, 30_000);

  it('a taken plate is 409 PLATE_TAKEN; a bad plate or an assigned driver is 400 with the design\'s text', async () => {
    let r = await request(app).post('/api/vans').set('Cookie', D()).send({ plate: 'UP16EV4999', model: 'Tata Ace EV', driverId: null }).expect(409);
    expect(r.body.error).toMatchObject({ code: 'PLATE_TAKEN', message: 'That plate is already in the fleet.' });
    r = await request(app).post('/api/vans').set('Cookie', D()).send({ plate: 'ABC', model: 'Tata Ace EV', driverId: null }).expect(400);
    expect(r.body.error.message).toBe('Use a plate like UP16 EV 4821.');
    await request(app).post('/api/vans').set('Cookie', D()).send({ plate: 'UP16 EV 5000', model: 'Tata Ace EV', driverId: driverId }).expect(400);
    await request(app).post('/api/vans').set('Cookie', D()).send({ plate: 'UP16 EV 5000', model: 'Other', driverId: null }).expect(400);
    const ok = await request(app).post('/api/vans').set('Cookie', D()).send({ plate: 'UP16 EV 5000', model: 'Tata Ace EV', driverId: null }).expect(201);
    expect(ok.body.van).toMatchObject({ code: 'EV-18', driver: null });
  });
});
