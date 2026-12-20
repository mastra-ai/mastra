import { describeFactorySandbox, isFactorySandbox, normalizeFactorySandboxSettings } from '@mastra/core/workspace';
import type { FactorySandboxContext } from '@mastra/core/workspace';
import { Template } from 'e2b';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { E2BFactorySandbox } from './factory-sandbox';
import { E2BSandbox } from './sandbox';
import { createRepoTemplate, repoTemplateRef } from './utils/repo-template';
import { isDeferredNamedTemplateSpec } from './utils/template';

const { sdk } = vi.hoisted(() => {
  const sdk = {
    exists: vi.fn(),
    buildInBackground: vi.fn(),
    getBuildStatus: vi.fn(),
    templatesGet: vi.fn(),
  };
  return { sdk };
});

vi.mock('e2b', async importOriginal => {
  const actual = await importOriginal<typeof import('e2b')>();
  class LogEntry {
    constructor(
      readonly timestamp: Date,
      readonly level: string,
      readonly message: string,
    ) {}
    toString() {
      return `[${this.level}] ${this.message}`;
    }
  }
  class ApiClient {
    api = { GET: (path: string, init?: unknown) => sdk.templatesGet(path, init) };
    constructor(readonly config: unknown) {}
  }
  class ConnectionConfig {
    constructor(readonly opts: unknown) {}
  }
  return {
    ...actual,
    LogEntry,
    ApiClient,
    ConnectionConfig,
    Template: Object.assign(actual.Template, {
      exists: (...args: unknown[]) => sdk.exists(...args),
      buildInBackground: (...args: unknown[]) => sdk.buildInBackground(...args),
      getBuildStatus: (...args: unknown[]) => sdk.getBuildStatus(...args),
    }),
  };
});

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

const CLONE_URL = 'https://github.com/octocat/hello.git';
const SHA = 'a'.repeat(40);
const SETUP = 'pnpm install';

function context(): FactorySandboxContext {
  return {
    sessionId: 'sess_1',
    sandboxId: 'sbx_prev',
    getRepositoryAccess: async () => ({ cloneUrl: CLONE_URL }),
    setupCommand: SETUP,
  };
}

function logEntry(level: string, message: string) {
  return { timestamp: new Date('2026-10-08T00:00:00Z'), level, message, toString: () => `[${level}] ${message}` };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async () => new Response(`${SHA}\n`, { status: 200 }));
});

