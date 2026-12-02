import { FactorySandbox } from '@mastra/core/workspace';
import type {
  FactorySandboxBuild,
  FactorySandboxBuildStart,
  FactorySandboxBuilds,
  FactorySandboxContext,
} from '@mastra/core/workspace';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveSandboxEnv, sandboxBuildContext } from '../sandbox/sandbox-env.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { resolveProjectEnvironment } from '../workspace.js';
import { checkEnvironmentBuild } from './build-workflow.js';
import {
  BUILD_START_LEASE_MS,
  environmentBuildContext,
  environmentBuildInputs,
  MAX_BUILD_WAIT_MS,
  redactCredentials,
  runEnvironmentBuild,
  UNRESOLVED_BUILD_START_TIMEOUT_MS,
} from './build.js';
import type { EnvironmentBuildDeps, EnvironmentBuildTrigger } from './build.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

const heads = vi.hoisted(() => ({ byBranch: new Map<string, string>() }));
vi.mock('../integrations/github/commits.js', () => ({
  getBranchHead: vi.fn(async (_github: unknown, input: { repository: { slug: string }; branch: string }) => {
    const sha = heads.byBranch.get(`${input.repository.slug}@${input.branch}`);
    if (!sha) throw new Error(`no head for ${input.repository.slug}@${input.branch}`);
    return sha;
  }),
}));

type Settings = Record<string, unknown>;

class BuildingSandbox extends FactorySandbox<Settings> {
  readonly provider = 'recording';
  readonly starts: Array<{ ctx: FactorySandboxContext; settings: Settings }> = [];
  readonly gets: string[] = [];
  statusOf: (buildId: string) => FactorySandboxBuild['status'] = () => 'ready';
  startError: Error | undefined;
  /** Runs before the next `start` call only: await to hold that start open, throw to fail it. */
  readonly beforeStart: Array<() => Promise<void>> = [];
  /** What `list` reports: the provider's build history. */
  listed: FactorySandboxBuild[] = [];
  readonly builds: FactorySandboxBuilds<Settings> = {
    start: async (ctx, settings): Promise<FactorySandboxBuildStart> => {
      await this.beforeStart.shift()?.();
      if (this.startError) throw this.startError;
      this.starts.push({ ctx, settings });
      return { buildId: `build-${this.starts.length}`, status: 'building', templateId: `tpl-${this.starts.length}` };
    },
    get: async (_ctx, _settings, buildId): Promise<FactorySandboxBuild> => {
      this.gets.push(buildId);
      return { buildId, status: this.statusOf(buildId) };
    },
    list: async () => this.listed,
  };
  create(): never {
    throw new Error('not used');
  }
}

class PlainSandbox extends FactorySandbox<Settings> {
  readonly provider = 'plain';
  create(): never {
    throw new Error('not used');
  }
}

async function seedProject(seed: FactoryStorageTestSeed, slugs: string[]) {
  const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
  await seed.projects.update({ orgId: 'org-1', id: project.id, input: { sandboxSettings: { cpuCount: 2 } } });
  const github = seed.sourceControl.forIntegration('github');
  const installation = await github.installations.upsert({
    orgId: 'org-1',
    connectedByUserId: 'user-1',
    externalId: 'gh-1',
  });
  const connection = await github.connections.create({
    orgId: 'org-1',
    factoryProjectId: project.id,
    installationId: installation.id,
    createdByUserId: 'user-1',
  });
  for (const [index, slug] of slugs.entries()) {
    const repository = await github.repositories.upsert({
      orgId: 'org-1',
      input: { installationId: installation.id, externalId: `repo-${index}`, slug, defaultBranch: 'main' },
    });
    await github.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
    });
  }
  return { project, github };
}

/** Records `buildId` as the last build, ready on `heads` with the project's current template inputs. */
async function recordBuild(
  seed: FactoryStorageTestSeed,
  projectId: string,
  buildId: string,
  heads: Record<string, string>,
) {
  const project = await seed.projects.getById({ id: projectId });
  const environment = await resolveProjectEnvironment(seed.sourceControl.forIntegration('github'), project!);
  const { buildEnvRevision } = sandboxBuildContext(
    await resolveSandboxEnv(seed.sandboxEnvs, { orgId: 'org-1', projectId }),
  );
  await seed.projects.update({
    orgId: 'org-1',
    id: projectId,
    input: {
      lastBuildId: buildId,
      activeTemplateHeads: heads,
      lastBuildInputs: environmentBuildInputs(environment, buildEnvRevision),
    },
  });
}

/** The project storage methods a build uses, bound to `seed` so a test can replace one. */
function projectsWith(seed: FactoryStorageTestSeed): EnvironmentBuildDeps['projects'] {
  const projects = seed.projects;
  return {
    getById: args => projects.getById(args),
    claimBuildAttempt: args => projects.claimBuildAttempt(args),
    claimBuildStart: args => projects.claimBuildStart(args),
    renewBuildStart: args => projects.renewBuildStart(args),
    releaseBuildStart: args => projects.releaseBuildStart(args),
    pinActiveTemplate: args => projects.pinActiveTemplate(args),
  };
}

