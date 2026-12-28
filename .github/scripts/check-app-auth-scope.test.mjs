import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkWorkflow,
  checkWorkflows,
  collectCallSites,
  formatInventory,
  SCOPE_EXCEPTIONS,
  summarizeCredentials,
} from './check-app-auth-scope.mjs';

const script = fileURLToPath(new URL('./check-app-auth-scope.mjs', import.meta.url));

const job = (id, inputs) => `  ${id}:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@e8d4307400f9427dba7cb98e488d6ab85f1cec5f
      - name: Dane App Auth
        id: app-auth
        uses: ./.github/actions/app-auth
        with:
          client-id: \${{ vars.DANE_CLIENT_ID }}
          private-key: \${{ secrets.DANE_APP_PRIVATE_KEY }}
${inputs.map(line => `          ${line}`).join('\n')}
`;

const workflow = (inputs, id = 'sync') => `name: Fixture
on: push
jobs:
${job(id, inputs)}`;

const repositoriesOnly = workflow(['repositories: mastra', 'permission-contents: write']);
const ownerOnly = workflow(['owner: mastra-ai', 'permission-contents: write']);
const ownerWithRepositories = workflow([
  'owner: mastra-ai',
  'repositories: ${{ steps.repos.outputs.names }}',
  'permission-contents: write',
]);
const administration = workflow(['repositories: mastra', 'permission-administration: write']);

// Mirrors sync-templates.yml: a scoped job that runs on every push, plus a
// manual job that mints the wide token.
const twoJobs = `name: Fixture
on: push
jobs:
${job('sync-templates', ['owner: mastra-ai', 'repositories: ${{ steps.repos.outputs.names }}', 'permission-contents: write'])}${job('create-template-repos', ['owner: mastra-ai', 'permission-contents: write', 'permission-administration: write'])}`;

