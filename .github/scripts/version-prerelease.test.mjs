import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  readdirSync,
  symlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
  // The wrapper resolves its workspace from its own location.
  const cli = path.resolve(scripts, '../../packages/_changeset-cli');
  cpSync(path.join(cli, 'src'), path.join(cwd, 'tools/cli/src'), { recursive: true });
  symlinkSync(path.join(cli, 'node_modules'), path.join(cwd, 'tools/cli/node_modules'), 'junction');
  write('package.json', {
    type: 'module',
    name: 'fixture',
    private: true,
    scripts: { changeset: `node --import "${import.meta.resolve('tsx')}" tools/cli/src/index.ts` },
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
    write,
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
  run('pnpm', 'changeset', 'pre', 'exit');
  run('pnpm', 'changeset', 'version');
  for (const name of ['core', 'other']) {
    assert.equal(manifest(name).version, '1.0.1');
    assert.ok(read(`packages/${name}/CHANGELOG.md`).split('## 1.0.1-alpha')[0].includes(`Changed ${name}.`));
  }
  assert.equal(manifest('mcp-docs-server').version, '1.0.1');
  assert.ok(!existsSync(path.join(cwd, '.changeset/pre.json')));
  assert.ok(!existsSync(path.join(cwd, '.changeset/pre/core.md')));
  // The stable release jobs run this check on exactly this staged change.
  run('git', 'add', '-A');
  const checkVersion = () => run(process.execPath, path.join(scripts, 'check-version-changes.mjs'), 'HEAD', ':index');
  checkVersion();
  run('git', 'rm', '-q', '.changeset/config.json');
  assert.throws(checkVersion, error => /\.changeset\/config\.json \(D\)/.test(error.stdout));
  // Deleting prerelease state and the archive without versioning applies none of them.
  run('git', 'reset', '-q', '--hard');
  run('git', 'rm', '-rq', '.changeset/pre.json', '.changeset/pre');
  assert.throws(checkVersion, error => /without versioning/.test(error.stdout));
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

test('add scopes packages, legacy flags include changed packages, and summaries stay literal', t => {
  const { run, read, write, commit, cwd } = workspace(t);
  commit();
  run('git', 'switch', '-qc', 'feature');
  write('packages/other/index.js', 'export const value = 1;');
  commit();
  const changes = () =>
    readdirSync(path.join(cwd, '.changeset'))
      .filter(file => file.endsWith('.md'))
      .map(file => read(`.changeset/${file}`));
  assert.throws(() => run('pnpm', 'changeset', 'add', '--patch', '@mastra/core', '-m', '   '), /cannot be empty/);
  assert.deepEqual(changes(), []);
  run('pnpm', 'changeset', 'add', '--patch', '@mastra/core', '-m', '00123');
  assert.equal(changes().length, 1);
  assert.match(changes()[0], /@mastra\/core/);
  assert.doesNotMatch(changes()[0], /@mastra\/other/);
  assert.ok(changes()[0].trim().endsWith('00123'));
  run('pnpm', 'changeset', '-s', '--minor', '@mastra/core', '-m', '1.20');
  const legacy = changes().find(text => text.trim().endsWith('1.20'));
  assert.match(legacy, /"@mastra\/other": patch/);
  assert.match(legacy, /"@mastra\/core": minor/);
  run('pnpm', 'changeset', '-mReview message', '-s', '--patch', '@mastra/core');
  const attached = changes().find(text => text.trim().endsWith('Review message'));
  assert.match(attached, /"@mastra\/core": patch/);
  assert.match(attached, /"@mastra\/other": patch/);
  write('.changeset/broken.md', 'missing frontmatter');
  assert.match(run('pnpm', 'changeset', '--help'), /Usage/i);
});

test('legacy comma-separated minors take precedence over automatic patches', t => {
  const { run, read, write, commit, cwd } = workspace(t);
  commit();
  run('git', 'switch', '-qc', 'feature');
  write('packages/other/index.js', 'export const value = 1;');
  commit();
  run('pnpm', 'changeset', '-s', '--minor', '@mastra/core,@mastra/other', '-m', 'Minor updates');
  const files = readdirSync(path.join(cwd, '.changeset')).filter(file => file.endsWith('.md'));
  assert.equal(files.length, 1);
  const text = read(`.changeset/${files[0]}`);
  assert.match(text, /"@mastra\/core": minor/);
  assert.match(text, /"@mastra\/other": minor/);
  assert.doesNotMatch(text, /: patch/);
});

test('leading --no-skipPrompt routes through legacy authoring and respects a later -s', t => {
  const { run, read, commit, cwd } = workspace(t);
  commit();
  run('pnpm', 'changeset', '--no-skipPrompt', '--patch', '@mastra/core', '-m', 'Fix', '-s');
  const files = readdirSync(path.join(cwd, '.changeset')).filter(file => file.endsWith('.md'));
  assert.equal(files.length, 1);
  assert.match(read(`.changeset/${files[0]}`), /"@mastra\/core": patch/);
});

test('a fixed-group major updates peer ranges through the wrapper', t => {
  const { run, write, manifest, commit } = workspace(t);
  write('packages/other/package.json', {
    ...manifest('other'),
    peerDependencies: { '@mastra/core': '>=1.0.0-0 <2.0.0-0' },
  });
  commit();
  run('pnpm', 'changeset', 'add', '--major', '@mastra/server', '-m', 'Breaking change');
  assert.equal(manifest('other').peerDependencies['@mastra/core'], '>=1.0.0-0 <3.0.0-0');
});
