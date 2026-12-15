import type { Logger } from '../core/log.js';

/**
 * Retry with backoff for scheduled jobs: a job that fails (typically during
 * a database drop) is tried again after 1, 5 and 15 minutes instead of waiting for its next
 * schedule (up to an hour, or a day for the storage guard). After the last retry fails it waits
 * for the next schedule. Each failure, each recovery and the give-up are logged with the attempt.
 */
export const RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000];

export interface RetryingJob {
  /** Runs now (unless a run is in progress); on failure starts the retry chain. Resolves true on success. */
  run(): Promise<boolean>;
  /** A retry is scheduled. */
  pending(): boolean;
  stop(): void;
}

export function retryingJob(o: { name: string; log: Logger; attempt: () => Promise<unknown>; delaysMs?: readonly number[] | undefined }): RetryingJob {
  const delays = o.delaysMs ?? RETRY_DELAYS_MS;
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let stopped = false;

  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  // `failures`: failed attempts so far in this chain (0 = a scheduled run).
  const go = async (failures: number): Promise<boolean> => {
    if (running || stopped) return false;
    running = true;
    clear();
    try {
      await o.attempt();
      if (failures > 0) o.log.info(`${o.name} recovered`, { job: o.name, attempt: failures + 1 });
      return true;
    } catch (err) {
      const delay = delays[failures];
      if (delay === undefined) {
        o.log.error(`${o.name} failed`, { job: o.name, attempt: failures + 1, err, retryInS: null, next: 'the next schedule' });
      } else {
        o.log.error(`${o.name} failed`, { job: o.name, attempt: failures + 1, err, retryInS: delay / 1000 });
        if (!stopped) {
          timer = setTimeout(() => void go(failures + 1), delay);
          timer.unref?.();
        }
      }
      return false;
    } finally {
      running = false;
    }
  };

  return {
    run: () => go(0),
    pending: () => timer !== null,
    stop: () => {
      stopped = true;
      clear();
    },
  };
}
