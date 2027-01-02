import { isDeepStrictEqual } from 'node:util';

import {
  createWorkspaceTools,
  describeFactorySandbox,
  isFactorySandbox,
  normalizeFactorySandboxSettings,
  Workspace,
} from '@mastra/core/workspace';
import type { FactorySandboxContext } from '@mastra/core/workspace';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PlatformFactorySandbox } from './factory-sandbox.js';
import { createRepoTemplate } from './repo-template.js';
import { PlatformSandbox } from './sandbox.js';
import { getSandboxTemplateBuildEnvs, serializeSandboxTemplate, Template } from './template.js';

const SHA_1 = '0123456789abcdef0123456789abcdef01234567';
const SHA_2 = 'fedcba9876543210fedcba9876543210fedcba98';

const heads: Record<string, string> = {
  'https://github.com/acme/app': SHA_1,
  'https://github.com/acme/shared-ui': SHA_2,
};

function listContext(): FactorySandboxContext {
  return {
    sessionId: 'sess_1',
    sandboxId: 'sbx_prev',
    getRepositoryAccess: undefined,
    repos: [
      {
        getRepositoryAccess: async () => ({ cloneUrl: 'https://github.com/acme/app.git' }),
        setupCommand: 'pnpm install',
      },
      {
        getRepositoryAccess: async () => ({
          cloneUrl: 'https://github.com/acme/shared-ui.git',
          authorization: { scheme: 'bearer', token: 'ghs_secret' },
        }),
      },
    ],
    workspaceSetupCommand: 'pnpm link ../shared-ui',
    workingDirectory: '/home/user/repos',
    continueOnSetupFailure: true,
    resolveHead: vi.fn(async (cloneUrl: string) => heads[cloneUrl]),
  };
}

function singleContext(): FactorySandboxContext {
  return {
    sessionId: 'sess_2',
    getRepositoryAccess: async () => ({ cloneUrl: 'https://github.com/acme/app.git' }),
    setupCommand: 'pnpm install',
    resolveHead: vi.fn(async (cloneUrl: string) => heads[cloneUrl]),
  };
}

async function identity(resolver: ReturnType<typeof createRepoTemplate>) {
  const template = await resolver!();
  return { definition: serializeSandboxTemplate(template!), buildEnvs: getSandboxTemplateBuildEnvs(template!) };
}

