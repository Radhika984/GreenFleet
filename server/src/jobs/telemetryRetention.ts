import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/log.js';
import { TelemetryMin } from '../modules/telemetry/model.js';
import { retryingJob } from './retry.js';

/**
 * Per-minute retention (docs/data-api.md §2.3): the `full` series of an hour bucket is
 * removed once the hour is 14 days old; the slim series stays until the TTL (31 days).
 * Idempotent, so it simply runs at start-up and every hour; a failed run is retried after
 * 1, 5 and 15 min (jobs/retry.ts).
 */
export const FULL_KEEP_DAYS = 14;

export async function stripOldFull(clock: Clock): Promise<number> {
  const before = new Date(clock.now().getTime() - FULL_KEEP_DAYS * 86_400_000);
  const res = await TelemetryMin.updateMany({ h: { $lt: before }, full: { $exists: true } }, { $unset: { full: '' } });
  return res.modifiedCount;
}

export function startTelemetryRetention(deps: { clock: Clock; log: Logger }, everyMs = 3_600_000, retryMs?: readonly number[]): () => void {
  const job = retryingJob({
    name: 'telemetry retention',
    delaysMs: retryMs,
    log: deps.log,
    attempt: async () => {
      const n = await stripOldFull(deps.clock);
      if (n > 0) deps.log.info('telemetry retention', { strippedBuckets: n });
    },
  });
  void job.run();
  const timer = setInterval(() => {
    if (!job.pending()) void job.run();
  }, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    job.stop();
  };
}
