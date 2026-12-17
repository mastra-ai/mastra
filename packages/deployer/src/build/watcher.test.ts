import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getInputOptions } from './watcher';

vi.mock('node:module', async importOriginal => {
  const actual = await importOriginal<typeof import('node:module')>();
  return { ...actual, createRequire: vi.fn(actual.createRequire) };
});

// Mock bundler module at the top level
vi.mock('./bundler', () => ({
  getInputOptions: vi.fn().mockResolvedValue({ plugins: [] }),
}));
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn().mockResolvedValue(''),
}));
vi.mock('./analyze', () => ({
  analyzeBundle: vi.fn().mockResolvedValue({
    dependencies: new Map([
      ['@mastra/core', 'packages/core/node_modules/.cache/@mastra__core.mjs'],
      ['lodash', 'node_modules/lodash/index.js'],
    ]),
    depsToOptimize: new Map([
      [
        '@mastra/core',
        {
          exports: ['Mastra'],
          rootPath: '/workspace/packages/core',
          isWorkspace: true,
        },
      ],
    ]),
    workspaceMap: new Map([
      ['@mastra/core', { location: '/workspace/packages/core', dependencies: {}, version: '1.0.0' }],
    ]),
    workspaceRoot: '/workspace',
    outputDir: '/workspace/.mastra/.build',
  }),
}));
vi.mock('./plugins/workspace-deps-watcher', () => ({
  workspaceDepsWatcher: vi.fn(() => ({ name: 'workspace-deps-watcher' })),
}));
vi.mock('../bundler/workspaceDependencies', () => ({
  getWorkspaceInformation: vi.fn().mockResolvedValue({
    workspaceMap: new Map([
      ['@mastra/core', { location: '/workspace/packages/core', dependencies: {}, version: '1.0.0' }],
    ]),
    workspaceRoot: '/workspace',
    isWorkspacePackage: true,
  }),
}));
vi.mock('@internal/find-workspaces', () => ({
  findWorkspacesRoot: vi.fn().mockReturnValue({ location: '/workspace' }),
}));
vi.mock('empathic/package', () => ({
  up: vi.fn().mockReturnValue('/test/project/package.json'),
}));

