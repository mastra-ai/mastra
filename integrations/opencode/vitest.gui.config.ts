import { defineConfig } from 'vitest/config';

// Tests of the built desktop bundle in jsdom. The `browser` condition and inlining make Solid and
// the SDK load their browser builds, as in the desktop window.
export default defineConfig({
  resolve: { conditions: ['browser'] },
  test: {
    name: 'gui:integrations/opencode',
    environment: 'jsdom',
    include: ['test/gui/**/*.test.mjs'],
    server: { deps: { inline: [/solid-js/, /@opencode\//] } },
  },
});
