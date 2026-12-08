import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveSnapshotTag, slugifyBranch, validateSnapshotTag } from './resolve-snapshot-tag.mjs';

const script = fileURLToPath(new URL('./resolve-snapshot-tag.mjs', import.meta.url));

function runCli(args = [], env = {}) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, REQUESTED_TAG: '', GITHUB_REF_NAME: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

test('slugifyBranch normalizes accents, slashes, punctuation, and edge hyphens', () => {
  assert.equal(slugifyBranch('feat/Agent_Builder--v2!'), 'feat-agent-builder-v2');
  assert.equal(slugifyBranch('---leading/and/trailing---'), 'leading-and-trailing');
  assert.equal(slugifyBranch('café/naïve'), 'cafe-naive');
  assert.equal(slugifyBranch('fix/straße'), 'fix-strasse');
  assert.equal(slugifyBranch('feat/Æther-œuvre-ø-ł'), 'feat-aether-oeuvre-o-l');
});

test('validateSnapshotTag rejects reserved tags, bad characters, and SemVer ranges', () => {
  for (const bad of [
    '',
    '123-starts-with-digit',
    '-leading-hyphen',
    'has_underscore',
    'has.dot',
    'latest',
    'LATEST',
    'next',
    'alpha',
    'beta',
    'rc',
    'stable',
    'v1',
    'v10',
    'vvx',
    'x',
    'X',
    'v0',
  ]) {
    assert.throws(() => validateSnapshotTag(bad), /Invalid snapshot tag/, `expected ${JSON.stringify(bad)} to fail`);
  }

  for (const good of ['feature-1', 'my-branch', 'v1-2', 'V2', 'x0', 'vx1', 'agent-builder']) {
    assert.equal(validateSnapshotTag(good), good);
  }
});

test('resolveSnapshotTag prefers requestedTag over branch slug', () => {
  assert.equal(resolveSnapshotTag({ requestedTag: 'custom-tag', branch: 'feat/ignored' }), 'custom-tag');
  assert.equal(resolveSnapshotTag({ requestedTag: '', branch: 'feat/my_branch' }), 'feat-my-branch');
});

test('CLI reads flags and environment and emits ::error:: on invalid tags', () => {
  const fromBranch = runCli([], { GITHUB_REF_NAME: 'fix/memory_leak/' });
  assert.equal(fromBranch.status, 0);
  assert.equal(fromBranch.stdout, 'fix-memory-leak\n');

  const fromFlag = runCli(['--requested', 'ui-preview', '--branch', 'v1']);
  assert.equal(fromFlag.status, 0);
  assert.equal(fromFlag.stdout, 'ui-preview\n');

  const invalid = runCli(['--branch', 'v1']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /^::error::Invalid snapshot tag "v1"/);
});
