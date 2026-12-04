import { it, describe, expect, beforeAll, inject } from 'vitest';
import { join } from 'path';
import { setupMonorepo } from './prepare';
import { chmod, mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import getPort from 'get-port';
import { execa, execaNode } from 'execa';
import {
  timeout,
  activeProcesses,
  waitForServer,
  killOrphanedDevServer,
  transpiledRouteSource,
  transpiledRouteBody,
  withTranspiledRoute,
} from './helpers';

describe.for([['pnpm'] as const])(`%s monorepo`, { concurrent: false }, ([pkgManager]) => {
  beforeAll(() => {
    process.env.pnpm_config_registry = inject('registry');
  });

  describe('workspace subpath externals', { concurrent: false }, () => {
    it(
      'should copy the pnpm lockfile unchanged when packing workspace packages for an app outside the workspace root',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-lockfile-copy-${pkgManager}-`));
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          // Skip only the output install, so the lockfile copy stays as the deployer wrote it.
          // pnpm rewrites it on install and drops the importers outside the output directory.
          const binDir = join(isolatedFixturePath, 'stub-bin');
          await mkdir(binDir);
          const realPackageManager = (await execa('which', [pkgManager])).stdout;
          await writeFile(
            join(binDir, pkgManager),
            `#!/bin/sh\nif [ "$1" = install ]; then exit 0; fi\nexec "${realPackageManager}" "$@"\n`,
          );
          await chmod(join(binDir, pkgManager), 0o755);

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          const buildResult = await execa(join(appDir, 'node_modules', '.bin', 'mastra'), ['build'], {
            cwd: appDir,
            reject: false,
            env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
          });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);

          const outputDir = join(appDir, '.mastra', 'output');
          expect(await readdir(join(outputDir, 'workspace-module'))).toContain('inner-subpath-only-1.0.0.tgz');
          // An edited lockfile makes pnpm 11 recheck every entry against the registry, which fails
          // without credentials for private registries (#29279).
          expect(await readFile(join(outputDir, 'pnpm-lock.yaml'), 'utf-8')).toBe(
            await readFile(join(isolatedFixturePath, 'pnpm-lock.yaml'), 'utf-8'),
          );
        } finally {
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );

    it(
      'should package an external workspace dependency without an optimized workspace parent',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-external-only-${pkgManager}-`));
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          const transitivePackageDir = join(isolatedFixturePath, 'packages', 'transitive-c');
          const transitivePackageJsonPath = join(transitivePackageDir, 'package.json');
          const transitivePackageJson = JSON.parse(await readFile(transitivePackageJsonPath, 'utf-8'));
          delete transitivePackageJson.dependencies['@inner/subpath-only'];
          await writeFile(transitivePackageJsonPath, JSON.stringify(transitivePackageJson));
          await writeFile(join(transitivePackageDir, 'src', 'index.js'), "export const valueC = 'c';\n");

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          const buildResult = await execa(pkgManager, ['build'], { cwd: appDir, reject: false, env: process.env });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);

          const outputDir = join(appDir, '.mastra', 'output');
          const outputPackageJson = JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));
          expect(outputPackageJson.dependencies['@inner/subpath-only']).toBe(
            'file:./workspace-module/inner-subpath-only-1.0.0.tgz',
          );
          expect(await readFile(join(outputDir, 'workspace-module', 'inner-subpath-only-1.0.0.tgz'))).toBeTruthy();

          const importResult = await execa(
            'node',
            [
              '--input-type=module',
              '-e',
              `import assert from 'node:assert/strict';
import { rootValue } from '@inner/subpath-only';
import { subpathOnlyValue } from '@inner/subpath-only/value';
assert.equal(rootValue, 'external-workspace-root-implementation-marker');
assert.equal(subpathOnlyValue, 'c');`,
            ],
            { cwd: outputDir, reject: false },
          );
          expect(importResult.exitCode, `${importResult.stdout}\n${importResult.stderr}`).toBe(0);
        } finally {
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );

    it(
      'should resolve a workspace package whose entry sits behind a nested manifest and a package.json directory',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-manifest-dir-${pkgManager}-`));
        const controller = new AbortController();
        let proc: ReturnType<typeof execaNode> | undefined;
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          // The leaf is a dependency of transitive-c only, so it resolves only from transitive-c's package root.
          const leafDir = join(isolatedFixturePath, 'packages', 'manifest-dir-leaf');
          await mkdir(leafDir, { recursive: true });
          await writeFile(
            join(leafDir, 'package.json'),
            JSON.stringify({ name: '@inner/manifest-dir-leaf', version: '1.0.0', type: 'module', main: 'index.js' }),
          );
          await writeFile(join(leafDir, 'index.js'), "export const leafValue = 'c';\n");

          // dist/esm/package.json only sets "type", so finding transitive-c's root means searching up past dist/,
          // where package.json is a directory and must be skipped.
          const transitivePackageDir = join(isolatedFixturePath, 'packages', 'transitive-c');
          const esmDir = join(transitivePackageDir, 'dist', 'esm');
          await mkdir(esmDir, { recursive: true });
          await mkdir(join(transitivePackageDir, 'dist', 'package.json'));
          await writeFile(join(esmDir, 'package.json'), JSON.stringify({ type: 'module' }));
          await writeFile(
            join(esmDir, 'index.js'),
            "import { leafValue } from '@inner/manifest-dir-leaf';\n\nexport const valueC = leafValue;\n",
          );
          const transitivePackageJsonPath = join(transitivePackageDir, 'package.json');
          const transitivePackageJson = JSON.parse(await readFile(transitivePackageJsonPath, 'utf-8'));
          transitivePackageJson.main = 'dist/esm/index.js';
          transitivePackageJson.dependencies['@inner/manifest-dir-leaf'] = 'workspace:*';
          await writeFile(transitivePackageJsonPath, JSON.stringify(transitivePackageJson));
          await execa(pkgManager, ['install', '--no-frozen-lockfile', '--config.minimum-release-age=0'], {
            cwd: isolatedFixturePath,
            env: process.env,
          });

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          const buildResult = await execa(pkgManager, ['build'], { cwd: appDir, reject: false, env: process.env });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);

          const port = await getPort();
          let serverOutput = '';
          proc = execaNode('index.mjs', {
            cwd: join(appDir, '.mastra', 'output'),
            cancelSignal: controller.signal,
            env: { MASTRA_PORT: port.toString() },
          });
          activeProcesses.push({ controller, proc });
          proc.stdout?.on('data', data => (serverOutput += data.toString()));
          proc.stderr?.on('data', data => (serverOutput += data.toString()));
          await waitForServer(port).catch(error => {
            throw new Error(`${error.message}\n${serverOutput}`);
          });

          const res = await fetch(`http://localhost:${port}/transitive-workspace`);
          expect(res.status, serverOutput).toBe(200);
          await expect(res.json()).resolves.toMatchObject({ value: 'a -> b -> c' });
        } finally {
          if (proc) {
            controller.abort();
            await proc.catch(() => {});
          }
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );

    it(
      'should pack workspace packages when the project path contains shell metacharacters',
      async () => {
        const parentDir = await mkdtemp(join(tmpdir(), `mastra-monorepo-shell-path-${pkgManager}-`));
        const fixturePath = join(parentDir, 'app dir;touch pwned;$(touch pwned2)');
        try {
          await setupMonorepo(fixturePath, pkgManager);

          const appDir = join(fixturePath, 'apps', 'custom');
          const outputDir = join(appDir, '.mastra', 'output');
          // Run the CLI entry with node: the pinned pnpm writes .bin shims that embed
          // the project path unquoted, which would run the injected command itself.
          const buildResult = await execaNode(join(appDir, 'node_modules', 'mastra', 'dist', 'index.js'), ['build'], {
            cwd: appDir,
            reject: false,
            env: process.env,
          });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);
          expect(await readdir(join(outputDir, 'workspace-module'))).toContain('inner-subpath-only-1.0.0.tgz');

          for (const dir of [parentDir, fixturePath, appDir, outputDir]) {
            const entries = await readdir(dir);
            expect(entries).not.toContain('pwned');
            expect(entries).not.toContain('pwned2');
          }
        } finally {
          await rm(parentDir, { recursive: true, force: true });
        }
      },
      timeout,
    );

    it(
      'should not analyze dependencies listed in bundler externals',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-analysis-external-${pkgManager}-`));
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          const corePath = join(isolatedFixturePath, 'apps', 'custom', 'node_modules', '@mastra', 'core', 'dist');
          await mkdir(join(corePath, 'runtime-context'), { recursive: true });
          await writeFile(
            join(corePath, 'runtime-context', 'index.js'),
            `export { RequestContext as RuntimeContext } from '../request-context/index.js';`,
          );

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          const unsafePackageDir = join(appDir, 'node_modules', 'analysis-unsafe');
          await mkdir(unsafePackageDir, { recursive: true });
          await Promise.all([
            writeFile(
              join(unsafePackageDir, 'package.json'),
              JSON.stringify({ name: 'analysis-unsafe', version: '1.0.0', type: 'module', exports: './index.js' }),
            ),
            writeFile(join(unsafePackageDir, 'index.js'), 'export const broken = ;'),
          ]);

          const mastraConfigPath = join(appDir, 'src', 'mastra', 'index.ts');
          const mastraConfig = await readFile(mastraConfigPath, 'utf-8');
          await writeFile(
            mastraConfigPath,
            `import 'analysis-unsafe';\n${mastraConfig.replace(
              "externals: ['bcrypt', '@inner/subpath-only']",
              "externals: ['analysis-unsafe', 'bcrypt', '@inner/subpath-only']",
            )}`,
          );

          const buildResult = await execa(pkgManager, ['build'], {
            cwd: appDir,
            reject: false,
            env: { ...process.env, MASTRA_BUILD_SKIP_INSTALL: 'true' },
          });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);
        } finally {
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );

    it(
      'should build a workspace subpath imported transitively when the app imports the package root and bundle transpilePackages (#19380)',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-subpath-test-${pkgManager}-`));
        await setupMonorepo(isolatedFixturePath, pkgManager);

        const corePath = join(isolatedFixturePath, 'apps', 'custom', 'node_modules', '@mastra', 'core', 'dist');
        await mkdir(join(corePath, 'runtime-context'), { recursive: true });
        await writeFile(
          join(corePath, 'runtime-context', 'index.js'),
          `export { RequestContext as RuntimeContext } from '../request-context/index.js';`,
        );

        const mastraConfigPath = join(isolatedFixturePath, 'apps', 'custom', 'src', 'mastra', 'index.ts');
        const originalMastraConfig = await readFile(mastraConfigPath, 'utf-8');

        const port = await getPort();
        const controller = new AbortController();
        let proc: ReturnType<typeof execaNode> | undefined;

        try {
          // `externals: true` is what `mastra build` uses when the project sets no externals, so a listed
          // package must still be bundled instead of left external (#19380).
          await writeFile(
            join(isolatedFixturePath, 'apps', 'custom', 'src', 'mastra', 'api', 'route', 'transpiled.ts'),
            transpiledRouteSource,
          );
          await writeFile(
            mastraConfigPath,
            withTranspiledRoute(originalMastraConfig.replace(/externals:\s*\[[^\]]*\]/, 'externals: true')),
          );

          const buildResult = await execa(pkgManager, ['build'], {
            cwd: join(isolatedFixturePath, 'apps', 'custom'),
            reject: false,
            env: process.env,
          });
          expect(buildResult.exitCode).toBe(0);

          const bundledEntry = await readFile(
            join(isolatedFixturePath, 'apps', 'custom', '.mastra', 'output', 'index.mjs'),
            'utf-8',
          );
          expect(bundledEntry).not.toContain('@inner/subpath-only/value');

          proc = execaNode('index.mjs', {
            cwd: join(isolatedFixturePath, 'apps', 'custom', '.mastra', 'output'),
            cancelSignal: controller.signal,
            env: {
              OPENAI_API_KEY: process.env.OPENAI_API_KEY,
              MASTRA_PORT: port.toString(),
            },
          });
          activeProcesses.push({ controller, proc });

          await new Promise<void>((resolve, reject) => {
            proc!.stderr?.on('data', data => {
              const errMsg = data?.toString();
              if (errMsg && errMsg.includes('punycode')) {
                return;
              }
              if (errMsg && errMsg.includes('using in-memory storage')) {
                return;
              }
              reject(new Error('failed to start subpath-only externals build: ' + errMsg));
            });
            proc!.stdout?.on('data', data => {
              console.log(data?.toString());
              if (data?.toString()?.includes(`http://localhost:${port}`)) {
                resolve();
              }
            });
          });

          const res = await fetch(`http://localhost:${port}/transitive-workspace`);
          const body = await res.json();
          expect(res.status).toBe(200);
          expect(body).toEqual({
            value: 'a -> b -> c',
            root: 'external-workspace-root-implementation-marker',
            app: 'App value is BEFORE.',
          });

          const transpiledRes = await fetch(`http://localhost:${port}/transpiled`);
          expect(transpiledRes.status, 'mastra build ignored bundler.transpilePackages (#19380)').toBe(200);
          await expect(transpiledRes.json()).resolves.toEqual(transpiledRouteBody);
        } finally {
          if (proc) {
            try {
              setImmediate(() => controller.abort());
              await proc;
            } catch (err) {
              // @ts-expect-error - isCanceled is not typed
              if (!err.isCanceled) {
                console.log('failed to kill subpath-only externals build proc', err);
              }
            }
          }

          await writeFile(mastraConfigPath, originalMastraConfig);
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );

    it(
      'should reject an unresolved subpath from an externalized workspace package',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-missing-dep-test-${pkgManager}-`));
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          // Test a subpath absent from the workspace package's exports map.
          const mastraConfigPath = join(isolatedFixturePath, 'apps', 'custom', 'src', 'mastra', 'index.ts');
          const mastraConfig = await readFile(mastraConfigPath, 'utf-8');
          await writeFile(
            mastraConfigPath,
            mastraConfig.replace("externals: ['bcrypt', '@inner/subpath-only']", "externals: ['bcrypt']"),
          );

          const corePath = join(isolatedFixturePath, 'apps', 'custom', 'node_modules', '@mastra', 'core', 'dist');
          await mkdir(join(corePath, 'runtime-context'), { recursive: true });
          await writeFile(
            join(corePath, 'runtime-context', 'index.js'),
            `export { RequestContext as RuntimeContext } from '../request-context/index.js';`,
          );

          const transitiveDependencyPath = join(isolatedFixturePath, 'packages', 'transitive-c', 'src', 'index.js');
          const transitiveDependencySource = await readFile(transitiveDependencyPath, 'utf-8');
          await writeFile(
            transitiveDependencyPath,
            transitiveDependencySource.replace('@inner/subpath-only/value', '@inner/subpath-only/missing'),
          );

          const buildResult = await execa(pkgManager, ['build'], {
            cwd: join(isolatedFixturePath, 'apps', 'custom'),
            reject: false,
            env: process.env,
          });
          const output = `${buildResult.stdout}\n${buildResult.stderr}`;

          expect(buildResult.exitCode, output).toBe(1);
          expect(output).toContain('Missing "./missing" specifier in "@inner/subpath-only" package');
        } finally {
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );
  });

  describe('JSON Schema validation runtime', { concurrent: false }, () => {
    // @mastra/server reaches the validator through `@mastra/schema-compat/validation-runtime`, which the app
    // does not depend on. With `externals: false` the build has to find and bundle it on its own.
    it(
      'should validate JSON Schema tool input in a build that bundles every dependency',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-validation-runtime-${pkgManager}-`));
        let controller: AbortController | undefined;
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          await writeFile(
            join(appDir, 'src', 'mastra', 'index.ts'),
            `import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';

const add = createTool({
  id: 'add',
  description: 'Adds two integers',
  inputSchema: {
    type: 'object',
    properties: { a: { type: 'integer' }, b: { type: 'integer' } },
    required: ['a', 'b'],
    additionalProperties: false,
  } as any,
  execute: async (input: any) => ({ sum: input.a + input.b }),
});

export const mastra = new Mastra({
  tools: { add },
  server: { port: process.env.MASTRA_PORT ? parseInt(process.env.MASTRA_PORT) : 3000 },
  bundler: { externals: false, pnpmWorkspaceSettings: { blockExoticSubdeps: false } },
});
`,
          );

          const buildResult = await execa(pkgManager, ['build'], { cwd: appDir, reject: false, env: process.env });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);

          const outputDir = join(appDir, '.mastra', 'output');
          const outputPackageJson = JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));
          expect(outputPackageJson.dependencies).not.toHaveProperty('@mastra/schema-compat');

          const port = await getPort();
          controller = new AbortController();
          let serverOutput = '';
          const proc = execaNode(join(outputDir, 'index.mjs'), [], {
            cwd: outputDir,
            cancelSignal: controller.signal,
            reject: false,
            env: { MASTRA_PORT: port.toString() },
          });
          activeProcesses.push({ controller, proc });
          proc.stdout?.on('data', data => (serverOutput += data.toString()));
          proc.stderr?.on('data', data => (serverOutput += data.toString()));
          await waitForServer(port).catch(error => {
            throw new Error(`${error.message}\n${serverOutput}`);
          });

          const execute = async (data: unknown) => {
            const res = await fetch(`http://localhost:${port}/api/tools/add/execute`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ data }),
            });
            return res.json();
          };

          expect(await execute({ a: 2, b: 3 })).toEqual({ sum: 5 });

          const rejected = await execute({ a: 2.5, b: 3 });
          expect(rejected.error).toBe(true);
          expect(rejected.message).toContain('a: must be integer');
        } finally {
          controller?.abort();
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );
  });

  describe('lazily loaded externals', { concurrent: false }, () => {
    it(
      'should declare @libsql/client when @mastra/libsql is bundled (#28201)',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-libsql-client-${pkgManager}-`));
        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          const appDir = join(isolatedFixturePath, 'apps', 'custom');
          // `externals: false` bundles @mastra/libsql, which loads @libsql/client through createRequire.
          await writeFile(
            join(appDir, 'src', 'mastra', 'index.ts'),
            `import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';

export const mastra = new Mastra({
  storage: new LibSQLStore({ id: 'libsql-e2e', url: ':memory:' }),
  bundler: { externals: false, pnpmWorkspaceSettings: { blockExoticSubdeps: false } },
});
`,
          );

          const buildResult = await execa(pkgManager, ['build'], { cwd: appDir, reject: false, env: process.env });
          expect(buildResult.exitCode, `${buildResult.stdout}\n${buildResult.stderr}`).toBe(0);

          const outputDir = join(appDir, '.mastra', 'output');
          const outputPackageJson = JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));
          expect(outputPackageJson.dependencies).not.toHaveProperty('@mastra/libsql');
          expect(outputPackageJson.dependencies).toHaveProperty('@libsql/client');

          const requireResult = await execa(
            'node',
            ['-p', "require('@libsql/client'); require.resolve('@libsql/client')"],
            { cwd: outputDir, reject: false },
          );
          expect(requireResult.exitCode, `${requireResult.stdout}\n${requireResult.stderr}`).toBe(0);
          expect(requireResult.stdout.startsWith(join(await realpath(outputDir), 'node_modules'))).toBe(true);
        } finally {
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );

    it(
      'should keep a workspace package shared chunk out of the cache of a package whose path is a prefix of it',
      async () => {
        const isolatedFixturePath = await mkdtemp(join(tmpdir(), `mastra-monorepo-prefix-collision-${pkgManager}-`));
        const appDir = join(isolatedFixturePath, 'apps', 'custom');
        const port = await getPort();
        const controller = new AbortController();
        let proc: ReturnType<typeof execa> | undefined;

        try {
          await setupMonorepo(isolatedFixturePath, pkgManager);

          // `packages/hello` is a path prefix of the existing `packages/hello-world` package.
          // Nothing imports `@inner/hello`; it only has to exist so `findWorkspaces` lists the
          // shorter path first in the workspace map, the layout that misroutes a shared chunk.
          const helloPackageDir = join(isolatedFixturePath, 'packages', 'hello');
          await mkdir(join(helloPackageDir, 'src'), { recursive: true });
          await Promise.all([
            writeFile(
              join(helloPackageDir, 'package.json'),
              JSON.stringify({
                name: '@inner/hello',
                version: '1.0.0',
                private: true,
                type: 'module',
                exports: { '.': './src/index.ts' },
              }),
            ),
            writeFile(join(helloPackageDir, 'src', 'index.ts'), `export const hello = 'hello';\n`),
          ]);

          proc = execa('mastra', ['dev'], {
            cwd: appDir,
            preferLocal: true,
            cancelSignal: controller.signal,
            gracefulCancel: true,
            env: {
              OPENAI_API_KEY: process.env.OPENAI_API_KEY,
              MASTRA_PORT: port.toString(),
            },
          });
          activeProcesses.push({ controller, proc });

          await new Promise<void>((resolve, reject) => {
            proc!.stderr?.on('data', data => {
              const errMsg = data?.toString();
              if (errMsg && errMsg.includes('punycode')) {
                return;
              }
              if (errMsg && errMsg.includes('using in-memory storage')) {
                return;
              }
              reject(new Error('failed to start prefix-collision dev server: ' + errMsg));
            });
            proc!.stdout?.on('data', data => {
              const outMsg = data?.toString() ?? '';
              console.log(outMsg);
              if (outMsg.includes(`http://localhost:${port}`)) {
                resolve();
                return;
              }
              // A chunk misfiled into the prefix package's cache cannot resolve the dependency it
              // imports, so the dev build fails before the server starts. Fail on that at once
              // instead of waiting out the test timeout.
              if (outMsg.includes("wasn't able to build your project")) {
                reject(new Error('prefix-collision dev build failed: ' + outMsg));
              }
            });
          });

          const toolsResponse = await fetch(`http://localhost:${port}/api/tools`);
          expect(toolsResponse.status).toBe(200);

          // hello-world's `src/shared/*` modules are reachable from both the package root and the
          // `./agent` subpath the app imports, so Rollup emits them as a shared chunk. That chunk
          // must stay in hello-world's cache; entry files are named `<scope>__<name>.mjs`.
          const helloWorldCacheDir = join(isolatedFixturePath, 'packages', 'hello-world', 'node_modules', '.cache');
          const helloWorldChunks = (await readdir(helloWorldCacheDir)).filter(
            name => name.endsWith('.mjs') && !name.startsWith('@inner__'),
          );
          expect(helloWorldChunks.length).toBeGreaterThan(0);

          const helloCacheDir = join(isolatedFixturePath, 'packages', 'hello', 'node_modules', '.cache');
          const helloChunks = (await readdir(helloCacheDir).catch(() => [])).filter(
            name => name.endsWith('.mjs') && !name.startsWith('@inner__'),
          );
          expect(helloChunks).toEqual([]);
        } finally {
          if (proc) {
            try {
              setImmediate(() => controller.abort());
              await proc;
            } catch (err) {
              // @ts-expect-error - isCanceled is not typed
              if (!err.isCanceled) {
                console.log('failed to stop prefix-collision dev server', err);
              }
            }
          }

          await killOrphanedDevServer(appDir);
          await rm(isolatedFixturePath, { recursive: true, force: true });
        }
      },
      timeout,
    );
  });
});
