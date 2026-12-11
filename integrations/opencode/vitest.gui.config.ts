import { defineConfig } from 'vitest/config';

// Tests of the built desktop bundle (`dist/gui-experimental.cjs`), run by `pnpm test:gui` after
// `build:gui`. They render in jsdom with Solid's browser build, which the desktop window uses:
// the `browser` condition picks it, and inlining Solid and the OpenCode SDK makes Vite resolve
// them with that condition instead of handing them to Node's own loader. Plain Vitest, as for the
// contract tests: the workspace wrapper's source resolution is not wanted for a built bundle.
export default defineConfig({
  resolve: { conditions: ['browser'] },
  test: {
    name: 'gui:integrations/opencode',
    environment: 'jsdom',
    include: ['test/gui/**/*.test.mjs'],
    server: { deps: { inline: [/solid-js/, /@opencode\//] } },
  },
});
