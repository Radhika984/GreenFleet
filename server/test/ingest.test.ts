import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dieselKgPerKm, gridKgForKwh, project, unproject, type Telemetry } from '@greenfleet/shared';
import { Bus } from '../src/core/bus.js';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { stripOldFull } from '../src/jobs/telemetryRetention.js';
import { Ingest, SCALE } from '../src/modules/telemetry/ingest.js';
import { FleetDaily, SLIM_RETENTION_DAYS, TelemetryHour, TelemetryMin, TelemetryRaw, VanDaily, VanEvent, VanState } from '../src/modules/telemetry/model.js';
import { clearDb, startTestDb } from './mongo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
}, 300_000);
afterAll(async () => {
  await db.stop();
});

const DEPOT = { x: 2552, y: 1573 };
const T0 = Date.parse('2026-12-09T04:00:00Z'); // 09:30 IST: inside the solar window
const at = (x: number, y: number) => unproject(x, y);

function msg(id: string, t: number, over: Partial<Telemetry> = {}): Telemetry {
  const { lat, lon } = at(DEPOT.x + 1000, DEPOT.y + 1000);
  return { v: 1, id, t, lat, lon, hdg: 90, spd: 36, soc: 60, tp: 32, mt: Array.from({ length: 12 }, () => 32), kw: 6, volt: 320, odo: 1000, ts: 1, ...over };
}

