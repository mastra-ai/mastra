import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    name: 'unit:voice/modelslab',
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
