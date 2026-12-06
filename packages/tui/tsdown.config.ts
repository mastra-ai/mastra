import { generateTypes } from '@internal/types-builder';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts', platform: 'src/platform/index.tsx', bin: 'src/bin.ts' },
  format: ['esm', 'cjs'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  clean: true,
  dts: false,
  treeshake: true,
  deps: {
    neverBundle: ['@mastra/core', '@mastra/platform', /^@mastra\/platform\//, /^@opentui\//, 'react', /^react\//],
  },
  onSuccess: async () => {
    await generateTypes(process.cwd());
  },
});
