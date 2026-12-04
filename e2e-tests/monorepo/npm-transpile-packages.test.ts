import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import getPort from 'get-port';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { activeProcesses, cleanupAllProcesses, killOrphanedDevServer } from './helpers';

/**
 * npm links a `file:` dependency to its real directory, outside the app. A TypeScript package developed next to the
 * app resolves its own dependencies from its own node_modules, which the app's node_modules doesn't have (#19380).
 */
const mastraIndex = (bundler: string) => `import { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import { greet } from 'linked-ts-lib';

export const mastra = new Mastra({
  server: {
    apiRoutes: [registerApiRoute('/linked', { method: 'GET', handler: async c => c.json({ value: greet('mastra') }) })],
  },
  bundler: ${bundler},
});
`;

async function startDev(app: string, port: number) {
  const controller = new AbortController();
  const proc = execa('mastra', ['dev'], {
    cwd: app,
    preferLocal: true,
    cancelSignal: controller.signal,
    gracefulCancel: true,
    env: { PORT: port.toString(), MASTRA_PORT: port.toString() },
  });
  activeProcesses.push({ controller, proc });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mastra dev did not start within 3 minutes')), 3 * 60 * 1000);
    proc.stderr?.on('data', data => {
      const errMsg = data?.toString();
      if (errMsg?.includes('punycode') || errMsg?.includes('falling back to an in-memory store')) {
        return;
      }
      clearTimeout(timer);
      reject(new Error('failed to start dev: ' + errMsg));
    });
    proc.stdout?.on('data', data => {
      const output = data?.toString();
      if (output?.includes(`http://localhost:${port}`)) {
        clearTimeout(timer);
        resolve();
      } else if (output?.includes("wasn't able to build")) {
        clearTimeout(timer);
        reject(new Error('failed to start dev: ' + output));
      }
    });
    proc.catch(error => {
      clearTimeout(timer);
      reject(error);
    });
  });

  return async () => {
    controller.abort();
    await Promise.race([proc.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
    await killOrphanedDevServer(app);
  };
}

describe('transpilePackages with an npm-linked package', () => {
  let root: string;
  let app: string;
  let lib: string;
  let env: NodeJS.ProcessEnv;

  afterAll(async () => {
    await cleanupAllProcesses();
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
  });

  beforeAll(
    async () => {
      root = await mkdtemp(join(tmpdir(), 'mastra-npm-transpile-'));
      app = join(root, 'app');
      lib = join(root, 'linked-ts-lib');
      const registry = inject('registry');
      const tag = inject('tag');
      env = { ...process.env, npm_config_registry: registry };

      await mkdir(join(app, 'src', 'mastra'), { recursive: true });
      await mkdir(join(lib, 'src'), { recursive: true });

      await writeFile(
        join(lib, 'package.json'),
        JSON.stringify({
          name: 'linked-ts-lib',
          version: '1.0.0',
          type: 'module',
          main: './src/index.ts',
          dependencies: { pluralize: '8.0.0' },
        }),
      );
      await writeFile(
        join(lib, 'src', 'shout.ts'),
        'export const shout = (value: string): string => value.toUpperCase();\n',
      );

      await writeFile(join(app, '.npmrc'), `registry=${registry}\n`);
      await writeFile(
        join(app, 'package.json'),
        JSON.stringify({
          name: 'npm-transpile-app',
          version: '1.0.0',
          private: true,
          type: 'module',
          dependencies: { '@mastra/core': tag, 'linked-ts-lib': 'file:../linked-ts-lib' },
          devDependencies: { mastra: tag },
        }),
      );

      await writeFile(join(lib, '.npmrc'), `registry=${registry}\n`);
      // npm doesn't install a linked package's dependencies into the app: they live in the package's own node_modules
      await execa('npm', ['install', '--no-audit', '--no-fund'], { cwd: lib, env });
      await execa('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env });
    },
    10 * 60 * 1000,
  );

  it(
    'compiles a linked TypeScript package whose own dependencies are not installed in the app',
    async () => {
      await writeFile(
        join(lib, 'src', 'index.ts'),
        `import pluralize from 'pluralize';
import { shout } from './shout.ts';

export const greet = (name: string): string => shout(\`hello \${name}\`) + \` from \${pluralize('link')}\`;
`,
      );
      await writeFile(join(app, 'src', 'mastra', 'index.ts'), mastraIndex(`{ transpilePackages: ['linked-ts-lib'] }`));

      const expected = { value: 'HELLO MASTRA from links' };

      // mastra build, default externals, run from outside the app so the project root comes from --root
      await execa('mastra', ['build', '--root', 'app'], { cwd: root, preferLocal: true, localDir: app, env });
      const port = await getPort();
      const controller = new AbortController();
      const server = execa('node', ['index.mjs'], {
        cwd: join(app, '.mastra', 'output'),
        cancelSignal: controller.signal,
        gracefulCancel: true,
        env: { PORT: port.toString(), MASTRA_PORT: port.toString() },
      });
      activeProcesses.push({ controller, proc: server });
      try {
        await new Promise<void>((resolve, reject) => {
          server.stdout?.on('data', data => {
            if (data?.toString()?.includes(`http://localhost:${port}`)) {
              resolve();
            }
          });
          server.catch(reject);
        });
        const res = await fetch(`http://localhost:${port}/linked`);
        expect(res.status, 'mastra build could not load the linked package').toBe(200);
        await expect(res.json()).resolves.toEqual(expected);
      } finally {
        controller.abort();
        await Promise.race([server.catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
      }

      // mastra dev
      const devPort = await getPort();
      const stopDev = await startDev(app, devPort);
      try {
        const res = await fetch(`http://localhost:${devPort}/linked`);
        expect(res.status, 'mastra dev could not load the linked package').toBe(200);
        await expect(res.json()).resolves.toEqual(expected);
      } finally {
        await stopDev();
      }
    },
    10 * 60 * 1000,
  );

  it(
    'keeps a package listed in both externals and transpilePackages external in mastra dev',
    async () => {
      await rm(join(lib, 'node_modules', '.cache'), { recursive: true, force: true });
      await rm(join(app, '.mastra'), { recursive: true, force: true });
      // Without its own dependency, so a transpiled copy would load too and only the dev entry tells them apart
      await writeFile(
        join(lib, 'src', 'index.ts'),
        `import { shout } from './shout.ts';

export const greet = (name: string): string => shout(\`hello \${name}\`) + ' from a link';
`,
      );
      await writeFile(
        join(app, 'src', 'mastra', 'index.ts'),
        mastraIndex(`{ externals: ['linked-ts-lib'], transpilePackages: ['linked-ts-lib'] }`),
      );

      const devPort = await getPort();
      const stopDev = await startDev(app, devPort);
      try {
        // Node loads the linked package's TypeScript itself, since its real path is outside node_modules
        const res = await fetch(`http://localhost:${devPort}/linked`);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ value: 'HELLO MASTRA from a link' });

        const devEntry = await readFile(join(app, '.mastra', 'output', 'index.mjs'), 'utf-8');
        expect(devEntry, 'mastra dev transpiled a package listed in externals').toContain("from 'linked-ts-lib'");
        await expect(readFile(join(lib, 'node_modules', '.cache', 'linked-ts-lib.mjs'))).rejects.toThrow();
      } finally {
        await stopDev();
      }
    },
    10 * 60 * 1000,
  );
});
