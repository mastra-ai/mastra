import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { FactorySandbox } from '@mastra/core/workspace';
import type { FactorySandboxBuild, FactorySandboxBuilds, FactorySandboxContext } from '@mastra/core/workspace';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getBranchHead } from '../integrations/github/commits.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { BUILD_MESSAGES, EnvironmentBuildRunner } from './build-runner.js';
import {
  ensureSchedule,
  invalidCronMessage,
  probeSchedulesAvailable,
  readSchedule,
  scheduleIdFor,
} from './build-schedule.js';
import { ENVIRONMENT_BUILD_WORKFLOW_ID } from './build-workflow.js';
import type { EnvironmentBuildDeps } from './build.js';

const SHA_A = 'a'.repeat(40);

vi.mock('../integrations/github/commits.js', () => ({
  getBranchHead: vi.fn(async () => SHA_A),
}));

type Settings = Record<string, unknown>;

class BuildingSandbox extends FactorySandbox<Settings> {
  readonly provider = 'recording';
  statuses: FactorySandboxBuild['status'][] = ['building', 'ready'];
  failedError = 'boom';
  readonly gets: string[] = [];
  readonly builds: FactorySandboxBuilds<Settings> = {
    start: async () => ({ buildId: 'build-1', status: 'building', templateId: 'tpl-1' }),
    get: async (_ctx, _settings, buildId, options) => {
      // A log read (for repository results) doesn't count as a status poll.
      if (options?.logsOffset !== undefined) return { buildId, status: 'ready', logs: [] };
      this.gets.push(buildId);
      const status = this.statuses.length > 1 ? this.statuses.shift()! : this.statuses[0]!;
      return { buildId, status, templateId: 'tpl-1', ...(status === 'failed' ? { error: this.failedError } : {}) };
    },
  };
  create(): never {
    throw new Error('not used');
  }
}

async function seedProject(seed: FactoryStorageTestSeed) {
  const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Platform' } });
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
  const repository = await github.repositories.upsert({
    orgId: 'org-1',
    input: { installationId: installation.id, externalId: 'repo-0', slug: 'acme/api', defaultBranch: 'main' },
  });
  await github.projectRepositories.link({
    orgId: 'org-1',
    connectionId: connection.id,
    repositoryId: repository.id,
  });
  return project;
}

function depsFor(seed: FactoryStorageTestSeed, sandbox: FactorySandbox): EnvironmentBuildDeps {
  return {
    sandbox,
    projects: seed.projects,
    sourceControl: {
      storage: seed.sourceControl.forIntegration('github'),
      versionControl: { getRepositoryAccess: async () => ({ token: 't', cloneUrl: 'u' }) as never },
    },
  };
}

function bootMastra(runner: EnvironmentBuildRunner) {
  return new Mastra({
    logger: false,
    storage: new InMemoryStore({ id: 'build-schedule-test' }),
    workflows: { [ENVIRONMENT_BUILD_WORKFLOW_ID]: runner.workflow },
    notifications: { dispatch: { enabled: false } },
  });
}

