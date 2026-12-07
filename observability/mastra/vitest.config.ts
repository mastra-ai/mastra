import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit:observability/mastra',
          // Isolate test files: exporter tests mock `@mastra/core/utils` (fetchWithRetry),
          // which is consumed by modules shared across files (e.g. auth-failure-cooldown).
          // Without isolation the shared module binds to whichever file loaded first,
          // making the mock miss in other files and causing order-dependent CI failures.
          isolate: true,
          environment: 'node',
          include: ['src/**/*.test.ts'],
          env: {
            // Keep cost estimates on the bundled snapshot; `pricing-registry.test.ts` turns refresh on per test.
            MASTRA_AUTO_REFRESH_PRICING: 'false',
            // Tests that set MASTRA_DEV must not start core's live registry refresh, which rewrites packages/core/dist.
            MASTRA_AUTO_REFRESH_PROVIDERS: 'false',
          },
        },
      },
      {
        test: {
          name: 'typecheck:observability/mastra',
          environment: 'node',
          include: [],
          typecheck: {
            enabled: true,
            include: ['src/**/*.test-d.ts'],
          },
        },
      },
    ],
  },
});