function depsFor(
  seed: FactoryStorageTestSeed,
  sandbox: FactorySandbox | undefined,
  now: () => Date,
): EnvironmentBuildDeps {
  return {
    sandbox,
    projects: seed.projects,
    sourceControl: {
      storage: seed.sourceControl.forIntegration('github'),
      versionControl: {
        getRepositoryAccess: async () => ({ token: 'ghs_x', cloneUrl: 'https://github.com/x/y' }) as never,
      },
    },
    sandboxEnvs: seed.sandboxEnvs,
    now,
  };
}

describe('runEnvironmentBuild', () => {
  let seed: FactoryStorageTestSeed;
  let clock: Date;
  const now = () => clock;

  beforeEach(async () => {
    seed = await createFactoryStorageForTests();
    clock = new Date('2026-10-08T12:00:00Z');
    heads.byBranch.clear();
    heads.byBranch.set('acme/api@main', SHA_A);
    heads.byBranch.set('acme/web@main', SHA_B);
  });

  it('is unavailable without a builds capability or a source control', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    await expect(
      runEnvironmentBuild(depsFor(seed, new PlainSandbox(), now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toEqual({ outcome: 'unavailable', reason: 'no_builds' });
    await expect(
      runEnvironmentBuild(
        { ...depsFor(seed, new BuildingSandbox(), now), sourceControl: undefined },
        { projectId: project.id, trigger: 'manual' },
      ),
    ).resolves.toEqual({ outcome: 'unavailable', reason: 'no_source_control' });
  });

  it('skips a project with no environment repositories', async () => {
    const { project } = await seedProject(seed, []);
    await expect(
      runEnvironmentBuild(depsFor(seed, new BuildingSandbox(), now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toEqual({ outcome: 'skipped', reason: 'no_environment' });
    await expect(
      runEnvironmentBuild(depsFor(seed, new BuildingSandbox(), now), { projectId: 'missing', trigger: 'manual' }),
    ).resolves.toEqual({ outcome: 'skipped', reason: 'no_environment' });
  });

  it('starts a manual build with the session-shaped context and records the attempt', async () => {
    const { project } = await seedProject(seed, ['acme/api', 'acme/web']);
    const sandbox = new BuildingSandbox();

    const result = await runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' });

    expect(result).toEqual({
      outcome: 'started',
      buildId: 'build-1',
      templateId: 'tpl-1',
      heads: { 'acme/api': SHA_A, 'acme/web': SHA_B },
    });
    expect(sandbox.starts).toHaveLength(1);
    const { ctx, settings } = sandbox.starts[0]!;
    expect(settings).toEqual({ cpuCount: 2 });
    expect(ctx.sessionId).toBe(`environment-build:${project.id}`);
    expect(ctx.sandboxId).toBeUndefined();
    expect(ctx.repos).toHaveLength(2);
    expect(ctx.continueOnSetupFailure).toBe(true);
    expect(ctx.workingDirectory).toBeUndefined();
    await expect(ctx.resolveHead?.('https://github.com/acme/api.git')).resolves.toBe(SHA_A);
    await expect(ctx.resolveHead?.('https://github.com/other/repo.git')).resolves.toBeUndefined();
    const stored = await seed.projects.getById({ id: project.id });
    expect(stored?.lastBuildId).toBe('build-1');
    expect(stored?.lastBuildHeads).toEqual(expect.objectContaining({ 'acme/api': SHA_A }));
    expect(stored?.lastBuildAttemptedAt?.toISOString()).toBe(clock.toISOString());
    expect(stored?.activeTemplateId).toBeNull();
  });

  it('skips a schedule when the last build is ready and no head moved, builds when one did', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    await recordBuild(seed, project.id, 'build-0', { 'acme/api': SHA_A });

    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toEqual({ outcome: 'skipped', reason: 'unchanged' });
    expect(sandbox.gets).toEqual(['build-0']);
    expect(sandbox.starts).toHaveLength(0);

    heads.byBranch.set('acme/api@main', SHA_B);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-1', heads: { 'acme/api': SHA_B } });
  });

  it('rebuilds on schedule when a template input changed even though no head moved', async () => {
    const { project, github } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    const [link] = await github.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: project.id });
    const edits = [
      () => seed.projects.update({ orgId: 'org-1', id: project.id, input: { sandboxSettings: { cpuCount: 4 } } }),
      () => seed.projects.update({ orgId: 'org-1', id: project.id, input: { workspaceSetupCommand: 'make' } }),
      () =>
        github.projectRepositories.update({ orgId: 'org-1', id: link!.id, input: { setupCommand: 'pnpm install' } }),
    ];
    for (const [index, edit] of edits.entries()) {
      await recordBuild(seed, project.id, `build-ready-${index}`, { 'acme/api': SHA_A });
      await edit();
      await expect(
        runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
      ).resolves.toMatchObject({ outcome: 'started' });
    }
    expect(sandbox.starts).toHaveLength(edits.length);
  });

  it('rebuilds on schedule after a Build variable edit, never after a Runtime-only edit', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    const set = (name: string, value: string, appliesTo: 'build' | 'runtime' | 'both') =>
      seed.sandboxEnvs.set('org-1', project.id, { name, value, appliesTo }, 'user-1');
    await set('PROOF_BUILD', 'b1', 'build');
    await recordBuild(seed, project.id, 'build-ready-0', { 'acme/api': SHA_A });

    await set('RUNTIME_ONLY', 'r1', 'runtime');
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toEqual({ outcome: 'skipped', reason: 'unchanged' });

    await set('PROOF_BUILD', 'b2', 'build');
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'started' });
    const { buildRevision } = (await seed.sandboxEnvs.revisions('org-1', project.id))!;
    expect(sandbox.starts[0]!.ctx).toMatchObject({ buildEnv: { PROOF_BUILD: 'b2' }, buildEnvRevision: buildRevision });
    expect(sandbox.starts[0]!.ctx.buildEnv).not.toHaveProperty('RUNTIME_ONLY');
  });

  it('fingerprints the build revision only when there is one, and never a value', () => {
    const environment = { settings: {}, repos: [] } as unknown as Parameters<typeof environmentBuildInputs>[0];
    expect(environmentBuildInputs(environment, undefined)).toBe(environmentBuildInputs(environment));
    expect(environmentBuildInputs(environment, 'rev-a')).not.toBe(environmentBuildInputs(environment));
    expect(environmentBuildInputs(environment, 'rev-a')).not.toBe(environmentBuildInputs(environment, 'rev-b'));
  });

  it('rebuilds on schedule when the last build failed or is unknown to the provider', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { lastBuildId: 'build-0', activeTemplateHeads: { 'acme/api': SHA_A } },
    });

    for (const status of ['failed', 'unknown'] as const) {
      sandbox.statusOf = () => status;
      await expect(
        runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
      ).resolves.toMatchObject({ outcome: 'started' });
    }
    expect(sandbox.starts).toHaveLength(2);
  });

  it('manual always builds over a finished build, even with unchanged heads', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { lastBuildId: 'build-0', activeTemplateHeads: { 'acme/api': SHA_A } },
    });

    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toMatchObject({ outcome: 'started' });
    expect(sandbox.gets).toEqual(['build-0']);
    expect(sandbox.starts).toHaveLength(1);
  });

  it('never starts a second build while the last one is still running, whatever the trigger', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    sandbox.statusOf = () => 'building';
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { lastBuildId: 'build-0' } });

    for (const trigger of ['manual', 'schedule', 'push'] as const) {
      await expect(
        runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger }),
      ).resolves.toMatchObject({ outcome: 'skipped', reason: 'in_progress', buildId: 'build-0' });
    }
    expect(sandbox.starts).toEqual([]);
  });

  it('builds again once a build the provider still reports pending has outlived the workflow wait', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    sandbox.statusOf = () => 'pending';
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { lastBuildId: 'build-0', lastBuildAttemptedAt: clock },
    });

    clock = new Date(clock.getTime() + MAX_BUILD_WAIT_MS - 1);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'skipped', reason: 'in_progress', buildId: 'build-0' });

    clock = new Date(clock.getTime() + 1);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'started' });
    expect(sandbox.starts).toHaveLength(1);
  });

  it('debounces pushes on the leading edge and lets the first push in the next window build', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { buildPushDebounceMinutes: 10 } });

    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'push' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-1' });
    clock = new Date(clock.getTime() + 5 * 60_000);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'push' }),
    ).resolves.toEqual({ outcome: 'skipped', reason: 'debounced' });
    expect(sandbox.starts).toHaveLength(1);

    // Outside the window the claim wins again, and with a ready build on
    // unchanged heads the push still has nothing to do.
    clock = new Date(clock.getTime() + 6 * 60_000);
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { activeTemplateHeads: { 'acme/api': SHA_A } },
    });
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'push' }),
    ).resolves.toEqual({ outcome: 'skipped', reason: 'unchanged' });
    expect(sandbox.gets).toEqual(['build-1']);

    heads.byBranch.set('acme/api@main', SHA_B);
    clock = new Date(clock.getTime() + 11 * 60_000);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'push' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-2' });
    const stored = await seed.projects.getById({ id: project.id });
    expect(stored?.lastBuildAttemptedAt?.toISOString()).toBe(clock.toISOString());
  });

  it('builds for a started session only when a head moved, inside the window pushes share', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { buildPushDebounceMinutes: 60 } });
    const run = (trigger: 'session' | 'push') =>
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger });

    await expect(run('session')).resolves.toMatchObject({ outcome: 'started', buildId: 'build-1' });
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { activeTemplateHeads: { 'acme/api': SHA_A } },
    });

    // A head moved, but the session's build opened the window for sessions and pushes alike.
    heads.byBranch.set('acme/api@main', SHA_B);
    clock = new Date(clock.getTime() + 30 * 60_000);
    await expect(run('session')).resolves.toEqual({ outcome: 'skipped', reason: 'debounced' });
    await expect(run('push')).resolves.toEqual({ outcome: 'skipped', reason: 'debounced' });

    // Outside the window an unchanged head still builds nothing, and leaves the window open.
    heads.byBranch.set('acme/api@main', SHA_A);
    clock = new Date(clock.getTime() + 31 * 60_000);
    await expect(run('session')).resolves.toEqual({ outcome: 'skipped', reason: 'unchanged' });
    expect(sandbox.starts).toHaveLength(1);

    heads.byBranch.set('acme/api@main', SHA_B);
    await expect(run('session')).resolves.toMatchObject({ outcome: 'started', buildId: 'build-2' });
  });

  it('reports a provider failure with credentials redacted and the attempt recorded', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    sandbox.startError = new Error('clone https://x-access-token:ghs_secret@github.com/acme/api.git failed');

    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toEqual({ outcome: 'failed', reason: 'clone https://***@github.com/acme/api.git failed' });
    const stored = await seed.projects.getById({ id: project.id });
    expect(stored?.lastBuildId).toBeNull();
    expect(stored?.lastBuildAttemptedAt?.toISOString()).toBe(clock.toISOString());
  });

  it('clears a stale ready build id when a manual build fails, so the next schedule rebuilds', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { lastBuildId: 'build-old', activeTemplateId: 'tpl-old', activeTemplateHeads: { 'acme/api': SHA_A } },
    });
    sandbox.startError = new Error('quota exceeded');
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toEqual({ outcome: 'failed', reason: 'quota exceeded' });
    expect((await seed.projects.getById({ id: project.id }))?.lastBuildId).toBeNull();

    // Without the clear, the old ready build and unchanged heads would read as `unchanged`.
    sandbox.startError = undefined;
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-1' });
    expect(sandbox.gets).toEqual(['build-old']);
  });

  it('starts one build when manual, schedule and push runs overlap', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { buildOnPushEnabled: true } });
    const sandbox = new BuildingSandbox();
    let release!: () => void;
    sandbox.beforeStart.push(() => new Promise<void>(resolve => (release = resolve)));
    const deps = depsFor(seed, sandbox, now);

    const first = runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const overlapping = await Promise.all(
      (['manual', 'schedule', 'push'] as const).map(trigger =>
        runEnvironmentBuild(deps, { projectId: project.id, trigger }),
      ),
    );
    release();

    expect(await first).toMatchObject({ outcome: 'started', buildId: 'build-1' });
    expect(overlapping).toEqual([
      { outcome: 'skipped', reason: 'starting' },
      { outcome: 'skipped', reason: 'starting' },
      { outcome: 'skipped', reason: 'starting' },
    ]);
    expect(sandbox.starts).toHaveLength(1);
    sandbox.statusOf = () => 'building';
    expect(await runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' })).toMatchObject({
      outcome: 'skipped',
      reason: 'in_progress',
      buildId: 'build-1',
    });
  });

  it('never lets an older failing start clear a newer build', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    let failOlder!: (error: Error) => void;
    sandbox.beforeStart.push(() => new Promise<void>((_resolve, reject) => (failOlder = reject)));
    const deps = depsFor(seed, sandbox, now);

    const older = runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' });
    await vi.waitFor(() => expect(failOlder).toBeTypeOf('function'));
    // The older run stalls past its lease, so a newer run takes over and starts.
    clock = new Date(clock.getTime() + 11 * 60_000);
    expect(await runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' })).toMatchObject({
      outcome: 'started',
      buildId: 'build-1',
    });
    failOlder(new Error('provider timed out'));

    expect(await older).toEqual({ outcome: 'failed', reason: 'provider timed out' });
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({
      lastBuildId: 'build-1',
      lastBuildHeads: { 'acme/api': SHA_A },
    });
  });

  it('keeps a started build when anything after the provider start fails', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    const deps = {
      ...depsFor(seed, sandbox, now),
      logger: {
        info: (msg: string) => {
          if (msg === 'environment build started') throw new Error('log sink down');
        },
      },
    };

    expect(await runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' })).toMatchObject({
      outcome: 'started',
      buildId: 'build-1',
    });
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({ lastBuildId: 'build-1' });
    sandbox.statusOf = () => 'building';
    expect(await runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' })).toMatchObject({
      outcome: 'skipped',
      reason: 'in_progress',
    });
  });

  it('keeps its lease while a slow provider start runs, so a later trigger never starts a second build', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    let finishStart!: () => void;
    sandbox.beforeStart.push(() => new Promise<void>(resolve => (finishStart = resolve)));
    const deps = { ...depsFor(seed, sandbox, now), leaseRenewMs: 5 };

    const first = runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' });
    await vi.waitFor(() => expect(finishStart).toBeTypeOf('function'));
    // The provider call outlives the lease; the live run keeps renewing it.
    clock = new Date(clock.getTime() + 11 * 60_000);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(await runEnvironmentBuild(deps, { projectId: project.id, trigger: 'schedule' })).toEqual({
      outcome: 'skipped',
      reason: 'starting',
    });
    finishStart();

    expect(await first).toMatchObject({ outcome: 'started', buildId: 'build-1' });
    expect(sandbox.starts).toHaveLength(1);
  });

  it('never hands a build to polling when its run lost the lease before the provider answered', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    let finishOlder!: () => void;
    sandbox.beforeStart.push(() => new Promise<void>(resolve => (finishOlder = resolve)));
    const deps = depsFor(seed, sandbox, now);

    const older = runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' });
    await vi.waitFor(() => expect(finishOlder).toBeTypeOf('function'));
    // The older run stalls without renewing, so its lease lapses and a newer run starts.
    clock = new Date(clock.getTime() + 11 * 60_000);
    expect(await runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' })).toMatchObject({
      outcome: 'started',
      buildId: 'build-1',
    });
    finishOlder();

    expect(await older).toEqual({ outcome: 'failed', reason: 'superseded', buildId: 'build-2' });
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({ lastBuildId: 'build-1' });
  });

  it('retries recording a started build and keeps other triggers out meanwhile', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    let writeFailures = 2;
    const projects = projectsWith(seed);
    projects.releaseBuildStart = async args => {
      if (args.changes?.lastBuildId && writeFailures-- > 0) throw new Error('database unavailable');
      return seed.projects.releaseBuildStart(args);
    };
    let retry!: () => void;
    const deps = {
      ...depsFor(seed, sandbox, now),
      projects,
      // Hold the first wait between tries open; later ones pass straight through.
      sleep: () => (retry ? Promise.resolve() : new Promise<void>(resolve => (retry = resolve))),
    };

    const first = runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' });
    await vi.waitFor(() => expect(retry).toBeTypeOf('function'));
    expect(await runEnvironmentBuild(deps, { projectId: project.id, trigger: 'schedule' })).toEqual({
      outcome: 'skipped',
      reason: 'starting',
    });
    retry();

    expect(await first).toMatchObject({ outcome: 'started', buildId: 'build-1' });
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({
      lastBuildId: 'build-1',
      lastBuildHeads: { 'acme/api': SHA_A },
    });
    expect(sandbox.starts).toHaveLength(1);
  });

  it('leaves an unrecorded build holding the lease, then finds it at the provider before building again', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    const projects = projectsWith(seed);
    projects.releaseBuildStart = async args => {
      if (args.changes?.lastBuildId) throw new Error('database unavailable');
      return seed.projects.releaseBuildStart(args);
    };
    const deps = { ...depsFor(seed, sandbox, now), projects, sleep: async () => {} };

    expect(await runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' })).toEqual({
      outcome: 'failed',
      reason: 'not_recorded',
      buildId: 'build-1',
    });
    expect(
      await runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).toEqual({
      outcome: 'skipped',
      reason: 'starting',
    });
    clock = new Date(clock.getTime() + 11 * 60_000);
    sandbox.listed = [{ buildId: 'build-1', status: 'building' }];
    for (let run = 0; run < 2; run++) {
      // Every recovery run, not only the first, finds the unrecorded build.
      expect(
        await runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
      ).toEqual({
        outcome: 'skipped',
        reason: 'in_progress',
        buildId: 'build-1',
      });
    }
    expect(sandbox.starts).toHaveLength(1);

    // Once that build is gone the start is reconciled, and a schedule builds again.
    sandbox.listed = [{ buildId: 'build-1', status: 'ready' }];
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-2' });
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({
      lastBuildId: 'build-2',
      buildStartUncertain: false,
    });
  });

  it('builds past an unrecorded build the provider still lists running once it outlived the build wait', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    const projects = projectsWith(seed);
    projects.releaseBuildStart = async args => {
      if (args.changes?.lastBuildId) throw new Error('database unavailable');
      return seed.projects.releaseBuildStart(args);
    };
    const deps = { ...depsFor(seed, sandbox, now), projects, sleep: async () => {} };
    await runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' });
    sandbox.listed = [{ buildId: 'build-1', status: 'pending' }];

    clock = new Date(clock.getTime() + 11 * 60_000);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'skipped', reason: 'in_progress', buildId: 'build-1' });
    const { buildStartUncertainSince } = (await seed.projects.getById({ id: project.id }))!;

    clock = new Date(buildStartUncertainSince!.getTime() + MAX_BUILD_WAIT_MS);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-2' });
  });

  it('ages a build stuck pending from the start the provider reports, not a later attempt', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    const startedAt = clock.toISOString();
    sandbox.statusOf = () => 'pending';
    const get = sandbox.builds.get;
    sandbox.builds.get = async (ctx, settings, buildId) => ({ ...(await get(ctx, settings, buildId)), startedAt });
    clock = new Date(clock.getTime() + MAX_BUILD_WAIT_MS);
    // A later failed read stamped a newer attempt onto the same build.
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { lastBuildId: 'build-0', lastBuildAttemptedAt: new Date(clock.getTime() - 60_000) },
    });

    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'started' });
  });

  it('gives up on an unrecorded build the provider cannot list once it outlived the build wait', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { buildOnPushEnabled: true } });
    const sandbox = new BuildingSandbox();
    delete sandbox.builds.list;
    sandbox.statusOf = () => 'building';
    const projects = projectsWith(seed);
    projects.releaseBuildStart = async args => {
      if (args.changes?.lastBuildId) throw new Error('database unavailable');
      return seed.projects.releaseBuildStart(args);
    };
    const deps = { ...depsFor(seed, sandbox, now), projects, sleep: async () => {} };

    const startedAt = clock.getTime();
    await expect(runEnvironmentBuild(deps, { projectId: project.id, trigger: 'manual' })).resolves.toMatchObject({
      outcome: 'failed',
      reason: 'not_recorded',
    });
    // The lapsed lease expired ten minutes in: that build, if it exists, started before then.
    const lapsedAt = startedAt + BUILD_START_LEASE_MS;
    const logger = { info: vi.fn() };
    const at = async (ms: number, trigger: EnvironmentBuildTrigger) => {
      clock = new Date(ms);
      return runEnvironmentBuild({ ...depsFor(seed, sandbox, now), logger }, { projectId: project.id, trigger });
    };
    // Build now included: the earlier start may still be running and cannot be reconciled yet.
    for (const [ms, trigger] of [
      [lapsedAt + 60_000, 'schedule'],
      [lapsedAt + 60_000, 'push'],
      [lapsedAt + 10 * 60_000, 'manual'],
      [lapsedAt + UNRESOLVED_BUILD_START_TIMEOUT_MS - 1, 'manual'],
    ] as const) {
      expect(await at(ms, trigger)).toEqual({ outcome: 'skipped', reason: 'unresolved' });
    }
    expect(sandbox.starts).toHaveLength(1);
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({
      buildStartUncertain: true,
      buildStartUncertainSince: new Date(lapsedAt),
    });

    // Past the wait the build is treated as failed: Build now builds and clears the mark.
    await expect(at(lapsedAt + UNRESOLVED_BUILD_START_TIMEOUT_MS, 'manual')).resolves.toMatchObject({
      outcome: 'started',
      buildId: 'build-2',
    });
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({
      lastBuildId: 'build-2',
      buildStartUncertain: false,
      buildStartUncertainSince: null,
    });
    const gaveUp = logger.info.mock.calls.filter(
      ([msg]) => msg === 'environment build gave up on an unrecorded build start',
    );
    expect(gaveUp).toEqual([
      [
        'environment build gave up on an unrecorded build start',
        { factoryProjectId: project.id, trigger: 'manual', uncertainSince: new Date(lapsedAt).toISOString() },
      ],
    ]);
    // From here the recorded build-2 governs: it is running, so a push waits for it.
    await expect(at(lapsedAt + UNRESOLVED_BUILD_START_TIMEOUT_MS + 60_000, 'push')).resolves.toMatchObject({
      outcome: 'skipped',
      reason: 'in_progress',
      buildId: 'build-2',
    });
    expect(sandbox.starts).toHaveLength(2);
  });

  it('lets a schedule or push build once an unrecorded start timed out', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { buildOnPushEnabled: true } });
    const sandbox = new BuildingSandbox();
    delete sandbox.builds.list;
    await recordBuild(seed, project.id, 'build-0', { 'acme/api': SHA_A });
    // A run took the lease and died: it may have started a build nobody recorded.
    await seed.projects.claimBuildStart({
      id: project.id,
      token: 'dead-run',
      leaseMs: BUILD_START_LEASE_MS,
      now: clock,
    });
    const lapsedAt = clock.getTime() + BUILD_START_LEASE_MS;
    heads.byBranch.set('acme/api@main', SHA_B);

    clock = new Date(lapsedAt + 60_000);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'push' }),
    ).resolves.toEqual({ outcome: 'skipped', reason: 'unresolved' });
    clock = new Date(lapsedAt + UNRESOLVED_BUILD_START_TIMEOUT_MS);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'push' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-1', heads: { 'acme/api': SHA_B } });
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({
      buildStartUncertain: false,
      lastPushBuildAt: clock,
    });
  });

  it('dates an uncertain mark stored before its timestamp by the first claim that reads it', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    delete sandbox.builds.list;
    // A mark written before `build_start_uncertain_since` existed: no date, no claim.
    await seed.storage.ops.updateMany('factory_projects', { id: project.id }, { build_start_uncertain: true });

    const firstSeen = clock.getTime();
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toEqual({ outcome: 'skipped', reason: 'unresolved' });
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({
      buildStartUncertainSince: new Date(firstSeen),
    });
    clock = new Date(firstSeen + UNRESOLVED_BUILD_START_TIMEOUT_MS - 1);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toEqual({ outcome: 'skipped', reason: 'unresolved' });
    clock = new Date(firstSeen + UNRESOLVED_BUILD_START_TIMEOUT_MS);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-1' });
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({ buildStartUncertain: false });
  });

  it('builds on a saved environment change only when a template input changed', async () => {
    const { project, github } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    const settings = () =>
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'settings' });

    // Before the first build there is no template to keep current.
    expect(await settings()).toEqual({ outcome: 'skipped', reason: 'no_template' });
    await recordBuild(seed, project.id, 'build-0', { 'acme/api': SHA_A });
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { activeTemplateId: 'tpl-0' } });

    // A new head alone is a push's business, and the check never calls GitHub.
    heads.byBranch.set('acme/api@main', SHA_B);
    const { getBranchHead } = await import('../integrations/github/commits.js');
    vi.mocked(getBranchHead).mockClear();
    expect(await settings()).toEqual({ outcome: 'skipped', reason: 'unchanged' });
    expect(getBranchHead).not.toHaveBeenCalled();
    expect(sandbox.gets).toEqual([]);

    const [link] = await github.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: project.id });
    await github.projectRepositories.update({ orgId: 'org-1', id: link!.id, input: { setupCommand: 'pnpm i' } });
    await expect(settings()).resolves.toMatchObject({
      outcome: 'started',
      buildId: 'build-1',
      heads: { 'acme/api': SHA_B },
    });
    expect(sandbox.starts.map(start => start.ctx.repos?.[0]?.setupCommand)).toEqual(['pnpm i']);

    // The same save again, while that build runs or once it is ready, builds nothing more.
    const recorded = { outcome: 'skipped', reason: 'unchanged', buildId: 'build-1', heads: { 'acme/api': SHA_B } };
    sandbox.statusOf = () => 'building';
    expect(await settings()).toEqual(recorded);
    sandbox.statusOf = () => 'ready';
    expect(await settings()).toEqual(recorded);

    // A second change that lands while the build runs waits for it, then builds.
    sandbox.statusOf = () => 'building';
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { workspaceSetupCommand: 'pnpm build' } });
    expect(await settings()).toMatchObject({ outcome: 'skipped', reason: 'in_progress', buildId: 'build-1' });
    sandbox.statusOf = () => 'ready';
    await expect(settings()).resolves.toMatchObject({ outcome: 'started', buildId: 'build-2' });
    expect(sandbox.starts).toHaveLength(2);
  });

  it('keeps the push window open when a push finds a build already running', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { buildPushDebounceMinutes: 10 } });
    const sandbox = new BuildingSandbox();
    sandbox.statusOf = () => 'building';

    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-1' });
    // The push lands commit B while the manual build runs on A.
    heads.byBranch.set('acme/api@main', SHA_B);
    clock = new Date(clock.getTime() + 60_000);
    expect(
      await runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'push' }),
    ).toMatchObject({
      outcome: 'skipped',
      reason: 'in_progress',
      buildId: 'build-1',
    });

    // A minute later the manual build is ready on A; the next push builds B.
    sandbox.statusOf = () => 'ready';
    clock = new Date(clock.getTime() + 60_000);
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'push' }),
    ).resolves.toMatchObject({ outcome: 'started', buildId: 'build-2', heads: { 'acme/api': SHA_B } });
    clock = new Date(clock.getTime() + 60_000);
    expect(await runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'push' })).toEqual({
      outcome: 'skipped',
      reason: 'debounced',
    });
  });

  it('pins a ready build whose poll never finished before deciding a schedule run has nothing to build', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    await recordBuild(seed, project.id, 'build-0', { 'acme/api': SHA_B });
    // `build-0` was built on SHA_A, but its poll died before pinning it.
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { lastBuildHeads: { 'acme/api': SHA_A }, activeTemplateId: 'tpl-old' },
    });

    expect(
      await runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).toEqual({
      outcome: 'skipped',
      reason: 'unchanged',
    });
    expect(sandbox.starts).toHaveLength(0);
    expect(await seed.projects.getById({ id: project.id })).toMatchObject({
      activeTemplateId: 'build-0',
      activeTemplateHeads: { 'acme/api': SHA_A },
    });
  });

  it('pins the repository default branch the template clones, not a link branch', async () => {
    const { project, github } = await seedProject(seed, ['acme/api']);
    const [link] = await github.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: project.id });
    await github.projectRepositories.update({ orgId: 'org-1', id: link!.id, input: { branch: 'release' } });
    heads.byBranch.set('acme/api@release', SHA_B);
    const sandbox = new BuildingSandbox();
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toMatchObject({ outcome: 'started', heads: { 'acme/api': SHA_A } });
    await expect(sandbox.starts[0]!.ctx.resolveHead!('https://github.com/acme/api.git')).resolves.toBe(SHA_A);
  });

  it('reports a head lookup failure as failed', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    heads.byBranch.clear();
    await expect(
      runEnvironmentBuild(depsFor(seed, new BuildingSandbox(), now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toEqual({ outcome: 'failed', reason: 'no head for acme/api@main' });
  });

  it('keeps tracking a running build when reading heads or its status fails', async () => {
    const { project } = await seedProject(seed, ['acme/api']);
    const sandbox = new BuildingSandbox();
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { lastBuildId: 'build-0', lastBuildHeads: { 'acme/api': SHA_A } },
    });

    heads.byBranch.clear();
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toMatchObject({ outcome: 'failed' });
    heads.byBranch.set('acme/api@main', SHA_A);
    sandbox.statusOf = () => {
      throw new Error('provider timed out');
    };
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'schedule' }),
    ).resolves.toEqual({ outcome: 'failed', reason: 'provider timed out' });

    const stored = await seed.projects.getById({ id: project.id });
    expect(stored).toMatchObject({ lastBuildId: 'build-0', lastBuildHeads: { 'acme/api': SHA_A } });
    expect(stored?.lastBuildAttemptedAt?.toISOString()).toBe(clock.toISOString());
    // A later trigger still sees the running build instead of starting a second one.
    sandbox.statusOf = () => 'building';
    await expect(
      runEnvironmentBuild(depsFor(seed, sandbox, now), { projectId: project.id, trigger: 'manual' }),
    ).resolves.toMatchObject({ outcome: 'skipped', reason: 'in_progress', buildId: 'build-0' });
    expect(sandbox.starts).toEqual([]);
  });
});

