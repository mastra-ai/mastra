import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 200_000,
    // Test files share one Valkey instance and clear tables between tests.
    fileParallelism: false,
  },
});
