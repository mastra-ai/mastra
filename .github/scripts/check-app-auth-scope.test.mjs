import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkAction,
  checkWorkflow,
  checkWorkflows,
  collectCallSites,
  formatInventory,
  PR_CODE_EXCEPTIONS,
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
  assert.match(result.stderr, /Found 3 app token problem/);
  assert.match(result.stderr, /a\.yml: .*without `repositories:`/);
  assert.match(result.stderr, /a\.yml: .*permission-administration/);
  assert.match(result.stderr, /b\.yml: .*without `repositories:`/);
  assert.doesNotMatch(result.stderr, /c\.yml/);
});

test('accepts every allowed permission level', () => {
  const text = workflow([
    'repositories: mastra',
    'permission-contents: write',
    'permission-issues: read',
    'permission-pull-requests: write',
    'permission-checks: write',
    'permission-statuses: read',
    'permission-members: read',
  ]);
  assert.deepEqual(checkWorkflow('ok.yml', text, new Map()).problems, []);
});

for (const input of [
  'permission-members: write',
  'permission-organization-administration: write',
  'permission-organization-administration: read',
  'permission-workflows: write',
  'permission-secrets: write',
  'permission-contents: admin',
  'permission-contents: ${{ inputs.level }}',
]) {
  test(`rejects \`${input}\``, () => {
    const { problems } = checkWorkflow('wide.yml', workflow(['repositories: mastra', input]), new Map());
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0], /wide\.yml: job "sync", step "Dane App Auth": `permission-[\w-]+: .*` is not allowed/);
  });
}

test('an administration exception does not allow other permissions', () => {
  const exceptions = new Map([['admin.yml:sync', 'fixture']]);
  const text = workflow(['repositories: mastra', 'permission-administration: write', 'permission-members: write']);
  const { problems } = checkWorkflow('admin.yml', text, exceptions);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /permission-members: write` is not allowed/);
});

test('rejects a step that requests no permissions', () => {
  const { problems } = checkWorkflow('none.yml', workflow(['repositories: mastra']), new Map());
  assert.equal(problems.length, 1);
  assert.match(problems[0], /none\.yml: .*requests no `permission-\*`/);
});

for (const uses of [
  'actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1',
  'actions/create-github-app-token@v2',
  'tibdex/github-app-token@v2',
]) {
  test(`rejects a token minted with ${uses}`, () => {
    const text = repositoriesOnly.replace('./.github/actions/app-auth', uses);
    const { problems } = checkWorkflow('direct.yml', text, new Map());
    assert.ok(
      problems.some(problem =>
        /direct\.yml: job "sync", step "Dane App Auth": `uses: .*` mints an app token outside/.test(problem),
      ),
      JSON.stringify(problems),
    );
  });
}

test('rejects an app private key read outside app-auth', () => {
  const inEnv = `name: Fixture
on: push
env:
  KEY: \${{ secrets.DANE_APP_PRIVATE_KEY }}
jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - run: ./mint-token.sh
        env:
          OTHER_KEY: \${{ secrets['REILLY_PRIVATE_KEY'] }}
`;
  const { problems } = checkWorkflow('key.yml', inEnv, new Map());
  assert.equal(problems.length, 2, JSON.stringify(problems));
  assert.match(problems[0], /key\.yml: `env\.KEY` reads an app private key/);
  assert.match(problems[1], /key\.yml: `jobs\.sync\.steps\.0\.env\.OTHER_KEY` reads an app private key/);
});

test("allows the private key only as app-auth's private-key input", () => {
  assert.deepEqual(checkWorkflow('ok.yml', repositoriesOnly, new Map()).problems, []);
  const otherInput = repositoriesOnly.replace(
    'repositories: mastra',
    'repositories: mastra\n          owner: ${{ secrets.DANE_APP_PRIVATE_KEY }}',
  );
  assert.match(
    checkWorkflow('ok.yml', otherInput, new Map()).problems.join('\n'),
    /with\.owner` reads an app private key/,
  );
});

