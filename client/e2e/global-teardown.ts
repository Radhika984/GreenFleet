import { cleanUpRun } from '../../server/test/mongoDirs';

/**
 * After the e2e run: stop the back end through its control port, so it deletes its
 * in-memory MongoDB folder (Playwright kills the webServer on Windows without its stop handler), then
 * remove any folder this run created and still left, and fail if one remains, with the count.
 */
export default async function globalTeardown(): Promise<void> {
  const since = Number(process.env.GF_E2E_RUN_START ?? Date.now());
  if (!process.env.GF_E2E_REUSE) {
    await fetch('http://127.0.0.1:4101/shutdown', { method: 'POST' }).catch(() => undefined);
    // Wait until the back end has stopped (its API no longer answers), at most 30 s.
    const end = Date.now() + 30_000;
    while (Date.now() < end) {
      const up = await fetch('http://127.0.0.1:4100/api/health').then(() => true, () => false);
      if (!up) break;
      await new Promise((ok) => setTimeout(ok, 500));
    }
    await new Promise((ok) => setTimeout(ok, 1000)); // mongod lets go of its files
  }
  const r = cleanUpRun({ sinceMs: since - 1000 }, 'e2e');
  // A reused back end (GF_E2E_REUSE) keeps its database: its folder is in use and stays.
  if (!process.env.GF_E2E_REUSE && r.remaining.length) throw new Error(`${r.remaining.length} in-memory MongoDB folders from this run remain: ${r.remaining.join(', ')}`);
}
