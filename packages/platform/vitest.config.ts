import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    name: 'unit:packages/platform',
    globals: true,
    environment: 'node',
  },
});