function scan(t, files) {
  const directory = mkdtempSync(path.join(tmpdir(), 'check-app-auth-scope-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(directory, name), content);
  const result = spawnSync(process.execPath, [script, directory], { encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

// Writes the fixtures under the names the real exceptions use, so the standing
// SCOPE_EXCEPTIONS list is exercised rather than a stand-in.
function scanWithRealExceptions(t, files) {
  const directory = mkdtempSync(path.join(tmpdir(), 'check-app-auth-scope-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(directory, name), content);
  return checkWorkflows(directory);
}

test('accepts a token scoped with repositories', t => {
  const result = scan(t, { 'scoped.yml': repositoriesOnly });
  assert.equal(result.status, 0, result.stderr);
});

test('accepts owner together with repositories', t => {
  const result = scan(t, { 'sync-external-docs.yml': ownerWithRepositories });
  assert.equal(result.status, 0, result.stderr);
});

test('rejects owner without repositories', t => {
  const result = scan(t, { 'org-wide.yml': ownerOnly });
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /org-wide\.yml: job "sync", step "Dane App Auth": `owner: mastra-ai` without `repositories:`/,
  );
});

test('rejects owner with blank repositories', t => {
  const result = scan(t, { 'blank.yaml': workflow(['owner: mastra-ai', "repositories: ''"]) });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /blank\.yaml: .*without `repositories:`/);
});

test('rejects administration outside the exceptions', t => {
  const result = scan(t, { 'admin.yml': administration });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /admin\.yml: .*`permission-administration: write`.*SCOPE_EXCEPTIONS/);
});

test('an exception waives both rules for the job it names', () => {
  const exceptions = new Map([['admin.yml:sync', 'fixture']]);
  const text = workflow(['owner: mastra-ai', 'permission-administration: write']);
  const { problems, used } = checkWorkflow('.github/workflows/admin.yml', text, exceptions);
  assert.deepEqual(problems, []);
  assert.deepEqual(used, ['admin.yml:sync']);
});

test('an exception covers only the job it names', () => {
  const exceptions = new Map([['two.yml:create-template-repos', 'fixture']]);
  const { problems } = checkWorkflow(
    '.github/workflows/two.yml',
    twoJobs.replace('repositories: ${{ steps.repos.outputs.names }}\n          ', ''),
    exceptions,
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /job "sync-templates".*without `repositories:`/);
});

test('an exception covers only the file it names', () => {
  const exceptions = new Map([['admin.yml:sync', 'fixture']]);
  assert.equal(checkWorkflow('other.yml', administration, exceptions).problems.length, 1);
});

test('reports an exception whose job no longer needs the scope', t => {
  // Every exception's own workflow file, with that job's token scoped down.
  const scoped = Object.fromEntries(
    [...SCOPE_EXCEPTIONS.keys()].map(key => {
      const [file, jobId] = key.split(':');
      return [file, workflow(['repositories: mastra', 'permission-contents: write'], jobId)];
    }),
  );
  const { problems } = scanWithRealExceptions(t, scoped);
  assert.equal(problems.length, SCOPE_EXCEPTIONS.size);
  for (const key of SCOPE_EXCEPTIONS.keys()) {
    assert.ok(
      problems.some(problem => problem.includes(key) && problem.includes('no app-auth step')),
      `expected a stale-exception report for ${key}, got ${JSON.stringify(problems)}`,
    );
  }
});

test('says nothing about an exception whose workflow is not in the directory', t => {
  const { problems } = scanWithRealExceptions(t, { 'unrelated.yml': repositoriesOnly });
  assert.deepEqual(problems, []);
});

test('the standing exceptions cover sync-templates as PR 3 leaves it', t => {
  const { problems, used } = scanWithRealExceptions(t, { 'sync-templates.yml': twoJobs });
  assert.deepEqual(problems, []);
  assert.deepEqual(used, ['sync-templates.yml:create-template-repos']);
});

test('reports both problems on one step and every offending file', t => {
  const result = scan(t, {
    'a.yml': workflow(['owner: mastra-ai', 'permission-administration: write']),
    'b.yml': ownerOnly,
    'c.yml': repositoriesOnly,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Found 3 over-scoped/);
  assert.match(result.stderr, /a\.yml: .*without `repositories:`/);
  assert.match(result.stderr, /a\.yml: .*permission-administration/);
  assert.match(result.stderr, /b\.yml: .*without `repositories:`/);
  assert.doesNotMatch(result.stderr, /c\.yml/);
});

test('ignores steps that do not use app-auth', () => {
  const text = ownerOnly.replace('./.github/actions/app-auth', 'actions/create-github-app-token@v2');
  assert.deepEqual(checkWorkflow('other.yml', text, new Map()).problems, []);
});

test('fails on unparseable YAML', () => {
  const { problems } = checkWorkflow('broken.yml', 'jobs: [unclosed', new Map());
  assert.equal(problems.length, 1);
  assert.match(problems[0], /broken\.yml: could not parse YAML/);
});

test('collects the scope each app-auth step asks for', () => {
  const { sites, parseError } = collectCallSites('.github/workflows/scoped.yml', repositoriesOnly);
  assert.equal(parseError, null);
  assert.equal(sites.length, 1);
  assert.deepEqual(
    { ...sites[0], inputs: undefined },
    {
      file: '.github/workflows/scoped.yml',
      job: 'sync',
      step: 'Dane App Auth',
      clientId: 'DANE_CLIENT_ID',
      privateKey: 'DANE_APP_PRIVATE_KEY',
      owner: '',
      repositories: 'mastra',
      permissions: { contents: 'write' },
      inputs: undefined,
    },
  );
});

test('a blank permission grants nothing, so the inventory leaves it out', () => {
  const text = workflow(['repositories: mastra', 'permission-contents: write', "permission-issues: ''"]);
  const { sites } = collectCallSites('blank.yml', text);
  assert.deepEqual(sites[0].permissions, { contents: 'write' });
  // The check still treats it as declared, so the two halves cannot disagree
  // about administration.
  assert.equal(
    checkWorkflow('blank.yml', text.replace('permission-issues', 'permission-administration')).problems.length,
    1,
  );
});

test('one credential pair is the union of what its steps ask for', () => {
  const { sites } = collectCallSites(
    'two.yml',
    `name: Fixture
on: push
jobs:
${job('read', ['repositories: mastra', 'permission-contents: read', 'permission-issues: read'])}${job('write', ['repositories: mastra,mastra-docs', 'permission-contents: write'])}`,
  );
  const [group] = summarizeCredentials(sites);
  assert.equal(group.key, 'DANE_APP_PRIVATE_KEY + DANE_CLIENT_ID');
  // write beats read; a permission only one step asks for still counts.
  assert.deepEqual(group.permissions, { contents: 'write', issues: 'read' });
  assert.deepEqual([...group.repositories], ['mastra', 'mastra,mastra-docs']);
  assert.equal(group.orgWide, false);
});

test('a different credential pair is a different app', () => {
  const other = workflow(['repositories: mastra', 'permission-contents: write'])
    .replace('vars.DANE_CLIENT_ID', 'vars.RELEASE_CLIENT_ID')
    .replace('secrets.DANE_APP_PRIVATE_KEY', 'secrets.RELEASE_APP_PRIVATE_KEY');
  const sites = [
    ...collectCallSites('dane.yml', repositoriesOnly).sites,
    ...collectCallSites('release.yml', other).sites,
  ];
  assert.deepEqual(
    summarizeCredentials(sites).map(group => group.key),
    ['DANE_APP_PRIVATE_KEY + DANE_CLIENT_ID', 'RELEASE_APP_PRIVATE_KEY + RELEASE_CLIENT_ID'],
  );
});

test('an org-wide step makes the whole credential org-wide', () => {
  const { sites } = collectCallSites('org.yml', ownerOnly);
  const [group] = summarizeCredentials(sites);
  assert.equal(group.orgWide, true);
  assert.deepEqual([...group.owners], ['mastra-ai']);
  assert.match(formatInventory(sites), /Repository access: \*\*every repository in mastra-ai\*\*/);
});

test('the inventory table has a row per call site', () => {
  const report = formatInventory(collectCallSites('.github/workflows/scoped.yml', repositoriesOnly).sites);
  assert.match(report, /^## app-auth call sites$/m);
  assert.match(report, /1 app-auth step across 1 workflow/);
  assert.match(report, /^### DANE_APP_PRIVATE_KEY \+ DANE_CLIENT_ID$/m);
  assert.match(report, /- Permissions: \*\*contents: write\*\*/);
  // The file column is the workflow's name, not the directory it was read from.
  assert.match(report, /^\| `scoped\.yml` \| `sync` \| Dane App Auth \| `mastra` \| contents: write \|$/m);
});

test('a repositories expression cannot break the table', () => {
  const report = formatInventory(
    collectCallSites('pipes.yml', workflow(['repositories: ${{ steps.repos.outputs.a || steps.repos.outputs.b }}']))
      .sites,
  );
  const row = report.split('\n').find(line => line.includes('pipes.yml'));
  assert.match(row, /\\\|\\\|/);
  assert.equal(row.split(/(?<!\\)\|/).length - 2, 5, `expected 5 cells in ${JSON.stringify(row)}`);
});

test('the inventory says so when there is nothing to report', () => {
  assert.match(formatInventory([]), /No app-auth steps found\./);
});

test('the inventory reports a workflow it could not read', () => {
  const { parseError } = collectCallSites('broken.yml', 'jobs: [unclosed');
  assert.match(formatInventory([], [parseError]), /> Could not read: broken\.yml: could not parse YAML/);
});

test('--inventory reports without failing the run', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'check-app-auth-scope-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // A scope the check rejects: the inventory is a report, not a second gate.
  writeFileSync(path.join(directory, 'org-wide.yml'), ownerOnly);
  const result = spawnSync(process.execPath, [script, '--inventory', directory], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /## app-auth call sites/);
  assert.match(result.stdout, /org-wide \(`owner: mastra-ai`\)/);
  assert.equal(spawnSync(process.execPath, [script, directory], { encoding: 'utf8' }).status, 1);
});

test('every exception explains itself', () => {
  for (const [key, reason] of SCOPE_EXCEPTIONS) {
    assert.match(key, /^[\w.-]+\.ya?ml:[\w-]+$/, `${key} is not <workflow file>:<job id>`);
    assert.ok(reason.length > 40, `${key} needs a reason, got ${JSON.stringify(reason)}`);
  }
});
