import { gui } from '@opencode/plugin/gui/vite';
import { defineConfig } from 'vite';

// The OpenCode desktop bundle (`./gui-experimental`): one CommonJS file that keeps the modules the
// app provides external and bundles the rest, zod included. `gui()` sets `emptyOutDir: false`, so
// this build leaves the tsdown output in `dist` alone; run it after tsdown, whose `clean` empties
// `dist`.
export default defineConfig({
  plugins: [gui({ entry: 'src/gui/index.tsx', outFile: 'dist/gui-experimental.cjs' })],
});
