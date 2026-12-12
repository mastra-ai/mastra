import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    name: 'unit:integrations/opencode',
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
