import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMemoryLogger } from '../src/core/log.js';
import { syncAllIndexes } from '../src/db/mongo.js';
import { startTelemetryRetention } from '../src/jobs/telemetryRetention.js';
import { TelemetryMin } from '../src/modules/telemetry/model.js';
import { startTestDb } from './mongo.js';

/**
 * A scheduled job that fails during a database drop is retried with backoff instead of waiting
 * for its next schedule. Integration: the real retention job on the test
 * database, with the first two writes failing as during a drop (the driver's pool-cleared error),
 * and the backoff shortened to milliseconds.
 */
let db: Awaited<ReturnType<typeof startTestDb>>;
beforeAll(async () => {
  db = await startTestDb();
  await syncAllIndexes(createMemoryLogger());
}, 120_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.stop();
});

describe('telemetry retention during a database drop', () => {
  it('fails twice, is retried at once by the backoff (not an hour later), and then strips the old buckets', async () => {
    const now = new Date('2030-03-13T06:30:00Z');
    const old = new Date(now.getTime() - 20 * 86_400_000);
    const nulls = Array.from({ length: 60 }, () => null);
    await TelemetryMin.collection.insertOne({ v: 'EV-01', h: old, n: 0, full: { spd: nulls }, slim: { t: nulls, kw: nulls, sag: nulls }, expireAt: new Date(now.getTime() + 86_400_000) });
    const real = TelemetryMin.updateMany.bind(TelemetryMin);
    const drop = Object.assign(new Error('Connection pool for 127.0.0.1:27017 was cleared'), { name: 'MongoPoolClearedError' });
    const spy = vi.spyOn(TelemetryMin, 'updateMany').mockRejectedValueOnce(drop).mockRejectedValueOnce(drop).mockImplementation(real as never);
    const log = createMemoryLogger();
    const stop = startTelemetryRetention({ clock: { now: () => now }, log }, 3_600_000, [20, 40, 80]);
    await vi.waitFor(() => expect(log.lines.some((l) => l.msg === 'telemetry retention recovered')).toBe(true), { timeout: 5_000 });
    stop();
    expect(spy).toHaveBeenCalledTimes(3);
    expect(log.lines.filter((l) => l.msg === 'telemetry retention failed').map((l) => [l.attempt, l.retryInS])).toEqual([[1, 0.02], [2, 0.04]]);
    expect(log.lines.find((l) => l.msg === 'telemetry retention')).toMatchObject({ strippedBuckets: 1 });
    const doc = (await TelemetryMin.findOne({ v: 'EV-01' }).lean())!;
    expect(doc.full).toBeUndefined();
  });
});
