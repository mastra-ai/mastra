import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit:voice/google',
          globals: true,
          environment: 'node',
          include: ['src/**/*.test.ts'],
          exclude: ['src/**/*.e2e.test.ts'],
        },
      },
      // Calls the real service, so it needs an API key.
      {
        test: {
          name: 'e2e:voice/google',
          globals: true,
          environment: 'node',
          include: ['src/**/*.e2e.test.ts'],
        },
      },
    ],
  },
});