describe('PlatformFactorySandbox', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is a branded FactorySandbox describing cpu, memory, docker, idle timeout and public ports', () => {
    const sandbox = new PlatformFactorySandbox({ accessToken: 'sk_test', projectId: 'proj_1' });
    expect(isFactorySandbox(sandbox)).toBe(true);
    const description = describeFactorySandbox(sandbox);
    expect(description.provider).toBe('platform');
    expect(Object.keys(description.settingsSchema.properties ?? {})).toEqual([
      'cpuCount',
      'memoryMb',
      'docker',
      'idleTimeoutMinutes',
      'publicPorts',
    ]);
    expect(description.capabilities).toEqual({ template: true, builds: { available: true, history: false } });
  });

  it('offers memory as labelled sizes up to 8 GB and rejects anything else', async () => {
    const sandbox = new PlatformFactorySandbox();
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

  it('offers one vCPU or an even count up to 8 and rejects an odd count above one', async () => {
    const sandbox = new PlatformFactorySandbox();
    const cpu = describeFactorySandbox(sandbox).settingsSchema.properties?.cpuCount as { oneOf?: unknown };
    expect(cpu.oneOf).toEqual([{ const: 1 }, { const: 2 }, { const: 4 }, { const: 6 }, { const: 8 }]);
    const schema = normalizeFactorySandboxSettings(sandbox);
    for (const cpuCount of [1, 2, 8]) {
      expect((await schema['~standard'].validate({ cpuCount })).issues).toBeUndefined();
    }
    for (const cpuCount of [0, 3, 7, 10]) {
      expect((await schema['~standard'].validate({ cpuCount })).issues).toBeDefined();
    }
  });

  it('advertises the effective defaults: built-in values overridden by the defaults option', () => {
    const defaults = (sandbox: PlatformFactorySandbox) =>
      Object.fromEntries(
        Object.entries(describeFactorySandbox(sandbox).settingsSchema.properties ?? {}).map(([key, schema]) => [
          key,
          (schema as { default?: unknown }).default,
        ]),
      );
    expect(defaults(new PlatformFactorySandbox())).toEqual({
      cpuCount: 2,
      memoryMb: 1024,
      docker: false,
      idleTimeoutMinutes: 5,
      publicPorts: false,
    });
    expect(defaults(new PlatformFactorySandbox({ defaults: { cpuCount: 4 } }))).toEqual({
      cpuCount: 4,
      memoryMb: 1024,
      docker: false,
      idleTimeoutMinutes: 5,
      publicPorts: false,
    });
  });

  it('builds the web host callback template sized by the 2 CPU / 1024 MB defaults', async () => {
    for (const ctx of [listContext(), singleContext()]) {
      const callback = await identity(createRepoTemplate({ ...ctx, cpuCount: 2, memoryMB: 1024 }));
      const viaClass = await identity(new PlatformFactorySandbox({}).template(ctx, {}));
      expect(viaClass.definition).toEqual(callback.definition);
      expect(viaClass.buildEnvs).toEqual(callback.buildEnvs);
    }
  });

  it('builds the same template as the shipyard callback through defaults and buildEnv', async () => {
    const buildEnv = { TURBO_TOKEN: 'tok', TURBO_TEAM: 'team' };
    const ctx = listContext();
    const callback = await identity(createRepoTemplate({ ...ctx, buildEnv, memoryMB: 8192, cpuCount: 4 }));
    const viaClass = await identity(
      new PlatformFactorySandbox({ template: { buildEnv }, defaults: { cpuCount: 4, memoryMb: 8192 } }).template(
        ctx,
        {},
      ),
    );
    expect(viaClass.definition).toEqual(callback.definition);
    expect(viaClass.buildEnvs).toEqual(callback.buildEnvs);
    expect(viaClass.buildEnvs).toMatchObject(buildEnv);
  });

  describe('Factory build env from the context', () => {
    const host = { TURBO_TOKEN: 'host-tok', SHARED: 'host' };

    it('merges ctx.buildEnv over the host buildEnv as transient build envs only', async () => {
      const ctx = { ...singleContext(), buildEnv: { SHARED: 'sentinel-factory', NPM_TOKEN: 'sentinel-npm' } };
      const result = await identity(new PlatformFactorySandbox({ template: { buildEnv: host } }).template(ctx, {}));
      expect(result.buildEnvs).toMatchObject({
        TURBO_TOKEN: 'host-tok',
        SHARED: 'sentinel-factory',
        NPM_TOKEN: 'sentinel-npm',
      });
      expect(JSON.stringify(result.definition)).not.toContain('sentinel-');
    });

    it('template identity follows the revision, never the values', async () => {
      const sandbox = new PlatformFactorySandbox({ template: { buildEnv: host } });
      const of = (buildEnv: Record<string, string> | undefined, buildEnvRevision: string | undefined) =>
        identity(sandbox.template({ ...singleContext(), buildEnv, buildEnvRevision }, {}));
      const plain = await of(undefined, undefined);
      const a = await of({ NPM_TOKEN: 'one' }, 'rev-a');
      const aOtherValue = await of({ NPM_TOKEN: 'two' }, 'rev-a');
      const b = await of({ NPM_TOKEN: 'one' }, 'rev-b');
      expect(aOtherValue.definition).toEqual(a.definition);
      expect(b.definition).not.toEqual(a.definition);
      expect(a.definition).not.toEqual(plain.definition);
      expect((await of({ NPM_TOKEN: 'one' }, undefined)).definition).toEqual(plain.definition);
    });
  });

  it('a setting wins over the provider default and changes the template', async () => {
    const ctx = listContext();
    const sandbox = new PlatformFactorySandbox({ defaults: { cpuCount: 4, memoryMb: 8192 } });
    const withDefaults = await identity(sandbox.template(ctx, {}));
    const withSetting = await identity(sandbox.template(ctx, { cpuCount: 2 }));
    const explicit = await identity(createRepoTemplate({ ...ctx, cpuCount: 2, memoryMB: 8192 }));
    expect(withSetting.definition).toEqual(explicit.definition);
    expect(withSetting.definition).not.toEqual(withDefaults.definition);
  });

  it('advertises the CPU default it will use when the configured default is not offered', () => {
    const cpu = describeFactorySandbox(new PlatformFactorySandbox({ defaults: { cpuCount: 3 } })).settingsSchema
      .properties?.cpuCount as { default: number };
    expect(cpu.default).toBe(2);
  });

  it('advertises the built-in CPU default when the configured default is undefined', () => {
    const cpu = describeFactorySandbox(new PlatformFactorySandbox({ defaults: { cpuCount: undefined } })).settingsSchema
      .properties?.cpuCount as { default: number };
    expect(cpu.default).toBe(2);
  });

  it.each([
    [3, 2],
    [7, 2],
    [12, 2],
    [64, 2],
  ])('builds a saved CPU count of %i, which is not offered, with the default %i', async (saved, used) => {
    const ctx = listContext();
    const sandbox = new PlatformFactorySandbox();
    const fromSetting = await identity(sandbox.template(ctx, { cpuCount: saved }));
    const fromDefault = await identity(new PlatformFactorySandbox({ defaults: { cpuCount: saved } }).template(ctx, {}));
    const explicit = await identity(createRepoTemplate({ ...ctx, cpuCount: used, memoryMB: 1024 }));
    expect(fromSetting.definition).toEqual(explicit.definition);
    expect(fromDefault.definition).toEqual(explicit.definition);
  });

  it('builds a saved CPU count that is not offered with the configured default, as once Factory drops it', async () => {
    const ctx = listContext();
    const sandbox = new PlatformFactorySandbox({ defaults: { cpuCount: 4 } });
    const saved = await identity(sandbox.template(ctx, { cpuCount: 7 }));
    const dropped = await identity(sandbox.template(ctx, {}));
    expect(saved.definition).toEqual(dropped.definition);
    expect(dropped.definition).toEqual(
      (await identity(createRepoTemplate({ ...ctx, cpuCount: 4, memoryMB: 1024 }))).definition,
    );
  });

  it('adds a docker operation only when the docker setting is on', async () => {
    const sandbox = new PlatformFactorySandbox({});
    for (const ctx of [listContext(), singleContext(), { sessionId: 's', getRepositoryAccess: undefined }]) {
      const off = await identity(sandbox.template(ctx, {}));
      const explicitOff = await identity(sandbox.template(ctx, { docker: false }));
      const on = await identity(sandbox.template(ctx, { docker: true }));
      expect(explicitOff.definition).toEqual(off.definition);
      expect(off.definition.operations.map(operation => operation.method)).not.toContain('docker');
      expect(on.definition.operations).toContainEqual({ method: 'docker', args: [true] });
      expect(on.definition.operations.filter(operation => operation.method !== 'docker')).toEqual(
        off.definition.operations,
      );
    }
    const viaDefault = await identity(
      new PlatformFactorySandbox({ defaults: { docker: true } }).template(listContext(), {}),
    );
    expect(viaDefault.definition.operations).toContainEqual({ method: 'docker', args: [true] });
  });

  it('describes the desktop setting only with MASTRA_EXPERIMENTAL_COMPUTER=true', () => {
    const keys = () =>
      Object.keys(
        describeFactorySandbox(new PlatformFactorySandbox({ defaults: { desktop: true } })).settingsSchema.properties ??
          {},
      );
    expect(keys()).not.toContain('desktop');
    vi.stubEnv('MASTRA_EXPERIMENTAL_COMPUTER', 'true');
    expect(keys()).toEqual(['cpuCount', 'memoryMb', 'docker', 'desktop', 'idleTimeoutMinutes', 'publicPorts']);
    expect(
      describeFactorySandbox(new PlatformFactorySandbox({ defaults: { desktop: true } })).settingsSchema.properties
        ?.desktop,
    ).toMatchObject({ type: 'boolean', default: true });
  });

  it('ignores the desktop setting without MASTRA_EXPERIMENTAL_COMPUTER=true', async () => {
    const sandbox = new PlatformFactorySandbox({ accessToken: 'sk_test', projectId: 'proj_1', environmentId: 'env_1' });
    for (const ctx of [listContext(), singleContext(), { sessionId: 's', getRepositoryAccess: undefined }]) {
      expect((await identity(sandbox.template(ctx, { desktop: true }))).definition).toEqual(
        (await identity(sandbox.template(ctx, {}))).definition,
      );
    }
    expect(sandbox.create(listContext(), { desktop: true }).computer).toBeUndefined();
  });

  it('adds the desktop install only when the desktop setting is on', async () => {
    vi.stubEnv('MASTRA_EXPERIMENTAL_COMPUTER', 'true');
    const [desktopOp] = serializeSandboxTemplate(Template().desktop()).operations;
    const sandbox = new PlatformFactorySandbox({});
    for (const ctx of [listContext(), singleContext(), { sessionId: 's', getRepositoryAccess: undefined }]) {
      const off = await identity(sandbox.template(ctx, {}));
      const explicitOff = await identity(sandbox.template(ctx, { desktop: false }));
      const on = await identity(sandbox.template(ctx, { desktop: true }));
      expect(explicitOff.definition).toEqual(off.definition);
      expect(off.definition.operations).not.toContainEqual(desktopOp);
      expect(on.definition.operations).toContainEqual(desktopOp);
      expect(on.definition.operations.filter(operation => !isDeepStrictEqual(operation, desktopOp))).toEqual(
        off.definition.operations,
      );
    }
    const viaDefault = await identity(
      new PlatformFactorySandbox({ defaults: { desktop: true } }).template(listContext(), {}),
    );
    expect(viaDefault.definition.operations).toContainEqual(desktopOp);
  });

  it('gives the session workspace the computer tools only when the desktop setting is on', async () => {
    vi.stubEnv('MASTRA_EXPERIMENTAL_COMPUTER', 'true');
    const computerTools = async (sandbox: PlatformSandbox) =>
      Object.keys(await createWorkspaceTools(new Workspace({ sandbox }))).filter(name =>
        name.startsWith('mastra_workspace_computer_'),
      );
    const factory = new PlatformFactorySandbox({ accessToken: 'sk_test', projectId: 'proj_1', environmentId: 'env_1' });
    const ctx = listContext();

    expect(await computerTools(factory.create(ctx, {}))).toEqual([]);
    expect(await computerTools(factory.create(ctx, { desktop: false }))).toEqual([]);
    expect(await computerTools(factory.create(ctx, { desktop: true }))).toContain('mastra_workspace_computer_click');
    const viaDefault = new PlatformFactorySandbox({
      accessToken: 'sk_test',
      projectId: 'proj_1',
      environmentId: 'env_1',
      defaults: { desktop: true },
    });
    expect(await computerTools(viaDefault.create(ctx, {}))).toContain('mastra_workspace_computer_click');
    expect(await computerTools(viaDefault.create(ctx, { desktop: false }))).toEqual([]);
  });

  it('returns a resources-only template for a session without repositories', async () => {
    const sandbox = new PlatformFactorySandbox({});
    const ctx = { sessionId: 's', getRepositoryAccess: undefined };
    const viaClass = await identity(sandbox.template(ctx, {}));
    const direct = await identity(createRepoTemplate({ ...ctx, cpuCount: 2, memoryMB: 1024 }));
    expect(viaClass.definition).toEqual(direct.definition);
  });

  it('creates a PlatformSandbox keyed by the session with the client options and idle timeout', () => {
    const sandbox = new PlatformFactorySandbox({
      accessToken: 'sk_test',
      projectId: 'proj_1',
      env: { FOO: 'bar' },
      defaults: { idleTimeoutMinutes: 30 },
    });
    const ctx = listContext();
    const created = sandbox.create(ctx, {});
    expect(created).toBeInstanceOf(PlatformSandbox);
    expect(created.id).toBe('sess_1');
    expect((created as any)._idleTimeoutMinutes).toBe(30);
    expect((created as any)._client.sessionId).toBe('sess_1');
    expect((created as any)._sandboxId).toBe('sbx_prev');
    expect(typeof (created as any)._template).toBe('function');
    expect(created.workingDirectory).toBe('/home/user/repos');
    expect(sandbox.create({ ...ctx, workingDirectory: undefined }, {}).workingDirectory).toBeUndefined();

    const tuned = sandbox.create(ctx, { idleTimeoutMinutes: 5 });
    expect((tuned as any)._idleTimeoutMinutes).toBe(5);

    const bare = new PlatformFactorySandbox({ accessToken: 'sk_test', projectId: 'proj_1' }).create(ctx, {});
    expect((bare as any)._idleTimeoutMinutes).toBe(5);
  });

  it('resolves an env function per session so a credential reaches one factory only', () => {
    const sandbox = new PlatformFactorySandbox({
      accessToken: 'sk_test',
      projectId: 'proj_1',
      env: ctx => (ctx.factoryId === 'fac-platform' ? { TOKEN: 't' } : {}),
    });
    expect((sandbox.create({ ...listContext(), factoryId: 'fac-platform' }, {}) as any)._env).toEqual({ TOKEN: 't' });
    expect((sandbox.create({ ...listContext(), factoryId: 'fac-mastra' }, {}) as any)._env).toEqual({});
    expect((sandbox.create(listContext(), {}) as any)._env).toEqual({});
  });

  it('resolves the idle timeout as setting, then provider default, then host option, then built-in', () => {
    const ctx = listContext();
    const client = { accessToken: 'sk_test', projectId: 'proj_1' };
    const idle = (sandbox: PlatformFactorySandbox, settings = {}) =>
      (sandbox.create(ctx, settings) as any)._idleTimeoutMinutes;
    const advertised = (sandbox: PlatformFactorySandbox) =>
      (describeFactorySandbox(sandbox).settingsSchema.properties?.idleTimeoutMinutes as { default?: unknown }).default;

    const host = new PlatformFactorySandbox({ ...client, idleTimeoutMinutes: 30 });
    expect(idle(host)).toBe(30);
    expect(advertised(host)).toBe(30);

    const hostAndDefaults = new PlatformFactorySandbox({
      ...client,
      idleTimeoutMinutes: 30,
      defaults: { idleTimeoutMinutes: 15 },
    });
    expect(idle(hostAndDefaults)).toBe(15);
    expect(advertised(hostAndDefaults)).toBe(15);
    expect(idle(hostAndDefaults, { idleTimeoutMinutes: 10 })).toBe(10);

    expect(idle(new PlatformFactorySandbox(client))).toBe(5);
  });

  it('keeps ports private unless the setting, provider default or host option opens them', () => {
    const ctx = listContext();
    const client = { accessToken: 'sk_test', projectId: 'proj_1' };
    const open = (sandbox: PlatformFactorySandbox, settings = {}) =>
      (sandbox.create(ctx, settings) as any)._publicPorts;
    const advertised = (sandbox: PlatformFactorySandbox) =>
      (describeFactorySandbox(sandbox).settingsSchema.properties?.publicPorts as { default?: unknown }).default;

    const bare = new PlatformFactorySandbox(client);
    expect(open(bare)).toBe(false);
    expect(advertised(bare)).toBe(false);
    expect(open(bare, { publicPorts: true })).toBe(true);

    const host = new PlatformFactorySandbox({ ...client, publicPorts: true });
    expect(open(host)).toBe(true);
    expect(advertised(host)).toBe(true);
    expect(open(host, { publicPorts: false })).toBe(false);

    const hostAndDefaults = new PlatformFactorySandbox({
      ...client,
      publicPorts: true,
      defaults: { publicPorts: false },
    });
    expect(open(hostAndDefaults)).toBe(false);
    expect(advertised(hostAndDefaults)).toBe(false);
  });

  it('sends the public ports setting when the session sandbox is created', async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const sandbox = new PlatformFactorySandbox({
      accessToken: 'sk_test',
      projectId: 'proj_1',
      environmentId: 'env_1',
      fetch: fetchMock,
    });
    const created = sandbox.create({ sessionId: 'sess_3', getRepositoryAccess: undefined }, { publicPorts: true });
    await created._start();

    const create = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(create[1].body as string).publicPorts).toBe(true);
  });

  it("tags the session sandbox with the session's thread when it is created", async () => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    const createdResponse = () =>
      new Response(JSON.stringify({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    const fetchMock = vi.fn(async () => createdResponse());
    const sandbox = new PlatformFactorySandbox({
      accessToken: 'sk_test',
      projectId: 'proj_1',
      environmentId: 'env_1',
      fetch: fetchMock,
    });
    const createHeaders = async (ctx: FactorySandboxContext) => {
      fetchMock.mockClear();
      await sandbox.create(ctx, {})._start();
      const create = fetchMock.mock.calls.find(([, init]) => (init as RequestInit)?.method === 'POST')!;
      return (create[1] as RequestInit).headers as Headers;
    };

    const tagged = await createHeaders({ sessionId: 'sess_4', threadId: 'thread_4', getRepositoryAccess: undefined });
    expect(tagged.get('x-mastra-session-id')).toBe('sess_4');
    expect(tagged.get('x-mastra-thread-id')).toBe('thread_4');

    const untagged = await createHeaders({ sessionId: 'sess_5', getRepositoryAccess: undefined });
    expect(untagged.get('x-mastra-session-id')).toBe('sess_5');
    expect(untagged.get('x-mastra-thread-id')).toBeNull();
  });

  describe('builds', () => {
    function buildFetch(
      results: Array<{ status: 'ready' | 'pending' | 'failed'; templateId: string; error?: string }>,
    ) {
      const bodies: string[] = [];
      const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(String(init?.body));
        const result = results.length > 1 ? results.shift()! : results[0]!;
        return new Response(JSON.stringify(result), { status: 200 });
      });
      return { fetchMock, bodies };
    }

    function buildSandbox(fetchMock: typeof fetch) {
      return new PlatformFactorySandbox({
        accessToken: 'sk_test',
        projectId: 'proj_1',
        environmentId: 'env_1',
        env: { RUNTIME_ONLY: '1' },
        fetch: fetchMock,
      });
    }

    function statusFetch(
      started: { status: 'ready' | 'pending' | 'failed'; templateId: string },
      listed: Array<{ templateId: string; status: 'pending' | 'building' | 'ready' | 'failed'; error?: string }>,
    ) {
      const calls: Array<{ url: string; method: string }> = [];
      const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ url: String(url), method });
        if (method === 'POST') return new Response(JSON.stringify(started), { status: 200 });
        const id = decodeURIComponent(new URL(String(url)).pathname.split('/').pop()!);
        const build = listed.find(entry => entry.templateId === id);
        return build
          ? new Response(JSON.stringify({ ...build, updatedAt: '2026-11-30T00:00:00.000Z' }), { status: 200 })
          : new Response(JSON.stringify({ error: { message: 'not found', type: 'not_found' } }), { status: 404 });
      });
      return { fetchMock, calls };
    }

    it('starts the current template build, then reads its status without submitting a definition', async () => {
      const { fetchMock, calls } = statusFetch({ status: 'pending', templateId: 'tpl_1' }, [
        { templateId: 'tpl_1', status: 'ready' },
      ]);
      const { bodies, fetchMock: startFetch } = buildFetch([{ status: 'pending', templateId: 'tpl_1' }]);
      const starter = buildSandbox(startFetch as unknown as typeof fetch);
      const ctx = listContext();

      const started = await starter.builds!.start(ctx, { cpuCount: 4 });
      expect(started).toEqual({ buildId: 'tpl_1', templateId: 'tpl_1', status: 'pending' });
      expect(String(startFetch.mock.calls[0]![0])).toContain('/projects/proj_1/sandbox/templates/builds');
      const sent = JSON.parse(bodies[0]!);
      expect(sent.environmentId).toBe('env_1');
      expect(JSON.stringify(sent.templateDefinition)).toContain('"cpuCount"');
      expect(JSON.stringify(sent)).not.toContain('RUNTIME_ONLY');

      const polled = await buildSandbox(fetchMock as unknown as typeof fetch).builds!.get(
        ctx,
        { cpuCount: 4 },
        'tpl_1',
      );
      expect(polled).toEqual({
        buildId: 'tpl_1',
        templateId: 'tpl_1',
        status: 'ready',
        finishedAt: '2026-11-30T00:00:00.000Z',
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.method).toBe('GET');
      expect(calls[0]!.url).toContain('/projects/proj_1/sandbox/templates/builds/tpl_1?environmentId=env_1');
    });

    it('keeps no build history, since template builds are shared by the whole environment', () => {
      expect(new PlatformFactorySandbox().builds.list).toBeUndefined();
    });

    it('reports a failed build with the reason Platform gives', async () => {
      const { fetchMock } = statusFetch({ status: 'pending', templateId: 'tpl_1' }, [
        { templateId: 'tpl_1', status: 'failed', error: 'apt-get exited 100' },
      ]);
      expect(await buildSandbox(fetchMock as unknown as typeof fetch).builds!.get(listContext(), {}, 'tpl_1')).toEqual({
        buildId: 'tpl_1',
        templateId: 'tpl_1',
        status: 'failed',
        finishedAt: '2026-11-30T00:00:00.000Z',
        error: 'apt-get exited 100',
      });
    });

    it('reports when a finished build finished, and no finish time for one still running', async () => {
      const { fetchMock } = statusFetch({ status: 'pending', templateId: 'tpl_1' }, [
        { templateId: 'tpl_1', status: 'building' },
        { templateId: 'tpl_2', status: 'ready' },
      ]);
      const sandbox = buildSandbox(fetchMock as unknown as typeof fetch);
      expect(await sandbox.builds!.get(listContext(), {}, 'tpl_1')).not.toHaveProperty('finishedAt');
      expect((await sandbox.builds!.get(listContext(), {}, 'tpl_2')).finishedAt).toBe('2026-11-30T00:00:00.000Z');
    });

    it("reads one page of a failed build's log from the offset", async () => {
      const entry = (message: string) => ({ timestamp: '2026-11-30T00:00:00.000Z', level: 'error', message });
      const pages: Record<string, unknown[]> = {
        '4': [entry('step 1'), entry('step 2')],
        '6': [entry('boom')],
        '7': [],
      };
      const urls: URL[] = [];
      const fetchMock = vi.fn(async (url: string | URL) => {
        const read = new URL(String(url));
        urls.push(read);
        const offset = read.searchParams.get('logsOffset');
        return new Response(
          JSON.stringify({
            templateId: 'tpl_1',
            status: 'failed',
            updatedAt: '2026-11-30T00:00:00.000Z',
            error: 'Template build failed',
            failedStep: '8',
            ...(offset !== null && { logEntries: pages[offset] }),
          }),
          { status: 200 },
        );
      });
      const sandbox = buildSandbox(fetchMock as unknown as typeof fetch);

      const build = await sandbox.builds!.get(listContext(), {}, 'tpl_1', { logsOffset: 4 });

      expect(build).toEqual({
        buildId: 'tpl_1',
        templateId: 'tpl_1',
        status: 'failed',
        finishedAt: '2026-11-30T00:00:00.000Z',
        error: 'Template build failed',
        failedStep: '8',
        logs: ['[2026-11-30T00:00:00.000Z] [error] step 1', '[2026-11-30T00:00:00.000Z] [error] step 2'],
      });
      expect(urls.map(url => url.searchParams.get('logsOffset'))).toEqual(['4']);

      urls.length = 0;
      await sandbox.builds!.get(listContext(), {}, 'tpl_1');
      expect(urls).toHaveLength(1);
      expect(urls[0]!.searchParams.has('logsOffset')).toBe(false);
    });

    it('reports a build Platform does not have as unknown', async () => {
      const { fetchMock } = statusFetch({ status: 'ready', templateId: 'tpl_1' }, [
        { templateId: 'tpl_1', status: 'ready' },
      ]);
      const read = await buildSandbox(fetchMock as unknown as typeof fetch).builds!.get(
        listContext(),
        {},
        'tpl_old_head',
      );
      expect(read.status).toBe('unknown');
      expect(read.error).toContain('tpl_old_head');
    });

    it('builds the resources-only template for a session without repositories', async () => {
      const { fetchMock, bodies } = buildFetch([{ status: 'ready', templateId: 'tpl_bare' }]);
      const sandbox = buildSandbox(fetchMock as unknown as typeof fetch);
      await expect(sandbox.builds!.start({ sessionId: 's', getRepositoryAccess: undefined }, {})).resolves.toEqual({
        buildId: 'tpl_bare',
        templateId: 'tpl_bare',
        status: 'ready',
      });
      expect(JSON.stringify(JSON.parse(bodies[0]!).templateDefinition)).toContain('"memoryMB"');
    });
  });
});
