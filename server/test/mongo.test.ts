import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MONGO_START_WARN_MS, mongoStartLine, startTestDb } from './mongo.js';

/** The in-memory MongoDB start time is logged in every run, and a slow start is a warning. */
describe('in-memory MongoDB start time', () => {
  let db: Awaited<ReturnType<typeof startTestDb>>;
  beforeAll(async () => {
    db = await startTestDb();
  }, 120_000);
  afterAll(async () => {
    await db?.stop();
  });

  it('measures each start', () => {
    expect(db.startMs).toBeGreaterThan(0);
    expect(db.startMs).toBeLessThan(60_000);
  });

  it('reports up to 20 s as information and anything longer as a warning', () => {
    expect(MONGO_START_WARN_MS).toBe(20_000);
    expect(mongoStartLine(3_412)).toEqual({ level: 'info', text: '[test-db] in-memory MongoDB started in 3.4 s' });
    expect(mongoStartLine(20_000).level).toBe('info');
    const slow = mongoStartLine(20_001);
    expect(slow.level).toBe('warn');
    expect(slow.text).toBe('[test-db] WARNING: in-memory MongoDB took 20.0 s to start (over 20 s; the machine is overloaded or slow)');
  });
});
