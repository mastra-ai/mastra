import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit:mastra-factory',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**'],
          setupFiles: ['src/__tests__/vitest-setup.ts'],
          // Store-backed tests take ~100ms locally but pass 5s on loaded CI shards.
          testTimeout: 30_000,
          hookTimeout: 30_000,
          // Timing instrumentation patches sandbox methods in place, which
          // would replace vi.fn mocks if a developer's shell sets the flag.
          env: { FACTORY_TIMING: '' },
        },
      },
      {
        test: {
          name: 'typecheck:mastra-factory',
          include: [],
          typecheck: { enabled: true, include: ['src/**/*.test-d.ts'] },
        },
      },
    ],
  },
});
