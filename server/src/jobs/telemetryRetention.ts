import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/log.js';
import { TelemetryMin } from '../modules/telemetry/model.js';

/**
 * Per-minute retention (docs/data-api.md §2.3): the `full` series of an hour bucket is
 * removed once the hour is 14 days old; the slim series stays until the TTL (30 days).
 * Idempotent, so it simply runs at start-up and every hour.
 */
export const FULL_KEEP_DAYS = 14;

export async function stripOldFull(clock: Clock): Promise<number> {
  const before = new Date(clock.now().getTime() - FULL_KEEP_DAYS * 86_400_000);
  const res = await TelemetryMin.updateMany({ h: { $lt: before }, full: { $exists: true } }, { $unset: { full: '' } });
  return res.modifiedCount;
}

export function startTelemetryRetention(deps: { clock: Clock; log: Logger }, everyMs = 3_600_000): () => void {
  const run = () =>
    stripOldFull(deps.clock).then(
      (n) => n > 0 && deps.log.info('telemetry retention', { strippedBuckets: n }),
      (err: unknown) => deps.log.error('telemetry retention failed', { err }),
    );
  void run();
  const timer = setInterval(() => void run(), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