describe('watcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['node', true, true],
    ['node', false, false],
    ['neutral', true, false],
    ['browser', false, false],
  ] as const)('resolves #server for %s (dev: %s)', async (platform, isDev, external) => {
    const { rollup } = await import('rollup');
    const bundler = await vi.importActual<typeof import('./bundler')>('./bundler');
    const options = await bundler.getInputOptions(
      'entry.js',
      { dependencies: new Map(), externalDependencies: new Map(), workspaceMap: new Map() },
      platform,
      undefined,
      { isDev, externalServer: true, projectRoot: process.cwd() },
    );
    const bundle = await rollup({
      ...options,
      input: '\0entry',
      plugins: [
        {
          name: 'probe-server-resolution',
          resolveId: id => (id === '\0entry' ? id : null),
          load: id =>
            id === '\0entry'
              ? `export { createNodeServer } from '#server';`
              : `export const createNodeServer = 'inline';`,
        },
        options.plugins,
      ],
    });
    try {
      const {
        output: [chunk],
      } = await bundle.generate({ format: 'es' });
      if (external) {
        expect(chunk.imports).toEqual([import.meta.resolve('@mastra/deployer/server')]);
        expect(chunk.imports[0]).toMatch(/^file:\/\//);
        expect(Object.keys(chunk.modules)).toEqual(['\0entry']);
      } else {
        expect(chunk.imports).toEqual([]);
        expect(chunk.code).toContain('inline');
      }
    } finally {
      await bundle.close();
    }
  });

  it.each(['node', 'neutral'] as const)('analyzes and inlines the server for workspace core on %s', async platform => {
    const { analyzeBundle } = await import('./analyze');
    const bundler = await import('./bundler');
    await getInputOptions('entry.js', platform, undefined, { devServerOutputDir: '.mastra/output' });
    expect(vi.mocked(analyzeBundle).mock.lastCall?.[0]).toContainEqual(expect.stringContaining('#server'));
    expect(vi.mocked(bundler.getInputOptions).mock.lastCall?.[4]).toMatchObject({ externalServer: false });
  });

  it('falls back before analysis for tool-local core aliases and transpiled dependencies', async () => {
    const { getWorkspaceInformation } = await import('../bundler/workspaceDependencies');
    const { analyzeBundle } = await import('./analyze');
    const bundler = await import('./bundler');
    const dir = mkdtempSync(join(tmpdir(), 'tool-config-'));
    const tool = join(dir, 'tool.ts');
    const check = async (transpilePackages: string[] = []) => {
      vi.mocked(getWorkspaceInformation).mockResolvedValueOnce({
        workspaceMap: new Map(),
        workspaceRoot: undefined,
        isWorkspacePackage: false,
      });
      await getInputOptions('entry.js', 'node', undefined, {
        devServerOutputDir: join(dir, '.mastra/output'),
        analysisEntries: ['entry.js', tool],
        transpilePackages,
      });
      return vi.mocked(bundler.getInputOptions).mock.lastCall?.[4]?.externalServer;
    };
    const node = await vi.importActual<typeof import('node:module')>('node:module');
    try {
      // Source-only CI has no workspace dist exports. Redirect only the server base.
      const modules = join(dir, 'node_modules', '@mastra');
      const server = import.meta.resolve('@mastra/deployer/server');
      vi.mocked(createRequire).mockImplementation(origin =>
        node.createRequire(origin === server ? join(modules, 'deployer/server.js') : origin),
      );
      mkdirSync(join(modules, 'server'), { recursive: true });
      writeFileSync(join(modules, 'server/server-adapter.js'), '');
      writeFileSync(tool, 'export const tool = 1;');
      mkdirSync(join(modules, 'core'));
      writeFileSync(
        join(modules, 'core/package.json'),
        JSON.stringify({ exports: { './request-context': './request-context.js' } }),
      );
      expect(await check()).toBe(false);
      writeFileSync(join(modules, 'core/request-context.js'), '');
      expect(await check()).toBe(true);
      expect(await check(['@mastra/core'])).toBe(false);
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { paths: { '@mastra/core/*': ['./core/*'] } } }),
      );
      expect(await check()).toBe(false);
      expect(vi.mocked(analyzeBundle).mock.lastCall?.[0]).toContainEqual(expect.stringContaining('#server'));
    } finally {
      vi.mocked(createRequire).mockReset();
      rmSync(dir, { recursive: true });
    }
  });

  describe('getInputOptions', () => {
    it('writes analysis output to the provided outputDir', async () => {
      const analyzeBundle = vi.mocked(await import('./analyze')).analyzeBundle;

      await getInputOptions('test-entry.js', 'node', undefined, { outputDir: '/custom/root/.mastra/.build' });

      expect(analyzeBundle).toHaveBeenCalledWith(
        ['test-entry.js'],
        'test-entry.js',
        expect.objectContaining({ outputDir: '/custom/root/.mastra/.build' }),
        expect.anything(),
      );
    });

    it('defaults analysis output to <cwd>/.mastra/.build', async () => {
      const analyzeBundle = vi.mocked(await import('./analyze')).analyzeBundle;

      await getInputOptions('test-entry.js', 'node');

      expect(analyzeBundle).toHaveBeenCalledWith(
        ['test-entry.js'],
        'test-entry.js',
        expect.objectContaining({ outputDir: posix.join(process.cwd(), '.mastra', '.build') }),
        expect.anything(),
      );
    });

    it('should pass NODE_ENV to bundler when provided', async () => {
      // Arrange
      const env = { 'process.env.NODE_ENV': JSON.stringify('test') };
      const bundlerGetInputOptions = vi.mocked(await import('./bundler')).getInputOptions;
      const analyzeBundle = vi.mocked(await import('./analyze')).analyzeBundle;

      // Act
      await getInputOptions('test-entry.js', 'node', env);

      // Assert
      expect(analyzeBundle).toHaveBeenCalledWith(
        ['test-entry.js'],
        'test-entry.js',
        expect.objectContaining({ env }),
        expect.anything(),
      );
      expect(bundlerGetInputOptions).toHaveBeenCalledWith(
        // expect.stringMatching(/\.mastra\/\.build\/entry-0\.mjs$/),
        expect.stringMatching('test-entry.js'),
        expect.objectContaining({
          dependencies: expect.any(Map),
          externalDependencies: expect.any(Map),
          workspaceMap: expect.any(Map),
        }),
        'node',
        env,
        expect.objectContaining({
          isDev: true,
          sourcemap: false,
          workspaceRoot: '/workspace',
          projectRoot: expect.any(String),
        }),
      );
    });

    it('should not pass NODE_ENV to bundler when not provided', async () => {
      // Act
      await getInputOptions('test-entry.js', 'node');
      const bundlerGetInputOptions = vi.mocked(await import('./bundler')).getInputOptions;

      // Assert
      expect(bundlerGetInputOptions).toHaveBeenCalledWith(
        // expect.stringMatching(/\.mastra\/\.build\/entry-0\.mjs$/),
        expect.stringMatching('test-entry.js'),
        expect.objectContaining({
          dependencies: expect.any(Map),
          externalDependencies: expect.any(Map),
          workspaceMap: expect.any(Map),
        }),
        'node',
        undefined,
        expect.objectContaining({
          isDev: true,
          sourcemap: false,
          workspaceRoot: '/workspace',
          projectRoot: expect.any(String),
        }),
      );
    });

    describe('platform parameter handling', () => {
      it('forwards "node" platform to bundler', async () => {
        const bundlerGetInputOptions = vi.mocked(await import('./bundler')).getInputOptions;

        await getInputOptions('test-entry.js', 'node');

        expect(bundlerGetInputOptions).toHaveBeenCalledWith(
          expect.stringMatching('test-entry.js'),
          expect.objectContaining({
            dependencies: expect.any(Map),
            externalDependencies: expect.any(Map),
            workspaceMap: expect.any(Map),
          }),
          'node',
          undefined,
          expect.objectContaining({
            isDev: true,
          }),
        );
      });

      it('forwards "neutral" platform to bundler for Bun runtime support', async () => {
        // When running under Bun, callers should pass 'neutral' to preserve
        // Bun-specific globals (like Bun.s3). The watcher correctly forwards
        // whatever platform value is passed to it.
        const bundlerGetInputOptions = vi.mocked(await import('./bundler')).getInputOptions;

        await getInputOptions('test-entry.js', 'neutral');

        expect(bundlerGetInputOptions).toHaveBeenCalledWith(
          expect.stringMatching('test-entry.js'),
          expect.objectContaining({
            dependencies: expect.any(Map),
            externalDependencies: expect.any(Map),
            workspaceMap: expect.any(Map),
          }),
          'neutral',
          undefined,
          expect.objectContaining({
            isDev: true,
          }),
        );
      });
    });

    it('installs workspace-deps-watcher when optimized workspace deps exist', async () => {
      const { workspaceDepsWatcher } = await import('./plugins/workspace-deps-watcher');
      const bundlerGetInputOptions = vi.mocked(await import('./bundler')).getInputOptions;
      bundlerGetInputOptions.mockResolvedValueOnce({ plugins: [] });

      const inputOptions = await getInputOptions('test-entry.js', 'node');

      expect(workspaceDepsWatcher).toHaveBeenCalledWith(
        expect.objectContaining({
          depsToOptimize: expect.any(Map),
          optimizedDependencyFiles: expect.any(Map),
          workspaceRoot: '/workspace',
          platform: 'node',
        }),
      );
      expect(
        inputOptions.plugins?.some(plugin => (plugin as { name?: string })?.name === 'workspace-deps-watcher'),
      ).toBe(true);
    });
  });
});
