import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverPackages, findPackagesMissingDocs } from './check-package-readmes.mjs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import routing from './ci-routing.cjs';

const { discoverWorkspacePackages, qualityAssuranceInputs, selectWorkspacePackages, validateWorkspacePackages } =
  routing;
const majorVersionWorkflow = readFileSync(new URL('../workflows/major-version-check.yml', import.meta.url), 'utf8');
const affectedTestSelection = readFileSync(new URL('./select-affected-tests.cjs', import.meta.url), 'utf8');
const workspaceCloudWorkflow = readFileSync(
  new URL('../workflows/secrets.test-workspaces.yml', import.meta.url),
  'utf8',
);

const workspacePackages = [
  { id: 's3', name: '@mastra/s3', dependencies: {} },
  { id: 'gcs', name: '@mastra/gcs', dependencies: {} },
  { id: 'e2b', name: '@mastra/e2b', dependencies: { '@mastra/s3': 'workspace:*', '@mastra/gcs': 'workspace:*' } },
  { id: 'e2b-desktop', name: '@mastra/e2b-desktop', dependencies: { '@mastra/e2b': 'workspace:*' } },
  { id: 'vercel', name: '@mastra/vercel', dependencies: {} },
];

describe('workspace CI routing', () => {
  test('selects a directly changed workspace package', () => {
    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: ['workspaces/vercel/src/index.ts'],
        runFull: false,
        workspacePackages,
      }),
    ).toEqual({ all: false, packages: ['vercel'], reason: 'affected-packages' });
  });

  test('selects a newly added workspace package', () => {
    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: ['workspaces/new-provider/src/index.ts'],
        runFull: false,
        workspacePackages: [
          ...workspacePackages,
          { id: 'new-provider', name: '@mastra/new-provider', dependencies: {} },
        ],
      }),
    ).toEqual({ all: false, packages: ['new-provider'], reason: 'affected-packages' });
  });

  test('selects packages with affected workspace tests', () => {
    expect(
      selectWorkspacePackages({
        affectedTests: ['workspaces/gcs/src/gcs.test.ts'],
        changedFiles: ['packages/core/src/index.ts'],
        runFull: false,
        workspacePackages,
      }),
    ).toEqual({ all: false, packages: ['e2b', 'e2b-desktop', 'gcs'], reason: 'affected-packages' });
  });

  test('includes reverse workspace dependents', () => {
    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: ['workspaces/s3/package.json'],
        runFull: false,
        workspacePackages,
      }),
    ).toEqual({ all: false, packages: ['e2b', 'e2b-desktop', 's3'], reason: 'affected-packages' });
  });

  test('deduplicates and sorts selections from changed files and affected tests', () => {
    expect(
      selectWorkspacePackages({
        affectedTests: ['workspaces/s3/src/s3.test.ts', 'workspaces/gcs/src/gcs.test.ts'],
        changedFiles: ['workspaces/gcs/package.json', 'workspaces/s3/package.json'],
        runFull: false,
        workspacePackages,
      }),
    ).toEqual({ all: false, packages: ['e2b', 'e2b-desktop', 'gcs', 's3'], reason: 'affected-packages' });
  });

  test.each([
    ['workspaces/_test-utils/src/index.ts'],
    ['.github/scripts/ci-routing.cjs'],
    ['.github/scripts/select-affected-tests.cjs'],
    ['.github/workflows/prebuild.yml'],
    ['.github/workflows/test-workspaces.yml'],
    ['.github/workflows/secrets.test-workspaces.yml'],
  ])('fails closed for shared workspace input %s', file => {
    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: [file],
        runFull: false,
        workspacePackages,
      }),
    ).toEqual({ all: true, packages: ['e2b', 'e2b-desktop', 'gcs', 's3', 'vercel'], reason: 'shared-workspace-input' });
  });

  test('fails closed for a full affected test suite, invalid input, or deleted package', () => {
    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: [],
        runFull: true,
        workspacePackages,
      }),
    ).toEqual({ all: true, packages: ['e2b', 'e2b-desktop', 'gcs', 's3', 'vercel'], reason: 'full-suite' });

    expect(
      selectWorkspacePackages({
        affectedTests: undefined,
        changedFiles: [],
        runFull: false,
        workspacePackages,
      }),
    ).toEqual({ all: true, packages: ['e2b', 'e2b-desktop', 'gcs', 's3', 'vercel'], reason: 'invalid-input' });

    expect(
      selectWorkspacePackages({
        affectedTests: ['workspaces/s3/src/index.ts'],
        changedFiles: [123],
        runFull: false,
        workspacePackages,
      }),
    ).toEqual({ all: true, packages: ['e2b', 'e2b-desktop', 'gcs', 's3', 'vercel'], reason: 'invalid-input' });

    expect(
      selectWorkspacePackages({
        affectedTests: [123],
        changedFiles: [],
        runFull: false,
        workspacePackages,
      }),
    ).toEqual({ all: true, packages: ['e2b', 'e2b-desktop', 'gcs', 's3', 'vercel'], reason: 'invalid-input' });

    const discoveredPackages = discoverWorkspacePackages().map(pkg => pkg.id);
    const invalidObjectSelection = selectWorkspacePackages({
      affectedTests: [],
      changedFiles: [],
      runFull: false,
      workspacePackages: {},
    });
    expect(invalidObjectSelection).toEqual({ all: true, packages: discoveredPackages, reason: 'invalid-input' });
    expect(affectedTestSelection).toContain('workspaces_changed: workspaceSelection.packages.length > 0,');
    expect(invalidObjectSelection.packages.length > 0).toBe(true);

    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: [],
        runFull: false,
        workspacePackages: [...workspacePackages, null],
      }),
    ).toEqual({ all: true, packages: discoveredPackages, reason: 'invalid-input' });

    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: [],
        runFull: false,
        workspacePackages: [...workspacePackages, { id: 's3', name: '@mastra/duplicate', dependencies: {} }],
      }),
    ).toEqual({ all: true, packages: discoveredPackages, reason: 'invalid-input' });

    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: [],
        runFull: false,
        workspacePackages: [{ id: 123, name: '@mastra/invalid', dependencies: {} }],
      }),
    ).toEqual({ all: true, packages: discoveredPackages, reason: 'invalid-input' });

    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: [],
        runFull: false,
        workspacePackages: [{ id: 'invalid', name: 123, dependencies: {} }],
      }),
    ).toEqual({ all: true, packages: discoveredPackages, reason: 'invalid-input' });

    expect(
      selectWorkspacePackages({
        affectedTests: [],
        changedFiles: ['workspaces/deleted-package/src/index.ts'],
        runFull: false,
        workspacePackages,
      }),
    ).toEqual({
      all: true,
      packages: ['e2b', 'e2b-desktop', 'gcs', 's3', 'vercel'],
      reason: 'unknown-workspace-package',
    });
  });

  test.each(['packages/core/src/index.ts', 'docs/guides/workspaces.mdx'])(
    'returns an empty selection for unrelated changes: %s',
    file => {
      expect(
        selectWorkspacePackages({
          affectedTests: [],
          changedFiles: [file],
          runFull: false,
          workspacePackages,
        }),
      ).toEqual({ all: false, packages: [], reason: 'no-workspace-impact' });
    },
  );

  test('validates cloud package matrices against the known workspace packages', () => {
    expect(validateWorkspacePackages(['s3', 'e2b'], workspacePackages)).toBe(true);
    expect(validateWorkspacePackages([], workspacePackages)).toBe(true);
    expect(validateWorkspacePackages(['s3', 'unknown'], workspacePackages)).toBe(false);
    expect(validateWorkspacePackages(['s3', 's3'], workspacePackages)).toBe(false);
    expect(validateWorkspacePackages(['s3', 1], workspacePackages)).toBe(false);
    expect(validateWorkspacePackages(undefined, workspacePackages)).toBe(false);
    expect(validateWorkspacePackages(['s3'], [null])).toBe(false);
    expect(
      validateWorkspacePackages(
        ['s3'],
        [...workspacePackages, { id: 's3', name: '@mastra/duplicate', dependencies: {} }],
      ),
    ).toBe(false);
    expect(validateWorkspacePackages(['s3'], [{ id: 123, name: '@mastra/s3', dependencies: {} }])).toBe(false);
    expect(validateWorkspacePackages(['s3'], [{ id: 's3', name: 123, dependencies: {} }])).toBe(false);
  });
});

