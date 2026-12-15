import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryLogger } from '../core/log.js';
import { RETRY_DELAYS_MS, retryingJob } from './retry.js';

/** Scheduled jobs retry after 1, 5 and 15 min. */
describe('retry with backoff for scheduled jobs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const failing = (fails: number) => {
    let calls = 0;
    const at: number[] = [];
    const attempt = vi.fn(async () => {
      at.push(Date.now());
      calls++;
      if (calls <= fails) throw new Error('connection pool cleared');
    });
    return { attempt, at };
  };

  it('the delays are 1, 5 and 15 minutes', () => {
    expect(RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000]);
  });

  it('a run that fails twice is retried after 1 min, then 5 min, and logs its recovery', async () => {
    const log = createMemoryLogger();
    const { attempt, at } = failing(2);
    const job = retryingJob({ name: 'test job', log, attempt });
    const t0 = Date.now();
    expect(await job.run()).toBe(false);
    expect(job.pending()).toBe(true);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(at.map((t) => t - t0)).toEqual([0, 60_000, 360_000]);
    expect(job.pending()).toBe(false);
    // Nothing more until the next schedule.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(attempt).toHaveBeenCalledTimes(3);
    const errors = log.lines.filter((l) => l.msg === 'test job failed');
    expect(errors.map((l) => [l.attempt, l.retryInS])).toEqual([[1, 60], [2, 300]]);
    expect(log.lines.find((l) => l.msg === 'test job recovered')).toMatchObject({ attempt: 3 });
  });

  it('after the 15-minute retry fails it waits for the next schedule; a later run starts a new chain', async () => {
    const log = createMemoryLogger();
    const { attempt, at } = failing(5);
    const job = retryingJob({ name: 'test job', log, attempt });
    const t0 = Date.now();
    await job.run();
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(at.map((t) => t - t0)).toEqual([0, 60_000, 360_000, 1_260_000]);
    expect(log.lines.filter((l) => l.msg === 'test job failed').at(-1)).toMatchObject({ attempt: 4, retryInS: null, next: 'the next schedule' });
    expect(job.pending()).toBe(false);
    // The next scheduled run fails again (5th call) and gets its own 1-minute retry, which succeeds.
    await job.run();
    expect(job.pending()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempt).toHaveBeenCalledTimes(6);
    expect(job.pending()).toBe(false);
  });

  it('a success needs no retry, and stop() cancels a pending one', async () => {
    const ok = retryingJob({ name: 'ok', log: createMemoryLogger(), attempt: async () => undefined });
    expect(await ok.run()).toBe(true);
    expect(ok.pending()).toBe(false);
    const { attempt } = failing(9);
    const job = retryingJob({ name: 'test job', log: createMemoryLogger(), attempt });
    await job.run();
    job.stop();
    expect(job.pending()).toBe(false);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});