describe('environmentBuildContext', () => {
  it('serves recorded heads and mints per-repository access', async () => {
    const getRepositoryAccess = vi.fn(async () => ({ token: 't', cloneUrl: 'u' }) as never);
    const ctx = environmentBuildContext(
      { id: 'p1', orgId: 'org-1', name: 'API factory' },
      {
        factoryName: 'API factory',
        repos: [
          {
            projectRepositoryId: 'l1',
            repositoryId: 'r1',
            slug: 'acme/api',
            defaultBranch: 'main',
            position: 1,
            setupCommand: 'pnpm i',
            teardownCommand: undefined,
          },
        ],
        workspaceSetupCommand: 'pnpm build',
        workingDirectory: '/workspace',
        settings: {},
      },
      { 'acme/api': SHA_A },
      { getRepositoryAccess },
    );
    expect(ctx.sessionId).toBe('environment-build:p1');
    expect(ctx.factoryId).toBe('p1');
    expect(ctx.factoryName).toBe('API factory');
    expect(ctx.repos?.[0]?.setupCommand).toBe('pnpm i');
    expect(ctx.workspaceSetupCommand).toBe('pnpm build');
    expect(ctx.workingDirectory).toBe('/workspace');
    await ctx.repos?.[0]?.getRepositoryAccess();
    expect(getRepositoryAccess).toHaveBeenCalledWith({ orgId: 'org-1', repositoryId: 'r1' });
    await expect(ctx.resolveHead?.('git@github.com:acme/api.git')).resolves.toBe(SHA_A);
  });
});