test('reads input names regardless of case, as the runner does', () => {
  const ownerOnlyCased = workflow(['Owner: mastra-ai', 'permission-contents: write']);
  assert.match(checkWorkflow('cased.yml', ownerOnlyCased, new Map()).problems.join('\n'), /without `repositories:`/);

  const administrationCased = workflow([
    'repositories: mastra',
    'permission-contents: read',
    'Permission-Administration: write',
  ]);
  assert.match(
    checkWorkflow('cased.yml', administrationCased, new Map()).problems.join('\n'),
    /`permission-administration: write` lets the token create/,
  );

  const membersCased = workflow(['repositories: mastra', 'PERMISSION-MEMBERS: write']);
  assert.match(
    checkWorkflow('cased.yml', membersCased, new Map()).problems.join('\n'),
    /`permission-members: write` is not allowed/,
  );

  const repositoriesCased = workflow(['owner: mastra-ai', 'Repositories: mastra', 'permission-contents: write']);
  assert.deepEqual(checkWorkflow('cased.yml', repositoriesCased, new Map()).problems, []);
});

const caller = (uses, secrets) => `name: Fixture
on: push
jobs:
  call:
    uses: ${uses}
    secrets: ${secrets}
`;

test('rejects secrets: inherit to a workflow the check does not read', () => {
  for (const [uses, secrets] of [
    ['some-org/repo/.github/workflows/release.yml@v1', 'inherit'],
    ['mastra-ai/mastra/.github/workflows/x.yml@main', 'inherit'],
    ['some-org/repo/.github/workflows/release.yml@v1', 'Inherit'],
  ]) {
    const { problems } = checkWorkflow('inherit.yml', caller(uses, secrets), new Map());
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0], /inherit\.yml: job "call" passes `secrets: inherit` to/);
  }
});

test('allows secrets: inherit to a local workflow and named secrets to any', () => {
  assert.deepEqual(
    checkWorkflow('ok.yml', caller('./.github/workflows/release.yml', 'inherit'), new Map()).problems,
    [],
  );
  const named = caller('some-org/repo/.github/workflows/release.yml@v1', '\n      TOKEN: ${{ secrets.NPM_TOKEN }}');
  assert.deepEqual(checkWorkflow('ok.yml', named, new Map()).problems, []);
});

test('rejects the whole secrets context in an expression', () => {
  const text = `name: Fixture
on: push
jobs:
  dump:
    runs-on: ubuntu-latest
    steps:
      - name: Keep the secrets step name
        run: ./use.sh
        env:
          ALL: \${{ toJSON(secrets) }}
          SPACED: \${{ toJson( secrets ) }}
          DYNAMIC: \${{ secrets[inputs.name] }}
          CASED_DYNAMIC: \${{ Secrets[inputs.name] }}
          CASED_ALL: \${{ toJSON(SECRETS) }}
          CASED_NAMED: \${{ Secrets.NPM_TOKEN }}
          NAMED: \${{ secrets.NPM_TOKEN }}
          INDEXED: \${{ secrets['NPM_TOKEN'] }}
          DOUBLE_QUOTED: \${{ secrets[ "NPM_TOKEN" ] }}
          LONGER_NAME: \${{ inputs.my-secrets }}
          PROPERTY: \${{ inputs.secrets }}
          IN_STRING: \${{ contains(github.event.pull_request.title, 'Secrets') }}
          ESCAPED_QUOTE: \${{ format('it''s secrets {0}', github.ref) }}
          BRACES_IN_STRING: \${{ format('}}', secrets) }}
`;
  const { problems } = checkWorkflow('whole.yml', text, new Map());
  assert.equal(problems.length, 6, JSON.stringify(problems));
  assert.match(problems[0], /whole\.yml: `jobs\.dump\.steps\.0\.env\.ALL` passes the whole `secrets` context/);
  assert.match(problems[1], /`jobs\.dump\.steps\.0\.env\.SPACED` passes the whole/);
  assert.match(problems[2], /`jobs\.dump\.steps\.0\.env\.DYNAMIC` passes the whole/);
  assert.match(problems[3], /`jobs\.dump\.steps\.0\.env\.CASED_DYNAMIC` passes the whole/);
  assert.match(problems[4], /`jobs\.dump\.steps\.0\.env\.CASED_ALL` passes the whole/);
  assert.match(problems[5], /`jobs\.dump\.steps\.0\.env\.BRACES_IN_STRING` passes the whole/);
});

