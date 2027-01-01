import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    name: 'e2e:stores/mysql',
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.performance.test.ts'],
    // Pinned as in stores/pg: the files share the test server's 151 connections.
    maxWorkers: 4,
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
  },
});