describe('E2BFactorySandbox', () => {
  it('is a branded FactorySandbox with cpu and memory settings and full builds', () => {
    const sandbox = new E2BFactorySandbox({ apiKey: 'e2b_test' });
    expect(isFactorySandbox(sandbox)).toBe(true);
    const description = describeFactorySandbox(sandbox);
    expect(description.provider).toBe('e2b');
    expect(Object.keys(description.settingsSchema.properties ?? {})).toEqual([
      'cpuCount',
      'memoryMb',
      'idleTimeoutMinutes',
    ]);
    expect(description.capabilities).toEqual({ template: true, builds: { available: true, history: true } });
  });

  it('offers memory as labelled sizes up to 8 GB and rejects anything else', async () => {
    const sandbox = new E2BFactorySandbox({ apiKey: 'e2b_test' });
    const memory = describeFactorySandbox(sandbox).settingsSchema.properties?.memoryMb as { oneOf?: unknown };
    expect(memory.oneOf).toEqual([
      { const: 512, title: '512 MB' },
      { const: 1024, title: '1 GB' },
      { const: 2048, title: '2 GB' },
      { const: 4096, title: '4 GB' },
      { const: 8192, title: '8 GB' },
    ]);
    const schema = normalizeFactorySandboxSettings(sandbox);
    expect((await schema['~standard'].validate({ memoryMb: 8192 })).issues).toBeUndefined();
    expect((await schema['~standard'].validate({ memoryMb: 3000 })).issues).toBeDefined();
    expect((await schema['~standard'].validate({ memoryMb: 16384 })).issues).toBeDefined();
  });

  it('offers one vCPU or an even count up to 64 and rejects an odd count above one', async () => {
    const sandbox = new E2BFactorySandbox({ apiKey: 'e2b_test' });
    const cpu = describeFactorySandbox(sandbox).settingsSchema.properties?.cpuCount as { oneOf: { const: number }[] };
    const counts = cpu.oneOf.map(member => member.const);
    expect(counts.slice(0, 4)).toEqual([1, 2, 4, 6]);
    expect(counts.at(-1)).toBe(64);
    expect(counts.filter(count => count > 1 && count % 2 === 1)).toEqual([]);
    const schema = normalizeFactorySandboxSettings(sandbox);
    for (const cpuCount of [1, 2, 4, 64]) {
      expect((await schema['~standard'].validate({ cpuCount })).issues).toBeUndefined();
    }
    for (const cpuCount of [0, 3, 5, 63, 66]) {
      expect((await schema['~standard'].validate({ cpuCount })).issues).toBeDefined();
    }
  });

  it('resolves the same sha-tagged ref as createRepoTemplate(ctx), with settings over defaults', async () => {
    const ctx = context();
    const callback = createRepoTemplate(ctx)!;
    const viaClass = new E2BFactorySandbox().template(ctx, {})!;
    expect(isDeferredNamedTemplateSpec(viaClass)).toBe(true);
    expect((await viaClass.resolveSpec()).ref).toBe((await callback.resolveSpec()).ref);

    const expected = repoTemplateRef({
      cloneUrl: CLONE_URL,
      setupCommand: SETUP,
      sha: SHA,
      cpuCount: 2,
      memoryMB: 4096,
    });
    const tuned = new E2BFactorySandbox({ defaults: { cpuCount: 4, memoryMb: 4096 } }).template(ctx, { cpuCount: 2 })!;
    expect((await tuned.resolveSpec()).ref).toBe(expected);
    expect((await createRepoTemplate({ ...ctx, cpuCount: 2, memoryMB: 4096 })!.resolveSpec()).ref).toBe(expected);
  });

  it('advertises the CPU default it will use when the configured default is not offered', () => {
    const cpu = describeFactorySandbox(new E2BFactorySandbox({ apiKey: 'e2b_test', defaults: { cpuCount: 3 } }))
      .settingsSchema.properties?.cpuCount as { default: number };
    expect(cpu.default).toBe(2);
  });

  it('advertises the built-in CPU default when the configured default is undefined', () => {
    const cpu = describeFactorySandbox(new E2BFactorySandbox({ apiKey: 'e2b_test', defaults: { cpuCount: undefined } }))
      .settingsSchema.properties?.cpuCount as { default: number };
    expect(cpu.default).toBe(2);
  });

  it.each([
    [3, 2],
    [7, 2],
    [65, 2],
  ])('builds a saved CPU count of %i, which is not offered, with the default %i', async (saved, used) => {
    const ctx = context();
    const expected = repoTemplateRef({ cloneUrl: CLONE_URL, setupCommand: SETUP, sha: SHA, cpuCount: used });
    const fromSetting = new E2BFactorySandbox().template(ctx, { cpuCount: saved })!;
    expect((await fromSetting.resolveSpec()).ref).toBe(expected);
  });

  it('builds a saved CPU count that is not offered with the configured default, as once Factory drops it', async () => {
    const sandbox = new E2BFactorySandbox({ defaults: { cpuCount: 4 } });
    const saved = await sandbox.template(context(), { cpuCount: 7 })!.resolveSpec();
    const dropped = await sandbox.template(context(), {})!.resolveSpec();
    expect(saved.ref).toBe(dropped.ref);
    expect(dropped.ref).toBe(repoTemplateRef({ cloneUrl: CLONE_URL, setupCommand: SETUP, sha: SHA, cpuCount: 4 }));
  });

  it('creates an E2BSandbox keyed by the session with the sandbox id and template', () => {
    const created = new E2BFactorySandbox({ apiKey: 'e2b_test', timeout: 1234 }).create(
      { ...context(), workingDirectory: '/home/user/repos' },
      {},
    );
    expect(created.workingDirectory).toBe('/home/user/repos');
    expect(created).toBeInstanceOf(E2BSandbox);
    expect(created.id).toBe('sess_1');
    expect((created as any)._preferredSandboxId).toBe('sbx_prev');
    expect((created as any).connectionOpts).toEqual({ apiKey: 'e2b_test' });
    expect(created.timeout).toBe(1234);

    const tuned = new E2BFactorySandbox({ apiKey: 'e2b_test', timeout: 1234 }).create(context(), {
      idleTimeoutMinutes: 30,
    });
    expect(tuned.timeout).toBe(30 * 60_000);
    const defaulted = new E2BFactorySandbox({ defaults: { idleTimeoutMinutes: 10 } }).create(context(), {});
    expect(defaulted.timeout).toBe(10 * 60_000);
    expect(new E2BFactorySandbox({}).create(context(), {}).timeout).toBe(5 * 60_000);

    // The advertised default is what applies when the setting is unset: the host timeout in whole minutes.
    const advertised = (sandbox: E2BFactorySandbox) =>
      (describeFactorySandbox(sandbox).settingsSchema.properties as any).idleTimeoutMinutes.default;
    expect(advertised(new E2BFactorySandbox({ timeout: 90_000 }))).toBe(2);
    expect(advertised(new E2BFactorySandbox({ timeout: 90_000, defaults: { idleTimeoutMinutes: 10 } }))).toBe(10);
    expect(advertised(new E2BFactorySandbox({}))).toBe(5);
  });

  it('resolves an env function per session so a credential reaches one factory only', () => {
    const sandbox = new E2BFactorySandbox({
      env: ctx => (ctx.factoryId === 'fac-platform' ? { TOKEN: 't' } : {}),
    });
    const envOf = (factoryId: string) =>
      (sandbox.create({ ...context(), factoryId }, {}) as any)._constructorOptions.env;
    expect(envOf('fac-platform')).toEqual({ TOKEN: 't' });
    expect(envOf('fac-mastra')).toEqual({});
  });

  it("lets the context ask for reattach 'required' over the host option", () => {
    // Factory's read-only attach relies on this: without it a gone VM would be replaced.
    const reattachOf = (sandbox: E2BFactorySandbox, ctx: FactorySandboxContext) =>
      (sandbox.create(ctx, {}) as any)._constructorOptions.reattach;
    // A host default of 'best-effort' must not let a read-only attach replace a gone VM.
    expect(reattachOf(new E2BFactorySandbox({ reattach: 'best-effort' }), { ...context(), reattach: 'required' })).toBe(
      'required',
    );
    expect(reattachOf(new E2BFactorySandbox({ reattach: 'required' }), context())).toBe('required');
    expect(reattachOf(new E2BFactorySandbox({}), context())).toBeUndefined();
  });

  describe('Factory build env from the context', () => {
    const withBuild = (buildEnv: Record<string, string>, buildEnvRevision?: string): FactorySandboxContext => ({
      ...context(),
      buildEnv,
      ...(buildEnvRevision ? { buildEnvRevision } : {}),
    });

    it('names the template by the revision and keeps values out of the name and runtime env', async () => {
      const sandbox = new E2BFactorySandbox({ env: { HOST: 'h' } });
      const refOf = async (ctx: FactorySandboxContext) => (await sandbox.template(ctx, {})!.resolveSpec()).ref;
      const plain = await refOf(context());
      const a = await refOf(withBuild({ NPM_TOKEN: 'sentinel-one' }, 'rev-a'));
      expect(await refOf(withBuild({ NPM_TOKEN: 'sentinel-two' }, 'rev-a'))).toBe(a);
      expect(await refOf(withBuild({ NPM_TOKEN: 'sentinel-one' }, 'rev-b'))).not.toBe(a);
      expect(a).not.toBe(plain);
      expect(a).toBe(
        repoTemplateRef({ cloneUrl: CLONE_URL, setupCommand: SETUP, sha: SHA, buildEnvRevision: 'rev-a' }),
      );
      // Without a revision the value alone must not rename the template.
      expect(await refOf(withBuild({ NPM_TOKEN: 'sentinel-one' }))).toBe(plain);

      const spec = await sandbox.template(withBuild({ NPM_TOKEN: 'sentinel-one' }, 'rev-a'), {})!.resolveSpec();
      expect(await Template.toJSON(spec.template as never, false)).toContain('sentinel-one');
      const runtimeEnv = (sandbox.create(withBuild({ NPM_TOKEN: 'sentinel-one' }, 'rev-a'), {}) as any)
        ._constructorOptions.env;
      expect(runtimeEnv).toEqual({ HOST: 'h' });
    });
  });

  describe('builds', () => {
    const sandbox = new E2BFactorySandbox({ apiKey: 'e2b_test' });
    const ref = repoTemplateRef({ cloneUrl: CLONE_URL, setupCommand: SETUP, sha: SHA });

    it('start short-circuits to ready when the sha-tagged template exists', async () => {
      sdk.exists.mockResolvedValue(true);
      const started = await sandbox.builds.start(context(), {});
      expect(started).toEqual({ buildId: `${ref}:existing`, templateId: ref, status: 'ready' });
      expect(sdk.exists).toHaveBeenCalledWith(ref, { apiKey: 'e2b_test' });
      expect(sdk.buildInBackground).not.toHaveBeenCalled();
    });

    it('start builds in the background with the sha tag and resources', async () => {
      sdk.exists.mockResolvedValue(false);
      sdk.buildInBackground.mockResolvedValue({
        templateId: 'tpl_1',
        buildId: 'bld_1',
        name: ref,
        alias: ref,
        tags: [],
      });
      const started = await sandbox.builds.start(context(), { cpuCount: 2 });
      expect(started).toEqual({ buildId: 'tpl_1:bld_1', templateId: 'tpl_1', status: 'pending' });
      const expectedRef = repoTemplateRef({ cloneUrl: CLONE_URL, setupCommand: SETUP, sha: SHA, cpuCount: 2 });
      expect(sdk.buildInBackground).toHaveBeenCalledWith(expect.any(Object), expectedRef, {
        apiKey: 'e2b_test',
        tags: ['current'],
        cpuCount: 2,
        memoryMB: 1024,
      });
      const built = sdk.buildInBackground.mock.calls[0]![0];
      const direct = (await createRepoTemplate({ ...context(), cpuCount: 2 })!.resolveSpec()).template;
      expect(await Template.toJSON(built as never, false)).toBe(await Template.toJSON(direct as never, false));
    });

    it('get answers ready for an existing id without calling the SDK', async () => {
      const build = await sandbox.builds.get(context(), {}, `${ref}:existing`);
      expect(build).toEqual({ buildId: `${ref}:existing`, templateId: ref, status: 'ready' });
      expect(sdk.getBuildStatus).not.toHaveBeenCalled();
    });

    it.each([
      ['waiting', 'pending'],
      ['building', 'building'],
      ['ready', 'ready'],
      ['error', 'failed'],
    ])('get maps SDK status %s to %s with logs', async (sdkStatus, status) => {
      sdk.getBuildStatus.mockResolvedValue({
        buildID: 'bld_1',
        templateID: 'tpl_1',
        status: sdkStatus,
        logEntries: [logEntry('info', 'cloning'), logEntry('error', 'boom')],
        logs: ['cloning', 'boom'],
        ...(sdkStatus === 'error' ? { reason: { message: 'setup failed', step: '8', logEntries: [] } } : {}),
      });
      const build = await sandbox.builds.get(context(), {}, 'tpl_1:bld_1', { logsOffset: 0 });
      expect(sdk.getBuildStatus).toHaveBeenCalledWith(
        { templateId: 'tpl_1', buildId: 'bld_1' },
        { apiKey: 'e2b_test', logsOffset: 0 },
      );
      expect(build).toEqual({
        buildId: 'tpl_1:bld_1',
        templateId: 'tpl_1',
        status,
        logs: ['[info] cloning', '[error] boom'],
        ...(sdkStatus === 'error' ? { error: 'setup failed', failedStep: '8' } : {}),
      });
    });

    it('get reads no log without logsOffset, and reads it from the offset when asked', async () => {
      sdk.getBuildStatus.mockResolvedValue({
        buildID: 'bld_1',
        templateID: 'tpl_1',
        status: 'error',
        logEntries: [logEntry('error', 'boom')],
        logs: ['boom'],
        reason: { message: 'setup failed', logEntries: [] },
      });

      const plain = await sandbox.builds.get(context(), {}, 'tpl_1:bld_1');
      expect(plain).toEqual({ buildId: 'tpl_1:bld_1', templateId: 'tpl_1', status: 'failed', error: 'setup failed' });
      expect(sdk.getBuildStatus).toHaveBeenLastCalledWith(
        { templateId: 'tpl_1', buildId: 'bld_1' },
        { apiKey: 'e2b_test' },
      );

      const withLog = await sandbox.builds.get(context(), {}, 'tpl_1:bld_1', { logsOffset: 7 });
      expect(withLog.logs).toEqual(['[error] boom']);
      expect(sdk.getBuildStatus).toHaveBeenLastCalledWith(
        { templateId: 'tpl_1', buildId: 'bld_1' },
        { apiKey: 'e2b_test', logsOffset: 7 },
      );
    });

    it('get returns one page of the log per read, like E2B', async () => {
      const page = Array.from({ length: 100 }, (_, i) => logEntry('info', `line ${i}`));
      sdk.getBuildStatus.mockResolvedValueOnce({
        buildID: 'b',
        templateID: 'tpl_1',
        status: 'building',
        logEntries: page,
        logs: [],
      });

      const build = await sandbox.builds.get(context(), {}, 'tpl_1:b', { logsOffset: 10 });

      expect(build.logs).toHaveLength(100);
      expect(sdk.getBuildStatus).toHaveBeenCalledTimes(1);
      expect(sdk.getBuildStatus).toHaveBeenCalledWith(
        { templateId: 'tpl_1', buildId: 'b' },
        { apiKey: 'e2b_test', logsOffset: 10 },
      );
    });

    it('get splits a composite id on the last colon so a ref with a tag survives', async () => {
      sdk.getBuildStatus.mockResolvedValue({
        buildID: 'b',
        templateID: ref,
        status: 'ready',
        logEntries: [],
        logs: [],
      });
      const build = await sandbox.builds.get(context(), {}, `${ref}:bld_9`, { logsOffset: 0 });
      expect(sdk.getBuildStatus).toHaveBeenCalledWith(
        { templateId: ref, buildId: 'bld_9' },
        { apiKey: 'e2b_test', logsOffset: 0 },
      );
      expect(build.logs).toBeUndefined();
    });

    it('get treats a bare id recorded by another provider as unknown without calling E2B', async () => {
      const buildId = '116de96f3932df3c24ed3953229daf11448c4f0e351bcbd0296267bee280cd21';

      await expect(sandbox.builds.get(context(), {}, buildId)).resolves.toEqual({
        buildId,
        status: 'unknown',
      });
      expect(sdk.getBuildStatus).not.toHaveBeenCalled();
    });

    it.each(['no-colon', ':bld_1', 'tpl_1:'])(
      'get treats the malformed build id %j as unknown without calling E2B',
      async buildId => {
        await expect(sandbox.builds.get(context(), {}, buildId)).resolves.toEqual({
          buildId,
          status: 'unknown',
        });
        expect(sdk.getBuildStatus).not.toHaveBeenCalled();
      },
    );
    });

    it('list returns the builds of the resolved template, newest first', async () => {
      const name = ref.slice(0, ref.lastIndexOf(':'));
      sdk.templatesGet.mockImplementation(async (path: string) => {
        if (path === '/templates') {
          return {
            data: [
              { templateID: 'tpl_other', buildID: 'bld_x', buildStatus: 'ready', names: ['someone-else'], aliases: [] },
              { templateID: 'tpl_1', buildID: 'bld_new', buildStatus: 'building', names: [], aliases: [name] },
            ],
          };
        }
        return {
          data: {
            templateID: 'tpl_1',
            builds: [
              {
                buildID: 'bld_old',
                status: 'ready',
                createdAt: '2026-10-01T00:00:00Z',
                finishedAt: '2026-10-01T00:05:00Z',
              },
              { buildID: 'bld_new', status: 'building', createdAt: '2026-10-02T00:00:00Z' },
            ],
          },
        };
      });
      const builds = await sandbox.builds.list!(context(), {});
      expect(sdk.templatesGet).toHaveBeenNthCalledWith(1, '/templates', undefined);
      expect(sdk.templatesGet).toHaveBeenNthCalledWith(2, '/templates/{templateID}', {
        params: { path: { templateID: 'tpl_1' } },
      });
      expect(builds).toEqual([
        { buildId: 'tpl_1:bld_new', templateId: 'tpl_1', status: 'building', startedAt: '2026-10-02T00:00:00Z' },
        {
          buildId: 'tpl_1:bld_old',
          templateId: 'tpl_1',
          status: 'ready',
          startedAt: '2026-10-01T00:00:00Z',
          finishedAt: '2026-10-01T00:05:00Z',
        },
      ]);

      sdk.templatesGet.mockResolvedValue({ data: [] });
      expect(await sandbox.builds.list!(context(), {})).toEqual([]);

      sdk.templatesGet.mockResolvedValue({ error: { code: 401, message: 'nope' } });
      await expect(sandbox.builds.list!(context(), {})).rejects.toThrow(/E2B template listing failed/);
    });

    it('list looks up the template named by the build env revision', async () => {
      const revisioned = repoTemplateRef({
        cloneUrl: CLONE_URL,
        setupCommand: SETUP,
        sha: SHA,
        buildEnvRevision: 'rev-a',
      });
      const name = revisioned.slice(0, revisioned.lastIndexOf(':'));
      sdk.templatesGet.mockImplementation(async (path: string) =>
        path === '/templates'
          ? { data: [{ templateID: 'tpl_rev', names: [name], aliases: [] }] }
          : { data: { templateID: 'tpl_rev', builds: [{ buildID: 'bld_1', status: 'ready', createdAt: 'x' }] } },
      );
      const ctx = { ...context(), buildEnv: { NPM_TOKEN: 'v' }, buildEnvRevision: 'rev-a' };
      expect((await sandbox.builds.list!(ctx, {})).map(b => b.buildId)).toEqual(['tpl_rev:bld_1']);
      expect(await sandbox.builds.list!(context(), {})).toEqual([]);
    });
  });
});
