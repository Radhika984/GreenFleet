import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Slow tests (the full-day test on the real operations module) run in `npm run test:slow`
    // (vitest.slow.config.ts), together with the false-alarm sweep.
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.slow.test.ts'],
    environment: 'node',
    // In-memory MongoDB folders: cleaned before and after the run, and stopped per file.
    globalSetup: ['test/global-mongo.ts'],
    setupFiles: ['test/setup-mongo.ts'],
    // mongodb-memory-server downloads a MongoDB binary on first use.
    hookTimeout: 180_000,
    // Four files run the real simulator in real time (incidents, demo-e2e, work, rules); with the
    // default 7 workers on 8 cores they starved each other (hook timeouts, real-time races). Module ⑪.
    maxWorkers: 4,
    // Show console output (the in-memory MongoDB start time of every file, test/mongo.ts).
    silent: false,
    testTimeout: 30_000,
  },
});
