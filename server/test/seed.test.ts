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
import { Workshop } from '../src/modules/workorders/model.js';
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
  }, 300_000);
});
