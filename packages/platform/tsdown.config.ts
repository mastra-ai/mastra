import { readFile, writeFile } from 'node:fs/promises';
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
    // The types builder emits only ESM. Keep the entire auth declaration graph in CJS for require().
    for (const name of ['index', 'credentials', 'login', 'services']) {
      const path = `dist/auth/${name}`;
      const esm = (await readFile(`${path}.d.ts`, 'utf8'))
        .replaceAll('import("..")', 'import("../index.js")')
        .replaceAll('import("./credentials")', 'import("./credentials.js")');
      if (name === 'services') await writeFile(`${path}.d.ts`, esm);
      const cjs = esm
        .replaceAll(/(?<!\.)(\.\/\w+)\.js/g, '$1.cjs')
        .replaceAll('import("../index.js")', 'import("../index.js", { with: { "resolution-mode": "import" } })')
        .replace(/\/\/# sourceMappingURL=.*/, '');
      await writeFile(`${path}.d.cts`, cjs);
    }
  },
});
