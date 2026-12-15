import mongoose from 'mongoose';
import { recordAudit } from '../core/audit.js';
import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/log.js';
import { getUsageMb } from '../db/mongo.js';
import { JobRun } from '../models/jobRun.js';
import { Org } from '../models/org.js';
import { retryingJob } from './retry.js';

/**
 * Storage guard (owner addition G1, docs/data-api.md §3.1).
 *
 * Above 85 % of the storage limit it deletes the oldest per-minute telemetry buckets
 * (`telemetryMin`, oldest hour first, in batches) until usage is at or below 80 %.
 * It never touches incidents, audits or aggregates: the only collection it deletes from
 * is `telemetryMin`. Every run is logged and recorded in `jobRuns`; a run that deletes
 * anything also writes an audit entry (actor: system).
 */

export const GUARD_JOB_ID = 'storage-guard';
export const TRIGGER_PCT = 85;
export const TARGET_PCT = 80;
export const BATCH_BUCKETS = 200;
/** The one collection the guard may delete from. */
export const PRUNABLE_COLLECTION = 'telemetryMin';

export interface GuardResult {
  at: string;
  usedMb: number;
  limitMb: number;
  pct: number;
  deletedBuckets: number;
  afterMb: number;
  afterPct: number;
  oldestKeptH: string | null;
  status: 'ok' | 'pruned' | 'over_limit_nothing_to_prune';
}

export interface GuardDeps {
  limitMb: number;
  log: Logger;
  clock: Clock;
  measureMb?: () => Promise<number>;
  deleteOldest?: (batch: number) => Promise<number>;
  oldestKept?: () => Promise<Date | null>;
}

function minuteCollection() {
  const db = mongoose.connection.db;
  if (!db) throw new Error('db not connected');
  return db.collection<{ _id: unknown; h: Date }>(PRUNABLE_COLLECTION);
}

/** Deletes up to `batch` of the oldest hour buckets. Returns how many were deleted. */
export async function deleteOldestMinuteBuckets(batch: number): Promise<number> {
  const col = minuteCollection();
  const oldest = await col.find({}, { projection: { _id: 1 } }).sort({ h: 1 }).limit(batch).toArray();
  if (oldest.length === 0) return 0;
  const res = await col.deleteMany({ _id: { $in: oldest.map((d) => d._id) } });
  return res.deletedCount;
}

export async function oldestMinuteBucket(): Promise<Date | null> {
  const doc = await minuteCollection().find({}, { projection: { h: 1 } }).sort({ h: 1 }).limit(1).next();
  return doc ? doc.h : null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export async function runStorageGuard(deps: GuardDeps): Promise<GuardResult> {
  const measure = deps.measureMb ?? getUsageMb;
  const deleteOldest = deps.deleteOldest ?? deleteOldestMinuteBuckets;
  const oldestKept = deps.oldestKept ?? oldestMinuteBucket;
  const { limitMb, log, clock } = deps;

  const usedMb = await measure();
  const pct = (usedMb / limitMb) * 100;
  let afterMb = usedMb;
  let deletedBuckets = 0;

  if (pct > TRIGGER_PCT) {
    for (;;) {
      const n = await deleteOldest(BATCH_BUCKETS);
      deletedBuckets += n;
      if (n === 0) break;
      afterMb = await measure();
      if ((afterMb / limitMb) * 100 <= TARGET_PCT) break;
    }
  }

  const afterPct = (afterMb / limitMb) * 100;
  const oldest = await oldestKept();
  // Still above the trigger after pruning means there was no per-minute data left to delete.
  const status: GuardResult['status'] =
    pct <= TRIGGER_PCT ? 'ok' : afterPct > TRIGGER_PCT ? 'over_limit_nothing_to_prune' : 'pruned';

  const result: GuardResult = {
    at: clock.now().toISOString(),
    usedMb: round1(usedMb),
    limitMb,
    pct: round1(pct),
    deletedBuckets,
    afterMb: round1(afterMb),
    afterPct: round1(afterPct),
    oldestKeptH: oldest ? oldest.toISOString() : null,
    status,
  };

  const fields = { job: GUARD_JOB_ID, ...result };
  if (status === 'ok') log.info('storage guard', fields);
  else if (status === 'pruned') log.warn('storage guard pruned per-minute data', fields);
  else log.error('storage guard: above limit and no per-minute data left to delete', fields);

  if (deletedBuckets > 0) {
    await recordAudit(
      {
        actor: { type: 'system', id: GUARD_JOB_ID },
        action: 'storage.prune',
        target: { type: PRUNABLE_COLLECTION, id: null },
        before: { usedMb: result.usedMb, pct: result.pct },
        after: {
          usedMb: result.afterMb,
          pct: result.afterPct,
          deletedBuckets,
          oldestKeptH: result.oldestKeptH,
        },
      },
      clock,
    );
  }

  await JobRun.updateOne(
    { _id: GUARD_JOB_ID },
    { $set: { at: clock.now(), result } },
    { upsert: true },
  );
  return result;
}

/** Local date ("YYYY-MM-DD") and hour/minute of `at` in a time zone. */
export function localParts(at: Date, timeZone: string): { day: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return {
    day: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
    minute: Number(get('minute')),
  };
}

/** True when the daily run is due: at or after 03:30 local and not yet run that local day. */
export function isDailyRunDue(at: Date, timeZone: string, lastRunDay: string | null): boolean {
  const p = localParts(at, timeZone);
  const afterSlot = p.hour > 3 || (p.hour === 3 && p.minute >= 30);
  return afterSlot && p.day !== lastRunDay;
}

/**
 * Starts the guard: one run at start-up, then daily at 03:30 in the org's time zone
 * (checked every 10 minutes). A failed run (a database drop) is retried after 1, 5 and 15 min
 * (jobs/retry.ts); the 10-minute check leaves it to those retries while one is pending.
 * Returns a stop function.
 */
export function startStorageGuard(deps: GuardDeps, checkEveryMs = 10 * 60_000): () => void {
  let lastRunDay: string | null = null;

  const timeZone = async () =>
    (await Org.findOne({}, { timeZone: 1 }).lean())?.timeZone ?? 'Asia/Kolkata';

  const job = retryingJob({
    name: 'storage guard',
    log: deps.log,
    attempt: async () => {
      const tz = await timeZone();
      await runStorageGuard(deps);
      // A run counts as that day's daily run only if it happened at or after 03:30 local.
      const p = localParts(deps.clock.now(), tz);
      if (p.hour > 3 || (p.hour === 3 && p.minute >= 30)) lastRunDay = p.day;
    },
  });

  void job.run();

  const timer = setInterval(() => {
    if (job.pending()) return;
    void (async () => {
      try {
        const tz = await timeZone();
        if (isDailyRunDue(deps.clock.now(), tz, lastRunDay)) await job.run();
      } catch (err) {
        deps.log.error('storage guard schedule check failed', { job: GUARD_JOB_ID, err });
      }
    })();
  }, checkEveryMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    job.stop();
  };
}
