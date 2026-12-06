import { generateTypes } from '@internal/types-builder';
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts', 'src/auth/index.ts'],
  format: ['esm', 'cjs'],
  fixedExtension: false,
  nodeProtocol: 'strip',
  clean: true,
  dts: false,
  treeshake: true,
  deps: {
    neverBundle: [
      '@mastra/agent-browser',
      '@mastra/client-js',
      '@mastra/connect',
      '@mastra/core',
      '@mastra/libsql',
      '@mastra/pg',
      '@mastra/platform-workspace',
      '@mastra/redis',
    ],
  },
  onSuccess: async () => {
    await generateTypes(process.cwd());
  },
});
