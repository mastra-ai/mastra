import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-archived-changesets.mjs', import.meta.url));
const changeset = (bump, summary) => `---\n"@mastra/core": ${bump}\n---\n\n${summary}\n`;

function repository(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'check-archived-changesets-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  mkdirSync(path.join(cwd, '.changeset/pre'), { recursive: true });
  writeFileSync(path.join(cwd, '.changeset/pending.md'), changeset('patch', 'Pending fix.'));
  writeFileSync(path.join(cwd, '.changeset/pre/released.md'), changeset('minor', 'Released in an alpha.'));
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  const write = (file, content) => writeFileSync(path.join(cwd, file), content);
  const check = () => {
    git('add', '-A');
    git('commit', '-qm', 'pr', '--allow-empty');
    const result = spawnSync(process.execPath, [script, base, 'HEAD'], { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  };
  return { cwd, write, check };
}

test('accepts the release PR archiving pending changesets unchanged', t => {
  const { cwd, check } = repository(t);
  renameSync(path.join(cwd, '.changeset/pending.md'), path.join(cwd, '.changeset/pre/pending.md'));
  const result = check();
  assert.equal(result.status, 0, result.stderr);
});

test('accepts a stable release clearing the archive', t => {
  const { cwd, check } = repository(t);
  rmSync(path.join(cwd, '.changeset/pre/released.md'));
  const result = check();
  assert.equal(result.status, 0, result.stderr);
});

test('accepts new changesets outside the archive', t => {
  const { write, check } = repository(t);
  write('.changeset/new.md', changeset('major', 'Validated by the regular checks.'));
  const result = check();
  assert.equal(result.status, 0, result.stderr);
});

const docsPatch = '---\n"@mastra/mcp-docs-server": patch\n---\n\nRefresh the bundled documentation snapshot.\n';
const bypasses = {
  'adding a standalone docs patch': ({ write }) => write('.changeset/pre/docs.md', docsPatch),
  'hiding a docs major alongside a release': ({ cwd, write }) => {
    renameSync(path.join(cwd, '.changeset/pending.md'), path.join(cwd, '.changeset/pre/pending.md'));
    write('.changeset/pre/docs.md', docsPatch.replace('patch', 'major'));
  },
  'adding duplicate docs patches alongside a release': ({ cwd, write }) => {
    renameSync(path.join(cwd, '.changeset/pending.md'), path.join(cwd, '.changeset/pre/pending.md'));
    write('.changeset/pre/docs.md', docsPatch);
    write('.changeset/pre/duplicate.md', docsPatch);
  },
  'adding a major changeset to the archive': ({ write }) =>
    write('.changeset/pre/major.md', changeset('major', 'Hidden major.')),
  'editing an archived changeset': ({ write }) =>
    write('.changeset/pre/released.md', changeset('major', 'Released in an alpha.')),
  'archiving a pending changeset with new content': ({ cwd, write }) => {
    renameSync(path.join(cwd, '.changeset/pending.md'), path.join(cwd, '.changeset/pre/pending.md'));
    write('.changeset/pre/pending.md', changeset('major', 'Pending fix.'));
  },
  'archiving a pending changeset under another name': ({ cwd }) =>
    renameSync(path.join(cwd, '.changeset/pending.md'), path.join(cwd, '.changeset/pre/renamed.md')),
};

for (const [name, change] of Object.entries(bypasses)) {
  test(`rejects ${name}`, t => {
    const fixture = repository(t);
    change(fixture);
    const result = fixture.check();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Only the release process may write to \.changeset\/pre\//);
  });
}
