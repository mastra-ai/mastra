import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { expect, inject, it } from 'vitest';

/** Version of `dependency` as the installed `consumer` package resolves it, so hoisting can't hide a wrong pin. */
function dependencyVersion(dir: string, consumer: string, dependency: string): string {
  const consumerManifest = createRequire(join(dir, 'package.json')).resolve(`${consumer}/package.json`);
  return createRequire(consumerManifest)(`${dependency}/package.json`).version;
}

it.each(['overrides', 'resolutions'])(
  'preserves Bun %s when building a standalone app with a copied lockfile',
  async field => {
    const app = await mkdtemp(join(tmpdir(), 'mastra-bun-standalone-'));
    const registry = inject('registry');
    const tag = inject('tag');

    try {
      await mkdir(join(app, 'src', 'mastra'), { recursive: true });
      const manifest = JSON.stringify({
        name: 'bun-standalone-app',
        version: '1.0.0',
        private: true,
        type: 'module',
        scripts: { build: 'mastra build' },
        dependencies: { '@mastra/core': tag, debug: '4.4.3' },
        devDependencies: { mastra: tag },
        [field]: { ms: '2.1.2' },
      });
      await writeFile(join(app, 'package.json'), manifest);
      await writeFile(join(app, '.npmrc'), `registry=${registry}\n`);
      await writeFile(
        join(app, 'src', 'mastra', 'index.ts'),
        `import { Mastra } from '@mastra/core/mastra';
import debug from 'debug';

debug('bun-standalone-app')('loaded');

export const mastra = new Mastra({ bundler: { externals: ['debug'] } });
`,
      );

      await execa('bun', ['install'], { cwd: app, env: { ...process.env, npm_config_registry: registry } });
      expect(dependencyVersion(app, 'debug', 'ms')).toBe('2.1.2');

      await execa('bun', ['run', 'build'], { cwd: app, env: { ...process.env, npm_config_registry: registry } });

      expect(dependencyVersion(join(app, '.mastra', 'output'), 'debug', 'ms')).toBe('2.1.2');
      expect(await readFile(join(app, 'package.json'), 'utf-8')).toBe(manifest);
    } finally {
      await rm(app, { recursive: true, force: true });
    }
  },
  10 * 60 * 1000,
);

it(
  'builds a Bun workspace app with a packed workspace dependency and the root overrides',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mastra-bun-workspace-'));
    const app = join(root, 'apps', 'server');
    const workspacePackage = join(root, 'packages', 'foo');
    const registry = inject('registry');
    const tag = inject('tag');

    try {
      await mkdir(join(app, 'src', 'mastra'), { recursive: true });
      await mkdir(workspacePackage, { recursive: true });
      // Bun applies the `foo@1.0.0` rule: a version-qualified key beats the bare one, and among
      // matching qualified keys the one that sorts first wins. `foo@^2.0.0` doesn't match foo 1.0.0.
      const rootManifest = JSON.stringify({
        private: true,
        workspaces: ['apps/*', 'packages/*'],
        overrides: {
          foo: { 'is-number': '5.0.0' },
          'foo@1.0.0': { 'is-number': '6.0.0' },
          'foo@^1.0.0': { 'is-number': '7.0.0' },
          'foo@^2.0.0': { '.': '9.9.9', 'is-number': '4.0.0' },
        },
      });
      await writeFile(join(root, 'package.json'), rootManifest);
      await writeFile(join(root, '.npmrc'), `registry=${registry}\n`);
      await writeFile(
        join(app, 'package.json'),
        JSON.stringify({
          name: 'bun-workspace-app',
          version: '1.0.0',
          private: true,
          type: 'module',
          scripts: { build: 'mastra build' },
          dependencies: { '@mastra/core': tag, foo: 'workspace:*' },
          devDependencies: { mastra: tag },
        }),
      );
      await writeFile(
        join(app, 'src', 'mastra', 'index.ts'),
        `import { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import { value } from 'foo';

export const mastra = new Mastra({
  server: { apiRoutes: [registerApiRoute('/foo', { method: 'GET', handler: async c => c.json({ value }) })] },
  bundler: { externals: ['foo'] },
});
`,
      );
      await writeFile(
        join(workspacePackage, 'package.json'),
        JSON.stringify({
          name: 'foo',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './index.js', './package.json': './package.json' },
          dependencies: { 'is-number': '^7.0.0' },
        }),
      );
      await writeFile(join(workspacePackage, 'index.js'), 'export const value = 42;\n');

      await execa('bun', ['install'], { cwd: root, env: { ...process.env, npm_config_registry: registry } });
      expect(await readFile(join(root, 'bun.lock'), 'utf-8')).toContain('foo@workspace:packages/foo');
      expect(dependencyVersion(app, 'foo', 'is-number')).toBe('6.0.0');

      await execa('bun', ['run', 'build'], { cwd: app, env: { ...process.env, npm_config_registry: registry } });

      const output = join(app, '.mastra', 'output');
      const outputPackage = JSON.parse(await readFile(join(output, 'package.json'), 'utf-8'));
      expect(outputPackage.dependencies.foo).toBe('file:./workspace-module/foo-1.0.0.tgz');
      expect(await readFile(join(output, 'node_modules', 'foo', 'index.js'), 'utf-8')).toContain('value = 42');
      expect(dependencyVersion(output, 'foo', 'is-number')).toBe('6.0.0');
      expect(await readFile(join(output, 'bun.lock'), 'utf-8')).not.toContain('foo@workspace:packages/foo');
      expect(await readFile(join(root, 'package.json'), 'utf-8')).toBe(rootManifest);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  10 * 60 * 1000,
);
