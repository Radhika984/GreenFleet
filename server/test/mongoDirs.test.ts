import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startTestDb, stopAllTestDbs } from './mongo.js';
import { cleanUpRun, createdByRun, inUse, LEFTOVER_AGE_MS, mongoDirs, removeLeftovers } from './mongoDirs.js';

/** In-memory MongoDB folders never pile up again (91 left, 21.8 GB). */
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function fakeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'gf-mongodirs-'));
  roots.push(root);
  const make = (name: string, opts: { ageMs?: number; lockPid?: number } = {}) => {
    const d = join(root, name);
    mkdirSync(d);
    writeFileSync(join(d, 'WiredTiger'), 'x');
    if (opts.lockPid !== undefined) writeFileSync(join(d, 'mongod.lock'), `${opts.lockPid}\n`);
    if (opts.ageMs) { const t = (Date.now() - opts.ageMs) / 1000; utimesSync(d, t, t); }
    return d;
  };
  return { root, make };
}

describe('mongo-mem folders', () => {
  it('the pre-run step removes leftovers over an hour old, and keeps recent ones and those in use', () => {
    const { root, make } = fakeRoot();
    const old = make('mongo-mem-old', { ageMs: LEFTOVER_AGE_MS + 60_000, lockPid: 0 });
    const oldDead = make('mongo-mem-dead', { ageMs: LEFTOVER_AGE_MS + 60_000, lockPid: 999_999_999 });
    const recent = make('mongo-mem-new', { ageMs: 10 * 60_000 });
    const live = make('mongo-mem-live', { ageMs: LEFTOVER_AGE_MS + 60_000, lockPid: process.pid });
    const other = make('not-mongo', { ageMs: LEFTOVER_AGE_MS + 60_000 });
    expect(inUse(live)).toBe(true);
    expect(inUse(oldDead)).toBe(false);
    const r = removeLeftovers(root);
    expect(r.removed.sort()).toEqual([oldDead, old].sort());
    expect(r.kept).toEqual([live]);
    for (const d of [recent, live, other]) expect(existsSync(d)).toBe(true);
  });

  it('the teardown removes what the run created and reports what remains', () => {
    const { root, make } = fakeRoot();
    const before = make('mongo-mem-before');
    const snapshot = new Set(mongoDirs(root).map((d) => d.path));
    const mine = make('mongo-mem-mine');
    const busy = make('mongo-mem-busy', { lockPid: process.pid });
    expect(createdByRun({ before: snapshot }, root).sort()).toEqual([busy, mine].sort());
    const r = cleanUpRun({ before: snapshot }, 'test', root);
    expect(r).toEqual({ found: 2, removed: 1, remaining: [busy] });
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(before)).toBe(true);
  });

  it('stopping a test database deletes its folder', async () => {
    const db = await startTestDb();
    expect(db.dbPath).toBeTruthy();
    expect(existsSync(db.dbPath!)).toBe(true);
    await db.stop();
    expect(existsSync(db.dbPath!)).toBe(false);
  }, 120_000);

  it('a database a file forgot to stop is stopped with cleanup by the per-file safety net', async () => {
    const db = await startTestDb();
    expect(existsSync(db.dbPath!)).toBe(true);
    expect(await stopAllTestDbs()).toBe(1);
    expect(existsSync(db.dbPath!)).toBe(false);
    expect(await stopAllTestDbs()).toBe(0);
  }, 120_000);
});
