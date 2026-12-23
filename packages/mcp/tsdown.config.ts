import { chmod } from 'node:fs/promises';
import { generateTypes } from '@internal/types-builder';
import { defineConfig } from 'tsdown';

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['esm', 'cjs'],
    fixedExtension: false,
    nodeProtocol: 'strip',
    clean: true,
    dts: false,
    treeshake: true,
    deps: {
      // `@mastra/schema-compat/validation-runtime` stays an import so export conditions can pick the Workers
      // implementation when the app is bundled. Every other schema-compat entry is bundled.
      neverBundle: ['@mastra/schema-compat/validation-runtime'],
      alwaysBundle: [/^@mastra\/schema-compat(?:$|\/(?!validation-runtime$))/],
    },
    onSuccess: async () => {
      await generateTypes(process.cwd(), new Set(['hono', 'hono-mcp-server-sse-transport']));
    },
  },
  {
    entry: { index: 'src/cli/index.ts' },
    outDir: 'dist/cli',
    format: ['esm'],
    fixedExtension: false,
    clean: false,
    dts: false,
    deps: { neverBundle: ['@mastra/mcp', '@mastra/core/logger', 'tsx/esm/api', 'json-schema-to-typescript-lite'] },
    onSuccess: async () => {
      await chmod('dist/cli/index.js', 0o755);
    },
  },
]);
