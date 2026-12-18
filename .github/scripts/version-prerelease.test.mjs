import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('.', import.meta.url));

function workspace(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'alpha-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, encoding: 'utf8' });
  const write = (file, data) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), typeof data === 'string' ? data : JSON.stringify(data));
  };
  const read = file => readFileSync(path.join(cwd, file), 'utf8');
  const manifest = name => JSON.parse(read(`packages/${name}/package.json`));
  const commit = () => {
    run('git', 'add', '.');
    run('git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture');
  };
  run('git', 'init', '-q', '-b', 'main');
  write('.gitignore', 'node_modules/\n');
  write('package.json', {
    name: 'fixture',
    private: true,
    scripts: { 'changeset-cli': `node "${fileURLToPath(import.meta.resolve('@changesets/cli/bin.js'))}"` },
  });
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  write('.changeset/config.json', {
    fixed: [['@mastra/core', '@mastra/server']],
    format: false,
    changelog: '@changesets/cli/changelog',
  });
  write('.changeset/pre.json', { mode: 'pre', tag: 'alpha' });
  for (const name of ['core', 'server', 'other', 'mcp-docs-server']) {
    write(`packages/${name}/package.json`, {
      name: `@mastra/${name}`,
      version: '1.0.0',
      dependencies: name === 'mcp-docs-server' ? { '@mastra/core': 'workspace:^' } : {},
    });
  }
  const change = name => write(`.changeset/${name}.md`, `---\n"@mastra/${name}": patch\n---\n\nChanged ${name}.\n`);
  return {
    run,
    read,
    manifest,
    commit,
    change,
    cwd,
    alpha: () => run('bash', path.join(scripts, 'version-prerelease.sh')),
  };
}

test('alpha versions docs once, archives changesets and preserves them for stable', t => {
  const { run, read, manifest, commit, change, cwd, alpha } = workspace(t);
  change('core');
  commit();
  alpha();
  for (const name of ['core', 'server', 'mcp-docs-server']) assert.equal(manifest(name).version, '1.0.1-alpha.0', name);
  assert.match(read('.changeset/pre/core.md'), /Changed core/);
  assert.ok(!existsSync(path.join(cwd, '.changeset/core.md')));
  commit();
  const checkArchive = () =>
    run(process.execPath, path.join(scripts, 'check-archived-changesets.mjs'), 'HEAD^', 'HEAD');
  checkArchive();
  alpha();
  assert.equal(run('git', 'status', '--porcelain'), '');
  change('other');
  commit();
  alpha();
  assert.equal(manifest('mcp-docs-server').version, '1.0.1-alpha.1');
  assert.match(read('packages/mcp-docs-server/CHANGELOG.md'), /## 1\.0\.1-alpha\.1/);
  commit();
  checkArchive();
  run('pnpm', 'changeset-cli', 'pre', 'exit');
  run('pnpm', 'changeset-cli', 'version');
  for (const name of ['core', 'other']) {
    assert.equal(manifest(name).version, '1.0.1');
    assert.ok(read(`packages/${name}/CHANGELOG.md`).split('## 1.0.1-alpha')[0].includes(`Changed ${name}.`));
  }
  assert.equal(manifest('mcp-docs-server').version, '1.0.1');
  assert.ok(!existsSync(path.join(cwd, '.changeset/pre.json')));
});

test('full snapshot pins the docs server to the core snapshot', t => {
  const { run, manifest, commit, change } = workspace(t);
  change('core');
  commit();
  run(
    process.execPath,
    path.join(scripts, 'version-snapshot.mjs'),
    '--mode',
    'full',
    '--tag',
    'test',
    '--force-packages',
    '@mastra/core,@mastra/mcp-docs-server',
  );
  assert.match(manifest('core').version, /^0\.0\.0-test-\d+$/);
  assert.equal(manifest('mcp-docs-server').version, manifest('core').version);
  assert.equal(manifest('mcp-docs-server').dependencies['@mastra/core'], 'workspace:*');
});
