import { defineConfig } from '@internal/lint/vitest';

const test = {
  isolate: false,
  environment: 'node',
  include: ['src/**/*.test.ts'],
};

// The adapter supports Hono 4 and 5, so the suite runs once per major. `hono-v5` is an npm alias of
// `hono@5`; the second project points every `hono` import at it.
export default defineConfig({
  test: {
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
    projects: [
      { test: { ...test, name: 'unit:server-adapters/tanstack-start' } },
      {
        resolve: { alias: [{ find: /^hono(\/.*)?$/, replacement: 'hono-v5$1' }] },
        test: { ...test, name: 'unit:server-adapters/tanstack-start (hono 5)', env: { MASTRA_TEST_HONO_MAJOR: '5' } },
      },
    ],
  },
});
