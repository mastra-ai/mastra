import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import selection from './select-affected-tests.cjs';

const { routeTests, diffLockfiles, discoverStorePackages, readDistTestPaths } = selection;

const workspacePackages = [
  { id: 's3', name: '@mastra/s3', dependencies: {} },
  { id: 'docker', name: '@mastra/docker', dependencies: {} },
];
const route = (input: {
  changedFiles: string[];
  affectedTests?: string[];
  fullSuite?: boolean;
  storeNames?: string[];
  storePackages?: { id: string; name: string; dependencies: Record<string, string> }[];
  distTestPaths?: string[];
}) => routeTests({ affectedTests: [], fullSuite: false, workspacePackages, ...input });

describe('Prebuild test routing', () => {
  test('the full suite runs every suite and carries no test selection', () => {
    const result = route({ changedFiles: [], affectedTests: ['packages/core/src/a.test.ts'], fullSuite: true });

    expect(result.runFull).toBe(true);
    expect(result.unitTestFiles).toEqual([]);
    expect(result.e2eTestFiles).toEqual([]);
    expect(Object.values(result.flags).every(Boolean)).toBe(true);
    expect(result.workspaceDockerPackages).toEqual(['s3']);
  });

  test('splits selected tests between the unit job and the package E2E job', () => {
    const result = route({
      changedFiles: ['packages/schema-compat/src/schema.ts'],
      affectedTests: [
        'packages/schema-compat/src/schema.test.ts',
        'packages/schema-compat/src/provider-compats/anthropic.e2e.test.ts',
        'packages/rag/src/document.test.ts',
        'client-sdks/ai-sdk/src/chat-route.test.ts',
        'client-sdks/ai-sdk/src/__tests__/tool-call-approval.e2e.test.ts',
        'e2e-tests/monorepo/monorepo.test.ts',
      ],
    });

    expect(result.unitTestFiles).toEqual([
      'packages/schema-compat/src/schema.test.ts',
      'client-sdks/ai-sdk/src/chat-route.test.ts',
    ]);
    expect(result.e2eTestFiles).toEqual([
      'packages/schema-compat/src/provider-compats/anthropic.e2e.test.ts',
      'packages/rag/src/document.test.ts',
      'client-sdks/ai-sdk/src/__tests__/tool-call-approval.e2e.test.ts',
    ]);
    // An external E2E test reaches the Studio/E2E workflow, not the package E2E job.
    expect(result.flags.e2e_changed).toBe(true);
  });

  test('gives each affected-unit job about 300 unit test files, up to eight jobs', () => {
    const unitTests = (count: number) => Array.from({ length: count }, (_, i) => `packages/core/src/t${i}.test.ts`);
    const changedFiles = ['packages/core/src/index.ts'];
    const shards = (affectedTests: string[], fullSuite = false) =>
      route({ changedFiles, affectedTests, fullSuite }).unitShards;

    expect(shards(unitTests(1))).toEqual([1]);
    expect(shards(unitTests(300))).toEqual([1]);
    expect(shards(unitTests(301))).toEqual([1, 2]);
    expect(shards(unitTests(2000))).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(shards(unitTests(5000))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // E2E tests run in their own job, so they don't count toward the split.
    expect(shards([...unitTests(300), 'packages/core/src/a.e2e.test.ts'])).toEqual([1]);
    // The full suite shards itself; the affected-unit job doesn't run.
    expect(shards(unitTests(600), true)).toEqual([1]);
  });

  test('a lockfile-only change starts the suites that install published packages', () => {
    const { flags } = route({ changedFiles: ['pnpm-lock.yaml'] });

    expect(flags).toMatchObject({
      e2e_changed: true,
      mastracode_e2e_changed: false,
      durable_streams_changed: true,
      stores_changed: false,
      memory_changed: false,
    });
  });

  test('Mastra Code E2E runs only for Mastra Code changes', () => {
    for (const file of [
      'mastracode/tui/src/index.ts',
      'mastracode/sdk/src/index.ts',
      '.github/workflows/mastracode-e2e.yml',
    ]) {
      expect(route({ changedFiles: [file] }).flags.mastracode_e2e_changed).toBe(true);
    }
    expect(route({ changedFiles: ['packages/core/src/index.ts'] }).flags.mastracode_e2e_changed).toBe(false);
    expect(route({ changedFiles: ['packages/core/src/index.ts'], fullSuite: true }).flags.mastracode_e2e_changed).toBe(
      true,
    );
  });

  test('workspace tests run only when the PR edits workspaces', () => {
    const reached = { changedFiles: ['packages/core/src/index.ts'], affectedTests: ['workspaces/s3/src/a.test.ts'] };
    const upstream = route(reached);
    // Unit tests of reached workspaces still run in the affected-unit job.
    expect(upstream.unitTestFiles).toContain('workspaces/s3/src/a.test.ts');
    expect(upstream.workspaceUnitRun).toEqual([]);
    expect(upstream.flags.workspaces_changed).toBe(false);

    expect(route({ changedFiles: ['workspaces/s3/src/index.ts'] }).flags.workspaces_changed).toBe(true);
    expect(route({ changedFiles: ['workspaces/_test-utils/src/index.ts'] }).flags.workspaces_changed).toBe(true);
    expect(route({ ...reached, fullSuite: true }).flags.workspaces_changed).toBe(true);
  });

  test('editing the routing itself runs the suites it gates', () => {
    for (const file of ['.github/workflows/prebuild.yml', '.github/scripts/select-affected-tests.cjs']) {
      expect(route({ changedFiles: [file] }).flags).toMatchObject({
        stores_changed: true,
        memory_changed: true,
        durable_streams_changed: true,
        valkey_streams_changed: true,
      });
    }
  });

  test('routes the Redis and Valkey Streams suites separately', () => {
    const streams = (file: string) => {
      const { flags } = route({ changedFiles: [file] });
      return { redis: flags.durable_streams_changed, valkey: flags.valkey_streams_changed };
    };

    expect(streams('pubsub/valkey-streams/src/index.ts')).toEqual({ redis: false, valkey: true });
    expect(streams('packages/core/src/worker/index.ts')).toEqual({ redis: false, valkey: true });
    for (const file of [
      'pubsub/redis-streams/src/index.ts',
      'packages/core/src/agent/agent.ts',
      'stores/pg/src/storage/index.ts',
      'pnpm-lock.yaml',
    ]) {
      expect(streams(file), file).toEqual({ redis: true, valkey: false });
    }
    for (const file of [
      'packages/core/src/events/pubsub.ts',
      'packages/core/src/mastra/index.ts',
      'packages/core/src/workflows/evented/index.ts',
      'pubsub/_test-utils/src/publish.ts',
      '.github/workflows/test-durable-streams.yml',
    ]) {
      expect(streams(file), file).toEqual({ redis: true, valkey: true });
    }
    expect(streams('stores/mysql/src/index.ts')).toEqual({ redis: false, valkey: false });
  });

  test('docs-only edits inside packages start no suites', () => {
    const { flags } = route({ changedFiles: ['packages/core/README.md', 'stores/pg/CHANGELOG.md'] });

    expect(Object.values(flags).some(Boolean)).toBe(false);
  });

  test('splits Studio E2E from registry/CLI/packaging E2E', () => {
    const studioOnly = route({ changedFiles: ['packages/playground-ui/src/domains/agents/index.tsx'] });
    expect(studioOnly.flags).toMatchObject({
      studio_e2e_changed: true,
      e2e_changed: false,
      experiment_worker_e2e_changed: false,
    });

    const registryOnly = route({ changedFiles: ['e2e-tests/monorepo/index.test.ts'] });
    expect(registryOnly.flags).toMatchObject({
      e2e_changed: true,
      studio_e2e_changed: false,
    });

    const localRegistrySetup = route({ changedFiles: ['e2e-tests/_local-registry-setup/verdaccio.yaml'] });
    expect(localRegistrySetup.flags).toMatchObject({
      e2e_changed: true,
      experiment_worker_e2e_changed: true,
      studio_e2e_changed: false,
    });

    const mcpCoreEdit = route({ changedFiles: ['packages/core/src/mcp/index.ts'] });
    expect(mcpCoreEdit.flags).toMatchObject({
      e2e_changed: true,
      studio_e2e_changed: true,
    });

    const mcpPackageEdit = route({ changedFiles: ['packages/mcp/src/server/index.ts'] });
    expect(mcpPackageEdit.flags).toMatchObject({
      studio_e2e_changed: true,
    });

    const serverEdit = route({ changedFiles: ['packages/server/src/index.ts'] });
    expect(serverEdit.flags).toMatchObject({
      e2e_changed: true,
      studio_e2e_changed: true,
    });
  });

  test('routes Combined Store Tests to changed/affected stores plus transitive dependent stores', () => {
    const storePackages: { id: string; name: string; dependencies: Record<string, string> }[] = [
      { id: 'libsql', name: '@mastra/libsql', dependencies: { '@mastra/pg': 'workspace:*' } },
      { id: 'mongodb', name: '@mastra/mongodb', dependencies: {} },
      { id: 'pg', name: '@mastra/pg', dependencies: {} },
      { id: 'turso', name: '@mastra/turso', dependencies: { '@mastra/libsql': 'workspace:*' } },
    ];

    const mongoOnly = route({
      changedFiles: ['stores/mongodb/src/storage/index.ts'],
      storePackages,
    });
    expect(mongoOnly.flags.stores_changed).toBe(true);
    expect(mongoOnly.selectedStores).toEqual(['mongodb']);

    const libsqlPullsTurso = route({
      changedFiles: ['stores/libsql/package.json'],
      storePackages,
    });
    expect(libsqlPullsTurso.flags.stores_changed).toBe(true);
    expect(libsqlPullsTurso.selectedStores).toEqual(['libsql', 'turso']);

    const pgPullsTransitiveDependents = route({
      changedFiles: ['stores/pg/src/storage/index.ts'],
      storePackages,
    });
    expect(pgPullsTransitiveDependents.flags.stores_changed).toBe(true);
    expect(pgPullsTransitiveDependents.selectedStores).toEqual(['libsql', 'pg', 'turso']);

    const coreHitsTwo = route({
      changedFiles: ['packages/core/src/storage/base.ts'],
      affectedTests: ['stores/mongodb/src/a.test.ts', 'stores/libsql/src/b.test.ts'],
      storePackages,
    });
    expect(coreHitsTwo.flags.stores_changed).toBe(true);
    expect(coreHitsTwo.selectedStores).toEqual(['libsql', 'mongodb', 'turso']);

    const sharedUtils = route({
      changedFiles: ['stores/_test-utils/src/index.ts'],
      storePackages,
    });
    expect(sharedUtils.flags.stores_changed).toBe(true);
    expect(sharedUtils.selectedStores).toEqual([]);

    // Live repo store discovery includes turso -> @mastra/libsql dependency.
    const liveStores = discoverStorePackages();
    expect(liveStores.find((pkg: { id: string }) => pkg.id === 'turso')?.dependencies).toHaveProperty('@mastra/libsql');
  });

  test('readDistTestPaths reads vitest.dist-tests.json from headSha when available', () => {
    const fakeGit = (...args: string[]) => {
      expect(args).toEqual(['show', 'abc123:vitest.dist-tests.json']);
      return JSON.stringify({ 'packages/core/src/from-head.test.ts': 'from PR head' });
    };
    expect(readDistTestPaths(fakeGit, 'abc123')).toEqual(['packages/core/src/from-head.test.ts']);
  });

  test('runs Build-required UNIT Test only when affected unit tests include typecheck or dist tests', () => {
    const distTestPaths = ['packages/core/src/storage/bundle.test.ts', 'packages/memory/type-tests'];

    const plainUnit = route({
      changedFiles: ['packages/core/src/agent/index.ts'],
      affectedTests: ['packages/core/src/agent/index.test.ts'],
      distTestPaths,
    });
    expect(plainUnit.hasBuildRequiredTests).toBe(false);

    const typeTest = route({
      changedFiles: ['packages/core/src/agent/index.ts'],
      affectedTests: ['packages/core/src/agent/index.test-d.ts'],
      distTestPaths,
    });
    expect(typeTest.hasBuildRequiredTests).toBe(true);

    const distFile = route({
      changedFiles: ['packages/core/src/storage/index.ts'],
      affectedTests: ['packages/core/src/storage/bundle.test.ts'],
      distTestPaths,
    });
    expect(distFile.hasBuildRequiredTests).toBe(true);

    const distDir = route({
      changedFiles: ['packages/memory/src/index.ts'],
      affectedTests: ['packages/memory/type-tests/memory.test.ts'],
      distTestPaths,
    });
    expect(distDir.hasBuildRequiredTests).toBe(true);

    const full = route({ changedFiles: [], fullSuite: true, distTestPaths });
    expect(full.hasBuildRequiredTests).toBe(true);
  });
});

describe('Prebuild test tiers', () => {
  const out = { tier: 'out' };
  const tierFiles: Record<string, { tier: string }> = {
    'packages/core/src/quiet.test.ts': out,
    'packages/core/src/quiet.e2e.test.ts': out,
    'job:store/pg': out,
    'job:memory': out,
    'job:workspace-unit/docker': out,
  };
  const tiered = (
    input: { changedFiles: string[]; affectedTests?: string[]; fullSuite?: boolean },
    fullTestsLabel = false,
  ) =>
    route({ ...input, storeNames: ['pg', 'libsql'], tiers: { tiers: { files: tierFiles }, fullTestsLabel } } as never);

  test('drops quiet files the PR does not edit, before deciding the unit shards', () => {
    const many = Array.from({ length: 300 }, (_, i) => `packages/core/src/t${i}.test.ts`);
    const result = tiered({
      changedFiles: ['packages/core/src/index.ts'],
      affectedTests: [...many, 'packages/core/src/quiet.test.ts', 'packages/core/src/quiet.e2e.test.ts'],
    });

    expect(result.unitTestFiles).not.toContain('packages/core/src/quiet.test.ts');
    expect(result.e2eTestFiles).toEqual([]);
    expect(result.unitShards).toEqual([1]);
    expect(result.tiers.droppedFiles).toEqual([
      'packages/core/src/quiet.test.ts',
      'packages/core/src/quiet.e2e.test.ts',
    ]);
  });

  test('keeps a quiet file the PR edits', () => {
    const result = tiered({
      changedFiles: ['packages/core/src/quiet.test.ts'],
      affectedTests: ['packages/core/src/quiet.test.ts'],
    });

    expect(result.unitTestFiles).toEqual(['packages/core/src/quiet.test.ts']);
  });

  test('turns a gate off when every job behind it is quiet and untouched', () => {
    const memory = tiered({
      changedFiles: ['packages/core/src/index.ts'],
      affectedTests: ['packages/memory/integration-tests/a.test.ts'],
    });
    expect(memory.flags.memory_changed).toBe(false);
    expect(memory.tiers.skippedJobs).toContain('job:memory');

    // libsql is not tiered out, so the store workflow still starts and skips only pg.
    const stores = tiered({ changedFiles: ['stores/_test-utils/src/index.ts'] });
    expect(stores.flags.stores_changed).toBe(true);
  });

  test('a quiet job still runs when the PR edits its own paths', () => {
    const result = tiered({ changedFiles: ['packages/memory/src/index.ts'] });

    expect(result.flags.memory_changed).toBe(true);
    expect(result.tiers.skippedJobs).not.toContain('job:memory');
  });

  test('skips quiet workspace packages but keeps the full list for the cloud tests', () => {
    const result = tiered({
      changedFiles: ['packages/core/src/index.ts', 'workspaces/s3/src/index.ts'],
      affectedTests: ['workspaces/docker/src/a.test.ts', 'workspaces/s3/src/a.test.ts'],
    });

    expect(result.workspaceSelection.packages).toEqual(expect.arrayContaining(['docker', 's3']));
    expect(result.workspaceUnitRun).toEqual(['s3']);
    expect(result.workspaceDockerRun).toEqual(['s3']);
    expect(result.flags.workspaces_changed).toBe(true);
  });

  test('the full-tests label and the full suite run everything', () => {
    const input = { changedFiles: ['packages/core/src/index.ts'], affectedTests: ['packages/core/src/quiet.test.ts'] };

    expect(tiered(input, true).unitTestFiles).toEqual(['packages/core/src/quiet.test.ts']);
    expect(tiered(input, true).tiers.skippedJobs).toEqual([]);
    expect(tiered({ ...input, fullSuite: true }).tiers.skippedJobs).toEqual([]);
  });

  test('the full-tests label starts Mastra Code E2E and workspace tests for a core-only PR', () => {
    const coreOnly = { changedFiles: ['packages/core/src/index.ts'], affectedTests: ['workspaces/s3/src/a.test.ts'] };

    expect(tiered(coreOnly).flags).toMatchObject({ mastracode_e2e_changed: false, workspaces_changed: false });
    const labeled = tiered(coreOnly, true);
    expect(labeled.flags).toMatchObject({ mastracode_e2e_changed: true, workspaces_changed: true });
    expect(labeled.workspaceUnitRun).toEqual(['s3']);
  });

  test('the E2E workflow still starts for npm import when every tiered E2E job is quiet', () => {
    const e2eJobs = Object.fromEntries(
      [
        'monorepo',
        'kitchen-sink',
        'deployers',
        'create-mastra',
        'commonjs',
        'no-bundling',
        'mcp-compat',
        'client-js',
        'type-check',
      ].map(name => [`job:e2e/${name}`, out]),
    );
    const result = route({
      changedFiles: ['packages/core/src/mcp/index.ts'],
      tiers: { tiers: { files: { ...tierFiles, ...e2eJobs } }, fullTestsLabel: false },
    } as never);

    expect(result.tiers.skippedJobs).toContain('job:e2e/mcp-compat');
    expect(result.flags.e2e_changed).toBe(true);
  });

  test('turns stores_changed off when the only affected store is quiet and untouched', () => {
    const result = tiered({
      changedFiles: ['packages/core/src/storage/base.ts'],
      affectedTests: ['stores/pg/src/storage/index.test.ts'],
    });
    expect(result.flags.stores_changed).toBe(false);
    expect(result.selectedStores).toEqual([]);
  });

  test('the E2E registry publishes for registry-backed and experiment runs, and skips Studio-only runs', () => {
    // npm import is not tiered and needs the registry, so neither publish-e2e-registry nor
    // e2e-light may depend on skip_jobs. Studio-only runs (e2e-kitchen-sink) don't need the
    // registry and skip publishing it.
    const workflow = parse(readFileSync(new URL('../workflows/e2e-tests.yml', import.meta.url), 'utf8'));
    type Job = { needs?: string | string[]; if?: string; steps: { name?: string; if?: string }[] };
    const jobs = workflow.jobs as Record<string, Job>;
    const consumers = Object.entries(jobs)
      .filter(([, job]) => [job.needs ?? []].flat().includes('publish-e2e-registry'))
      .map(([name]) => name);

    expect(consumers).toContain('e2e-light');
    expect(consumers).not.toContain('e2e-kitchen-sink');
    expect(jobs['e2e-light'].if).toContain('inputs.run_registry_e2e');
    expect(jobs['e2e-light'].if).not.toContain('skip_jobs');
    expect(jobs['e2e-kitchen-sink'].if).toContain('inputs.run_studio_e2e');
    const npmImport = jobs['e2e-light'].steps.filter(step => step.name?.startsWith('E2E npm import'));
    expect(npmImport).toHaveLength(2);
    for (const step of npmImport) expect(step.if ?? '').not.toContain('skip_jobs');
    expect(jobs['publish-e2e-registry'].if?.trim()).toBe(
      '${{ inputs.run_registry_e2e || inputs.experiment_worker_e2e_changed }}',
    );
    expect(jobs['publish-e2e-registry'].if).not.toContain('skip_jobs');
  });

  // Suites that share a runner must not share a time budget: every step has its own timeout and
  // the job allows all of them, so a stalled build or suite can't run out the clock on the suites
  // after it. npm import needs no build, so it runs before Build.
  test.each([
    ['e2e-tests.yml', 'e2e-light'],
    ['mastracode-e2e.yml', 'mastracode-e2e'],
  ])('%s %s gives every step its own budget', (file, jobId) => {
    type Step = { name?: string; uses?: string; 'timeout-minutes'?: number };
    const workflow = parse(readFileSync(new URL(`../workflows/${file}`, import.meta.url), 'utf8'));
    const job = workflow.jobs[jobId] as { 'timeout-minutes': number; steps: Step[] };
    const unbounded = job.steps.filter(step => !step['timeout-minutes']).map(step => step.name ?? step.uses);
    expect(unbounded).toEqual([]);
    const total = job.steps.reduce((sum, step) => sum + (step['timeout-minutes'] ?? 0), 0);
    expect(job['timeout-minutes']).toBeGreaterThanOrEqual(total);
    if (jobId === 'e2e-light') {
      const names = job.steps.map(step => step.name);
      expect(names).toContain('E2E npm import');
      expect(names).toContain('Build');
      expect(names.indexOf('E2E npm import')).toBeLessThan(names.indexOf('Build'));
    }
  });

  // A failed shared Build (or registry download) skips every suite after it, selected or tiered
  // out alike, so each selected suite gets a step that fails in its name: the tier updater then
  // records the prerequisite failure for that suite only, and tiered-out suites stay skipped.
  test('a failed Build or registry download fails each selected light suite by name', () => {
    type Step = { name?: string; if?: string; run?: string };
    const workflow = parse(readFileSync(new URL('../workflows/e2e-tests.yml', import.meta.url), 'utf8'));
    const steps = (workflow.jobs['e2e-light'] as { steps: Step[] }).steps;
    const names = steps.map(step => step.name);
    const gated = steps.filter(
      step => step.name?.endsWith(': install e2e test dependencies') && step.if?.includes('skip_jobs'),
    );
    expect(gated.length).toBeGreaterThanOrEqual(4);
    for (const install of steps.filter(
      step => /^E2E .+: install /.test(step.name ?? '') && step.if?.includes('skip_jobs'),
    )) {
      const label = /^E2E (.+?): /.exec(install.name!)![1];
      const key = /'(job:e2e\/[\w-]+)'/.exec(install.if!)![1];
      const blocked = steps.find(step => step.name === `E2E ${label}: not run, a prerequisite failed`);
      expect(blocked, label).toBeDefined();
      expect(names.indexOf(blocked!.name)).toBeGreaterThan(names.indexOf('Build'));
      expect(blocked!.if).toContain('!cancelled()');
      expect(blocked!.if).toContain(`!contains(fromJSON(inputs.skip_jobs), '${key}')`);
      expect(blocked!.if).toContain("steps.build.outcome != 'success'");
      expect(blocked!.if).toContain("steps.registry.outcome != 'success'");
      expect(blocked!.run).toMatch(/exit 1/);
    }
    // npm import doesn't need the build, so it has no such step.
    expect(names.some(name => name?.startsWith('E2E npm import: not run'))).toBe(false);
  });

  test('without tiers nothing is dropped', () => {
    const result = route({
      changedFiles: ['packages/core/src/index.ts'],
      affectedTests: ['packages/core/src/quiet.test.ts'],
    });

    expect(result.unitTestFiles).toEqual(['packages/core/src/quiet.test.ts']);
    expect(result.tiers.skippedJobs).toEqual([]);
  });
});

// Lines kept apart so the branch and main edits merge without a conflict.
const lockfile = (a: number, b: number) => `a: ${a}\n${'pad: 0\n'.repeat(5)}b: ${b}\n`;

describe('PR lockfile diff', () => {
  test('ignores lockfile changes main made after the branch point when the merge commit is checked out', () => {
    const repo = mkdtempSync(join(tmpdir(), 'lockfile-diff-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
        cwd: repo,
        encoding: 'utf-8',
      });
    const commit = (text: string, message: string) => {
      writeFileSync(join(repo, 'pnpm-lock.yaml'), text);
      git('commit', '-qam', message);
      return git('rev-parse', 'HEAD').trim();
    };
    try {
      git('init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'pnpm-lock.yaml'), lockfile(1, 1));
      git('add', '.');
      git('commit', '-qm', 'branch point');
      git('checkout', '-qb', 'pr');
      const headSha = commit(lockfile(2, 1), 'pr bumps a');
      git('checkout', '-q', 'main');
      const baseSha = commit(lockfile(1, 2), 'main bumps b');
      // actions/checkout on pull_request checks out the merge of the PR into main.
      git('merge', '-q', '--no-edit', 'pr');

      expect(readFileSync(join(repo, 'pnpm-lock.yaml'), 'utf-8')).toBe(lockfile(2, 2));
      expect(diffLockfiles(git, { baseSha, headSha, changedFiles: ['pnpm-lock.yaml'] })).toEqual({
        baseLockfile: lockfile(1, 1),
        headLockfile: lockfile(2, 1),
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Deployer E2E coverage', () => {
  type Step = { name?: string; run?: string };
  const workflow = parse(readFileSync(new URL('../workflows/prebuild.yml', import.meta.url), 'utf8'));
  const guard = (workflow.jobs['deployer-e2e-coverage'] as { steps: Step[] }).steps.find(
    step => step.name === 'Require monorepo E2E changes alongside deployer changes',
  )!;

  function withRepo(run: (repo: string, git: (...args: string[]) => string) => void) {
    const repo = mkdtempSync(join(tmpdir(), 'deployer-e2e-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
        cwd: repo,
        encoding: 'utf-8',
      });
    try {
      git('init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'README.md'), 'base\n');
      git('add', '.');
      git('commit', '-qm', 'branch point');
      run(repo, git);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  function write(repo: string, git: (...args: string[]) => string, file: string, text: string) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
    git('add', file);
  }

  function runGuard(repo: string, env: { BASE_SHA: string; HEAD_SHA: string }) {
    try {
      execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', guard.run!], {
        cwd: repo,
        env: { ...process.env, ...env },
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  }

  test('passes a PR whose E2E test the base branch also landed', () => {
    withRepo((repo, git) => {
      git('checkout', '-qb', 'pr');
      write(repo, git, 'packages/deployer/src/build.ts', 'change\n');
      write(repo, git, 'e2e-tests/monorepo/monorepo.test.ts', 'same test\n');
      git('commit', '-qm', 'pr');
      const headSha = git('rev-parse', 'HEAD').trim();
      git('checkout', '-q', 'main');
      write(repo, git, 'e2e-tests/monorepo/monorepo.test.ts', 'same test\n');
      git('commit', '-qm', 'main lands the same test');
      const baseSha = git('rev-parse', 'HEAD').trim();
      // actions/checkout on pull_request checks out the merge of the PR into the base branch.
      git('merge', '-q', '--no-edit', 'pr');

      expect(git('diff', '--name-only', 'HEAD^1', 'HEAD')).not.toContain('e2e-tests/');
      expect(runGuard(repo, { BASE_SHA: baseSha, HEAD_SHA: headSha })).toBe(0);
    });
  });

  test('fails a PR that changes the deployer without an E2E test', () => {
    withRepo((repo, git) => {
      git('checkout', '-qb', 'pr');
      write(repo, git, 'packages/deployer/src/build.ts', 'change\n');
      git('commit', '-qm', 'pr');
      const headSha = git('rev-parse', 'HEAD').trim();
      git('checkout', '-q', 'main');
      const baseSha = git('rev-parse', 'HEAD').trim();

      expect(runGuard(repo, { BASE_SHA: baseSha, HEAD_SHA: headSha })).toBe(1);
    });
  });
});

describe('Grouped container store tests', () => {
  // Stores that share a runner must not share a time budget: every step has its own timeout and
  // the job allows all of them, so a store that stalls to its cap can't run out the clock on the
  // stores after it, whose steps would then be cancelled without a result.
  test('test-combined-stores.yml test-grouped gives every step its own budget', () => {
    type Step = { name?: string; uses?: string; 'timeout-minutes'?: number };
    const workflow = parse(readFileSync(new URL('../workflows/test-combined-stores.yml', import.meta.url), 'utf8'));
    const job = workflow.jobs['test-grouped'] as { 'timeout-minutes': number; steps: Step[] };
    const unbounded = job.steps.filter(step => !step['timeout-minutes']).map(step => step.name ?? step.uses);
    expect(unbounded).toEqual([]);
    const total = job.steps.reduce((sum, step) => sum + (step['timeout-minutes'] ?? 0), 0);
    expect(job['timeout-minutes']).toBeGreaterThanOrEqual(total);
  });

  // The DuckDB vector tests run `INSTALL vss`, which downloads the extension when DuckDB's extension
  // directory is empty. A stalled download takes DuckDB about 120 s to give up, past the tests' 60 s
  // hook timeout, so the light-store tests must find the extension already installed.
  test('test-combined-stores.yml test-light restores the DuckDB extension directory before the store tests', () => {
    type Step = { name?: string; uses?: string; if?: string; with?: Record<string, string> };
    const workflow = parse(readFileSync(new URL('../workflows/test-combined-stores.yml', import.meta.url), 'utf8'));
    const steps = (workflow.jobs['test-light'] as { steps: Step[] }).steps;
    const cacheIndex = steps.findIndex(
      step => step.uses?.startsWith('actions/cache@') && step.with?.path === '~/.duckdb/extensions',
    );
    const testsIndex = steps.findIndex(step => step.name === 'Run light store tests');
    expect(cacheIndex).toBeGreaterThan(-1);
    expect(testsIndex).toBeGreaterThan(cacheIndex);
    const cache = steps[cacheIndex]!;
    // Keyed on the installed DuckDB version, so a DuckDB upgrade fetches the matching extension.
    expect(cache.with?.key).toContain('steps.duckdb.outputs.version');
    const versionIndex = steps.findIndex(step => (step as { id?: string }).id === 'duckdb');
    expect(versionIndex).toBeGreaterThan(-1);
    expect(versionIndex).toBeLessThan(cacheIndex);
  });
});
