import { readFile, readdir, writeFile } from 'node:fs/promises';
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
    // Mirror both entrypoints and their relative declaration dependencies for require().
    for (const file of await readdir('dist', { recursive: true })) {
      if (!file.endsWith('.d.ts')) continue;
      const path = `dist/${file.slice(0, -5)}`;
      const esm = (await readFile(`${path}.d.ts`, 'utf8'))
        .replaceAll('import("..")', 'import("../index.js")')
        .replaceAll('import("./credentials")', 'import("./credentials.js")');
      if (file.endsWith('services.d.ts')) await writeFile(`${path}.d.ts`, esm);
      const cjs = esm
        .replaceAll(/(['"]\.{1,2}\/[^'"\n]+)\.js(['"])/g, '$1.cjs$2')
        .replace(/\/\/# sourceMappingURL=.*/, '');
      await writeFile(`${path}.d.cts`, cjs);
    }
  },
});