describe('factory-environment-build workflow', () => {
  let seed: FactoryStorageTestSeed;

  beforeEach(async () => {
    seed = await createFactoryStorageForTests();
  });

  it('answers the start outcome before the poll finishes, then pins the active template once ready', async () => {
    const project = await seedProject(seed);
    const sandbox = new BuildingSandbox();
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), {
      getMastra: () => mastra,
      sleep: () => gate,
    });
    mastra = bootMastra(runner);

    const outcome = await runner.start(project.id, 'manual');

    expect(outcome).toEqual({
      outcome: 'started',
      buildId: 'build-1',
      templateId: 'tpl-1',
      heads: { 'acme/api': SHA_A },
    });
    expect((await seed.projects.getById({ id: project.id }))?.activeTemplateId).toBeNull();

    release();
    await vi.waitFor(async () => {
      expect((await seed.projects.getById({ id: project.id }))?.activeTemplateId).toBe('tpl-1');
    });
    const stored = await seed.projects.getById({ id: project.id });
    expect(stored?.activeTemplateHeads).toEqual({ 'acme/api': SHA_A });
    expect(stored?.lastBuildId).toBe('build-1');
    expect(sandbox.gets).toEqual(['build-1', 'build-1']);
  });

  it('hands start, poll and status reads the same Build variables and revision', async () => {
    const project = await seedProject(seed);
    await seed.sandboxEnvs.set('org-1', project.id, { name: 'PROOF_BUILD', value: 'b1', appliesTo: 'build' }, 'u');
    await seed.sandboxEnvs.set('org-1', project.id, { name: 'RUNTIME_ONLY', value: 'r1', appliesTo: 'runtime' }, 'u');
    const { buildRevision } = (await seed.sandboxEnvs.revisions('org-1', project.id))!;
    const seen: Array<{ path: string; buildEnv: unknown; buildEnvRevision: unknown }> = [];
    const record = (path: string, ctx: FactorySandboxContext) =>
      seen.push({ path, buildEnv: ctx.buildEnv, buildEnvRevision: ctx.buildEnvRevision });
    const sandbox = new BuildingSandbox();
    const { start, get } = sandbox.builds;
    Object.assign(sandbox, {
      builds: {
        start: (ctx, settings) => (record('start', ctx), start(ctx, settings)),
        get: (ctx, settings, buildId) => (record('poll', ctx), get(ctx, settings, buildId)),
      } satisfies FactorySandboxBuilds<Settings>,
    });
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(
      { ...depsFor(seed, sandbox), sandboxEnvs: seed.sandboxEnvs },
      { getMastra: () => mastra, sleep: async () => {} },
    );
    mastra = bootMastra(runner);

    await runner.start(project.id, 'manual');
    await vi.waitFor(async () => {
      expect((await seed.projects.getById({ id: project.id }))?.activeTemplateId).toBe('tpl-1');
    });
    record('read', (await runner.readContext(project.id))!.ctx);

    expect(seen.map(entry => entry.path)).toEqual(expect.arrayContaining(['start', 'poll', 'read']));
    for (const entry of seen) {
      expect(entry).toMatchObject({ buildEnv: { PROOF_BUILD: 'b1' }, buildEnvRevision: buildRevision });
    }
  });

  it('does not let an older run that finishes late overwrite a newer build', async () => {
    const project = await seedProject(seed);
    const sandbox = new BuildingSandbox();
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), {
      getMastra: () => mastra,
      sleep: () => gate,
    });
    mastra = bootMastra(runner);

    await runner.start(project.id, 'manual');
    // A newer run took over the project while the first one was still polling.
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { lastBuildId: 'build-2', activeTemplateId: 'tpl-2', activeTemplateHeads: { 'acme/api': 'b'.repeat(40) } },
    });

    release();
    await vi.waitFor(() => expect(sandbox.gets).toEqual(['build-1', 'build-1']));
    await new Promise(resolve => setTimeout(resolve, 20));
    const stored = await seed.projects.getById({ id: project.id });
    expect(stored?.activeTemplateId).toBe('tpl-2');
    expect(stored?.activeTemplateHeads).toEqual({ 'acme/api': 'b'.repeat(40) });
  });

  it('runs to a failed status without touching the active template', async () => {
    const project = await seedProject(seed);
    const sandbox = new BuildingSandbox();
    sandbox.statuses = ['failed'];
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), { getMastra: () => mastra });
    mastra = bootMastra(runner);

    const run = await mastra.getWorkflow(ENVIRONMENT_BUILD_WORKFLOW_ID).createRun();
    const result = await run.start({ inputData: { projectId: project.id, trigger: 'manual' } });

    expect(result.status).toBe('success');
    expect(result.status === 'success' && result.result).toEqual({
      outcome: 'started',
      buildId: 'build-1',
      templateId: 'tpl-1',
      status: 'failed',
      reason: 'boom',
    });
    expect((await seed.projects.getById({ id: project.id }))?.activeTemplateId).toBeNull();
  });

  describe('sessions waiting for a first build', () => {
    async function waitingRunner(statuses: FactorySandboxBuild['status'][]) {
      const project = await seedProject(seed);
      const sandbox = new BuildingSandbox();
      sandbox.statuses = statuses;
      const starts = vi.spyOn(sandbox.builds, 'start');
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const notifySession = vi.fn(async () => {});
      let mastra: Mastra | undefined;
      const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), {
        getMastra: () => mastra,
        sleep: () => gate,
        notifySession,
      });
      mastra = bootMastra(runner);
      return { project, runner, starts, release, notifySession };
    }

    it('starts one build for every waiting session and tells only those sessions once it is ready', async () => {
      const { project, runner, starts, release, notifySession } = await waitingRunner([
        'building',
        'building',
        'building',
        'ready',
      ]);

      const first = await runner.awaitEnvironmentBuild(project, { sessionId: 's-1' });
      const second = await runner.awaitEnvironmentBuild(project, { sessionId: 's-2' });
      await runner.awaitEnvironmentBuild(project, { sessionId: 's-1' });

      expect(first.refuse).toMatch(/the environment is being built\./);
      expect(second).toEqual(first);
      expect(starts).toHaveBeenCalledTimes(1);
      expect(notifySession).not.toHaveBeenCalled();

      release();
      await vi.waitFor(() => expect(notifySession).toHaveBeenCalledTimes(2));
      expect(notifySession.mock.calls).toEqual([
        [{ sessionId: 's-1' }, BUILD_MESSAGES.finished],
        [{ sessionId: 's-2' }, BUILD_MESSAGES.finished],
      ]);

      // A build that ends with nobody waiting tells nobody.
      notifySession.mockClear();
      await runner.start(project.id, 'manual');
      await vi.waitFor(async () =>
        expect((await seed.projects.getById({ id: project.id }))?.lastBuildId).toBe('build-1'),
      );
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(notifySession).not.toHaveBeenCalled();
    });

    it('tells waiting sessions a build failed, and does not start the same failing build again for the next one', async () => {
      const { project, runner, starts, release, notifySession } = await waitingRunner(['building', 'failed']);

      await runner.awaitEnvironmentBuild(project, { sessionId: 's-1' });
      release();
      await vi.waitFor(() => expect(notifySession).toHaveBeenCalledTimes(1));
      expect(notifySession).toHaveBeenCalledWith({ sessionId: 's-1' }, BUILD_MESSAGES.failed('boom'));

      const next = await runner.awaitEnvironmentBuild(project, { sessionId: 's-2' });
      expect(next.refuse).toMatch(
        /^The sandbox can't start because the environment build failed: boom\. It starts once a build succeeds/,
      );
      expect(starts).toHaveBeenCalledTimes(1);
    });
  });

  describe('sessions after a saved environment change', () => {
    // A runner whose polls never wait, with one finished build already active.
    async function builtRunner() {
      const project = await seedProject(seed);
      const sandbox = new BuildingSandbox();
      const starts = vi.spyOn(sandbox.builds, 'start');
      const notifySession = vi.fn(async () => {});
      let mastra: Mastra | undefined;
      const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), {
        getMastra: () => mastra,
        sleep: async () => {},
        notifySession,
      });
      mastra = bootMastra(runner);
      await runner.start(project.id, 'manual');
      await vi.waitFor(async () =>
        expect((await seed.projects.getById({ id: project.id }))?.activeTemplateInputs).toEqual(expect.any(String)),
      );
      const current = async () => (await seed.projects.getById({ id: project.id }))!;
      const change = () =>
        seed.projects.update({ orgId: 'org-1', id: project.id, input: { sandboxSettings: { cpuCount: 4 } } });
      return { project, sandbox, starts, notifySession, runner, current, change };
    }

    it('boots the active build while it has the environment as saved', async () => {
      const { runner, starts, current } = await builtRunner();

      await expect(runner.awaitEnvironmentBuild(await current(), { sessionId: 's-1' })).resolves.toEqual({});
      expect(starts).toHaveBeenCalledTimes(1);
    });

    it('waits on a rebuild with the saved change, then boots it', async () => {
      const { sandbox, runner, starts, notifySession, current, change } = await builtRunner();
      // The first read is the active build's, checked for a build still running.
      sandbox.statuses = ['ready', 'building', 'ready'];
      await change();

      const decision = await runner.awaitEnvironmentBuild(await current(), { sessionId: 's-1' });

      expect(decision.refuse).toMatch(/being rebuilt with its latest saved change/);
      expect(starts).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(notifySession).toHaveBeenCalledWith({ sessionId: 's-1' }, BUILD_MESSAGES.finished));
      await expect(runner.awaitEnvironmentBuild(await current(), { sessionId: 's-2' })).resolves.toEqual({});
      expect(starts).toHaveBeenCalledTimes(2);
    });

    it('boots the previous build, and says so, once the rebuild with the change failed', async () => {
      const { sandbox, runner, starts, notifySession, current, change } = await builtRunner();
      sandbox.statuses = ['ready', 'building', 'failed'];
      sandbox.failedError = 'setup exited 1';
      await change();

      await runner.awaitEnvironmentBuild(await current(), { sessionId: 's-1' });
      await vi.waitFor(() =>
        expect(notifySession).toHaveBeenCalledWith(
          { sessionId: 's-1' },
          BUILD_MESSAGES.previousBuild('setup exited 1'),
        ),
      );

      const next = await runner.awaitEnvironmentBuild(await current(), { sessionId: 's-1' });
      expect(next).toEqual({
        note: "The environment's latest saved change failed to build, so this sandbox runs the previous build: setup exited 1",
      });
      expect(starts).toHaveBeenCalledTimes(2);
    });

    it('boots a build pinned before its inputs were recorded without waiting', async () => {
      const { runner, starts, current, change } = await builtRunner();
      await change();

      await expect(
        runner.awaitEnvironmentBuild({ ...(await current()), activeTemplateInputs: null }, { sessionId: 's-1' }),
      ).resolves.toEqual({});
      expect(starts).toHaveBeenCalledTimes(1);
    });
  });

  it('starts no run for a session that starts inside the debounce window', async () => {
    const project = await seedProject(seed);
    const sandbox = new BuildingSandbox();
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), { getMastra: () => mastra });
    mastra = bootMastra(runner);
    const start = vi.spyOn(runner, 'start');

    runner.onSandboxCreated({ id: project.id, lastPushBuildAt: new Date(), buildPushDebounceMinutes: 60 });
    expect(start).not.toHaveBeenCalled();

    runner.onSandboxCreated({ id: project.id, lastPushBuildAt: null, buildPushDebounceMinutes: 60 });
    expect(start).toHaveBeenCalledWith(project.id, 'session');
    await start.mock.results[0]!.value;
  });

  it('redacts credentials in a failed build before returning or logging it', async () => {
    const project = await seedProject(seed);
    const sandbox = new BuildingSandbox();
    sandbox.statuses = ['failed'];
    sandbox.failedError = 'clone https://x-access-token:secret-1@github.com/acme/api failed with ghs_secret2';
    const logged: string[] = [];
    const logger = { info: (msg: string, meta?: Record<string, unknown>) => logged.push(msg + JSON.stringify(meta)) };
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(
      { ...depsFor(seed, sandbox), logger },
      { getMastra: () => mastra, logger },
    );
    mastra = bootMastra(runner);

    const run = await mastra.getWorkflow(ENVIRONMENT_BUILD_WORKFLOW_ID).createRun();
    const result = await run.start({ inputData: { projectId: project.id, trigger: 'manual' } });

    expect(result.status === 'success' && result.result.reason).toBe(
      'clone https://***@github.com/acme/api failed with ***',
    );
    expect(logged.some(line => line.includes('environment build did not complete'))).toBe(true);
    expect(logged.join('\n')).not.toMatch(/secret-1|ghs_secret2/);
  });

  it('masks Build variable values in a failed build before returning or logging it', async () => {
    const project = await seedProject(seed);
    await seed.sandboxEnvs.set(
      'org-1',
      project.id,
      { name: 'NPM_TOKEN', value: 'npm-sentinel-77', appliesTo: 'build' },
      'u',
    );
    const sandbox = new BuildingSandbox();
    sandbox.statuses = ['failed'];
    sandbox.failedError = 'setup failed: auth failed for npm-sentinel-77';
    const logged: string[] = [];
    const logger = { info: (msg: string, meta?: Record<string, unknown>) => logged.push(msg + JSON.stringify(meta)) };
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(
      { ...depsFor(seed, sandbox), sandboxEnvs: seed.sandboxEnvs, logger },
      { getMastra: () => mastra, logger },
    );
    mastra = bootMastra(runner);

    const run = await mastra.getWorkflow(ENVIRONMENT_BUILD_WORKFLOW_ID).createRun();
    const result = await run.start({ inputData: { projectId: project.id, trigger: 'manual' } });

    expect(result.status === 'success' && result.result.reason).toBe('setup failed: auth failed for ***');
    expect(logged.some(line => line.includes('environment build did not complete'))).toBe(true);
    expect(logged.join('\n')).not.toContain('npm-sentinel-77');
  });

  it('gives up with unknown once the wait runs out', async () => {
    const project = await seedProject(seed);
    const sandbox = new BuildingSandbox();
    sandbox.statuses = ['building'];
    let tick = 0;
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), {
      getMastra: () => mastra,
      sleep: async () => {
        tick += 1;
      },
      maxWaitMs: 0,
      now: () => new Date(tick),
    });
    mastra = bootMastra(runner);

    const run = await mastra.getWorkflow(ENVIRONMENT_BUILD_WORKFLOW_ID).createRun();
    const result = await run.start({ inputData: { projectId: project.id, trigger: 'manual' } });

    expect(result.status === 'success' && result.result).toMatchObject({
      outcome: 'started',
      status: 'unknown',
      reason: 'Build wait timed out.',
    });
  });

  it('passes a skipped outcome straight through', async () => {
    const sandbox = new BuildingSandbox();
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), { getMastra: () => mastra });
    mastra = bootMastra(runner);

    await expect(runner.start('missing', 'schedule')).resolves.toEqual({
      outcome: 'skipped',
      reason: 'no_environment',
    });
  });

  it('starts a push run only for an opted-in project and the default branch of an environment repository', async () => {
    const project = await seedProject(seed);
    const sandbox = new BuildingSandbox();
    let mastra: Mastra | undefined;
    const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), { getMastra: () => mastra });
    mastra = bootMastra(runner);
    const start = vi.spyOn(runner, 'start');
    const event = {
      orgId: 'org-1',
      factoryProjectId: project.id,
      projectRepository: { id: 'link', inEnvironment: true },
      ref: 'refs/heads/main',
      defaultBranch: 'main',
    };

    runner.onRepositoryPush(event);
    await vi.waitFor(() => expect(start).not.toHaveBeenCalled());

    await seed.projects.update({ orgId: 'org-1', id: project.id, input: { buildOnPushEnabled: true } });
    runner.onRepositoryPush({ ...event, ref: 'refs/heads/feature' });
    runner.onRepositoryPush({ ...event, projectRepository: { ...event.projectRepository, inEnvironment: false } });
    // A link's own branch is the session base, not what the template clones.
    runner.onRepositoryPush({ ...event, ref: 'refs/heads/release' });
    runner.onRepositoryPush(event);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start).toHaveBeenCalledWith(project.id, 'push');
    await vi.waitFor(async () => {
      expect((await seed.projects.getById({ id: project.id }))?.lastBuildId).toBe('build-1');
    });
  });

  it('reads a status context from the stored heads, resolving them live only before the first ready build', async () => {
    const project = await seedProject(seed);
    const runner = new EnvironmentBuildRunner(depsFor(seed, new BuildingSandbox()), { getMastra: () => undefined });

    const live = await runner.readContext(project.id);
    expect(live?.settings).toEqual({});
    await expect(live?.ctx.resolveHead?.('https://github.com/acme/api')).resolves.toBe(SHA_A);

    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { activeTemplateHeads: { 'acme/api': 'b'.repeat(40) }, sandboxSettings: { cpuCount: 4 } },
    });
    const stored = await runner.readContext(project.id);
    expect(stored?.settings).toEqual({ cpuCount: 4 });
    expect(stored?.ctx.sessionId).toBe(`environment-build:${project.id}`);
    await expect(stored?.ctx.resolveHead?.('https://github.com/acme/api')).resolves.toBe('b'.repeat(40));

    // A build in flight was pinned to its own heads; reading its status after
    // a restart must recompute that template, not the last ready one.
    await seed.projects.update({
      orgId: 'org-1',
      id: project.id,
      input: { lastBuildId: 'build-9', lastBuildHeads: { 'acme/api': 'c'.repeat(40) } },
    });
    const attempt = await runner.readContext(project.id);
    await expect(attempt?.ctx.resolveHead?.('https://github.com/acme/api')).resolves.toBe('c'.repeat(40));
    await expect(runner.readContext('missing')).resolves.toBeUndefined();
  });

  it('answers unavailable when the host never registered the workflow, instead of throwing', async () => {
    const project = await seedProject(seed);
    const runner = new EnvironmentBuildRunner(depsFor(seed, new BuildingSandbox()), {
      getMastra: () => new Mastra({ logger: false, storage: new InMemoryStore({ id: 'no-workflow' }) }),
    });
    await expect(runner.start(project.id, 'manual')).resolves.toEqual({
      outcome: 'unavailable',
      reason: 'no_workflow',
    });
  });

  describe('a template input saved while a build runs', () => {
    /** Builds stay `building` until `finish(buildId)`; every start records the setup command it baked. */
    class HeldSandbox extends FactorySandbox<Settings> {
      readonly provider = 'recording';
      readonly starts: Array<string | string[] | undefined> = [];
      readonly #finished = new Set<string>();
      finish(buildId: string) {
        this.#finished.add(buildId);
      }
      readonly builds: FactorySandboxBuilds<Settings> = {
        start: async ctx => {
          this.starts.push(ctx.repos?.[0]?.setupCommand);
          const n = this.starts.length;
          return { buildId: `build-${n}`, status: 'building', templateId: `tpl-${n}` };
        },
        get: async (_ctx, _settings, buildId) => ({
          buildId,
          status: this.#finished.has(buildId) ? 'ready' : 'building',
          templateId: buildId.replace('build', 'tpl'),
        }),
      };
      create(): never {
        throw new Error('not used');
      }
    }

    async function boot() {
      const project = await seedProject(seed);
      const github = seed.sourceControl.forIntegration('github');
      const [link] = await github.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: project.id });
      const sandbox = new HeldSandbox();
      let mastra: Mastra | undefined;
      const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), {
        getMastra: () => mastra,
        sleep: () => new Promise<void>(resolve => setTimeout(resolve, 5)),
      });
      mastra = bootMastra(runner);
      const saveSetupCommand = async (setupCommand: string) => {
        await github.projectRepositories.update({ orgId: 'org-1', id: link!.id, input: { setupCommand } });
        runner.onEnvironmentSaved(project.id);
      };
      return { project, sandbox, runner, mastra, saveSetupCommand };
    }

    it('is built once the run holding the lease ends without building, with no retry needed', async () => {
      const project = await seedProject(seed);
      const github = seed.sourceControl.forIntegration('github');
      const [link] = await github.projectRepositories.listByProject({ orgId: 'org-1', factoryProjectId: project.id });
      const sandbox = new HeldSandbox();
      let mastra: Mastra | undefined;
      const runner = new EnvironmentBuildRunner(depsFor(seed, sandbox), {
        getMastra: () => mastra,
        pollMs: 1,
        // Polls tick; a `settings` retry never wakes, so only a run's end can build the save.
        sleep: ms => new Promise<void>(resolve => (ms === 1 ? setTimeout(resolve, 5) : undefined)),
      });
      mastra = bootMastra(runner);
      sandbox.finish('build-1');
      await expect(runner.start(project.id, 'manual')).resolves.toMatchObject({ outcome: 'started' });
      await vi.waitFor(async () => {
        expect((await seed.projects.getById({ id: project.id }))?.activeTemplateId).toBe('tpl-1');
      });

      // The schedule run takes the lease and reads the old inputs, then waits on GitHub.
      let headLookup!: () => void;
      vi.mocked(getBranchHead).mockImplementationOnce(
        () => new Promise<string>(resolve => (headLookup = () => resolve(SHA_A))),
      );
      const scheduled = runner.start(project.id, 'schedule');
      await vi.waitFor(() => expect(headLookup).toBeDefined());
      const settings = vi.spyOn(runner, 'start');
      await github.projectRepositories.update({ orgId: 'org-1', id: link!.id, input: { setupCommand: 'pnpm i' } });
      runner.onEnvironmentSaved(project.id);
      await vi.waitFor(() => expect(settings).toHaveBeenCalledWith(project.id, 'settings'));
      await expect(settings.mock.results[0]!.value).resolves.toEqual({ outcome: 'skipped', reason: 'starting' });

      headLookup();
      await expect(scheduled).resolves.toEqual({ outcome: 'skipped', reason: 'unchanged' });
      await vi.waitFor(() => expect(sandbox.starts).toEqual([undefined, 'pnpm i']));
    });

    it('is built once a run the runner started is over', async () => {
      const { project, sandbox, runner, saveSetupCommand } = await boot();

      await expect(runner.start(project.id, 'manual')).resolves.toMatchObject({ outcome: 'started' });
      await saveSetupCommand('pnpm i');
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(sandbox.starts).toEqual([undefined]);

      sandbox.finish('build-1');
      await vi.waitFor(() => expect(sandbox.starts).toEqual([undefined, 'pnpm i']));
      sandbox.finish('build-2');
      await vi.waitFor(async () => {
        expect((await seed.projects.getById({ id: project.id }))?.activeTemplateId).toBe('tpl-2');
      });
    });

    it('is built once a run the schedule fired is over', async () => {
      const { project, sandbox, mastra, saveSetupCommand } = await boot();
      await mastra.startWorkers();
      onTestFinished(() => mastra.shutdown());
      await ensureSchedule(mastra.schedules, project.id, { enabled: true, cron: '0 3 * * *' });

      // Fires through the same `workflow.start` event the scheduler publishes.
      await mastra.schedules.run(scheduleIdFor(project.id));
      await vi.waitFor(() => expect(sandbox.starts).toEqual([undefined]));
      await saveSetupCommand('pnpm i');
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(sandbox.starts).toEqual([undefined]);

      sandbox.finish('build-1');
      await vi.waitFor(() => expect(sandbox.starts).toEqual([undefined, 'pnpm i']));
      sandbox.finish('build-2');
      await vi.waitFor(async () => {
        expect((await seed.projects.getById({ id: project.id }))?.activeTemplateId).toBe('tpl-2');
      });
    });
  });

  it('can build only with source control, so sessions without it run setup themselves', async () => {
    const sandbox = new BuildingSandbox();
    expect(new EnvironmentBuildRunner(depsFor(seed, sandbox), { getMastra: () => undefined }).canBuild).toBe(true);
    expect(
      new EnvironmentBuildRunner(
        { ...depsFor(seed, sandbox), sourceControl: undefined },
        { getMastra: () => undefined },
      ).canBuild,
    ).toBe(false);
  });

  it('is unavailable before the host booted', async () => {
    const runner = new EnvironmentBuildRunner(depsFor(seed, new BuildingSandbox()), { getMastra: () => undefined });
    await expect(runner.start('p', 'manual')).resolves.toEqual({ outcome: 'unavailable', reason: 'not_ready' });
  });
});