describe('major version workflow routing', () => {
  test('uses exact approval command matching for triggers and comment scanning', () => {
    expect(majorVersionWorkflow).toContain("github.event.comment.body == '!allow-major'");
    expect(majorVersionWorkflow).toContain("github.event.changes.body.from == '!allow-major'");
    expect(majorVersionWorkflow).toContain("comment => comment.body === '!allow-major'");
    expect(majorVersionWorkflow).not.toContain('comment.body.trim().toLowerCase()');
  });

  test('keys pull request concurrency by pull request number', () => {
    expect(majorVersionWorkflow).toContain('github.event.pull_request.number ||');
  });

  test('isolates ordinary comments from approval-command concurrency', () => {
    expect(majorVersionWorkflow).toContain(
      "((github.event.comment.body == '!allow-major' || github.event.changes.body.from == '!allow-major') && github.event.issue.number) || github.run_id",
    );
  });
});

describe('major version approval', () => {
  const { jobs } = parse(majorVersionWorkflow);
  const script = (job: string, step: string) =>
    jobs[job].steps
      .find(({ name }: { name: string }) => name === step)
      .with.script.replace('${{ steps.check_major.outputs.head_sha }}', 'abc');
  const run = (source: string, args: Record<string, unknown>) =>
    new (Object.getPrototypeOf(async () => {}).constructor)(...Object.keys(args), source)(...Object.values(args));

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const bot = { type: 'Bot', login: 'github-actions[bot]' };

  // Each login maps to what the membership lookup answers. `reactions` maps
  // comment ids to the users who left a rocket.
  function verify(
    comments: { id: number; login: string; body?: string }[],
    statuses: Record<string, number>,
    reactions: Record<number, { type: string; login: string }> = {},
  ) {
    const listComments = Symbol('comments');
    const createForIssueComment = vi.fn();
    const fetch = vi.fn(async (url: string) => ({ status: statuses[url.split('/').pop()!] }));
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('GH_HOST', 'vault.test');
    vi.stubEnv('VAULT_TOKEN', 'session');
    const done = run(script('verify-approval', 'Record an approval by an org member'), {
      context: { repo: { owner: 'mastra-ai', repo: 'mastra' }, payload: { issue: { number: 1 } } },
      github: {
        rest: {
          issues: { listComments },
          reactions: { createForIssueComment, listForIssueComment: Symbol('reactions') },
        },
        paginate: async (route: symbol, params: { comment_id: number }) =>
          route === listComments
            ? comments.map(({ id, login, body = '!allow-major' }) => ({ id, body, user: { login } }))
            : reactions[params.comment_id]
              ? [{ user: reactions[params.comment_id] }]
              : [],
      },
      console: { log: () => {} },
    });
    const approved = () => createForIssueComment.mock.calls.map(([{ comment_id }]) => comment_id);
    return { done, approved, createForIssueComment, fetch };
  }

  async function check(reactionUser: { type: string; login: string } | null, verifyResult = 'skipped') {
    const listComments = Symbol('comments');
    const setFailed = vi.fn();
    vi.stubEnv('VERIFY_RESULT', verifyResult);
    await run(script('check-major-bump', 'Check if major version bump is allowed'), {
      context: {
        repo: { owner: 'mastra-ai', repo: 'mastra' },
        eventName: 'pull_request',
        payload: { pull_request: { number: 1 } },
      },
      github: {
        rest: { issues: { listComments }, reactions: { listForIssueComment: Symbol('reactions') } },
        paginate: async (route: symbol) =>
          route === listComments
            ? [{ id: 7, body: '!allow-major', user: { login: 'someone' } }]
            : reactionUser
              ? [{ user: reactionUser }]
              : [],
      },
      core: { setFailed },
      console: { log: () => {} },
    });
    return setFailed;
  }

  test('records an approval only for a verified org member', async () => {
    const member = verify([{ id: 7, login: 'member' }], { member: 204 });
    await member.done;
    expect(member.createForIssueComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 7, content: 'rocket' }),
    );
    expect(member.fetch).toHaveBeenCalledWith(
      'https://vault.test/api/v3/orgs/mastra-ai/members/member',
      expect.objectContaining({ redirect: 'manual' }),
    );

    const outsider = verify([{ id: 7, login: 'outsider' }], { outsider: 404 });
    await outsider.done;
    expect(outsider.approved()).toEqual([]);

    const chatter = verify([{ id: 7, login: 'member', body: 'please !allow-major' }], { member: 204 });
    await chatter.done;
    expect(chatter.fetch).not.toHaveBeenCalled();
    expect(chatter.approved()).toEqual([]);
  });

  test("recovers a member's earlier approval when a later comment replaced its run", async () => {
    const { done, approved } = verify(
      [
        { id: 7, login: 'member' },
        { id: 8, login: 'outsider' },
      ],
      { member: 204, outsider: 404 },
    );
    await done;
    expect(approved()).toEqual([7]);
  });

  test("a failed lookup does not hide another member's approval", async () => {
    const { done, approved } = verify(
      [
        { id: 7, login: 'unknown' },
        { id: 8, login: 'member' },
      ],
      { unknown: 500, member: 204 },
    );
    await done;
    expect(approved()).toEqual([8]);
  });

  test("skips the lookup only when the workflow's own reaction is already there", async () => {
    const recorded = verify([{ id: 7, login: 'member' }], { member: 204 }, { 7: bot });
    await recorded.done;
    expect(recorded.fetch).not.toHaveBeenCalled();

    const forged = verify(
      [{ id: 7, login: 'outsider' }],
      { outsider: 404 },
      { 7: { type: 'User', login: 'outsider' } },
    );
    await forged.done;
    expect(forged.fetch).toHaveBeenCalledTimes(1);
    expect(forged.approved()).toEqual([]);
  });

  test.each([302, 403, 500])('fails without approving when membership answers %i', async status => {
    const { done, approved } = verify([{ id: 7, login: 'someone' }], { someone: status });
    await expect(done).rejects.toThrow(`HTTP ${status}`);
    expect(approved()).toEqual([]);
  });

  test('verifies on every comment event the check runs on', () => {
    const gate = "(github.event.comment.body == '!allow-major' || github.event.changes.body.from == '!allow-major')";
    expect(jobs['verify-approval'].if).toContain(gate);
    expect(jobs['check-major-bump'].if).toContain(gate);
  });

  test('can react to pull request comments', () => {
    expect(jobs['verify-approval'].permissions).toMatchObject({ issues: 'write', 'pull-requests': 'write' });
  });

  test("accepts only the workflow's own reaction", async () => {
    expect(await check(bot)).not.toHaveBeenCalled();
    expect(await check({ type: 'User', login: 'someone' })).toHaveBeenCalledWith(
      expect.stringContaining('requires approval'),
    );
    expect(await check(null)).toHaveBeenCalledWith(expect.stringContaining('requires approval'));
    expect(await check(null, 'failure')).toHaveBeenCalledWith(expect.stringContaining('Could not check'));
  });

  test('gives no credential to pull request runs', () => {
    expect(jobs['verify-approval'].if).toContain("github.event_name == 'issue_comment'");
    expect(jobs['verify-approval'].if).not.toContain("pull_request'");
    expect(jobs['check-major-bump'].permissions).toBeUndefined();
    expect(JSON.stringify(jobs['check-major-bump'])).not.toMatch(/vault-github|secrets\./);
  });
});

