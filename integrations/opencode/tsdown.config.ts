import { generateTypes } from '@internal/types-builder';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/tui.ts', 'src/rpc.ts'],
  // OpenCode imports plugin parts as ES modules only; nothing loads a CJS build of these entries.
  format: ['esm'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  clean: true,
  dts: false,
  treeshake: true,
  // The TUI part runs on the host's own OpenTUI and Solid, which the host provides at runtime.
  // Bundling a second copy would break the host's renderer and reactivity.
  deps: { neverBundle: [/^@opentui\//, /^solid-js(\/|$)/] },
  onSuccess: async () => {
    await generateTypes(process.cwd());
  },
});
