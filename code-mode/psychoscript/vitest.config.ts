import { defineConfig } from '@internal/lint/vitest';

const shared = {
  environment: 'node',
  testTimeout: 30000,
} as const;

export default defineConfig({
  test: {
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
    projects: [
      {
        test: {
          ...shared,
          name: 'unit:code-mode/psychoscript',
          include: ['src/__tests__/**/*.test.ts'],
          exclude: ['src/__tests__/worker.test.ts'],
        },
      },
      {
        // The same suites with every program in a worker thread (`isolation: 'worker'`).
        test: {
          ...shared,
          name: 'unit:code-mode/psychoscript:worker',
          include: ['src/__tests__/**/*.test.ts'],
          exclude: ['src/__tests__/regexp-escape.test.ts'],
          setupFiles: ['src/test-utils/worker-isolation.ts'],
        },
      },
    ],
  },
});
