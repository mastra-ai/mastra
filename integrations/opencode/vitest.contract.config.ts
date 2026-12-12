import { defineConfig } from 'vitest/config';

// Plain Vitest, not the workspace wrapper, whose hooks would load `@mastra/*` from source. Forks,
// because the harness replaces `process.env` before importing the SDK.
export default defineConfig({
  test: {
    name: 'contract:integrations/opencode',
    environment: 'node',
    include: ['test/contract/**/*.test.ts'],
    pool: 'forks',
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
