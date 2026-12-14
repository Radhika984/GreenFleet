import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Slow tests (the full-day test on the real operations module) run in `npm run test:slow`
    // (vitest.slow.config.ts), together with the false-alarm sweep.
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.slow.test.ts'],
    environment: 'node',
    // mongodb-memory-server downloads a MongoDB binary on first use.
    hookTimeout: 180_000,
    testTimeout: 30_000,
  },
});