test('rejects token actions and app-auth inside other composite actions', () => {
  const action = `name: Other
runs:
  using: composite
  steps:
    - uses: actions/create-github-app-token@v2
    - name: Nested
      uses: ./.github/actions/app-auth
`;
  const problems = checkAction('.github/actions/other/action.yml', action);
  assert.equal(problems.length, 2, JSON.stringify(problems));
  assert.match(problems[0], /other\/action\.yml: step "#1": `uses: actions\/create-github-app-token@v2` mints/);
  assert.match(problems[1], /other\/action\.yml: step "Nested": composite actions cannot use/);
  assert.deepEqual(checkAction('.github/actions/app-auth/action.yml', action), []);
});

test('the CLI checks the actions directory when given one', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'check-app-auth-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'workflows'));
  mkdirSync(path.join(root, 'actions', 'other'), { recursive: true });
  writeFileSync(path.join(root, 'workflows', 'ok.yml'), repositoriesOnly);
  writeFileSync(
    path.join(root, 'actions', 'other', 'action.yml'),
    'runs:\n  using: composite\n  steps:\n    - uses: actions/create-github-app-token@v2\n',
  );
  const result = spawnSync(process.execPath, [script, path.join(root, 'workflows'), path.join(root, 'actions')], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /other\/action\.yml: .*mints an app token outside/);
});

test('fails on unparseable YAML', () => {
  const { problems } = checkWorkflow('broken.yml', 'jobs: [unclosed', new Map());
  assert.equal(problems.length, 1);
  assert.match(problems[0], /broken\.yml: could not parse YAML/);
});

