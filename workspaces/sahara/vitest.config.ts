import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.integration.test.ts'],
    setupFiles: ['dotenv/config'],
    globalSetup: ['./test/global-setup.ts'],
    testTimeout: 60000,
    // Mastra's suites make and destroy their sandboxes in hooks; a resume under load took up to 28 s.
    hookTimeout: 300000,
    teardownTimeout: 300000,
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
  },
});
