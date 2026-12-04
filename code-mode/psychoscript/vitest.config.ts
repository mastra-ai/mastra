import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    name: 'unit:code-mode/psychoscript',
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
    testTimeout: 30000,
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
  },
});
