import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.pooler.test.ts'],
    testTimeout: 60_000,
    // Each file recreates the shared Toxiproxy proxy with its own latency, so files must not overlap.
    fileParallelism: false,
  },
});
