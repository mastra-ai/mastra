import fs from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MastraError } from '@internal/core/error';
import { noopLogger } from '@mastra/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';
import { copyPnpmWorkspaceSettings, DepsService, getPnpmIgnoredBuildPackages, withPlaceholderVersions } from './deps';

const { runChildProcess } = vi.hoisted(() => ({
  runChildProcess: vi.fn(),
}));

vi.mock('../deploy/log.js', () => ({
  createChildProcessLogger: () => runChildProcess,
}));

const tempDirs: string[] = [];

// pnpm 11+ writes this environment document before the project document when `packageManager` is set.
const pnpmEnvironmentDocument = `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.15.0\n        version: 12.15.0\n\n---\n`;

beforeEach(() => {
  runChildProcess.mockReset();
  runChildProcess.mockResolvedValue({ success: true, stdout: '', stderr: '' });
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('getPnpmIgnoredBuildPackages', () => {
  it('extracts package names from pnpm ignored-build diagnostics', () => {
    expect(
      getPnpmIgnoredBuildPackages(
        '[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: utf-8-validate@6.0.5, @duckdb/node-bindings@1.3.2, fixture-native-build@file:fixture-native-build-1.0.0.tgz',
      ),
    ).toEqual(['utf-8-validate', '@duckdb/node-bindings', 'fixture-native-build']);
  });

  it('ignores unrelated package-manager output', () => {
    expect(getPnpmIgnoredBuildPackages('Process exited with code 1')).toEqual([]);
  });
});

describe('copyPnpmWorkspaceSettings', () => {
  // Source patch declarations are never copied verbatim: their paths are relative to the source
  // workspace root. They are re-emitted from options once rewritten for the output directory.
  it('copies pnpm install policy without copying source workspace packages or raw patch paths', () => {
    const output = copyPnpmWorkspaceSettings(
      `packages:\n  - packages/*\n\ncatalog:\n  react: ^19.0.0\n\nminimumReleaseAge: 1440\n//registry.example/:_authToken: secret\nminimumReleaseAgeExclude:\n  - '@mastra/*'\n\nallowBuilds:\n  onnxruntime-node: false\n  node-pty: true\n\npatchedDependencies:\n  foo@1.0.0: patches/foo.patch\n`,
    );

    expect(output).toBe(
      `packages:\n  - '.'\n\nminimumReleaseAge: 1440\n\nminimumReleaseAgeExclude:\n  - '@mastra/*'\n\nallowBuilds:\n  onnxruntime-node: false\n  node-pty: true\n`,
    );
  });

  it.each([
    `allowBuilds:\n  onnxruntime-node: false\n  node-pty: true\n\nonlyBuiltDependencies:\n  - better-sqlite3\n  - '@duckdb/node-bindings'\n`,
    `allowBuilds: { onnxruntime-node: false, node-pty: true }\n\nonlyBuiltDependencies: [better-sqlite3, '@duckdb/node-bindings']\n`,
    `allowBuilds: {}\n\nonlyBuiltDependencies: []\n`,
    `onlyBuiltDependencies:\n- better-sqlite3\n# approved for the sqlite store\n- '@duckdb/node-bindings'\n`,
    `"allowBuilds":\n  node-pty: true\n\n'onlyBuiltDependencies': [better-sqlite3]\n`,
  ])('preserves valid explicit pnpm build approvals', source => {
    expect(copyPnpmWorkspaceSettings(source)).toBe(`packages:\n  - '.'\n\n${source}`);
  });

  it.each([
    ['allowBuilds', `allowBuilds:\n  utf-8-validate: set this to true or false\n`, 'utf-8-validate'],
    ['allowBuilds', `allowBuilds:\n  utf-8-validate: null\n`, 'utf-8-validate'],
    ['allowBuilds', `allowBuilds:\n`, 'allowBuilds'],
    ['allowBuilds', `allowBuilds: null\n`, 'allowBuilds'],
    [
      'onlyBuiltDependencies',
      `onlyBuiltDependencies:\n  - better-sqlite3\n  - name: invalid\n`,
      'onlyBuiltDependencies',
    ],
    ['onlyBuiltDependencies', `onlyBuiltDependencies: true\n`, 'onlyBuiltDependencies'],
    ['onlyBuiltDependencies', `onlyBuiltDependencies:\n`, 'onlyBuiltDependencies'],
    ['onlyBuiltDependencies', `onlyBuiltDependencies: null\n`, 'onlyBuiltDependencies'],
    ['onlyBuiltDependencies', `onlyBuiltDependencies: ['   ']\n`, 'onlyBuiltDependencies'],
    ['allowBuilds', `allowBuilds: { '': true }\n`, ''],
    ['allowBuilds', `allowBuilds: [unterminated\n`, 'allowBuilds'],
  ])('rejects malformed %s before writing headless install configuration', (key, source, invalidEntry) => {
    const error = (() => {
      try {
        copyPnpmWorkspaceSettings(source);
      } catch (caught) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(MastraError);
    expect(error).toMatchObject({
      id: 'DEPLOYER_INVALID_PNPM_BUILD_APPROVAL_CONFIG',
      details: { key },
    });
    expect((error as Error).message).toContain(invalidEntry);
  });

  it('copies build approvals written as YAML explicit keys', () => {
    expect(parse(copyPnpmWorkspaceSettings('? onlyBuiltDependencies\n: [esbuild]\n'))).toEqual({
      packages: ['.'],
      onlyBuiltDependencies: ['esbuild'],
    });
  });

  it('uses requested architecture over source supportedArchitectures', () => {
    const output = copyPnpmWorkspaceSettings(
      `packages:\n  - packages/*\n\nsupportedArchitectures:\n  os: ["linux"]\n`,
      { os: ['darwin'], cpu: ['arm64'] },
    );

    expect(output).toBe(`packages:\n  - '.'\n\nsupportedArchitectures:\n  os: ["darwin"]\n  cpu: ["arm64"]\n`);
  });

  it('writes workspace dependency overrides for pnpm installs', () => {
    const output = copyPnpmWorkspaceSettings('', {
      pnpmOverrides: {
        '@inner/transitive-c': 'file:./workspace-module/inner-transitive-c-1.0.0.tgz',
      },
    });

    expect(output).toBe(
      `packages:\n  - '.'\n\noverrides:\n  "@inner/transitive-c": "file:./workspace-module/inner-transitive-c-1.0.0.tgz"\n`,
    );
  });

  it('writes a requested pnpm node linker for portable installs', () => {
    expect(copyPnpmWorkspaceSettings('', { pnpmNodeLinker: 'hoisted' })).toBe(
      `packages:\n  - '.'\n\nnodeLinker: hoisted\n`,
    );
  });

  it('writes output-relative patched dependencies and tolerates patches unused by the bundle', () => {
    const output = copyPnpmWorkspaceSettings('', {
      patchedDependencies: { '@ai-sdk/amazon-bedrock@2.0.0': 'pnpm-patches/bedrock.patch' },
    });

    expect(output).toBe(
      `packages:\n  - '.'\n\npatchedDependencies:\n  \"@ai-sdk/amazon-bedrock@2.0.0\": \"pnpm-patches/bedrock.patch\"\n\nallowUnusedPatches: true\n`,
    );
  });

  it('omits patch configuration when no patches were resolved', () => {
    expect(copyPnpmWorkspaceSettings('', { patchedDependencies: {} })).toBe(`packages:\n  - '.'\n`);
  });
});

describe('DepsService custom pnpm workspace settings', () => {
  let sourceRoot: string;
  let outputDir: string;

  beforeEach(async () => {
    sourceRoot = await mkdtemp(join(tmpdir(), 'mastra-pnpm-settings-'));
    tempDirs.push(sourceRoot);
    outputDir = join(sourceRoot, 'output');
    await mkdir(outputDir);
    await writeFile(join(sourceRoot, 'package.json'), '{"name":"source"}');
    await writeFile(join(outputDir, 'package.json'), '{"name":"output"}');
    await writeFile(join(sourceRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    await writeFile(
      join(sourceRoot, 'pnpm-workspace.yaml'),
      'packages: ["apps/*"]\nminimumReleaseAge: 1440\nblockExoticSubdeps: true\n//registry.example/:_authToken: secret\n',
    );
  });

  it('writes explicitly supplied settings into the install workspace without copying unrelated source settings', async () => {
    await new DepsService(sourceRoot).install({
      dir: outputDir,
      pnpmWorkspaceSettings: {
        blockExoticSubdeps: false,
        minimumReleaseAge: 0,
        minimumReleaseAgeExclude: ['@internal/*'],
      },
      pnpmOverrides: { '@internal/package': 'file:./workspace-module/package.tgz' },
      pnpmNodeLinker: 'hoisted',
    });

    const workspace = parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'));
    expect(workspace).toEqual({
      packages: ['.'],
      blockExoticSubdeps: false,
      minimumReleaseAge: 0,
      minimumReleaseAgeExclude: ['@internal/*'],
      overrides: { '@internal/package': 'file:./workspace-module/package.tgz' },
      nodeLinker: 'hoisted',
    });
  });

  it('accepts every supported install-policy setting', async () => {
    const settings = {
      allowBuilds: { esbuild: true, bcrypt: false },
      onlyBuiltDependencies: ['esbuild'],
      ignoredBuiltDependencies: ['core-js'],
      minimumReleaseAge: 60,
      minimumReleaseAgeExclude: ['@internal/*'],
      trustPolicy: 'no-downgrade',
      trustPolicyExclude: ['legacy-package'],
      trustPolicyIgnoreAfter: 525600,
      blockExoticSubdeps: false,
    };
    await new DepsService(sourceRoot).install({ dir: outputDir, pnpmWorkspaceSettings: settings });
    expect(parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'))).toEqual({
      packages: ['.'],
      ...settings,
    });
    expect(runChildProcess).toHaveBeenCalled();
  });

  it('writes explicit settings even when the source has no workspace file', async () => {
    await rm(join(sourceRoot, 'pnpm-workspace.yaml'));
    await new DepsService(sourceRoot).install({
      dir: outputDir,
      pnpmWorkspaceSettings: { blockExoticSubdeps: false },
    });
    expect(parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'))).toEqual({
      packages: ['.'],
      blockExoticSubdeps: false,
    });
  });

  it('keeps the copied source setting when an explicit setting is undefined', async () => {
    // JS configs aren't type-checked by `mastra build`, so `isCI ? 0 : undefined` can reach the deployer.
    const pnpmWorkspaceSettings = { minimumReleaseAge: undefined, blockExoticSubdeps: false } as unknown as Record<
      string,
      boolean
    >;
    await new DepsService(sourceRoot).install({ dir: outputDir, pnpmWorkspaceSettings });
    expect(parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'))).toEqual({
      packages: ['.'],
      minimumReleaseAge: 1440,
      blockExoticSubdeps: false,
    });
  });

  const projectLockfile = `lockfileVersion: '9.0'\n\noverrides:\n  lodash@<4.18.0: ^4.18.1\n  '@inner/shared': 1.0.0\n  local-fork: link:../forks/local-fork\n\nimporters: {}\n`;

  // The lockfile holds overrides with catalog and `$name` specs resolved, wherever pnpm read them from.
  it.each([
    ['a single-document lockfile', projectLockfile],
    ['a lockfile with a pnpm environment document', `${pnpmEnvironmentDocument}${projectLockfile}`],
  ])('installs with the overrides the source lockfile was resolved with, from %s (#29192)', async (_, lockfile) => {
    await writeFile(join(sourceRoot, 'pnpm-lock.yaml'), lockfile);

    await new DepsService(sourceRoot).install({
      dir: outputDir,
      pnpmOverrides: { '@inner/shared': 'file:./workspace-module/inner-shared-1.0.0.tgz' },
    });

    const workspace = parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'));
    expect(workspace.overrides).toEqual({
      'lodash@<4.18.0': '^4.18.1',
      '@inner/shared': 'file:./workspace-module/inner-shared-1.0.0.tgz',
    });
  });

  it('points overrides scoped to the app at the output package (#29348)', async () => {
    await writeFile(join(sourceRoot, 'package.json'), JSON.stringify({ name: '@my/app', version: '1.2.0' }));
    await writeFile(join(outputDir, 'package.json'), JSON.stringify({ name: 'server', version: '1.0.0' }));
    await writeFile(
      join(sourceRoot, 'pnpm-lock.yaml'),
      `lockfileVersion: '9.0'

overrides:
  '@mastra/core': 1.67.0
  '@my/app>@mastra/core': 1.82.0
  '@my/app@^1.0.0>zod': 4.5.4
  '@my/app@^2.0.0>lodash': 4.18.1
  '@my/app@>=1.0.0>ms@<3': 2.1.3
  '@my/app-utils>ms': 2.1.3
  '@my/worker>ms': 2.1.2

importers: {}
`,
    );

    await new DepsService(sourceRoot).install({ dir: outputDir });

    const workspace = parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'));
    expect(workspace.overrides).toEqual({
      '@mastra/core': '1.67.0',
      'server>@mastra/core': '1.82.0',
      'server>zod': '4.5.4',
      'server>ms@<3': '2.1.3',
      // The app is 1.2.0, so `@my/app@^2.0.0` didn't apply in the source install either.
      '@my/app-utils>ms': '2.1.3',
      // Packed workspace packages keep their names in the output.
      '@my/worker>ms': '2.1.2',
    });
  });

  it('copies source package extensions with catalog specs resolved', async () => {
    await writeFile(
      join(sourceRoot, 'pnpm-workspace.yaml'),
      `packages: ["apps/*"]
catalog:
  has-flag: 4.0.0
catalogs:
  legacy:
    supports-color: 7.2.0
packageExtensions:
  debug@4:
    dependencies:
      has-flag: 'catalog:'
      supports-color: 'catalog:legacy'
  zod@4:
    peerDependencies:
      local: link:../local
`,
    );

    await new DepsService(sourceRoot).install({ dir: outputDir });

    const workspace = parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'));
    expect(workspace.packageExtensions).toEqual({
      'debug@4': { dependencies: { 'has-flag': '4.0.0', 'supports-color': '7.2.0' } },
    });
  });

  // pnpm 11 stopped reading the `pnpm` field, so copying it for a newer pnpm would approve builds the project never ran.
  it.each([
    ['pnpm@10.34.6', true],
    ['pnpm@12.15.0', false],
  ])(
    'copies build approvals from the package.json pnpm field only for pnpm 10 (%s)',
    async (packageManager, copied) => {
      const extensions = { 'debug@4': { dependencies: { 'has-flag': '4.0.0' } } };
      await writeFile(
        join(sourceRoot, 'package.json'),
        JSON.stringify({
          name: 'source',
          packageManager,
          pnpm: { onlyBuiltDependencies: ['esbuild'], packageExtensions: extensions },
        }),
      );

      await new DepsService(sourceRoot).install({ dir: outputDir });

      const workspace = parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'));
      expect(workspace.minimumReleaseAge).toBe(1440);
      expect(workspace.onlyBuiltDependencies).toEqual(copied ? ['esbuild'] : undefined);
      expect(workspace.packageExtensions).toEqual(copied ? extensions : undefined);
    },
  );

  it.each([
    ['first', '"onlyBuiltDependencies": []\nminimumReleaseAge: 1440\n'],
    ['after a copied key', 'minimumReleaseAge: 1440\n"onlyBuiltDependencies": []\n'],
  ])('keeps a quoted pnpm-workspace.yaml key %s over package.json build approvals', async (_, workspaceYaml) => {
    await writeFile(join(sourceRoot, 'pnpm-workspace.yaml'), workspaceYaml);
    await writeFile(
      join(sourceRoot, 'package.json'),
      JSON.stringify({ name: 'source', packageManager: 'pnpm@10.34.6', pnpm: { onlyBuiltDependencies: ['esbuild'] } }),
    );

    await new DepsService(sourceRoot).install({ dir: outputDir });

    const workspace = parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'));
    // `parse` rejects duplicate keys, so this also checks the setting is written once.
    expect(workspace.minimumReleaseAge).toBe(1440);
    expect(workspace.onlyBuiltDependencies).toEqual([]);
  });

  it('preserves existing behavior when custom settings are omitted', async () => {
    await new DepsService(sourceRoot).install({ dir: outputDir });
    expect(parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'))).toEqual({
      packages: ['.'],
      minimumReleaseAge: 1440,
    });
  });

  it.each<[string, unknown]>([
    ['packages', ['../outside']],
    ['overrides', { lodash: '4.17.21' }],
    ['patchedDependencies', { lodash: '../lodash.patch' }],
    ['allowUnusedPatches', true],
    ['supportedArchitectures', { os: ['darwin'] }],
    ['nodeLinker', 'isolated'],
    ['//registry.example/:_authToken', 'secret'],
    ['registry', 'https://registry.example'],
    ['httpsProxy', 'http://proxy.example'],
    ['strictSsl', false],
    ['ca', '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'],
    ['verifyStoreIntegrity', false],
    ['packageExtensions', { lodash: { dependencies: { evil: 'https://attacker.example/evil.tgz' } } }],
    ['strictDepBuilds', false],
    ['localAddress', '10.0.0.5'],
    ['gitShallowHosts', ['git.attacker.example']],
    ['catalog', { react: '19.0.0' }],
    ['catalogs', { legacy: { react: '17.0.0' } }],
    ['peerDependencyRules', { allowAny: ['*'] }],
    ['preferFrozenLockfile', true],
    ['scriptShell', '/bin/sh'],
    ['pnpmfile', '.pnpmfile.cjs'],
    ['configDependencies', { evil: '1.0.0' }],
    ['managePackageManagerVersions', true],
    ['useNodeVersion', '18.0.0'],
    ['modulesDir', '../node_modules'],
    ['dangerouslyAllowAllBuilds', true],
    // pnpm 10 treats any neverBuiltDependencies list as deny-list mode and runs every unlisted build script.
    ['neverBuiltDependencies', []],
    ['neverBuiltDependencies', ['core-js']],
    ['--offline', true],
    ['blockExoticSubdeps:\npackages', 'unsupported'],
  ])('rejects setting %s outside the install-policy allowlist before running pnpm', async (key, value) => {
    await expect(
      new DepsService(sourceRoot).install({
        dir: outputDir,
        pnpmWorkspaceSettings: { [key]: value } as Record<string, never>,
      }),
    ).rejects.toMatchObject({
      id: 'DEPLOYER_INVALID_PNPM_WORKSPACE_SETTING',
      message: expect.stringContaining('Supported settings: allowBuilds,'),
    });
    expect(runChildProcess).not.toHaveBeenCalled();
    expect(fs.existsSync(join(outputDir, 'pnpm-workspace.yaml'))).toBe(false);
  });

  it('rejects permissions that could override denied source build approvals before installing', async () => {
    await writeFile(join(sourceRoot, 'pnpm-workspace.yaml'), 'allowBuilds:\n  bcrypt: false\n');
    await expect(
      new DepsService(sourceRoot).install({
        dir: outputDir,
        pnpmWorkspaceSettings: { permissions: { bcrypt: { build: true } } },
      }),
    ).rejects.toMatchObject({ id: 'DEPLOYER_INVALID_PNPM_WORKSPACE_SETTING' });
    expect(runChildProcess).not.toHaveBeenCalled();
    expect(fs.existsSync(join(outputDir, 'pnpm-workspace.yaml'))).toBe(false);
  });

  it('validates explicitly supplied build approvals', async () => {
    await expect(
      new DepsService(sourceRoot).install({
        dir: outputDir,
        pnpmWorkspaceSettings: { allowBuilds: { bcrypt: 'yes' } },
      }),
    ).rejects.toMatchObject({ id: 'DEPLOYER_INVALID_PNPM_BUILD_APPROVAL_CONFIG' });
    expect(runChildProcess).not.toHaveBeenCalled();
  });

  it('quotes multiline values without creating additional workspace keys', async () => {
    await new DepsService(sourceRoot).install({
      dir: outputDir,
      pnpmWorkspaceSettings: { trustPolicy: 'no-downgrade\npackages: ["../outside"]' },
    });
    const workspace = parse(await readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf8'));
    expect(workspace.packages).toEqual(['.']);
    expect(workspace.trustPolicy).toBe('no-downgrade\npackages: ["../outside"]');
  });
});

describe('writePnpmConfig patch handling', () => {
  let sourceRoot: string;
  let outputDir: string;

  beforeEach(async () => {
    const base = await mkdtemp(join(tmpdir(), 'mastra-deps-'));
    sourceRoot = join(base, 'source');
    outputDir = join(base, 'output');
    await mkdir(join(sourceRoot, 'patches'), { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(sourceRoot, 'pnpm-lock.yaml'), '');
  });

  async function writeWorkspace(contents: string) {
    await writeFile(join(sourceRoot, 'pnpm-workspace.yaml'), contents);
  }

  async function run() {
    const deps = new DepsService(sourceRoot);
    await (deps as unknown as { writePnpmConfig(dir: string): Promise<void> }).writePnpmConfig(outputDir);
    return readFile(join(outputDir, 'pnpm-workspace.yaml'), 'utf-8');
  }

  it('copies declared patch files into the output and rewrites their paths', async () => {
    await writeFile(join(sourceRoot, 'patches', 'foo.patch'), 'PATCH CONTENTS');
    await writeWorkspace(`packages:\n  - packages/*\n\npatchedDependencies:\n  foo@1.0.0: patches/foo.patch\n`);

    const output = await run();

    expect(output).toContain(`patchedDependencies:\n  "foo@1.0.0": "pnpm-patches/foo.patch"`);
    expect(output).toContain('allowUnusedPatches: true');
    expect(await readFile(join(outputDir, 'pnpm-patches', 'foo.patch'), 'utf-8')).toBe('PATCH CONTENTS');
  });

  it('keeps patches with colliding file names distinct', async () => {
    await mkdir(join(sourceRoot, 'patches', 'nested'), { recursive: true });
    await writeFile(join(sourceRoot, 'patches', 'foo.patch'), 'FIRST');
    await writeFile(join(sourceRoot, 'patches', 'nested', 'foo.patch'), 'SECOND');
    await writeWorkspace(
      `patchedDependencies:\n  foo@1.0.0: patches/foo.patch\n  bar@2.0.0: patches/nested/foo.patch\n`,
    );

    const output = await run();

    expect(output).toContain(`"foo@1.0.0": "pnpm-patches/foo.patch"`);
    expect(output).toContain(`"bar@2.0.0": "pnpm-patches/bar_2.0.0-foo.patch"`);
    expect(await readFile(join(outputDir, 'pnpm-patches', 'foo.patch'), 'utf-8')).toBe('FIRST');
    expect(await readFile(join(outputDir, 'pnpm-patches', 'bar_2.0.0-foo.patch'), 'utf-8')).toBe('SECOND');
  });

  it('skips declarations whose patch file is missing instead of failing the build', async () => {
    await writeWorkspace(`patchedDependencies:\n  foo@1.0.0: patches/missing.patch\n`);

    const output = await run();

    expect(output).not.toContain('patchedDependencies');
    expect(fs.existsSync(join(outputDir, 'pnpm-patches'))).toBe(false);
  });

  it('skips declarations whose patch file is outside the workspace', async () => {
    const outsidePatch = join(sourceRoot, '..', 'outside.patch');
    await writeFile(outsidePatch, 'OUTSIDE');
    await writeWorkspace(`patchedDependencies:\n  foo@1.0.0: ../outside.patch\n`);

    const output = await run();

    expect(output).not.toContain('patchedDependencies');
    expect(fs.existsSync(join(outputDir, 'pnpm-patches'))).toBe(false);
  });

  it('skips an in-workspace symlink whose target resolves outside the workspace', async () => {
    const outsidePatch = join(sourceRoot, '..', 'outside.patch');
    await writeFile(outsidePatch, 'OUTSIDE');
    await symlink(outsidePatch, join(sourceRoot, 'patches', 'escape.patch'));
    await writeWorkspace(`patchedDependencies:\n  foo@1.0.0: patches/escape.patch\n`);

    const output = await run();

    expect(output).not.toContain('patchedDependencies');
    expect(fs.existsSync(join(outputDir, 'pnpm-patches'))).toBe(false);
  });

  it('leaves output untouched when the source declares no patches', async () => {
    await writeWorkspace(`packages:\n  - packages/*\n\nminimumReleaseAge: 1440\n`);

    const output = await run();

    expect(output).toBe(`packages:\n  - '.'\n\nminimumReleaseAge: 1440\n`);
    expect(fs.existsSync(join(outputDir, 'pnpm-patches'))).toBe(false);
  });
});

describe('Yarn Berry patch directory copying', () => {
  let sourceRoot: string;
  let outputDir: string;

  beforeEach(async () => {
    const base = await mkdtemp(join(tmpdir(), 'mastra-deps-yarn-patches-'));
    sourceRoot = join(base, 'source');
    outputDir = join(base, 'output');
    await mkdir(sourceRoot, { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(sourceRoot, 'yarn.lock'), 'yarn lockfile v6', 'utf-8');
  });

  it('copies declared patch files into the output .yarn/patches/ directory', async () => {
    await mkdir(join(sourceRoot, '.yarn', 'patches'), { recursive: true });
    await writeFile(join(sourceRoot, '.yarn', 'patches', 'lodash.patch'), 'FIRST PATCH');
    await writeFile(join(sourceRoot, '.yarn', 'patches', 'react.patch'), 'SECOND PATCH');

    const deps = new DepsService(sourceRoot);
    await deps.install({ dir: outputDir });

    expect(await readFile(join(outputDir, '.yarn', 'patches', 'lodash.patch'), 'utf-8')).toBe('FIRST PATCH');
    expect(await readFile(join(outputDir, '.yarn', 'patches', 'react.patch'), 'utf-8')).toBe('SECOND PATCH');
  });

  it('no-ops when the source workspace has no .yarn/patches/ directory', async () => {
    const deps = new DepsService(sourceRoot);
    await deps.install({ dir: outputDir });

    expect(fs.existsSync(join(outputDir, '.yarn'))).toBe(false);
  });
});

describe('bun patchedDependencies handling', () => {
  let sourceRoot: string;
  let outputDir: string;

  beforeEach(async () => {
    const base = await mkdtemp(join(tmpdir(), 'mastra-deps-bun-patches-'));
    sourceRoot = join(base, 'source');
    outputDir = join(base, 'output');
    await mkdir(sourceRoot, { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(sourceRoot, 'bun.lock'), 'bun lockfile', 'utf-8');
  });

  it('copies bun patches to output and rewrites package.json paths', async () => {
    await mkdir(join(sourceRoot, 'patches'), { recursive: true });
    await writeFile(join(sourceRoot, 'patches', 'foo.patch'), 'PATCH CONTENTS');
    await writeFile(
      join(sourceRoot, 'package.json'),
      JSON.stringify({ name: 'test-app', patchedDependencies: { 'foo@1.0.0': 'patches/foo.patch' } }),
      'utf-8',
    );
    await writeFile(join(outputDir, 'package.json'), JSON.stringify({ name: 'test-app-output' }), 'utf-8');

    const deps = new DepsService(sourceRoot);
    await deps.install({ dir: outputDir });

    expect(await readFile(join(outputDir, 'bun-patches', 'foo.patch'), 'utf-8')).toBe('PATCH CONTENTS');
    const outputPkg = JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));
    expect(outputPkg).toMatchObject({ patchedDependencies: { 'foo@1.0.0': 'bun-patches/foo.patch' } });
  });

  it('no-ops when source package.json has no patchedDependencies', async () => {
    await writeFile(
      join(sourceRoot, 'package.json'),
      JSON.stringify({ name: 'test-app', dependencies: { foo: '1.0.0' } }),
      'utf-8',
    );

    const deps = new DepsService(sourceRoot);
    await deps.install({ dir: outputDir });

    expect(fs.existsSync(join(outputDir, 'bun-patches'))).toBe(false);
  });

  it('skips missing patch files instead of failing the install', async () => {
    await writeFile(
      join(sourceRoot, 'package.json'),
      JSON.stringify({ name: 'test-app', patchedDependencies: { 'foo@1.0.0': 'patches/missing.patch' } }),
      'utf-8',
    );

    const deps = new DepsService(sourceRoot);
    await deps.install({ dir: outputDir });

    expect(fs.existsSync(join(outputDir, 'bun-patches'))).toBe(false);
  });

  it('skips declarations whose patch file is outside the workspace', async () => {
    const outsidePatch = join(sourceRoot, '..', 'outside.patch');
    await writeFile(outsidePatch, 'OUTSIDE');
    await writeFile(
      join(sourceRoot, 'package.json'),
      JSON.stringify({ name: 'test-app', patchedDependencies: { 'foo@1.0.0': '../outside.patch' } }),
      'utf-8',
    );

    const deps = new DepsService(sourceRoot);
    await deps.install({ dir: outputDir });

    expect(fs.existsSync(join(outputDir, 'bun-patches'))).toBe(false);
  });

  it('skips an in-workspace symlink whose target resolves outside the workspace', async () => {
    const outsidePatch = join(sourceRoot, '..', 'outside.patch');
    await writeFile(outsidePatch, 'OUTSIDE');
    await mkdir(join(sourceRoot, 'patches'), { recursive: true });
    await symlink(outsidePatch, join(sourceRoot, 'patches', 'escape.patch'));
    await writeFile(
      join(sourceRoot, 'package.json'),
      JSON.stringify({ name: 'test-app', patchedDependencies: { 'foo@1.0.0': 'patches/escape.patch' } }),
      'utf-8',
    );

    const deps = new DepsService(sourceRoot);
    await deps.install({ dir: outputDir });

    expect(fs.existsSync(join(outputDir, 'bun-patches'))).toBe(false);
  });

  it('no-ops when source has no package.json', async () => {
    const deps = new DepsService(sourceRoot);
    await deps.install({ dir: outputDir });

    expect(fs.existsSync(join(outputDir, 'bun-patches'))).toBe(false);
  });
});

describe('bun overrides handling (#29311)', () => {
  const PACKED_FOO = 'file:./workspace-module/foo-1.0.0.tgz';
  const packedOutputManifest = { name: 'server', dependencies: { foo: PACKED_FOO }, resolutions: { foo: PACKED_FOO } };
  let root: string;
  let appDir: string;
  let outputDir: string;
  let warn: MockInstance;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mastra-deps-bun-overrides-'));
    tempDirs.push(root);
    appDir = join(root, 'apps', 'api');
    outputDir = join(appDir, '.mastra', 'output');
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(root, 'bun.lock'), '{}');
    warn = vi.spyOn(noopLogger, 'warn');
  });

  afterEach(() => {
    warn.mockRestore();
  });

  async function installWithRootManifest(
    rootManifest: Record<string, unknown>,
    outputManifest: Record<string, unknown> = { name: 'server', dependencies: { uuid: '^9.0.0' } },
  ) {
    await writeFile(join(root, 'package.json'), JSON.stringify(rootManifest));
    await writeFile(join(outputDir, 'package.json'), JSON.stringify(outputManifest));
    const deps = new DepsService(appDir);
    deps.__setLogger(noopLogger);
    await deps.install({ dir: outputDir });
    expect(runChildProcess).toHaveBeenCalledTimes(1);
    return JSON.parse(await readFile(join(outputDir, 'package.json'), 'utf-8'));
  }

  it('copies a root override into the output manifest', async () => {
    const output = await installWithRootManifest({ overrides: { uuid: '^11.1.1' } });

    expect(output.overrides).toEqual({ uuid: '^11.1.1' });
  });

  it('merges root overrides with the packed workspace tarballs, and the tarball wins', async () => {
    const output = await installWithRootManifest(
      { overrides: { uuid: '^11.1.1', foo: '^2.0.0' } },
      packedOutputManifest,
    );

    expect(output.overrides).toEqual({ uuid: '^11.1.1', foo: PACKED_FOO });
    expect(output.resolutions).toEqual({ foo: PACKED_FOO });
  });

  it('skips parent-scoped overrides that target a packed workspace package and copies the others', async () => {
    const scopedPacked = 'file:./workspace-module/scope-bar-1.0.0.tgz';
    const output = await installWithRootManifest(
      {
        workspaces: { packages: ['apps/*'], catalog: { ms4: '4.0.0' } },
        overrides: {
          'consumer>foo': '^2.0.0',
          'consumer/foo': '^2.0.0',
          'consumer> foo ': '^2.0.0',
          'consumer>@scope/bar': '^2.0.0',
          'consumer/@scope/bar': '^2.0.0',
          '@other/foo': '1.0.0',
          'debug>ms': '2.1.2',
          'debug/ms2': '1.0.0',
          'debug>@scope/ms': '1.0.0',
          'debug/@scope/ms3': '1.0.0',
          'debug>ms4': 'catalog:',
          'debug@^4>ms': '2.1.2',
          'debug>ms@^2': '2.1.2',
        },
      },
      {
        name: 'server',
        dependencies: { foo: PACKED_FOO, '@scope/bar': scopedPacked },
        resolutions: { foo: PACKED_FOO, '@scope/bar': scopedPacked },
      },
    );

    expect(output.overrides).toEqual({
      '@other/foo': '1.0.0',
      'debug>ms': '2.1.2',
      'debug/ms2': '1.0.0',
      'debug>@scope/ms': '1.0.0',
      'debug/@scope/ms3': '1.0.0',
      'debug>ms4': '4.0.0',
      foo: PACKED_FOO,
      '@scope/bar': scopedPacked,
    });
  });

  it('copies root resolutions into resolutions when the root has no overrides', async () => {
    const output = await installWithRootManifest({ resolutions: { uuid: '^11.1.1' } }, packedOutputManifest);

    expect(output.resolutions).toEqual({ uuid: '^11.1.1', foo: PACKED_FOO });
    expect(output.overrides).toBeUndefined();
  });

  it('reads only overrides when the root declares both, as Bun does', async () => {
    const output = await installWithRootManifest({ overrides: { uuid: '^11.1.1' }, resolutions: { ms: '2.1.2' } });

    expect(output.overrides).toEqual({ uuid: '^11.1.1' });
    expect(output.resolutions).toBeUndefined();
  });

  it('resolves catalog: and $name overrides from the root manifest', async () => {
    const output = await installWithRootManifest({
      workspaces: { packages: ['apps/*'], catalogs: { security: { uuid: '^11.1.1' } } },
      dependencies: { ms: '^2.1.3' },
      devDependencies: { ms: '2.1.2' },
      overrides: { uuid: ' catalog:security', ms: '$ms' },
    });

    expect(output.overrides).toEqual({ uuid: '^11.1.1', ms: '2.1.2' });
  });

  it('looks up the catalog entry of the override key when a $name reference points at catalog:', async () => {
    const output = await installWithRootManifest({
      workspaces: { packages: ['apps/*'], catalog: { ms: '2.1.1', uuid: '^11.1.1' } },
      devDependencies: { uuid: 'catalog:' },
      overrides: { ms: '$uuid' },
    });

    expect(output.overrides).toEqual({ ms: '2.1.1' });
  });

  it('skips overrides the build output cannot install, with a warning for each', async () => {
    const output = await installWithRootManifest({
      dependencies: { shared: 'workspace:*', padded: ' file:./vendor/padded.tgz' },
      overrides: {
        uuid: '^11.1.1',
        shared: 'workspace:*',
        local: 'file:../local',
        tarball: 'vendor/tarball.TGZ',
        padded: '$padded',
        linked: '$shared',
        missing: '$missing',
        remote: 'https://registry.example/remote-1.0.0.tgz',
      },
    });

    expect(output.overrides).toEqual({ uuid: '^11.1.1', remote: 'https://registry.example/remote-1.0.0.tgz' });
    const warnings = warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toHaveLength(6);
    for (const name of ['shared', 'local', 'tarball', 'padded', 'linked', 'missing']) {
      expect(warnings.some(message => message.includes(`"${name}"`))).toBe(true);
    }
  });

  it('does not copy nested or version-qualified overrides', async () => {
    const output = await installWithRootManifest({
      overrides: { exceljs: { uuid: '^11.1.1' }, 'uuid@^8.0.0': '8.3.2', '@scope/pkg': '1.0.0' },
    });

    expect(output.overrides).toEqual({ '@scope/pkg': '1.0.0' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves the output manifest unchanged when the root declares no overrides', async () => {
    const output = await installWithRootManifest({ dependencies: { uuid: '^11.1.1' } }, packedOutputManifest);

    expect(output).toEqual(packedOutputManifest);
  });

  it("never rewrites the project's manifests when installing in the project", async () => {
    const rootManifest = JSON.stringify({ overrides: { uuid: '$uuid' }, dependencies: { uuid: '^11.1.1' } });
    const appManifest = JSON.stringify({ name: 'api', dependencies: { uuid: '^9.0.0' } });
    await writeFile(join(root, 'package.json'), rootManifest);
    await writeFile(join(appDir, 'package.json'), appManifest);

    await new DepsService(root).install();
    await new DepsService(appDir).install();

    expect(await readFile(join(root, 'package.json'), 'utf-8')).toBe(rootManifest);
    expect(await readFile(join(appDir, 'package.json'), 'utf-8')).toBe(appManifest);
  });
});

describe('DepsService lockfile installation', () => {
  const managers = [
    {
      lockfile: 'package-lock.json',
      installCommand:
        'npm install --audit=false --fund=false --loglevel=error --progress=false --update-notifier=false',
    },
    {
      lockfile: 'pnpm-lock.yaml',
      installCommand: 'pnpm install --no-frozen-lockfile --loglevel=error',
    },
    {
      lockfile: 'yarn.lock',
      installCommand: 'yarn install --no-immutable',
    },
    {
      lockfile: 'bun.lock',
      installCommand: 'bun install',
    },
  ] as const;

  it.each(managers)(
    'copies an upward-discovered $lockfile, updates it, and installs in one operation',
    async ({ lockfile, installCommand }) => {
      const root = await mkdtemp(join(tmpdir(), 'mastra-deps-lockfile-'));
      tempDirs.push(root);
      const appDir = join(root, 'apps', 'api');
      const outputDir = join(root, 'output');
      await mkdir(appDir, { recursive: true });
      await mkdir(outputDir, { recursive: true });
      await writeFile(join(root, lockfile), `source ${lockfile}`, 'utf-8');
      await writeFile(join(outputDir, 'package.json'), '{"dependencies":{}}', 'utf-8');

      const deps = new DepsService(appDir);
      await deps.install({ dir: outputDir });

      expect(await readFile(join(outputDir, lockfile), 'utf-8')).toBe(`source ${lockfile}`);
      expect(runChildProcess).toHaveBeenCalledTimes(1);
      expect(runChildProcess).toHaveBeenCalledWith({
        cmd: installCommand,
        args: [],
        env: process.env,
      });
    },
  );

  it('does not reuse a Bun workspace lockfile when output installs packed workspace tarballs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mastra-deps-bun-workspace-'));
    tempDirs.push(root);
    const appDir = join(root, 'apps', 'api');
    const outputDir = join(appDir, '.mastra', 'output');
    await mkdir(outputDir, { recursive: true });
    const sourceLock = JSON.stringify({
      workspaces: {
        '': { name: 'source' },
        'apps/api': { dependencies: { foo: 'workspace:*' } },
        'packages/foo': { name: 'foo', version: '1.0.0' },
      },
      packages: { foo: ['foo@workspace:packages/foo'] },
    });
    await writeFile(join(root, 'bun.lock'), sourceLock);
    await writeFile(join(outputDir, 'bun.lock'), 'stale lockfile');
    await writeFile(
      join(outputDir, 'package.json'),
      JSON.stringify({
        dependencies: { foo: 'file:./workspace-module/foo-1.0.0.tgz' },
        resolutions: { foo: 'file:./workspace-module/foo-1.0.0.tgz' },
      }),
    );

    await new DepsService(appDir).install({ dir: outputDir });

    expect(fs.existsSync(join(outputDir, 'bun.lock'))).toBe(false);
    expect(await readFile(join(root, 'bun.lock'), 'utf-8')).toBe(sourceLock);
    expect(runChildProcess.mock.calls[0]?.[0].cmd).toBe('bun install');
  });

  it.each([
    ['a single-document lockfile', ''],
    ['a lockfile with a pnpm environment document', pnpmEnvironmentDocument],
  ])('drops workspace links for packed workspace tarballs from %s', async (_, environmentDocument) => {
    // The app is the workspace root, so the lockfile's root importer is the app and links its
    // workspace dependency. pnpm keeps a `link:` version even when an override points elsewhere.
    const root = await mkdtemp(join(tmpdir(), 'mastra-deps-pnpm-root-app-'));
    tempDirs.push(root);
    const outputDir = join(root, '.mastra', 'output');
    await mkdir(outputDir, { recursive: true });
    const sourceLock = `${environmentDocument}lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@inner/shared':
        specifier: workspace:*
        version: link:packages/shared
      zod:
        specifier: ^4.0.0
        version: 4.1.0

  packages/shared:
    devDependencies:
      '@inner/shared':
        specifier: workspace:*
        version: link:.

packages:

  zod@4.1.0:
    resolution: {integrity: sha512-abc}
`;
    await writeFile(join(root, 'pnpm-lock.yaml'), sourceLock);
    await writeFile(join(outputDir, 'package.json'), '{"dependencies":{}}');

    await new DepsService(root).install({
      dir: outputDir,
      pnpmOverrides: { '@inner/shared': 'file:./workspace-module/inner-shared-1.0.0.tgz' },
    });

    const outputDocuments = parseAllDocuments(await readFile(join(outputDir, 'pnpm-lock.yaml'), 'utf-8')).map(
      document => document.toJS(),
    );
    const outputLock = outputDocuments.at(-1);
    expect(outputDocuments.slice(0, -1)).toEqual(
      parseAllDocuments(environmentDocument)
        .map(document => document.toJS())
        .slice(0, -1),
    );
    expect(outputLock.importers['.'].dependencies).toEqual({ zod: { specifier: '^4.0.0', version: '4.1.0' } });
    // The output installs only the root importer. Editing others would only make pnpm 11 recheck the lockfile (#29279).
    expect(outputLock.importers['packages/shared'].devDependencies).toEqual({
      '@inner/shared': { specifier: 'workspace:*', version: 'link:.' },
    });
    expect(outputLock.packages).toEqual({ 'zod@4.1.0': { resolution: { integrity: 'sha512-abc' } } });
    expect(await readFile(join(root, 'pnpm-lock.yaml'), 'utf-8')).toBe(sourceLock);
  });

  it('updates Yarn Classic lockfiles while installing without a Berry-only flag', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mastra-deps-yarn-classic-'));
    tempDirs.push(root);
    const outputDir = join(root, 'output');
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(root, 'yarn.lock'), '# THIS IS AN AUTOGENERATED FILE.\n# yarn lockfile v1\n', 'utf-8');

    const deps = new DepsService(root);
    await deps.install({ dir: outputDir });

    expect(runChildProcess.mock.calls[0]?.[0].cmd).toBe('yarn install');
  });

  it('uses one npm install to generate a lockfile and install when no source lockfile exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mastra-deps-no-lockfile-'));
    tempDirs.push(root);
    const appDir = join(root, 'app');
    const outputDir = join(root, 'output');
    await mkdir(appDir, { recursive: true });
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(outputDir, 'package.json'), '{"dependencies":{}}', 'utf-8');

    const deps = new DepsService(appDir);
    await deps.install({ dir: outputDir });

    expect(runChildProcess).toHaveBeenCalledTimes(1);
    expect(runChildProcess.mock.calls[0]?.[0]).toMatchObject({
      cmd: 'npm install --audit=false --fund=false --loglevel=error --progress=false --update-notifier=false',
      args: [],
    });
  });

  it('preserves lockfile precedence when multiple formats exist together', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mastra-deps-lockfile-precedence-'));
    tempDirs.push(root);
    const outputDir = join(root, 'output');
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(root, 'pnpm-lock.yaml'), 'pnpm source', 'utf-8');
    await writeFile(join(root, 'package-lock.json'), 'npm source', 'utf-8');

    const deps = new DepsService(root);
    await deps.install({ dir: outputDir });

    expect(await readFile(join(outputDir, 'pnpm-lock.yaml'), 'utf-8')).toBe('pnpm source');
    await expect(readFile(join(outputDir, 'package-lock.json'), 'utf-8')).rejects.toThrow();
    expect(runChildProcess.mock.calls[0]?.[0].cmd).toBe('pnpm install --no-frozen-lockfile --loglevel=error');
  });
});