describe('telemetry ingest (EXT-SIM-02, data-api §2.3)', () => {
  const clock = fixedClock(new Date(T0));
  let bus: Bus;
  let ingest: Ingest;

  beforeEach(async () => {
    await clearDb();
    bus = new Bus();
    clock.set(new Date(T0));
    ingest = new Ingest({ bus, log: createMemoryLogger(), clock, depot: DEPOT });
    await ingest.start();
  });

  const feed = (t: Telemetry) => {
    clock.set(new Date(t.t));
    bus.emit('telemetry', t);
  };

  it('writes raw messages, minute buckets (scaled), hour and day rollups', async () => {
    // 130 s of driving at 36 km/h (10 m/s), 6 kW, odometer +10 m per second.
    for (let s = 0; s < 130; s++) feed(msg('EV-07', T0 + s * 1000, { odo: 1000 + s * 0.01, tp: 30 + s / 100, mt: Array.from({ length: 12 }, (_, i) => 30 + s / 100 + (i === 5 ? 2 : 0)) }));
    // A duplicate and an out-of-order message are ignored.
    feed(msg('EV-07', T0 + 129_000, { odo: 2000 }));
    feed(msg('EV-07', T0 + 50_000, { odo: 2000 }));
    await ingest.drain();
    await ingest.flushMinutes(true);

    expect(await TelemetryRaw.countDocuments({ v: 'EV-07' })).toBe(130);
    const bucket = (await TelemetryMin.findOne({ v: 'EV-07', h: new Date(T0) }).lean())!;
    expect(bucket.n).toBe(3);
    expect(bucket.seeded).toBe(false);
    const full = bucket.full as Record<keyof typeof SCALE, (number | null)[]>;
    expect(full.km).toHaveLength(60);
    expect(full.km.slice(0, 3)).toEqual([590, 600, 100]); // metres: first message has no delta
    expect(full.kwh[1]).toBe(100); // 60 s × 6 kW = 0.1 kWh = 100 Wh
    expect(full.spd[0]).toBe(360);
    expect(full.mod[0]).toBe(Math.round((30 + 0.59 + 2) * 10));
    expect(full.km[3]).toBeNull();
    expect(bucket.slim!.t[0]).toBe(Math.round((30 + 0.295) * 10));
    expect(bucket.slim!.kw[0]).toBe(60);
    expect(bucket.slim!.sag[0]).toBeNull(); // no OCV fit yet: sag is unknown, not zero
    expect(bucket.expireAt.getTime()).toBe(T0 + 31 * 86_400_000); // SLIM_RETENTION_DAYS: 30 scored days + the warm-up day (module ⑩)
    expect(SLIM_RETENTION_DAYS).toBe(31);

    const hour = (await TelemetryHour.findOne({ v: 'EV-07', h: new Date(T0) }).lean())!;
    expect(hour.km).toBeCloseTo(1.29, 6);
    expect(hour.kwh).toBeCloseTo(0.215, 3);
    expect(hour.driveMin).toBe(3);
    expect(hour.n).toBe(3);

    const day = (await VanDaily.findOne({ v: 'EV-07', d: '2026-12-09' }).lean())!;
    expect(day.km).toBeCloseTo(1.29, 2);
    expect(day.kwhDriven).toBeCloseTo((129 * 6) / 3600, 3);
    expect(day.kwhCharged).toBe(0);
    expect(day.seeded).toBe(false);
    expect(day.maxTempC).toBeCloseTo(31.3, 1);

    const fleet = (await FleetDaily.findOne({ d: '2026-12-09' }).lean())!;
    expect(fleet.vans).toBe(1);
    expect(fleet.dieselKg).toBeCloseTo(day.km * dieselKgPerKm(), 2);
    expect(fleet.gridKg).toBeCloseTo(gridKgForKwh(day.kwhDriven), 2);
    expect(fleet.netKg).toBeCloseTo(day.km * dieselKgPerKm() - gridKgForKwh(day.kwhDriven), 2); // from unrounded parts
  });

  it('counts charger energy, the solar window and the time scale', async () => {
    const { lat, lon } = at(DEPOT.x, DEPOT.y);
    bus.emit('telemetry', msg('EV-16', T0, { lat, lon, spd: 0, kw: -7.4 }));
    bus.emit('vanEvent', { v: 1, id: 'EV-16', t: T0, type: 'plugged', data: { where: 'bay', bayN: 2, chargerId: null } });
    for (let s = 1; s <= 60; s++) feed(msg('EV-16', T0 + s * 1000, { lat, lon, spd: 0, kw: -7.4 }));
    expect(ingest.status(ingest.vans.get('EV-16')!)).toBe('charging');
    expect(ingest.activity(ingest.vans.get('EV-16')!)).toBe('charging');
    // An injected-incident van at 30×: one wall second is 30 simulated seconds.
    feed(msg('EV-07', T0, { ts: 30 }));
    feed(msg('EV-07', T0 + 1000, { ts: 30, odo: 1000.3 }));
    await ingest.flushMinutes(true);

    const d16 = (await VanDaily.findOne({ v: 'EV-16' }).lean())!;
    expect(d16.kwhCharged).toBeCloseTo((60 * 7.4) / 3600, 3);
    expect(d16.kwhOffPeak).toBeCloseTo(d16.kwhCharged, 6);
    const d07 = (await VanDaily.findOne({ v: 'EV-07' }).lean())!;
    expect(d07.kwhDriven).toBeCloseTo((6 * 30) / 3600, 4);
    expect(d07.km).toBeCloseTo(0.3, 3);
    expect((await TelemetryHour.findOne({ v: 'EV-16' }).lean())!.chargeMin).toBe(2);
  });

  it('does not count charging outside 09:00–16:00 as solar', async () => {
    const night = Date.parse('2026-12-09T14:00:00Z'); // 19:30 IST
    for (let s = 0; s <= 30; s++) feed(msg('EV-24', night + s * 1000, { spd: 0, kw: -7.4 }));
    await ingest.flushMinutes(true);
    const d = (await VanDaily.findOne({ v: 'EV-24' }).lean())!;
    expect(d.kwhCharged).toBeGreaterThan(0);
    expect(d.kwhOffPeak).toBe(0);
  });

  it('derives status (depot, moving, stale) and counts', async () => {
    const depot = at(DEPOT.x + 40, DEPOT.y);
    feed(msg('EV-18', T0, { lat: depot.lat, lon: depot.lon, spd: 0, kw: 0.05 }));
    feed(msg('EV-07', T0 + 500));
    expect(ingest.status(ingest.vans.get('EV-18')!)).toBe('depot');
    expect(ingest.status(ingest.vans.get('EV-07')!)).toBe('moving');
    expect(ingest.counts()).toMatchObject({ all: 2, moving: 1, depot: 1, charging: 0, attention: 0 });
    const pos = ingest.positions().find((p) => p.id === 'EV-07')!;
    const [x, y] = project(msg('EV-07', 0).lat, msg('EV-07', 0).lon);
    expect(pos.x).toBeCloseTo(x, 0);
    expect(pos.y).toBeCloseTo(y, 0);
    expect(pos.stale).toBe(false);
    clock.set(new Date(T0 + 3 * 60_000 + 1000)); // > 3 min without telemetry
    expect(ingest.positions().every((p) => p.stale)).toBe(true);
    expect(ingest.vanUpdate('EV-07')).toMatchObject({ soc: 60, rangeKm: Math.round(((60 / 100) * 21.3) / 0.138), stale: true });
  });

  it('computes voltage sag from a rest-sample OCV fit', async () => {
    // 80 rest samples across 40–60 % SoC on the line OCV = 300 + 0.45 × SoC.
    for (let s = 0; s < 80; s++) {
      const soc = 40 + (s % 21);
      feed(msg('EV-03', T0 + s * 1000, { spd: 0, kw: 0.05, soc, volt: 300 + 0.45 * soc }));
    }
    // Under load at 50 %: 5 V below the expected OCV.
    feed(msg('EV-03', T0 + 120_000, { spd: 30, kw: 6, soc: 50, volt: 300 + 0.45 * 50 - 5 }));
    await ingest.flushMinutes(true);
    const b = (await TelemetryMin.findOne({ v: 'EV-03' }).lean())!;
    expect(b.slim!.sag[2]).toBe(50);
    await ingest.stop();
    const st = (await VanState.findOne({ v: 'EV-03' }).lean())! as { ocv: { n: number } };
    expect(st.ocv.n).toBe(80);
  });

  it('records each BMS derate as one episode on the van timeline', async () => {
    feed(msg('EV-07', T0));
    bus.emit('vanEvent', { v: 1, id: 'EV-07', t: T0 + 1000, type: 'bms_derate', data: { module: 7, moduleC: 60.1, limitPct: 99 } });
    expect(ingest.vans.get('EV-07')!.derating).toBe(true); // the detector keeps a heat alarm open meanwhile
    await ingest.stop();
    const again = new Ingest({ bus, log: createMemoryLogger(), clock, depot: DEPOT });
    await again.start();
    expect(again.vans.get('EV-07')!.derating).toBe(true); // survives a restart
    ingest = again;
    bus.emit('vanEvent', { v: 1, id: 'EV-07', t: T0 + 600_000, type: 'bms_derate_end', data: { moduleC: 57.9, peakC: 64.9, minLimitPct: 30 } });
    expect(ingest.vans.get('EV-07')!.derating).toBe(false);
    await ingest.drain();
    const ev = await VanEvent.find({ v: 'EV-07', type: 'bms_derate' }).lean();
    expect(ev).toHaveLength(1);
    expect(ev[0]!.at.getTime()).toBe(T0 + 1000);
    expect(ev[0]!.data).toMatchObject({ module: 7, moduleC: 60.1, limitPct: 99, peakC: 64.9, minLimitPct: 30, endC: 57.9, durationS: 599 });
    expect(new Date(ev[0]!.data.endAt).getTime()).toBe(T0 + 600_000);
  });

  it('restores state after a restart and keeps today\'s totals', async () => {
    for (let s = 0; s < 61; s++) feed(msg('EV-05', T0 + s * 1000, { odo: 500 + s * 0.01 }));
    await ingest.stop(); // flushes minutes and snapshots vanState
    const again = new Ingest({ bus: new Bus(), log: createMemoryLogger(), clock, depot: DEPOT });
    await again.start();
    expect(again.vans.get('EV-05')!.day.km).toBeCloseTo(0.6, 3);
    expect(again.vans.get('EV-05')!.last.odo).toBeCloseTo(500.6, 3);
    await again.stop();
  });

  it('strips the full series after 14 days and keeps the slim one', async () => {
    const old = new Date(T0 - 15 * 86_400_000);
    await TelemetryMin.create({ v: 'EV-01', h: old, n: 1, full: { km: [1] }, slim: { t: [300], kw: [10], sag: [5] }, expireAt: new Date(T0 + 86_400_000) });
    await TelemetryMin.create({ v: 'EV-01', h: new Date(T0 - 86_400_000), n: 1, full: { km: [1] }, slim: { t: [300], kw: [10], sag: [5] }, expireAt: new Date(T0 + 86_400_000) });
    expect(await stripOldFull(clock)).toBe(1);
    const docs = await TelemetryMin.find({ v: 'EV-01' }).sort({ h: 1 }).lean();
    expect(docs[0]!.full).toBeUndefined();
    expect(docs[0]!.slim!.t).toEqual([300]);
    expect(docs[1]!.full).toBeDefined();
  });
});
