import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'e2e:stores/cloudflare',
          environment: 'node',
          include: ['src/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'typecheck:stores/cloudflare',
          environment: 'node',
          include: [],
          typecheck: { enabled: true, include: ['src/**/*.test-d.ts'] },
        },
      },
    ],
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
  },
});
