import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    name: 'unit:voice/openai-realtime-api',
    globals: true,
    include: ['src/**/*.test.ts'],
  },
});
