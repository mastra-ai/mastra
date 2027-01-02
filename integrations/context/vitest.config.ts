import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    name: 'unit:integrations/context',
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
