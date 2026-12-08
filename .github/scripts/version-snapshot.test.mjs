import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  pinManifestWorkspaceDeps,
  pinWorkspaceDependencies,
  versionPlaygroundPackages,
  writeForcedPackagesChangeset,
} from './version-snapshot.mjs';

const script = fileURLToPath(new URL('./version-snapshot.mjs', import.meta.url));

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'version-snapshot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('pinManifestWorkspaceDeps rewrites installed workspace deps and leaves uninstalled peers alone', () => {
  const workspacePackages = new Set(['@mastra/core', '@mastra/client-js', '@mastra/memory', 'mastra']);
  const manifest = {
    name: '@mastra/playground-ui',
    dependencies: {
      '@mastra/core': '^1.0.0',
      '@mastra/docusaurus-plugin-foo': '^1.0.0',
      mastra: 'workspace:^',
      react: '^19.0.0',
    },
    devDependencies: {
      '@mastra/memory': '^1.0.0',
    },
    peerDependencies: {
      // Installed in dependencies -> should be rewritten to workspace:*
      '@mastra/core': '^1.0.0',
      // Installed in devDependencies -> should be rewritten to workspace:*
      '@mastra/memory': 'workspace:^',
      // NOT installed anywhere -> must stay untouched so pnpm doesn't fail publish
      '@mastra/client-js': 'workspace:^',
    },
    optionalDependencies: {
      '@mastra/core': '^1.0.0',
    },
  };

  pinManifestWorkspaceDeps(manifest, workspacePackages);

  assert.equal(manifest.dependencies['@mastra/core'], 'workspace:*');
  assert.equal(manifest.dependencies['@mastra/docusaurus-plugin-foo'], '^1.0.0');
  assert.equal(manifest.dependencies.mastra, 'workspace:*');
  assert.equal(manifest.dependencies.react, '^19.0.0');
  assert.equal(manifest.devDependencies['@mastra/memory'], 'workspace:*');
  assert.equal(manifest.peerDependencies['@mastra/core'], 'workspace:*');
  assert.equal(manifest.peerDependencies['@mastra/memory'], 'workspace:*');
  assert.equal(manifest.peerDependencies['@mastra/client-js'], 'workspace:^');
  assert.equal(manifest.optionalDependencies['@mastra/core'], 'workspace:*');
});

test('pinWorkspaceDependencies updates only changed package.json files', t => {
  const cwd = makeTempDir(t);
  mkdirSync(path.join(cwd, 'packages/a'), { recursive: true });
  mkdirSync(path.join(cwd, 'packages/b'), { recursive: true });

  writeFileSync(
    path.join(cwd, 'packages/a/package.json'),
    JSON.stringify({ name: '@mastra/a', dependencies: { '@mastra/core': '^1.0.0' } }, null, 2) + '\n',
  );
  writeFileSync(
    path.join(cwd, 'packages/b/package.json'),
    JSON.stringify({ name: '@mastra/b', dependencies: { react: '^19.0.0' } }, null, 2) + '\n',
  );

  const changed = pinWorkspaceDependencies({
    cwd,
    workspacePackages: new Set(['@mastra/core', '@mastra/a', '@mastra/b']),
    files: ['packages/a/package.json', 'packages/b/package.json'],
  });

  assert.equal(changed, 1);
  const pkgA = JSON.parse(readFileSync(path.join(cwd, 'packages/a/package.json'), 'utf8'));
  assert.equal(pkgA.dependencies['@mastra/core'], 'workspace:*');
});

