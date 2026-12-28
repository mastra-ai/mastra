import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    name: 'e2e:stores/upstash',
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // The files share one Redis database, and the shared storage suite clears it between tests.
    fileParallelism: false,
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
  },
});