describe('redactCredentials', () => {
  it('strips URL userinfo and GitHub token shapes', () => {
    expect(redactCredentials('https://user:ghp_abc@github.com/x and token ghs_def123 and github_pat_zzz_q')).toBe(
      'https://***@github.com/x and token *** and ***',
    );
  });
});

describe('checkEnvironmentBuild', () => {
  let seed: FactoryStorageTestSeed;
  const clock = new Date('2026-10-08T12:00:00Z');
  const now = () => clock;

  beforeEach(async () => {
    seed = await createFactoryStorageForTests();
    heads.byBranch.clear();
    heads.byBranch.set('acme/api@main', SHA_A);
  });

  /** A build started on `acme/api`, as the start step answers it. */
  function startedFor(projectId: string) {
    return {
      projectId,
      heads: { 'acme/api': SHA_A },
      started: { outcome: 'started' as const, buildId: 'build-1' },
    };
  }

  it('settles a started build as unknown, not loudly, when the project’s parent is deleted while it builds', async () => {
    const sandbox = new BuildingSandbox();
    sandbox.statusOf = () => 'building';
    const { project } = await seedProject(seed, ['acme/api']);
    const parent = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Parent' } });
    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { parentId: parent.id } });
    const deps = depsFor(seed, sandbox, now);
    const started = startedFor(project.id);

    await expect(checkEnvironmentBuild(deps, started)).resolves.toEqual({ status: 'pending' });

    await seed.projects.delete({ orgId: 'org-1', id: parent.id });

    await expect(checkEnvironmentBuild(deps, started)).resolves.toEqual({
      ...started.started,
      status: 'unknown',
      reason: expect.stringMatching(/no longer exists/),
    });
    // The refused read settled the poll; it did not read the provider again.
    expect(sandbox.gets).toEqual(['build-1']);
  });

  it('still reads a lone project’s build through to ready', async () => {
    const sandbox = new BuildingSandbox();
    const { project } = await seedProject(seed, ['acme/api']);
    const deps = depsFor(seed, sandbox, now);
    const started = startedFor(project.id);

    sandbox.statusOf = () => 'building';
    await expect(checkEnvironmentBuild(deps, started)).resolves.toEqual({ status: 'pending' });

    sandbox.statusOf = () => 'ready';
    await expect(checkEnvironmentBuild(deps, started)).resolves.toEqual({
      ...started.started,
      templateId: 'build-1',
      status: 'ready',
    });
    expect(sandbox.gets).toEqual(['build-1', 'build-1']);
  });
});
