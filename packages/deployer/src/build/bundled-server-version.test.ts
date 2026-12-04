import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';
import { describe, expect, it } from 'vitest';
import { mastraInternalAliasPlugin } from './bundler';

// Platform must be able to gate the bundled server even when its package is not an output dependency.
describe.each(['smallest', 'safest'] as const)('bundled server evidence (%s)', treeshake => {
  it('keeps the exact resolved server version with a portable bundle that has no installed server', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mastra-bundled-server-'));
    const entry = join(directory, 'entry.mjs');
    try {
      await writeFile(entry, "export { InMemoryTaskStore } from '@mastra/server/a2a/store';\n");
      const bundle = await rollup({ input: entry, treeshake, plugins: [mastraInternalAliasPlugin(entry)] });
      try {
        await bundle.write({ dir: directory, entryFileNames: 'mastra.mjs', format: 'es' });
      } finally {
        await bundle.close();
      }
      const serverPackage = JSON.parse(
        await readFile(fileURLToPath(import.meta.resolve('@mastra/server/package.json')), 'utf8'),
      );
      const evidence = JSON.parse(await readFile(join(directory, 'mastra-build.json'), 'utf8'));
      expect(evidence).toEqual({ version: 1, packages: { '@mastra/server': serverPackage.version } });
      const result = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import { createRequire } from 'node:module';
        import { InMemoryTaskStore } from './mastra.mjs';
        const require = createRequire(new URL('./mastra.mjs', import.meta.url));
        let installed;
        try { installed = require.resolve('@mastra/server/package.json'); }
        catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
        if (installed) throw new Error('Unexpected server dependency: ' + installed);
        console.log(await new InMemoryTaskStore().load({agentId: 'assistant', taskId: 'missing'}));
      `,
        ],
        { cwd: directory, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } },
      );
      expect(result.trim()).toBe('null');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
