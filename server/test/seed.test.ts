import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { Org } from '../src/models/org.js';
import { User } from '../src/models/user.js';
import { Bay, Charger } from '../src/modules/chargers/model.js';
import { MapLayer, RoadEdge, RoadNode } from '../src/modules/map/model.js';
import { FleetDaily, HealthMonthly, TelemetryMin, VanDaily, VanEvent } from '../src/modules/telemetry/model.js';
import { Van } from '../src/modules/vans/model.js';
import { WorkOrder, Workshop, WorkshopQueue } from '../src/modules/workorders/model.js';
import { Counter } from '../src/models/counter.js';
import { Incident } from '../src/modules/incidents/model.js';
import { localDay, localMidnight } from '../src/seed/history.js';
import { runSeed, type SeedOptions } from '../src/seed/run.js';
import { fixtureOcm, fixtureOsm, nodeId } from './fixtures/osm.js';
import { startTestDb } from './mongo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
const today = new Date('2026-12-09T06:30:00Z');
const opts = (): SeedOptions => ({
  log: createMemoryLogger(),
  dataDir: 'unused-in-tests',
  overpassUrl: 'http://fixture',
  refresh: false,
  today,
  demo: { dispatcherEmail: 'dispatcher@test.example', dispatcherPassword: 'dispatch-pass-123', driverEmail: 'driver@test.example', driverPassword: 'driver-pass-123' },
  osm: fixtureOsm(),
  ocmPois: fixtureOcm,
  dispatchPhone: '+91 120 400 0000',
});

beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
  // The seed is dated 9 Dec 2026 (fixed, for deterministic history) and seeded minute buckets
  // expire 30 days after their hour: once the real date passes 9 Dec, MongoDB's TTL monitor
  // deletes the oldest ones between the two seed runs and the counts no longer match.
  await mongoose.connection.db!.admin().command({ setParameter: 1, ttlMonitorEnabled: false });
}, 300_000);
afterAll(async () => {
  await db.stop();
});

