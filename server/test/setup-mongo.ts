import { afterAll } from 'vitest';
import { stopAllTestDbs } from './mongo.js';

/**
 * Per test file (vitest setupFiles; ): after the file's own hooks, stop with cleanup any
 * in-memory MongoDB it started and did not stop, also when a test failed or a hook timed out.
 */
afterAll(async () => {
  const n = await stopAllTestDbs();
  if (n > 0) console.warn(`[test-db] stopped ${n} in-memory MongoDB the file left running (with cleanup)`);
}, 60_000);