test('every exception explains itself', () => {
  for (const [key, reason] of SCOPE_EXCEPTIONS) {
    assert.match(key, /^[\w.-]+\.ya?ml:[\w-]+$/, `${key} is not <workflow file>:<job id>`);
    assert.ok(reason.length > 40, `${key} needs a reason, got ${JSON.stringify(reason)}`);
  }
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

test('the inventory reads input names the way the check does', () => {
  const { sites } = collectCallSites(
    'cased.yml',
    workflow(['Repositories: mastra', 'Permission-Contents: write']).replace('private-key:', 'Private-Key:'),
  );
  assert.equal(sites[0].repositories, 'mastra');
  assert.equal(sites[0].privateKey, 'DANE_APP_PRIVATE_KEY');
  assert.deepEqual(sites[0].permissions, { contents: 'write' });
});

test('the inventory says a step with no permission gets everything the app has', () => {
  const report = formatInventory(collectCallSites('bare.yml', workflow(['repositories: mastra'])).sites);
  assert.match(report, /- Permissions: \*\*every permission the app has\*\* \(a step below declares none\)$/m);
  assert.match(report, /\| _\(none: every permission the app has\)_ \|$/m);
});

test('one step with no permission makes the whole credential get everything', () => {
  const sites = [
    ...collectCallSites('read.yml', workflow(['repositories: mastra', 'permission-contents: read'])).sites,
    ...collectCallSites('bare.yml', workflow(['repositories: mastra'])).sites,
  ];
  const [group] = summarizeCredentials(sites);
  assert.equal(group.allPermissions, true);
  assert.match(
    formatInventory(sites),
    /- Permissions: \*\*every permission the app has\*\* \(a step below declares none\); the other steps ask for \*\*contents: read\*\*$/m,
  );
});

test('a step with neither owner nor repositories is scoped to its own repository', () => {
  const sites = collectCallSites('own.yml', workflow(['permission-contents: read'])).sites;
  const [group] = summarizeCredentials(sites);
  assert.equal(group.currentRepository, true);
  const report = formatInventory(sites);
  assert.match(report, /- Repository access: the repository the workflow runs in$/m);
  assert.match(report, /\| _this repository_ \| contents: read \|$/m);
  assert.doesNotMatch(report, /none declared/);
});

test('a multi-line repositories list stays on one table row', () => {
  const report = formatInventory(
    collectCallSites(
      'multi.yml',
      workflow(['repositories: |', '  mastra', '  mastra-docs', 'permission-contents: write']),
    ).sites,
  );
  const row = report.split('\n').find(line => line.includes('multi.yml'));
  assert.match(row, /\| `mastra mastra-docs` \| contents: write \|$/);
  assert.match(report, /- Repository access: `mastra mastra-docs`$/m);
});

const followUp = (trigger, steps, id = 'follow-up') => `name: Fixture
on:
  ${trigger}:
    workflows: [CI]
    types: [completed]
jobs:
  ${id}:
    runs-on: ubuntu-latest
    steps:
${steps}
`;

test('rejects checking out the PR head in a workflow_run job', () => {
  const steps = `      - uses: actions/checkout@e8d4307400f9427dba7cb98e488d6ab85f1cec5f
        with:
          ref: \${{ github.event.workflow_run.head_sha }}`;
  const { problems } = checkWorkflow('follow-up.yml', followUp('workflow_run', steps), new Map(), new Map());
  assert.equal(problems.length, 1);
  assert.match(problems[0], /follow-up\.yml: job "follow-up", step "#1": checks out the PR's code/);
});

test('rejects checking out the PR head in a pull_request_target job, whatever the casing', () => {
  for (const ref of ['${{ github.event.pull_request.head.sha }}', '${{ GITHUB.HEAD_REF }}']) {
    const steps = `      - uses: actions/checkout@e8d4307400f9427dba7cb98e488d6ab85f1cec5f
        with:
          Ref: ${ref}`;
    const { problems } = checkWorkflow('target.yml', followUp('pull_request_target', steps), new Map(), new Map());
    assert.equal(problems.length, 1, ref);
  }
});

test("rejects downloading another run's artifacts in a workflow_run job", () => {
  const action = `      - uses: actions/download-artifact@484a0b528fb4d7bd804637ccb632e47a0e638317
        with:
          run-id: \${{ github.event.workflow_run.id }}`;
  const cli = `      - run: gh run download "$RUN_ID" -n outputs`;
  for (const steps of [action, cli]) {
    const { problems } = checkWorkflow('follow-up.yml', followUp('workflow_run', steps), new Map(), new Map());
    assert.equal(problems.length, 1);
    assert.match(problems[0], /downloads another run's artifacts/);
  }
});

test('accepts downloads that name this run, and still rejects other runs and repositories', () => {
  const action = with_ => `      - uses: actions/download-artifact@484a0b528fb4d7bd804637ccb632e47a0e638317
        with:
${with_}`;
  const allowed = [
    action('          run-id: ${{ github.run_id }}'),
    action('          run-id: ${{ github.run_id }}\n          repository: ${{ github.repository }}'),
    '      - run: gh run download "${{ github.run_id }}" -n outputs',
    '      - run: gh run download ${{ github.run_id }} -n outputs',
    '      - run: gh run download "${{ github.run_id }}" -D "out;part" -n outputs',
    '      - run: gh run download "${{ github.run_id }}" --name=outputs -D "$RUNNER_TEMP/out" -p \'*.json\'',
    '      - run: |\n          gh run download "${{ github.run_id }}" \\\n            -n outputs',
  ];
  for (const steps of allowed) {
    const { problems } = checkWorkflow('follow-up.yml', followUp('workflow_run', steps), new Map(), new Map());
    assert.deepEqual(problems, [], steps);
  }
  const rejected = [
    action('          run-id: ${{ github.run_id }}\n          repository: someone/else'),
    '      - run: gh run download "${{ github.run_id }}" -R someone/else -n outputs',
    '      - run: gh run download "$GITHUB_RUN_ID" --repo someone/else',
    '      - env:\n          GH_REPO: someone/else\n        run: gh run download "${{ github.run_id }}"',
    '      - run: |\n          gh run download "$GITHUB_RUN_ID"\n          gh run download "$OTHER_RUN"',
    '      - run: gh run download "$GITHUB_RUN_ID" -n outputs',
    '      - run: |\n          GITHUB_RUN_ID=123\n          gh run download "$GITHUB_RUN_ID"',
    '      - run: |\n          export GH_REPO=someone/else\n          gh run download "${{ github.run_id }}"',
    '      - run: GH_REPO=someone/else gh run download "${{ github.run_id }}"',
    '      - env:\n          GH_HOST: ghe.example.com\n        run: gh run download "${{ github.run_id }}"',
    '      - run: gh run download -n outputs "${{ github.run_id }}"',
    '      - run: |\n          gh run download "${{ github.run_id }}" \\\n            -R someone/else -n outputs',
    '      - run: |\n          gh run download "${{ github.run_id }}" \\\n            --repo someone/else -n outputs',
    '      - run: gh run download "${{ github.run_id }}" -Rsomeone/else',
    '      - run: gh run download "${{ github.run_id }}" --repo=someone/else',
    '      - run: gh run download "${{ github.run_id }}" -D "out;part" --repo someone/else',
    '      - run: gh run download "${{ github.run_id }}" -D "out --repo someone/else',
    '      - run: gh run download "${{ github.run_id }}" -n outputs -R',
  ];
  for (const steps of rejected) {
    const { problems } = checkWorkflow('follow-up.yml', followUp('workflow_run', steps), new Map(), new Map());
    assert.equal(problems.length, 1, steps);
  }
});

test('rejects gh run download of this run when the workflow or job points gh at another repository', () => {
  const step = '      - run: gh run download "${{ github.run_id }}" -n outputs';
  const workflowLevel = followUp('workflow_run', step).replace('jobs:\n', 'env:\n  GH_REPO: someone/else\njobs:\n');
  const jobLevel = followUp('workflow_run', step).replace(
    '    runs-on: ubuntu-latest\n',
    '    runs-on: ubuntu-latest\n    env:\n      GH_REPO: someone/else\n',
  );
  for (const text of [workflowLevel, jobLevel]) {
    assert.notEqual(text, followUp('workflow_run', step));
    const { problems } = checkWorkflow('follow-up.yml', text, new Map(), new Map());
    assert.equal(problems.length, 1, text);
  }
});

test('accepts a workflow_run job that checks out main and reads only its own artifacts', () => {
  const steps = `      - uses: actions/checkout@e8d4307400f9427dba7cb98e488d6ab85f1cec5f
        with:
          ref: main
      - uses: actions/download-artifact@484a0b528fb4d7bd804637ccb632e47a0e638317
        with:
          name: report`;
  const { problems } = checkWorkflow('follow-up.yml', followUp('workflow_run', steps), new Map(), new Map());
  assert.deepEqual(problems, []);
});

test('the same checkout is fine in a pull_request workflow', () => {
  const text = `name: Fixture
on: pull_request
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@e8d4307400f9427dba7cb98e488d6ab85f1cec5f
        with:
          ref: \${{ github.event.pull_request.head.sha }}
`;
  assert.deepEqual(checkWorkflow('ci.yml', text, new Map(), new Map()).problems, []);
});

test('a PR_CODE_EXCEPTIONS job may read PR code, and an unused entry is reported', t => {
  const steps = `      - uses: actions/checkout@e8d4307400f9427dba7cb98e488d6ab85f1cec5f
        with:
          ref: \${{ github.event.workflow_run.head_sha }}`;
  const exceptions = new Map([['follow-up.yml:follow-up', 'fixture']]);
  const allowed = checkWorkflow('follow-up.yml', followUp('workflow_run', steps), new Map(), exceptions);
  assert.deepEqual(allowed, { problems: [], used: ['follow-up.yml:follow-up'] });

  const directory = mkdtempSync(path.join(tmpdir(), 'check-app-auth-scope-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, 'follow-up.yml'), followUp('workflow_run', '      - run: echo safe'));
  const { problems } = checkWorkflows(directory, new Map(), exceptions);
  assert.equal(problems.length, 1);
  assert.match(
    problems[0],
    /PR_CODE_EXCEPTIONS has `follow-up\.yml:follow-up`, but that job no longer reads the PR's code/,
  );
});

test('the standing PR_CODE_EXCEPTIONS cover the cloud-test workflow as it is', () => {
  const text = readFileSync(new URL('../workflows/secrets.test-workspaces.yml', import.meta.url), 'utf8');
  const { problems, used } = checkWorkflow('secrets.test-workspaces.yml', text);
  assert.deepEqual(problems, []);
  assert.deepEqual(used.sort(), [...PR_CODE_EXCEPTIONS.keys()].sort());
});

const refJob = (condition, firstStep) => `name: Fixture
on: workflow_dispatch
jobs:
  publish:
    if: \${{ ${condition} }}
    runs-on: ubuntu-latest
    steps:
${firstStep}
      - run: echo publish
`;

const exactGuard = `      - env:
          REF: \${{ github.ref }}
        run: |
          if [ "$REF" != "refs/heads/main" ]; then
            exit 1
          fi`;

test("rejects a job gated on github.ref == '...' without an exact first-step check", () => {
  for (const condition of [
    "github.ref == 'refs/heads/main'",
    "github.repository == 'x' && GITHUB.REF == 'refs/heads/main'",
  ]) {
    const { problems } = checkWorkflow('publish.yml', refJob(condition, '      - run: echo hi'));
    assert.equal(problems.length, 1, condition);
    assert.match(problems[0], /job "publish" runs only when `github\.ref == 'refs\/heads\/main'`/);
  }
  const later = checkWorkflow(
    'publish.yml',
    refJob("github.ref == 'refs/heads/main'", `      - run: echo first\n${exactGuard}`),
  );
  assert.equal(later.problems.length, 1, 'the check has to come first');
  const other = checkWorkflow('publish.yml', refJob("github.ref_name == 'main'", exactGuard));
  assert.equal(other.problems.length, 1, 'the check has to compare the same ref');
});

test('accepts an exact first-step check, and != conditions need none', () => {
  assert.deepEqual(checkWorkflow('publish.yml', refJob("github.ref == 'refs/heads/main'", exactGuard)).problems, []);
  assert.deepEqual(
    checkWorkflow('publish.yml', refJob("github.ref != 'refs/heads/main'", '      - run: echo hi')).problems,
    [],
  );
});

test('rejects checking out a PR ref or the PR a workflow_run names', () => {
  for (const [trigger, ref] of [
    ['pull_request_target', 'refs/pull/${{ github.event.number }}/merge'],
    ['pull_request_target', '${{ github.event.pull_request.merge_commit_sha }}'],
    ['workflow_run', 'refs/pull/${{ github.event.workflow_run.pull_requests[0].number }}/head'],
    ['workflow_run', '${{ github.event.workflow_run.pull_requests[0].head.sha }}'],
  ]) {
    const steps = `      - uses: actions/checkout@e8d4307400f9427dba7cb98e488d6ab85f1cec5f
        with:
          ref: ${ref}`;
    const { problems } = checkWorkflow('follow-up.yml', followUp(trigger, steps), new Map(), new Map());
    assert.equal(problems.length, 1, ref);
  }
});

test("reads a guarded condition written as 'literal' == github.ref", () => {
  const condition = "'refs/heads/main' == github.ref";
  assert.equal(checkWorkflow('publish.yml', refJob(condition, '      - run: echo hi')).problems.length, 1);
  assert.deepEqual(checkWorkflow('publish.yml', refJob(condition, exactGuard)).problems, []);
});

test('rejects a ref guard that can be skipped, ignored, or compares something else', () => {
  const guards = {
    skipped: exactGuard.replace('      - env:', "      - if: github.event_name == 'push'\n        env:"),
    ignored: `${exactGuard}\n        continue-on-error: true`,
    constant: exactGuard.replace('${{ github.ref }}', 'refs/heads/main'),
    'other variable': exactGuard.replace('"$REF"', '"$BRANCH"'),
  };
  for (const [name, guard] of Object.entries(guards)) {
    const { problems } = checkWorkflow('publish.yml', refJob("github.ref == 'refs/heads/main'", guard));
    assert.equal(problems.length, 1, name);
  }
});

test('rejects a guard whose exit 1 does not run on a mismatch', () => {
  const env = `      - env:
          REF: \${{ github.ref }}
        run: |
`;
  const guards = {
    'prints only': `${env}          if [ "$REF" != "refs/heads/main" ]; then echo "wrong ref"; fi
          some-command || exit 1`,
    'exit in else': `${env}          if [ "$REF" != "refs/heads/main" ]; then
            echo "wrong ref"
          else
            exit 1
          fi`,
    'exit on success': `${env}          [ "$REF" != "refs/heads/main" ] || exit 1`,
    'commented-out exit': `${env}          if [ "$REF" != "refs/heads/main" ]; then
            echo "wrong ref" # exit 1
          fi`,
    'exit only as text': `${env}          if [ "$REF" != "refs/heads/main" ]; then echo exit 1; fi`,
    'exit only in a string': `${env}          if [ "$REF" != "refs/heads/main" ]; then echo "exit 1"; fi`,
    'comparison only in a comment': `${env}          # if [ "$REF" != "refs/heads/main" ]; then exit 1; fi
          echo hi`,
  };
  for (const [name, guard] of Object.entries(guards)) {
    const { problems } = checkWorkflow('publish.yml', refJob("github.ref == 'refs/heads/main'", guard));
    assert.equal(problems.length, 1, name);
  }
});

// The guard's run script as a step, indented under `run: |`.
const guardStep = script => `      - env:
          REF: \${{ github.ref }}
        run: |
${script
  .split('\n')
  .map(line => `          ${line}`)
  .join('\n')}`;

// What the guard does in the shell Actions uses (bash -e) for a given ref.
const runGuard = (script, ref) =>
  spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { env: { REF: ref } }).status;

test('accepts guards that exit on a mismatch in other common shapes, and they pass on main', () => {
  for (const script of [
    '[ "$REF" != "refs/heads/main" ] && exit 1\necho "ref ok"',
    '[ "$REF" != "refs/heads/main" ] && exit 1; echo "ref ok"',
    '[[ "$REF" != "refs/heads/main" ]] && { echo "::error::wrong ref"; exit 1; }\necho "ref ok"',
    'if [ "$REF" != "refs/heads/main" ]; then\n  echo "::error::Wrong ref, use main or else fix the trigger"\n  exit 1\nfi',
    'if [ "$REF" != "refs/heads/main" ]; then\n  echo "::error::bad ref #1"; exit 1\nfi',
    'if [[ $REF != \'refs/heads/main\' ]]\nthen\n  echo "::error::wrong ref"\n  exit 1\nfi',
  ]) {
    assert.deepEqual(
      checkWorkflow('publish.yml', refJob("github.ref == 'refs/heads/main'", guardStep(script))).problems,
      [],
      script,
    );
    assert.equal(runGuard(script, 'refs/heads/main'), 0, `passes on main: ${script}`);
    assert.equal(runGuard(script, 'refs/heads/MAIN'), 1, `fails on MAIN: ${script}`);
  }
});

test('rejects a chained guard that is the last command, since it fails on main too', () => {
  for (const script of [
    '[ "$REF" != "refs/heads/main" ] && exit 1',
    '[[ "$REF" != "refs/heads/main" ]] && { echo "::error::wrong ref"; exit 1; }',
    '[ "$REF" != "refs/heads/main" ] && exit 1 # nothing after this',
    '[ "$REF" != "refs/heads/main" ] && exit 1;',
    '[ "$REF" != "refs/heads/main" ] && exit 1 && echo ok',
  ]) {
    assert.equal(runGuard(script, 'refs/heads/main'), 1, `fails on main: ${script}`);
    const { problems } = checkWorkflow('publish.yml', refJob("github.ref == 'refs/heads/main'", guardStep(script)));
    assert.equal(problems.length, 1, script);
  }
});

test('accepts a guard on $GITHUB_REF itself', () => {
  const guard = `      - run: |
          if [ "$GITHUB_REF" != "refs/heads/main" ]; then exit 1; fi`;
  assert.deepEqual(checkWorkflow('publish.yml', refJob("github.ref == 'refs/heads/main'", guard)).problems, []);
});