test('versionPlaygroundPackages stamps one shared snapshot version and pins intra-set deps', t => {
  const cwd = makeTempDir(t);
  const pkgDefs = [
    {
      dir: 'packages/core',
      manifest: { name: '@mastra/core', version: '1.0.0' },
    },
    {
      dir: 'packages/observability',
      manifest: {
        name: '@mastra/observability',
        version: '1.0.0',
        dependencies: { '@mastra/core': '^1.0.0', external: '^2.0.0' },
      },
    },
    {
      dir: 'packages/mcp-apps',
      manifest: {
        name: '@mastra/mcp-apps-components',
        version: '1.0.0',
        peerDependencies: { '@mastra/core': '^1.0.0' },
      },
    },
    {
      dir: 'packages/playground-ui',
      manifest: {
        name: '@mastra/playground-ui',
        version: '1.0.0',
        dependencies: {
          '@mastra/core': '^1.0.0',
          '@mastra/observability': '^1.0.0',
          '@mastra/mcp-apps-components': '^1.0.0',
        },
      },
    },
    {
      dir: 'packages/private-pkg',
      manifest: { name: '@internal/helper', version: '0.0.1', private: true },
    },
  ];

  const packages = pkgDefs.map(({ dir, manifest }) => {
    const abs = path.join(cwd, dir);
    mkdirSync(abs, { recursive: true });
    writeFileSync(path.join(abs, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    return { path: abs };
  });

  const fixedDate = new Date('2026-12-07T14:30:45.123Z');
  const result = versionPlaygroundPackages({ packages, tag: 'ui-fix', date: fixedDate });

  assert.equal(result.version, '0.0.0-ui-fix-20261207143045');
  assert.deepEqual(result.names, [
    '@mastra/core',
    '@mastra/mcp-apps-components',
    '@mastra/observability',
    '@mastra/playground-ui',
  ]);

  const obs = JSON.parse(readFileSync(path.join(cwd, 'packages/observability/package.json'), 'utf8'));
  assert.equal(obs.version, '0.0.0-ui-fix-20261207143045');
  assert.equal(obs.dependencies['@mastra/core'], 'workspace:*');
  assert.equal(obs.dependencies.external, '^2.0.0');

  const priv = JSON.parse(readFileSync(path.join(cwd, 'packages/private-pkg/package.json'), 'utf8'));
  assert.equal(priv.version, '0.0.1');
});

test('versionPlaygroundPackages fails if a required playground package is missing', t => {
  const cwd = makeTempDir(t);
  const abs = path.join(cwd, 'packages/core');
  mkdirSync(abs, { recursive: true });
  writeFileSync(path.join(abs, 'package.json'), JSON.stringify({ name: '@mastra/core', version: '1.0.0' }));

  assert.throws(
    () => versionPlaygroundPackages({ packages: [{ path: abs }], tag: 'ui-fix' }),
    /@mastra\/playground-ui is missing/,
  );
});

test('writeForcedPackagesChangeset writes a valid changeset markdown file', t => {
  const cwd = makeTempDir(t);
  mkdirSync(path.join(cwd, '.changeset'), { recursive: true });

  writeForcedPackagesChangeset({ cwd, packages: ['@mastra/core', 'mastra', 'create-mastra'] });

  const body = readFileSync(path.join(cwd, '.changeset/snapshot-forced-packages.md'), 'utf8');
  assert.match(body, /^---\n'@mastra\/core': patch\n'mastra': patch\n'create-mastra': patch\n---\n/);
});

test('CLI validates mode and tag before running', () => {
  assert.throws(
    () => execFileSync(process.execPath, [script, '--mode', 'bogus', '--tag', 'ok'], { stdio: 'pipe' }),
    err => /--mode must be "full" or "playground"/.test(err.stderr.toString()),
  );
  assert.throws(
    () => execFileSync(process.execPath, [script, '--mode', 'full', '--tag', 'v1'], { stdio: 'pipe' }),
    err => /Invalid snapshot tag "v1"/.test(err.stderr.toString()),
  );
});

test('CLI --mode playground versions only the playground subgraph in a real pnpm workspace', t => {
  const cwd = makeTempDir(t);
  writeFileSync(path.join(cwd, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'root', private: true }) + '\n');

  const pkgs = {
    core: { name: '@mastra/core', version: '1.0.0' },
    observability: {
      name: '@mastra/observability',
      version: '1.0.0',
      dependencies: { '@mastra/core': 'workspace:^' },
    },
    'mcp-apps': { name: '@mastra/mcp-apps-components', version: '1.0.0' },
    'playground-ui': {
      name: '@mastra/playground-ui',
      version: '1.0.0',
      dependencies: {
        '@mastra/core': 'workspace:^',
        '@mastra/observability': 'workspace:^',
        '@mastra/mcp-apps-components': 'workspace:^',
      },
    },
    unrelated: { name: '@mastra/unrelated', version: '1.0.0' },
  };

  for (const [dir, manifest] of Object.entries(pkgs)) {
    const abs = path.join(cwd, 'packages', dir);
    mkdirSync(abs, { recursive: true });
    writeFileSync(path.join(abs, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  }

  execFileSync(process.execPath, [script, '--mode', 'playground', '--tag', 'ui-check'], {
    cwd,
    stdio: 'pipe',
  });

  const ui = JSON.parse(readFileSync(path.join(cwd, 'packages/playground-ui/package.json'), 'utf8'));
  const core = JSON.parse(readFileSync(path.join(cwd, 'packages/core/package.json'), 'utf8'));
  const unrelated = JSON.parse(readFileSync(path.join(cwd, 'packages/unrelated/package.json'), 'utf8'));

  assert.match(ui.version, /^0\.0\.0-ui-check-\d{14}$/);
  assert.equal(core.version, ui.version);
  assert.equal(ui.dependencies['@mastra/core'], 'workspace:*');
  assert.equal(unrelated.version, '1.0.0');
});
