import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    environment: 'node',
    // mongodb-memory-server downloads a MongoDB binary on first use.
    hookTimeout: 180_000,
    testTimeout: 30_000,
  },
});
