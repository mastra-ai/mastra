import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'tui-e2e',
    environment: 'node',
    include: ['e2e/**/*.e2e.test.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    env: { FORCE_COLOR: '1', TERM: 'xterm-256color' },
  },
});
