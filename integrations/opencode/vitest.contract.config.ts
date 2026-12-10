import { defineConfig } from 'vitest/config';

// Contract tests run the built plugin inside an in-process OpenCode host. They use plain Vitest,
// not the workspace wrapper: its source-resolution hooks would make the built plugin load
// `@mastra/*` from source instead of from their `dist`. Each file gets its own process because
// the harness replaces `process.env` before it imports the SDK.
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
