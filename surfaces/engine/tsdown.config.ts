import { generateTypes } from '@internal/types-builder';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts', platform: 'src/platform/index.ts', 'platform-testing': 'src/platform/testing.ts' },
  format: ['esm', 'cjs'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  clean: true,
  dts: false,
  treeshake: true,
  deps: {
    neverBundle: ['@mastra/core', '@mastra/platform', /^@mastra\/platform\//],
  },
  onSuccess: async () => {
    await generateTypes(process.cwd());
  },
});
