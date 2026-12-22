import { cleanUpRun, mongoDirs, removeLeftovers } from './mongoDirs.js';

/**
 * vitest globalSetup. Before the run: remove leftover in-memory MongoDB folders older
 * than an hour (not in use). After it: remove any folder this run created and still left, and fail the
 * run if one remains, with the count.
 */
export default function setup(): () => void {
  const pre = removeLeftovers();
  console.info(`[test-db] before the run: ${pre.removed.length} leftover in-memory MongoDB folders (over 1 h old) removed${pre.kept.length ? `, ${pre.kept.length} in use kept` : ''}`);
  const before = new Set(mongoDirs().map((d) => d.path));
  return () => {
    const r = cleanUpRun({ before }, 'test-db');
    if (r.remaining.length) throw new Error(`${r.remaining.length} in-memory MongoDB folders from this run remain: ${r.remaining.join(', ')}`);
  };
}
