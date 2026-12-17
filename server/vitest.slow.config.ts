import { defineConfig } from 'vitest/config';

/** `npm run test:slow`: the slow tests only. The sweep runs after them. */
export default defineConfig({
  test: {
    include: ['src/**/*.slow.test.ts', 'test/**/*.slow.test.ts'],
    environment: 'node',
    hookTimeout: 180_000,
    // Show the in-memory MongoDB start time (test/mongo.ts).
    silent: false,
    testTimeout: 30_000,
  },
});