describe('workspace cloud workflow routing', () => {
  test('uses event-derived SHAs when artifact validation falls back', () => {
    expect(workspaceCloudWorkflow).toContain('COMPARE_BASE="$EXPECTED_BASE_SHA"');
    expect(workspaceCloudWorkflow).toContain("COMPARE_BASE='main'");
    expect(workspaceCloudWorkflow).toContain('compare/${COMPARE_BASE}...${HEAD_SHA}');
    expect(workspaceCloudWorkflow).not.toMatch(/COMPARE_BASE=.*ARTIFACT_(?:BASE|HEAD)_SHA/);
    expect(workspaceCloudWorkflow).not.toMatch(/contents\/workspaces\?ref=.*ARTIFACT_HEAD_SHA/);
  });
});

describe('quality assurance CI routing', () => {
  test('uses checker eligibility and includes deleted READMEs without selecting nested or ignored files', () => {
    const root = mkdtempSync(join(tmpdir(), 'readme-routing-'));
    try {
      const packages = [
        { directory: 'packages/public', name: '@mastra/public' },
        { directory: 'packages/core', name: '@mastra/core' },
        { directory: 'packages/internal', name: '@internal/test' },
        { directory: 'packages/private', name: '@mastra/private', private: true },
        { directory: 'packages/unrelated', name: 'unrelated' },
        { directory: 'packages/create-mastra', name: 'create-mastra' },
        { directory: 'mastracode/mastra-factory', name: 'create-factory' },
      ];
      for (const pkg of packages) {
        mkdirSync(join(root, pkg.directory), { recursive: true });
        writeFileSync(join(root, pkg.directory, 'package.json'), JSON.stringify(pkg));
      }
      // No README files exist: deleting one must still trigger validation.
      const readmes = discoverPackages(root).map(pkg => `${pkg.relativeDirectory}/README.md`);
      const changedFiles = [
        ...packages.map(pkg => `${pkg.directory}/README.md`),
        'README.md',
        'docs/README.md',
        'packages/public/src/README.md',
      ];
      expect(qualityAssuranceInputs(changedFiles, readmes)).toMatchObject({
        hasReadmeInputs: true,
        readmeReasons: [
          'packages/public/README.md',
          'packages/create-mastra/README.md',
          'mastracode/mastra-factory/README.md',
        ],
      });
      expect(
        qualityAssuranceInputs(
          changedFiles.filter(file => !readmes.includes(file)),
          readmes,
        ),
      ).toMatchObject({
        hasReadmeInputs: false,
        readmeReasons: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([
    '.github/scripts/check-package-readmes.mjs',
    '.github/scripts/check-package-readmes.test.mjs',
    '.github/scripts/ci-routing.cjs',
    '.github/workflows/lint.yml',
  ])('runs README validation when its infrastructure changes: %s', file => {
    expect(qualityAssuranceInputs([file])).toMatchObject({ hasReadmeInputs: true, readmeReasons: [file] });
  });

  test('skips README validation for empty or unrelated changes', () => {
    for (const files of [[], ['packages/public/src/index.ts'], ['docs/page.mdx']]) {
      expect(qualityAssuranceInputs(files, ['packages/public/README.md'])).toMatchObject({
        hasReadmeInputs: false,
        readmeReasons: [],
      });
    }
  });

  test('wires eligible README discovery and the conditional job into the QA workflow', () => {
    const workflow = readFileSync(new URL('../workflows/lint.yml', import.meta.url), 'utf8');
    expect(workflow).toContain('qualityAssuranceInputs(changedFiles, packageReadmePaths, packagesMissingDocs)');
    expect(workflow).toContain('discoverPackages(process.cwd())');
    expect(workflow).toContain('findPackagesMissingDocs(process.cwd())');
    expect(workflow).toContain('has_readme_inputs: ${{ steps.filter.outputs.has_readme_inputs }}');
    expect(workflow).toMatch(
      /- name: Run README validator\n\s+if: \$\{\{[^\n]*needs\.changes\.outputs\.has_readme_inputs == 'true'/,
    );
    expect(workflow).toContain('run: node .github/scripts/check-package-readmes.mjs');
  });

  test('runs README validation when an eligible package is missing required docs', () => {
    const missingPackageDocs = [
      { name: '@mastra/teams', relativeDirectory: 'channels/teams', missing: ['README', 'CHANGELOG'] },
    ];
    expect(
      qualityAssuranceInputs(['channels/teams/src/index.ts'], ['channels/teams/README.md'], missingPackageDocs),
    ).toMatchObject({
      hasReadmeInputs: true,
      readmeReasons: [],
      missingPackageDocs,
    });
  });

  test('runs README validation even when the change is unrelated to the package missing docs', () => {
    expect(
      qualityAssuranceInputs(
        ['docs/page.mdx'],
        ['channels/teams/README.md'],
        [{ name: '@mastra/teams', relativeDirectory: 'channels/teams', missing: ['README', 'CHANGELOG'] }],
      ),
    ).toMatchObject({ hasReadmeInputs: true, readmeReasons: [] });
  });

  test('skips README validation when package docs exist and no relevant path changed', () => {
    expect(qualityAssuranceInputs(['channels/teams/src/index.ts'], ['channels/teams/README.md'], [])).toMatchObject({
      hasReadmeInputs: false,
      readmeReasons: [],
      missingPackageDocs: [],
    });
  });

  test('runs only relevant checks for unrelated code', () => {
    expect(qualityAssuranceInputs(['packages/core/src/agent/index.ts'])).toMatchObject({
      hasAgentsInputs: false,
      hasPeerdepsInputs: false,
    });
  });

  test.each([
    ['AGENTS.md', { hasAgentsInputs: true, hasPeerdepsInputs: false }],
    ['.github/scripts/validate-agents-md.mjs', { hasAgentsInputs: true, hasPeerdepsInputs: false }],
    ['package.json', { hasAgentsInputs: true, hasPeerdepsInputs: true }],
    ['.changeset/bright-bugs-fix.md', { hasAgentsInputs: false, hasPeerdepsInputs: true }],
    ['.changeset/config.json', { hasAgentsInputs: false, hasPeerdepsInputs: true }],
    ['workspaces/s3/package.json', { hasAgentsInputs: false, hasPeerdepsInputs: true }],
    ['packages/server/src/index.ts', { hasAgentsInputs: false, hasPeerdepsInputs: true }],
    ['docs/guides/workspaces.mdx', { hasAgentsInputs: false, hasPeerdepsInputs: false }],
  ])('routes %s', (file, expected) => {
    expect(qualityAssuranceInputs([file])).toMatchObject(expected);
  });

  test('reports the input paths that selected each QA check', () => {
    expect(qualityAssuranceInputs(['AGENTS.md', '.changeset/config.json'])).toMatchObject({
      agentsReasons: ['AGENTS.md'],
      peerdepsReasons: ['.changeset/config.json'],
    });
  });

  test.each([undefined, [123]])('fails closed when changed files are malformed: %j', changedFiles => {
    expect(qualityAssuranceInputs(changedFiles)).toEqual({
      hasAgentsInputs: true,
      hasPeerdepsInputs: true,
      hasReadmeInputs: true,
      readmeReasons: ['invalid-input'],
      agentsReasons: ['invalid-input'],
      peerdepsReasons: ['invalid-input'],
      missingPackageDocs: [],
    });
  });

  test('fails closed when the missing package docs input is malformed', () => {
    expect(qualityAssuranceInputs(['docs/page.mdx'], [], 'not-an-array')).toEqual({
      hasAgentsInputs: true,
      hasPeerdepsInputs: true,
      hasReadmeInputs: true,
      readmeReasons: ['invalid-input'],
      agentsReasons: ['invalid-input'],
      peerdepsReasons: ['invalid-input'],
      missingPackageDocs: [],
    });
  });
});
