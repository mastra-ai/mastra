import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rollup } from 'rollup';
import { describe, expect, it } from 'vitest';
import { getInputOptions } from './bundler';

describe('getInputOptions side-effect imports (#32986)', () => {
  it("keeps the project's own side-effect imports and still drops unused dependency modules", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'mastra-bundler-side-effects-'));
    const entryFile = join(projectRoot, 'src', 'index.ts');
    const depDir = join(projectRoot, 'node_modules', 'pure-dep');

    try {
      await mkdir(join(projectRoot, 'src'), { recursive: true });
      await mkdir(depDir, { recursive: true });
      await Promise.all([
        writeFile(
          entryFile,
          `import './setup';\nimport 'pure-dep';\nexport const seen = (globalThis as any).__SIDE_EFFECT_RAN ?? 'unset';\n`,
        ),
        writeFile(join(projectRoot, 'src', 'setup.ts'), `(globalThis as any).__SIDE_EFFECT_RAN = 'yes';\n`),
        writeFile(join(depDir, 'package.json'), JSON.stringify({ name: 'pure-dep', main: 'index.js' })),
        writeFile(join(depDir, 'index.js'), `globalThis.__PURE_DEP_RAN = 'DEP_MARKER';\n`),
      ]);

      const inputOptions = await getInputOptions(
        entryFile,
        { dependencies: new Map(), externalDependencies: new Map(), workspaceMap: new Map() },
        'node',
        undefined,
        { projectRoot },
      );
      const bundler = await rollup({ ...inputOptions, input: entryFile });
      const outFile = join(projectRoot, 'out.mjs');

      try {
        const { output } = await bundler.generate({ format: 'esm' });
        const code = output.map(chunk => ('code' in chunk ? chunk.code : '')).join('\n');
        expect(code).not.toContain('DEP_MARKER');
        await writeFile(outFile, code);
      } finally {
        await bundler.close();
      }

      const mod = await import(pathToFileURL(outFile).href);
      expect(mod.seen).toBe('yes');
    } finally {
      delete (globalThis as any).__SIDE_EFFECT_RAN;
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it('still drops unused optimized dependency modules written under .mastra/.build', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'mastra-bundler-optimized-deps-'));
    const entryFile = join(projectRoot, 'src', 'index.ts');

    try {
      await mkdir(join(projectRoot, 'src'), { recursive: true });
      await mkdir(join(projectRoot, '.mastra', '.build'), { recursive: true });
      await Promise.all([
        writeFile(entryFile, `import 'pure-dep';\nexport const value = 1;\n`),
        writeFile(
          join(projectRoot, '.mastra', '.build', 'pure-dep.mjs'),
          `globalThis.__PURE_DEP_RAN = 'OPTIMIZED_DEP_MARKER';\n`,
        ),
      ]);

      const inputOptions = await getInputOptions(
        entryFile,
        {
          dependencies: new Map([['pure-dep', '.mastra/.build/pure-dep.mjs']]),
          externalDependencies: new Map(),
          workspaceMap: new Map(),
        },
        'node',
        undefined,
        { projectRoot },
      );
      const bundler = await rollup({ ...inputOptions, input: entryFile });
      try {
        const { output } = await bundler.generate({ format: 'esm' });
        const code = output.map(chunk => ('code' in chunk ? chunk.code : '')).join('\n');
        expect(code).not.toContain('OPTIMIZED_DEP_MARKER');
      } finally {
        await bundler.close();
      }
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
