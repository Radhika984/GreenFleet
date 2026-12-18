import { defineConfig } from 'vitest/config';

/** `npm run test:slow`: the slow tests only. The sweep runs after them. */
export default defineConfig({
  test: {
    include: ['src/**/*.slow.test.ts', 'test/**/*.slow.test.ts'],
    environment: 'node',
    // One file at a time: the decision-time bound must never share the machine with the 30-van day.
    fileParallelism: false,
    hookTimeout: 180_000,
    // Show the in-memory MongoDB start time (test/mongo.ts).
    silent: false,
    testTimeout: 30_000,
  },
});
