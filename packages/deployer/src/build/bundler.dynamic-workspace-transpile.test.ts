import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { noopLogger } from '@mastra/core/logger';
import { rollup } from 'rollup';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeBundle } from './analyze';
import { getInputOptions } from './bundler';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tempRoot = join(packageRoot, '.tmp');
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

/**
 * pnpm workspace where `@inner/lazy` ships TypeScript source (with an enum, which Node's type stripping can't run)
 * and is only ever reached through `await import('@inner/lazy')`: from the app itself (`direct`) or from the
 * statically imported workspace package `@inner/host` (`transitive`). `@inner/lazy` statically imports the
 * workspace package `@inner/leaf`, which the app never imports itself.
 */
async function createDynamicWorkspace(importedFrom: 'direct' | 'transitive') {
  await mkdir(tempRoot, { recursive: true });
  const tempDir = await mkdtemp(join(tempRoot, 'dynamic-workspace-'));
  tempDirs.push(tempDir);

  const appDir = join(tempDir, 'apps', 'app');
  const lazyDir = join(tempDir, 'packages', 'lazy');
  const hostDir = join(tempDir, 'packages', 'host');
  const leafDir = join(tempDir, 'packages', 'leaf');
  const entryFile = join(appDir, 'src', 'index.ts');

  await mkdir(join(appDir, 'src'), { recursive: true });
  await mkdir(join(appDir, 'node_modules', '@inner'), { recursive: true });
  await mkdir(join(appDir, '.mastra', '.build'), { recursive: true });
  await mkdir(join(lazyDir, 'src'), { recursive: true });
  await mkdir(join(lazyDir, 'node_modules', '@inner'), { recursive: true });
  await mkdir(join(leafDir, 'src'), { recursive: true });
  await mkdir(join(hostDir, 'src'), { recursive: true });
  await mkdir(join(hostDir, 'node_modules', '@inner'), { recursive: true });

  await writeFile(join(tempDir, 'package.json'), JSON.stringify({ name: 'workspace', private: true }));
  await writeFile(join(tempDir, 'pnpm-workspace.yaml'), `packages:\n  - apps/*\n  - packages/*\n`);
  await writeFile(
    join(appDir, 'package.json'),
    JSON.stringify({
      name: 'app',
      version: '1.0.0',
      type: 'module',
      dependencies: { '@inner/host': 'workspace:*', '@inner/lazy': 'workspace:*' },
    }),
  );
  await writeFile(
    join(lazyDir, 'package.json'),
    JSON.stringify({
      name: '@inner/lazy',
      private: true,
      type: 'module',
      exports: './src/index.ts',
      dependencies: { '@inner/leaf': 'workspace:*' },
    }),
  );
  await writeFile(
    join(leafDir, 'package.json'),
    JSON.stringify({ name: '@inner/leaf', private: true, type: 'module', exports: './src/index.ts' }),
  );
  await writeFile(
    join(hostDir, 'package.json'),
    JSON.stringify({
      name: '@inner/host',
      private: true,
      type: 'module',
      exports: './src/index.ts',
      dependencies: { '@inner/lazy': 'workspace:*' },
    }),
  );

  await writeFile(
    join(lazyDir, 'src', 'index.ts'),
    `import { prefix } from '@inner/leaf';\nexport const lazy = (name: string): string => prefix() + ':' + name;\n`,
  );
  await writeFile(
    join(leafDir, 'src', 'index.ts'),
    `enum Prefix {\n  Lazy = 'lazy',\n}\nexport const prefix = (): string => Prefix.Lazy;\n`,
  );
  await writeFile(
    join(hostDir, 'src', 'index.ts'),
    `export const load = async (): Promise<string> => (await import('@inner/lazy')).lazy('ok');\n`,
  );
  await writeFile(
    entryFile,
    importedFrom === 'direct'
      ? `export const load = async (): Promise<string> => (await import('@inner/lazy')).lazy('ok');\n`
      : `export { load } from '@inner/host';\n`,
  );

  await symlink(lazyDir, join(appDir, 'node_modules', '@inner', 'lazy'));
  await symlink(hostDir, join(appDir, 'node_modules', '@inner', 'host'));
  await symlink(lazyDir, join(hostDir, 'node_modules', '@inner', 'lazy'));
  await symlink(leafDir, join(lazyDir, 'node_modules', '@inner', 'leaf'));

  return { tempDir, appDir, entryFile };
}

describe('bundling a workspace package that is only imported dynamically', () => {
  it.each([
    { importedFrom: 'direct', externals: undefined, transpilePackages: ['@inner/lazy'] },
    { importedFrom: 'direct', externals: true, transpilePackages: ['@inner/lazy'] },
    { importedFrom: 'direct', externals: true, transpilePackages: undefined },
    { importedFrom: 'transitive', externals: undefined, transpilePackages: ['@inner/lazy'] },
    { importedFrom: 'transitive', externals: true, transpilePackages: ['@inner/lazy'] },
    { importedFrom: 'transitive', externals: true, transpilePackages: undefined },
  ] as const)(
    'transpiles it into a production build ($importedFrom, externals: $externals, transpilePackages: $transpilePackages)',
    async ({ importedFrom, externals, transpilePackages }) => {
      const { tempDir, appDir, entryFile } = await createDynamicWorkspace(importedFrom);

      const originalCwd = process.cwd();
      process.chdir(tempDir);
      try {
        const analyzed = await analyzeBundle(
          [entryFile],
          entryFile,
          {
            outputDir: join(appDir, '.mastra', '.build'),
            projectRoot: appDir,
            platform: 'node',
            bundlerOptions: {
              externals,
              enableSourcemap: false,
              transpilePackages: transpilePackages && [...transpilePackages],
            },
          },
          noopLogger,
        );

        const inputOptions = await getInputOptions(entryFile, analyzed, 'node', undefined, {
          projectRoot: appDir,
          workspaceRoot: tempDir,
          externalsPreset: externals === true,
        });
        const bundle = await rollup({ ...inputOptions, input: entryFile });
        const outputDir = join(appDir, '.mastra', 'output');
        await bundle.write({ format: 'esm', dir: outputDir, entryFileNames: 'index.mjs' });
        await bundle.close();

        // Workspace packages are not installed next to the deployed output, so the import must not stay external
        const outputCode = await readFile(join(outputDir, 'index.mjs'), 'utf-8');
        expect(outputCode).not.toContain(`'@inner/lazy'`);
        expect(outputCode).not.toContain(`'@inner/leaf'`);

        const mod = await import(pathToFileURL(join(outputDir, 'index.mjs')).href);
        await expect(mod.load()).resolves.toBe('lazy:ok');
      } finally {
        process.chdir(originalCwd);
      }
    },
    30000,
  );
});
