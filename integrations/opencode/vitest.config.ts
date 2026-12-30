import { defineConfig } from '@internal/lint/vitest';

// `e2e/contract` and `e2e/gui` test the build output: they are listed in the repository's
// `vitest.dist-tests.json`, skipped by `pnpm test` and run with `MASTRA_TEST_DIST=1` after a build.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit:integrations/opencode',
          environment: 'node',
          include: ['src/**/*.test.ts', 'e2e/contract/**/*.test.ts'],
        },
      },
      {
        // Solid and the OpenCode SDK load through their browser builds, as in the desktop window.
        resolve: { conditions: ['browser'] },
        test: {
          name: 'unit:integrations/opencode/gui',
          environment: 'jsdom',
          include: ['e2e/gui/**/*.test.mjs'],
          server: { deps: { inline: [/solid-js/, /@opencode\//] } },
        },
      },
    ],
  },
});