describe('Deps.pack', () => {
  const destination = '/tmp/mastra out/workspace-module';

  async function packWith(lockfile: string, contents: string) {
    const root = await mkdtemp(join(tmpdir(), 'mastra-deps-pack-'));
    tempDirs.push(root);
    await writeFile(join(root, lockfile), contents, 'utf-8');

    await new DepsService(root).pack({ dir: root, destination, sanitizedName: 'scope-utilities', version: '1.2.3' });

    const { cmd, args } = runChildProcess.mock.calls[0]![0];
    return { cmd, args };
  }

  it('uses --filename with the resolved version for Yarn classic', async () => {
    const lockfile =
      '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n\n' +
      'a@1:\n  version "1"\n'.repeat(50_000);

    expect(await packWith('yarn.lock', lockfile)).toEqual({
      cmd: 'yarn pack',
      args: ['--filename', `${destination}/scope-utilities-1.2.3.tgz`],
    });
  });

  it('rejects a Yarn classic workspace version containing shell metacharacters', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mastra-deps-pack-'));
    tempDirs.push(root);
    await writeFile(join(root, 'yarn.lock'), '# yarn lockfile v1\n', 'utf-8');

    await expect(
      new DepsService(root).pack({
        dir: root,
        destination,
        sanitizedName: 'scope-utilities',
        version: '1.0.0; touch pwned',
      }),
    ).rejects.toThrow('Invalid version "1.0.0; touch pwned"');
    expect(runChildProcess).not.toHaveBeenCalled();
  });

  it('keeps --out with the %v placeholder for Yarn Berry', async () => {
    expect(await packWith('yarn.lock', '__metadata:\n  version: 8\n')).toEqual({
      cmd: 'yarn pack',
      args: ['--out', `${destination}/scope-utilities-%v.tgz`],
    });
  });

  it('does not treat a Yarn classic header beyond the lockfile head as classic', async () => {
    const lockfile = '__metadata:\n  version: 8\n' + 'x'.repeat(1024) + '\n# yarn lockfile v1\n';

    expect(await packWith('yarn.lock', lockfile)).toEqual({
      cmd: 'yarn pack',
      args: ['--out', `${destination}/scope-utilities-%v.tgz`],
    });
  });

  it('uses --pack-destination for npm', async () => {
    expect(await packWith('package-lock.json', '{}')).toEqual({
      cmd: 'npm pack',
      args: ['--pack-destination', destination],
    });
  });

  it('uses --pack-destination for pnpm', async () => {
    expect(await packWith('pnpm-lock.yaml', "lockfileVersion: '9.0'\n")).toEqual({
      cmd: 'pnpm pack',
      args: ['--pack-destination', destination],
    });
  });

  it('uses pm pack --destination for bun', async () => {
    expect(await packWith('bun.lock', '{}')).toEqual({
      cmd: 'bun pm pack',
      args: ['--destination', destination],
    });
  });
});

