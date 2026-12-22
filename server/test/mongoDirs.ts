import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The in-memory MongoDB's data folders: mongodb-memory-server puts each instance in
 * `<tmp>/mongo-mem-*`. A run that is killed (Windows ends processes without their stop handlers) leaves
 * them behind, about 250 MB each; 91 had piled up (21.8 GB). Used by the vitest global setup
 * (test/global-mongo.ts), the e2e stack and the Playwright teardown. No vitest import: plain Node.
 */
export const MONGO_DIR_PREFIX = 'mongo-mem-';
export const LEFTOVER_AGE_MS = 60 * 60_000;

export interface MongoDir { path: string; createdMs: number; changedMs: number }

export function mongoDirs(root = tmpdir()): MongoDir[] {
  const out: MongoDir[] = [];
  for (const name of readdirSync(root)) {
    if (!name.startsWith(MONGO_DIR_PREFIX)) continue;
    try {
      const st = statSync(join(root, name));
      if (st.isDirectory()) out.push({ path: join(root, name), createdMs: st.birthtimeMs || st.mtimeMs, changedMs: st.mtimeMs });
    } catch {
      // removed meanwhile
    }
  }
  return out;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** A folder whose mongod.lock names a live process is in use (by this run or another one): never removed. */
export function inUse(dir: string): boolean {
  const lock = join(dir, 'mongod.lock');
  if (!existsSync(lock)) return false;
  try {
    const pid = Number(readFileSync(lock, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 && alive(pid);
  } catch {
    return true; // locked open by a running mongod
  }
}

export function removeDirs(dirs: string[]): { removed: string[]; kept: string[] } {
  const removed: string[] = [];
  const kept: string[] = [];
  for (const d of dirs) {
    if (inUse(d)) { kept.push(d); continue; }
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // a file still open: left for the next run's pre-run step
    }
    (existsSync(d) ? kept : removed).push(d);
  }
  return { removed, kept };
}

/** The pre-run step: leftovers last changed over an hour ago and not in use. */
export function removeLeftovers(root = tmpdir(), now = Date.now(), maxAgeMs = LEFTOVER_AGE_MS) {
  return removeDirs(mongoDirs(root).filter((d) => now - d.changedMs > maxAgeMs).map((d) => d.path));
}

/** Folders created by this run: not there before it started (`before`), or created since `sinceMs`. */
export function createdByRun(opts: { before?: ReadonlySet<string>; sinceMs?: number }, root = tmpdir()): string[] {
  return mongoDirs(root)
    .filter((d) => (opts.before ? !opts.before.has(d.path) : true) && (opts.sinceMs !== undefined ? d.createdMs >= opts.sinceMs : true))
    .map((d) => d.path);
}

/** The global teardown: remove what this run left, then report how many of its folders remain. */
export function cleanUpRun(opts: { before?: ReadonlySet<string>; sinceMs?: number }, label: string, root = tmpdir()): { found: number; removed: number; remaining: string[] } {
  const found = createdByRun(opts, root);
  const r = removeDirs(found);
  const remaining = createdByRun(opts, root);
  console.info(`[${label}] in-memory MongoDB folders from this run after it ended: ${found.length} found, ${r.removed.length} removed, ${remaining.length} remaining`);
  return { found: found.length, removed: r.removed.length, remaining };
}