describe('module ① seed (fixtures)', () => {
  let first: Awaited<ReturnType<typeof runSeed>>;

  it('seeds graph, layers, org, bays, users, vans, chargers and history', async () => {
    first = await runSeed(opts());
    expect(first.graph.depotNodeId).toBe(nodeId(1, 1));
    expect(first.graph.depotSnapM).toBeLessThanOrEqual(100);
    expect(await RoadNode.countDocuments()).toBe(16);
    expect(await RoadEdge.countDocuments()).toBe(24);
    expect(await MapLayer.countDocuments({ layer: 'labels' })).toBe(4);
    const labels = (await MapLayer.findOne({ zoom: 0, layer: 'labels' }).lean())!.labels;
    expect(labels.map((l) => `${l.text}:${l.source}`).sort()).toEqual(['Hindon:osm', 'Indirapuram:wikidata', 'Sahibabad:osm']);

    const org = (await Org.findOne().lean())!;
    expect(org).toMatchObject({ name: 'GreenFleet demo', timeZone: 'Asia/Kolkata', autopilot: { enabled: true } });
    expect(org.depot).toMatchObject({ name: 'Sahibabad depot', lat: 28.66585, lon: 77.35115, nodeId: nodeId(1, 1) });
    expect(org.chargingPolicy).toMatchObject({ targetPct: 100, maxBays: 8, maxKw: 59.2 });
    expect(org.dispatchPhone).toBe('+91 120 400 0000');

    expect(await Bay.countDocuments()).toBe(8);
    expect(await Workshop.countDocuments()).toBe(2);
    expect(await Van.countDocuments()).toBe(30);
    expect(await Van.countDocuments({ driverId: { $ne: null } })).toBe(25);
    const ev07 = (await Van.findOne({ code: 'EV-07' }).populate<{ driverId: { name: string; email: string } }>('driverId').lean())!;
    expect(ev07.plate).toBe('UP16 EV 4821');
    expect(ev07.driverId.name).toBe('Arjun Verma');
    expect(ev07.driverId.email).toBe('driver@test.example');
    expect(ev07.inServiceSince.toISOString().slice(0, 10)).toBe('2025-03-01');
    expect(ev07.odoKmAtSeed).toBeGreaterThan(10_000);

    const dispatcher = (await User.findOne({ role: 'dispatcher' }).lean())!;
    expect(dispatcher.name).toBe('Riya Sharma');
    expect(await bcrypt.compare('dispatch-pass-123', dispatcher.passwordHash!)).toBe(true);
    expect(await User.countDocuments({ role: 'driver', passwordHash: { $ne: null } })).toBe(1);

    const chargers = await Charger.find().sort({ source: 1 }).lean();
    expect(chargers.map((c) => [c.source, c.name])).toEqual([['ocm', 'OCM Hub'], ['osm', 'FCS']]);
    expect(chargers.map((c) => c.displayName)).toEqual(['OCM Hub · Sahibabad', 'FCS · Sahibabad']);
    expect(first.chargers.bySource).toEqual({ ocm: 1, osm: 1 });

    expect(await VanDaily.countDocuments({ seeded: { $ne: true } })).toBe(0);
    expect(await HealthMonthly.distinct('m')).toHaveLength(13);
    expect(await FleetDaily.countDocuments()).toBe(first.history.fleetDaily);
    expect(await TelemetryMin.countDocuments()).toBe(first.history.minuteBuckets);
    expect(await VanEvent.countDocuments()).toBe(first.history.events);
  }, 300_000);

  it('seeds the design\'s five resolved incidents from real seeded heat episodes, numbered from INC-2401', async () => {
    expect(first.incidents.codes).toEqual(['INC-2401', 'INC-2402', 'INC-2403', 'INC-2404', 'INC-2405']);
    expect((await Counter.findById('INC').lean())!.seq).toBe(2405);
    const incs = await Incident.find({ seeded: true }).sort({ code: 1 }).lean();
    expect(incs).toHaveLength(5);
    const chargerNames = (await Charger.find().lean()).map((c) => c.displayName);
    const shifts = new Set<string>();
    for (const [i, inc] of incs.entries()) {
      expect(inc).toMatchObject({ type: 'battery_heat', state: 'resolved', managedBy: 'autopilot', injected: false, seeded: true, severity: 'critical' });
      // Oldest first, before today, one per van-shift.
      if (i > 0) expect(inc.openedAt.getTime()).toBeGreaterThan(incs[i - 1]!.openedAt.getTime());
      expect(inc.resolvedAt!.getTime()).toBeLessThan(localMidnight(localDay(today)).getTime());
      const key = `${inc.vanId}|${localDay(inc.openedAt)}`;
      expect(shifts.has(key)).toBe(false);
      shifts.add(key);
      // Found by the live rule from a real seeded episode on that van and day.
      const f = inc.facts as Record<string, unknown>;
      expect(f.trigger === 'forecast' || (f.z as number) >= 3).toBe(true);
      const ep = await VanEvent.findOne({ v: inc.vanId, seeded: true, type: { $in: ['heat_event', 'battery_warm'] }, at: { $gte: new Date(inc.openedAt.getTime() - 12 * 3_600_000), $lte: new Date(inc.openedAt.getTime() + 12 * 3_600_000) } }).lean();
      expect(ep).not.toBeNull();
      expect(f.marginC).toBeCloseTo(50 - (f.caughtC as number), 5);
      expect(typeof f.decisionMs).toBe('number');
      expect(f.seededAssumptions).toMatch(/charge % from the seeded energy/);
      // Real candidates (the fixture's two chargers or the depot), one chosen.
      expect(inc.candidates.filter((c) => c.chosen)).toHaveLength(1);
      for (const c of inc.candidates) expect(c.kind === 'depot' || chargerNames.includes(c.name)).toBe(true);
      // A full timeline, in time order, ending with the resolution.
      const kinds = inc.events.map((e) => e.kind);
      expect([...kinds.filter((k) => k !== 'rising')].sort()).toEqual(['acknowledged', 'arrived', 'detected', 'reroute', 'resolved']);
      expect(kinds.indexOf('detected')).toBeLessThan(kinds.indexOf('reroute'));
      expect(kinds[kinds.length - 1]).toBe('resolved');
      const times = inc.events.map((e) => e.at.getTime());
      expect([...times].sort((a, b) => a - b)).toEqual(times);
      const chart = inc.chart as { points: [number, number][]; band: unknown; limitC: number };
      expect(chart.points.length).toBeGreaterThanOrEqual(10);
      expect(chart.limitC).toBe(50);
      expect(chart.points[chart.points.length - 1]![1]).toBeCloseTo(f.caughtC as number, 5);
    }
  }, 300_000);

  it('seeds completed work orders from the maintenance events, in date order, ending at WO-0192', async () => {
    const events = await VanEvent.find({ seeded: true, type: { $in: ['service', 'tyre_rotation', 'heat_event'] } }).sort({ at: 1, v: 1 }).lean();
    expect(events.length).toBeGreaterThan(0);
    const base = 192 - events.length; // numbered backwards: the last seeded order is WO-0192
    expect(first.workOrders).toMatchObject({ count: events.length, first: `WO-${String(base + 1).padStart(4, '0')}`, last: 'WO-0192' });
    const wos = await WorkOrder.find({ seeded: true }).sort({ code: 1 }).lean();
    expect(wos).toHaveLength(events.length);
    const shops = new Map((await Workshop.find().lean()).map((w) => [w._id.toString(), w]));
    for (const [i, w] of wos.entries()) {
      const e = events[i]!;
      expect(w.code).toBe(`WO-${String(base + 1 + i).padStart(4, '0')}`);
      expect(w).toMatchObject({ vanId: e.v, status: 'completed', seeded: true, createdBy: null });
      expect(w.createdAt.getTime()).toBe(e.at.getTime());
      expect(w.sentToWorkshopAt!.getTime()).toBe(e.at.getTime());
      const shop = shops.get(w.workshopId.toString())!;
      if (e.type === 'service') expect([w.task, shop.kind, w.completedAt!.getTime()]).toEqual(['Scheduled service', 'oem', e.at.getTime()]);
      if (e.type === 'tyre_rotation') expect([w.task, shop.kind, w.completedAt!.getTime()]).toEqual(['Tyre rotation', 'depot', e.at.getTime()]);
      if (e.type === 'heat_event') {
        expect([w.task, shop.kind]).toEqual(['Battery cooling system inspection', 'oem']);
        expect(w.completedAt!.getTime()).toBeGreaterThan(e.at.getTime());
        // Assumption: the inspection is at the start of the next shift, 08:00 local.
        expect(new Date(w.completedAt!.getTime() + 5.5 * 3_600_000).toISOString().slice(11, 16)).toBe('08:00');
      }
      expect(w.completedAt!.getTime()).toBeLessThan(today.getTime() + 86_400_000);
    }
    expect(await WorkshopQueue.countDocuments({ seeded: true, status: 'done' })).toBe(events.length);
    expect((await Counter.findById('WO').lean())!.seq).toBe(192);
    // A counter left higher by an older seeded range (WO-0101…) comes back down on re-seed when no live order is above.
    await Counter.updateOne({ _id: 'WO' }, { $set: { seq: 225 } });
    const { seedWorkOrders } = await import('../src/seed/workorders.js');
    await seedWorkOrders({ log: createMemoryLogger(), orgId: (await Org.findOne().lean())!._id });
    expect((await Counter.findById('WO').lean())!.seq).toBe(192);
  }, 300_000);

  it('the first live order is WO-0193 whatever the seed date: two dates, different counts, same end', async () => {
    const { seedWorkOrders } = await import('../src/seed/workorders.js');
    const { generateHistory } = await import('../src/seed/history.js');
    const { vanProfiles } = await import('../src/seed/profiles.js');
    const orgId = (await Org.findOne().lean())!._id;
    const saved = await VanEvent.find({ seeded: true }).lean();
    const counts: number[] = [];
    try {
      for (const date of ['2026-12-15T06:30:00Z', '2027-01-10T06:30:00Z']) {
        const d = new Date(date);
        await VanEvent.deleteMany({ seeded: true });
        await VanEvent.insertMany(generateHistory(d, vanProfiles(d)).events);
        const r = await seedWorkOrders({ log: createMemoryLogger(), orgId });
        counts.push(r.count);
        expect(r.last).toBe('WO-0192');
        expect(r.first).toBe(`WO-${String(193 - r.count).padStart(4, '0')}`);
        expect((await Counter.findById('WO').lean())!.seq).toBe(192); // the next live order: WO-0193
      }
      expect(counts[0]).not.toBe(counts[1]);
    } finally {
      await VanEvent.deleteMany({ seeded: true });
      await VanEvent.insertMany(saved);
      await seedWorkOrders({ log: createMemoryLogger(), orgId });
    }
  }, 300_000);

  it('is idempotent and keeps edits to identity data', async () => {
    await Org.updateOne({}, { $set: { name: 'Renamed by dispatcher', 'autopilot.enabled': false } });
    // A real (live) minute bucket must survive a re-seed.
    const real = await TelemetryMin.findOne({ v: 'EV-03' }).lean();
    await TelemetryMin.updateOne({ _id: real!._id }, { $set: { seeded: false, n: 7 } });
    // Live daily, fleet-daily and health rows on seeded days: a re-seed must not collide
    // with them (it did: E11000 on vanDaily after the module ② live runs) or replace them.
    const day = (await VanDaily.findOne({ v: 'EV-03' }).sort({ d: -1 }).lean())!;
    await VanDaily.deleteOne({ _id: day._id });
    const { _id: _drop, ...rest } = day;
    await VanDaily.create({ ...rest, km: 12.5, seeded: false });
    const fday = (await FleetDaily.findOne().sort({ d: -1 }).lean())!;
    await FleetDaily.updateOne({ _id: fday._id }, { $set: { seeded: false } });
    const health = (await HealthMonthly.findOne({ v: 'EV-03' }).sort({ m: -1 }).lean())!;
    await HealthMonthly.updateOne({ _id: health._id }, { $set: { seeded: false } });

    // A live work order after the seeded ones.
    const liveCode = `WO-${String(68 + first.workOrders.count).padStart(4, '0')}`;
    const shop = (await Workshop.findOne().lean())!;
    await WorkOrder.create({ orgId: shop.orgId, code: liveCode, vanId: 'EV-03', task: 'Live order', workshopId: shop._id, workshopName: shop.name, slot: { id: 'tomorrow_0800', label: 'Tomorrow 08:00', at: today }, createdAt: today });
    await Counter.updateOne({ _id: 'WO' }, { $max: { seq: 68 + first.workOrders.count } });

    const again = await runSeed(opts());
    expect(again.history).toEqual(first.history);
    expect(await Van.countDocuments()).toBe(30);
    expect(await User.countDocuments()).toBe(26);
    expect(await Bay.countDocuments()).toBe(8);
    expect(await RoadEdge.countDocuments()).toBe(24);
    expect(await Charger.countDocuments()).toBe(2);
    expect(await VanDaily.countDocuments()).toBe(first.history.vanDaily);
    expect((await Org.findOne().lean())!.name).toBe('Renamed by dispatcher');
    expect((await Org.findOne().lean())!.autopilot!.enabled).toBe(false);
    expect((await TelemetryMin.findById(real!._id).lean())!.n).toBe(7);
    expect(await TelemetryMin.countDocuments()).toBe(first.history.minuteBuckets);
    const liveDay = (await VanDaily.findOne({ v: 'EV-03', d: day.d }).lean())!;
    expect(liveDay).toMatchObject({ km: 12.5, seeded: false });
    expect(await FleetDaily.countDocuments({ d: fday.d, seeded: false })).toBe(1);
    expect(await HealthMonthly.countDocuments({ v: 'EV-03', m: health.m, seeded: false })).toBe(1);
    expect(again.incidents.codes).toEqual(first.incidents.codes);
    expect(await Incident.countDocuments({ seeded: true })).toBe(5);
    // Seeded work orders are replaced, not duplicated; a live order keeps its number.
    expect(again.workOrders).toEqual(first.workOrders);
    expect(await WorkOrder.countDocuments({ seeded: true })).toBe(first.workOrders.count);
    expect(await WorkshopQueue.countDocuments({ seeded: true })).toBe(first.workOrders.count);
    expect(await WorkOrder.findOne({ code: liveCode }).lean()).toMatchObject({ task: 'Live order', seeded: false });
    expect((await Counter.findById('WO').lean())!.seq).toBe(68 + first.workOrders.count);
  }, 300_000);
});