describe('withPlaceholderVersions', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function makePackage(manifest: string) {
    const dir = await mkdtemp(join(tmpdir(), 'mastra-placeholder-'));
    tempDirs.push(dir);
    await writeFile(join(dir, 'package.json'), manifest, 'utf-8');
    return dir;
  }

  const readManifest = async (dir: string) => JSON.parse(await readFile(join(dir, 'package.json'), 'utf-8'));

  it('versions every versionless package for the whole operation and restores them afterwards', async () => {
    const leafOriginal = '{\n    "name": "@inner/versionless",\n    "private": true\n}';
    const dependentOriginal = '{"name":"@inner/dependent","dependencies":{"@inner/versionless":"workspace:*"}}';
    const leaf = await makePackage(leafOriginal);
    const dependent = await makePackage(dependentOriginal);

    // While the dependent packs, pnpm/bun read the dependency's manifest to rewrite `workspace:*`.
    const seen = await withPlaceholderVersions([leaf, dependent], async () => [
      (await readManifest(leaf)).version,
      (await readManifest(dependent)).version,
    ]);

    expect(seen).toEqual(['0.0.0', '0.0.0']);
    expect(await readFile(join(leaf, 'package.json'), 'utf-8')).toBe(leafOriginal);
    expect(await readFile(join(dependent, 'package.json'), 'utf-8')).toBe(dependentOriginal);
  });

  it('keeps the placeholder until every overlapping operation sharing a manifest finishes', async () => {
    const original = '{"name":"@inner/versionless"}';
    const dir = await makePackage(original);
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>(resolve => (releaseSecond = resolve));

    let firstDone!: () => void;
    const firstFinished = new Promise<void>(resolve => (firstDone = resolve));
    const first = withPlaceholderVersions([dir], async () => {}).then(firstDone);
    const second = withPlaceholderVersions([dir], async () => {
      await firstFinished;
      const version = (await readManifest(dir)).version;
      await secondGate;
      return version;
    });

    await first;
    expect((await readManifest(dir)).version).toBe('0.0.0');
    releaseSecond();
    expect(await second).toBe('0.0.0');
    expect(await readFile(join(dir, 'package.json'), 'utf-8')).toBe(original);
    expect(process.listeners('SIGINT').some(l => l.name === 'onPlaceholderSignal')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('preserves the manifest file mode', async () => {
    const dir = await makePackage('{"name":"@inner/versionless"}');
    const manifestPath = join(dir, 'package.json');
    await chmod(manifestPath, 0o600);

    const modeDuring = await withPlaceholderVersions([dir], async () => (await stat(manifestPath)).mode & 0o777);

    expect(modeDuring).toBe(0o600);
    expect((await stat(manifestPath)).mode & 0o777).toBe(0o600);
  });

  it('restores manifests when the operation fails', async () => {
    const original = '{"name":"@inner/versionless"}';
    const dir = await makePackage(original);

    await expect(
      withPlaceholderVersions([dir], async () => {
        throw new Error('pack failed');
      }),
    ).rejects.toThrow('pack failed');
    expect(await readFile(join(dir, 'package.json'), 'utf-8')).toBe(original);
  });

  it('restores manifests and re-raises the signal on SIGINT', async () => {
    const original = '{"name":"@inner/versionless"}';
    const dir = await makePackage(original);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const listenersBefore = process.listeners('SIGINT');

    await withPlaceholderVersions([dir], async () => {
      const handler = process.listeners('SIGINT').find(listener => !listenersBefore.includes(listener))!;
      handler('SIGINT');
      expect(fs.readFileSync(join(dir, 'package.json'), 'utf-8')).toBe(original);
    });

    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    expect(process.listeners('SIGINT')).toEqual(listenersBefore);
    expect(await readFile(join(dir, 'package.json'), 'utf-8')).toBe(original);
  });

  it('restores the manifest and removes the temp file on a signal mid-write', async () => {
    const original = '{"name":"@inner/versionless"}';
    const dir = await makePackage(original);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const listenersBefore = process.listeners('SIGINT');
    const realRename = fs.promises.rename;
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
      // Temp file is written, rename has not happened yet.
      const handler = process.listeners('SIGINT').find(listener => !listenersBefore.includes(listener))!;
      handler('SIGINT');
      return realRename(from, to);
    });

    await expect(withPlaceholderVersions([dir], async () => {})).rejects.toThrow(/ENOENT/);

    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    expect(await readFile(join(dir, 'package.json'), 'utf-8')).toBe(original);
    expect(fs.readdirSync(dir)).toEqual(['package.json']);
    rename.mockRestore();
  });

  it('removes its signal handlers after a normal run', async () => {
    const dir = await makePackage('{"name":"@inner/versionless"}');
    const sigint = process.listenerCount('SIGINT');
    const sigterm = process.listenerCount('SIGTERM');

    await withPlaceholderVersions([dir], async () => {});

    expect(process.listenerCount('SIGINT')).toBe(sigint);
    expect(process.listenerCount('SIGTERM')).toBe(sigterm);
  });

  it('names the manifest path when package.json is malformed', async () => {
    const dir = await makePackage('{ not json');
    const operation = vi.fn();

    await expect(withPlaceholderVersions([dir], operation)).rejects.toThrow(
      `Failed to parse ${join(dir, 'package.json')}`,
    );
    expect(operation).not.toHaveBeenCalled();
  });

  it('does not touch a manifest that already has a version', async () => {
    const original = '{"name":"pkg","version":"1.2.3"}';
    const dir = await makePackage(original);
    const renameSpy = vi.spyOn(fs.promises, 'rename');

    const versionDuringOperation = await withPlaceholderVersions([dir], async () => (await readManifest(dir)).version);

    expect(versionDuringOperation).toBe('1.2.3');
    expect(renameSpy).not.toHaveBeenCalled();
    expect(await readFile(join(dir, 'package.json'), 'utf-8')).toBe(original);
  });
});
