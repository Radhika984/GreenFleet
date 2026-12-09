import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fixedClock } from '../src/core/clock.js';
import { createMemoryLogger } from '../src/core/log.js';
import { getUsageMb } from '../src/db/mongo.js';
import {
  GUARD_JOB_ID,
  isDailyRunDue,
  localParts,
  runStorageGuard,
} from '../src/jobs/storageGuard.js';
import { Audit } from '../src/models/audit.js';
import { JobRun } from '../src/models/jobRun.js';
import { clearDb, startTestDb } from './mongo.js';

let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
});
afterAll(async () => {
  await db.stop();
});
beforeEach(clearDb);

const col = (name: string) => mongoose.connection.db!.collection(name);
const clock = fixedClock('2026-12-08T22:00:00Z'); // 03:30 IST on 9 Dec

/** 1,000 hour buckets of ~4 KB (oldest first from 1 Nov) plus protected data. */
async function seed() {
  const start = Date.UTC(2026, 10, 1);
  const buckets = Array.from({ length: 1000 }, (_, i) => ({
    v: `EV-${String((i % 30) + 1).padStart(2, '0')}`,
    h: new Date(start + i * 3_600_000),
    slim: { t: Array.from({ length: 60 }, (_, k) => k), kw: 'x'.repeat(3500) },
  }));
  // Insert in shuffled order so the guard must sort by h, not by insertion.
  await col('telemetryMin').insertMany([...buckets].reverse());
  await col('incidents').insertMany(Array.from({ length: 20 }, (_, i) => ({ code: `INC-${i}`, chart: 'y'.repeat(2000) })));
  await col('telemetryHour').insertMany(Array.from({ length: 20 }, (_, i) => ({ v: 'EV-01', h: new Date(start + i * 3_600_000) })));
  await col('vanDaily').insertMany(Array.from({ length: 20 }, (_, i) => ({ v: 'EV-01', d: `2026-11-${10 + i}` })));
  await col('fleetDaily').insertOne({ d: '2026-11-01' });
  await col('healthMonthly').insertOne({ v: 'EV-01', m: '2026-11' });
  await col('audits').insertOne({ action: 'seed', at: new Date() });
}

describe('storage guard (G1)', () => {
  it('above 85 % deletes only the oldest per-minute buckets until ≤ 80 %, then logs and audits', async () => {
    await seed();
    const used = await getUsageMb();
    const limitMb = used / 0.9; // 90 % used
    const log = createMemoryLogger();

    const r = await runStorageGuard({ limitMb, log, clock });

    expect(r.status).toBe('pruned');
    expect(r.pct).toBeCloseTo(90, 0);
    expect(r.afterPct).toBeLessThanOrEqual(80);
    expect(r.deletedBuckets).toBeGreaterThan(0);

    // The oldest were deleted: the remaining buckets are exactly the newest ones.
    const remaining = await col('telemetryMin').find({}).sort({ h: 1 }).toArray();
    expect(remaining.length).toBe(1000 - r.deletedBuckets);
    const firstKept = Date.UTC(2026, 10, 1) + r.deletedBuckets * 3_600_000;
    expect(remaining[0]?.h.getTime()).toBe(firstKept);
    expect(r.oldestKeptH).toBe(new Date(firstKept).toISOString());

    // Protected collections untouched.
    expect(await col('incidents').countDocuments()).toBe(20);
    expect(await col('telemetryHour').countDocuments()).toBe(20);
    expect(await col('vanDaily').countDocuments()).toBe(20);
    expect(await col('fleetDaily').countDocuments()).toBe(1);
    expect(await col('healthMonthly').countDocuments()).toBe(1);
    expect(await col('audits').countDocuments({ action: 'seed' })).toBe(1);

    // Logged, audited and recorded.
    const line = log.lines.find((l) => l.job === GUARD_JOB_ID);
    expect(line).toMatchObject({ level: 'warn', status: 'pruned', deletedBuckets: r.deletedBuckets });
    const audit = await Audit.findOne({ action: 'storage.prune' }).lean();
    expect(audit).toMatchObject({ actor: { type: 'system', id: GUARD_JOB_ID }, target: { type: 'telemetryMin' } });
    const run = await JobRun.findById(GUARD_JOB_ID).lean();
    expect(run?.result).toMatchObject({ status: 'pruned', deletedBuckets: r.deletedBuckets });
  });

  it('at or below 85 % deletes nothing and writes no audit', async () => {
    await seed();
    const used = await getUsageMb();
    const log = createMemoryLogger();
    // At 85 % (1e-9 above, against float rounding): the guard sees the same measured size (a second dbStats reading can drift
    // upwards while WiredTiger settles, which would make this boundary test flaky).
    const r = await runStorageGuard({ limitMb: (used / 0.85) * (1 + 1e-9), log, clock, measureMb: async () => used });
    expect(r.status).toBe('ok');
    expect(r.deletedBuckets).toBe(0);
    expect(await col('telemetryMin').countDocuments()).toBe(1000);
    expect(await Audit.countDocuments({ action: 'storage.prune' })).toBe(0);
    expect(log.lines[0]).toMatchObject({ level: 'info', status: 'ok' });
    expect((await JobRun.findById(GUARD_JOB_ID).lean())?.result).toMatchObject({ status: 'ok' });
  });

  it('reports an error when above the limit with no per-minute data left', async () => {
    const log = createMemoryLogger();
    const r = await runStorageGuard({
      limitMb: 100,
      log,
      clock,
      measureMb: async () => 95,
      deleteOldest: async () => 0,
      oldestKept: async () => null,
    });
    expect(r.status).toBe('over_limit_nothing_to_prune');
    expect(log.lines[0]).toMatchObject({ level: 'error' });
    expect(await Audit.countDocuments()).toBe(0);
  });

  it('runs daily at 03:30 in the org time zone, once per local day', () => {
    // 22:00 UTC = 03:30 IST next day.
    expect(localParts(new Date('2026-12-08T22:00:00Z'), 'Asia/Kolkata')).toEqual({ day: '2026-12-09', hour: 3, minute: 30 });
    expect(isDailyRunDue(new Date('2026-12-08T21:50:00Z'), 'Asia/Kolkata', null)).toBe(false); // 03:20
    expect(isDailyRunDue(new Date('2026-12-08T22:00:00Z'), 'Asia/Kolkata', null)).toBe(true);
    expect(isDailyRunDue(new Date('2026-12-08T22:00:00Z'), 'Asia/Kolkata', '2026-12-09')).toBe(false);
    expect(isDailyRunDue(new Date('2026-12-09T12:00:00Z'), 'Asia/Kolkata', '2026-12-08')).toBe(true);
  });
});
