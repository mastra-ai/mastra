import { generateTypes } from '@internal/types-builder';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  dts: false,
  treeshake: true,
  clean: true,
  // psychoscript is ESM-only; the CJS build still requires it, which Node 24 supports natively.
  deps: {
    neverBundle: ['@mastra/core', 'psychoscript', 'zod'],
    // Only src/test-utils imports it, and the entry doesn't reach test-utils, so the output is unchanged.
    alwaysBundle: ['@internal/ai-sdk-v5'],
  },
  onSuccess: async () => {
    await generateTypes(process.cwd());
  },
});