describe('build schedule', () => {
  it('creates, pauses, resumes and re-times the project schedule through core Schedules', async () => {
    const runner = new EnvironmentBuildRunner(depsFor(await createFactoryStorageForTests(), new BuildingSandbox()), {
      getMastra: () => undefined,
    });
    const mastra = bootMastra(runner);
    const schedules = mastra.schedules;

    await expect(readSchedule(schedules, 'p1')).resolves.toEqual({ enabled: false, cron: null, timezone: null });
    await expect(ensureSchedule(schedules, 'p1', { enabled: false, cron: '0 3 * * *' })).resolves.toEqual({
      enabled: false,
      cron: null,
      timezone: null,
    });
    expect(await schedules.list({ workflowId: ENVIRONMENT_BUILD_WORKFLOW_ID })).toHaveLength(0);

    await expect(
      ensureSchedule(schedules, 'p1', { enabled: true, cron: '0 3 * * *', timezone: 'UTC' }),
    ).resolves.toEqual({
      enabled: true,
      cron: '0 3 * * *',
      timezone: 'UTC',
    });
    const created = await schedules.get(scheduleIdFor('p1'));
    expect(created).toMatchObject({
      id: 'schedule_factory-environment-build-p1',
      workflowId: ENVIRONMENT_BUILD_WORKFLOW_ID,
      inputData: { projectId: 'p1', trigger: 'schedule' },
      status: 'active',
    });

    await expect(
      ensureSchedule(schedules, 'p1', { enabled: false, cron: '0 3 * * *', timezone: 'UTC' }),
    ).resolves.toEqual({ enabled: false, cron: '0 3 * * *', timezone: 'UTC' });
    await expect(
      ensureSchedule(schedules, 'p1', { enabled: true, cron: '30 4 * * 1', timezone: 'UTC' }),
    ).resolves.toEqual({ enabled: true, cron: '30 4 * * 1', timezone: 'UTC' });
    await expect(readSchedule(schedules, 'p1')).resolves.toEqual({
      enabled: true,
      cron: '30 4 * * 1',
      timezone: 'UTC',
    });
    expect(await schedules.list({ workflowId: ENVIRONMENT_BUILD_WORKFLOW_ID })).toHaveLength(1);
  });

  it('reports schedules unavailable on a Mastra without a schedules store', async () => {
    const withStore = bootMastra(
      new EnvironmentBuildRunner(depsFor(await createFactoryStorageForTests(), new BuildingSandbox()), {
        getMastra: () => undefined,
      }),
    );
    await expect(probeSchedulesAvailable(withStore.schedules)).resolves.toBe(true);

    const storage = new InMemoryStore({ id: 'no-schedules' });
    delete (storage.stores as { schedules?: unknown }).schedules;
    const withoutStore = new Mastra({ logger: false, storage, notifications: { dispatch: { enabled: false } } });
    await expect(probeSchedulesAvailable(withoutStore.schedules)).resolves.toBe(false);
  });

  it('validates cron expressions with the validator Schedules uses', () => {
    expect(invalidCronMessage('0 3 * * *')).toBeUndefined();
    expect(invalidCronMessage('not a cron')).toMatch(/cron/i);
    expect(invalidCronMessage('0 3 * * *', 'Mars/Olympus')).toMatch(/time ?zone/i);
  });
});
