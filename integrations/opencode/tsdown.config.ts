import { generateTypes } from '@internal/types-builder';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/tui.ts', 'src/rpc.ts'],
  // OpenCode imports plugin parts as ES modules only.
  format: ['esm'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  // Keeps the desktop bundle from `build:gui`. Not `dist/**`: that matches `dist` itself on Windows.
  clean: ['dist/*', '!dist/gui-experimental.cjs'],
  dts: false,
  treeshake: true,
  // The host provides OpenTUI and Solid; a second copy breaks its renderer.
  deps: { neverBundle: [/^@opentui\//, /^solid-js(\/|$)/] },
  onSuccess: async () => {
    await generateTypes(process.cwd());
  },
});
