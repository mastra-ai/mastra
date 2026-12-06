import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi, beforeEach } from 'vitest';

// createMastraCode() pulls in a large module graph, so these tests routinely
// exceed the 5s default (matches the sibling headless/libsql suites).
vi.setConfig({ testTimeout: 30_000 });

// Captures the createSession() args so tests can assert on wiring (e.g.
// id/ownerId). Hoisted so the vi.mock factory can reference it.
const createSessionCalls = vi.hoisted<
  Array<{ id?: string; ownerId?: string; resourceId?: string; createInitialThread?: boolean }>
>(() => []);

// Captures the AgentController constructor initialState so tests can assert on
// which settings.json values were seeded into session state.
const controllerInitialStates = vi.hoisted<Array<Record<string, unknown>>>(() => []);
const agentConfigs = vi.hoisted<Array<Record<string, unknown>>>(() => []);
const authCredentials = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock('@mastra/core/llm', () => ({
  MastraModelGateway: class {},
  GatewayRegistry: {
    getInstance: vi.fn(() => ({
      syncGateways: vi.fn(),
      getProviders: vi.fn(() => ({})),
    })),
  },
  PROVIDER_REGISTRY: {},
  // The real router throws like this when the provider's key isn't in the environment.
  ModelRouterEmbeddingModel: class {
    constructor(id: string) {
      throw new Error(`API key not found for provider ${id.split('/')[0]}`);
    }
  },
}));

vi.mock('@mastra/core/agent', () => ({
  Agent: class {},
  SignalProvider: class {},
}));

vi.mock('@mastra/core/coding-agent', () => ({
  createCodingAgent: (config: Record<string, unknown>) => {
    agentConfigs.push(config);
    return {};
  },
}));

vi.mock('@mastra/core/agent-controller', () => ({
  AgentController: class {
    constructor(config: {
      resourceId?: string;
      initialState?: Record<string, unknown>;
      intervalHandlers?: Array<{ immediate?: boolean; handler: () => unknown }>;
    }) {
      controllerInitialStates.push(config.initialState ?? {});
      for (const interval of config.intervalHandlers ?? []) {
        if (interval.immediate !== false) void interval.handler();
      }
    }

    async init() {}

    onSessionCreated() {
      return () => {};
    }

    onSessionDeleted() {
      return () => {};
    }

    getMastra() {
      return undefined;
    }

    async createSession(args?: { id?: string; ownerId?: string; resourceId?: string; createInitialThread?: boolean }) {
      createSessionCalls.push({
        id: args?.id,
        ownerId: args?.ownerId,
        resourceId: args?.resourceId,
        createInitialThread: args?.createInitialThread,
      });
      return {
        subscribe() {},
        thread: { getId: () => undefined },
      };
    }
  },
  taskWriteTool: {},
  taskCheckTool: {},
}));

vi.mock('@mastra/core/processors', () => ({
  AnthropicCacheProcessor: class {},
  AgentsMDInjector: class {},
  createBackgroundWorkSignalProcessor: () => ({}),
  CyberRefusalHandler: class {},
  isBadRequestError: (error: unknown) =>
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    (error as { statusCode?: unknown }).statusCode === 400,
  PrefillErrorHandler: class {},
  ProviderHistoryCompat: class {},
  StreamErrorRetryProcessor: class {},
}));

vi.mock('./agents/instructions.js', () => ({
  getDynamicInstructions: vi.fn(),
}));

vi.mock('./agents/memory.js', () => ({
  getDynamicMemory: vi.fn(),
}));

vi.mock('./agents/model.js', () => ({
  createMastraCodeGateway: vi.fn(() => ({})),
  createMastraCodeModelCatalogProvider: vi.fn(() => vi.fn()),
  getDynamicModel: vi.fn(),
  getGoalJudgeModel: vi.fn(),
  resolveModel: vi.fn(),
}));

vi.mock('./agents/tools.js', () => ({ createDynamicTools: vi.fn(), createToolHooks: vi.fn() }));
vi.mock('./agents/workspace.js', () => ({ getDynamicWorkspace: vi.fn(), getGoalJudgeTools: vi.fn() }));

vi.mock('./auth/storage.js', () => ({
  AuthStorage: class {
    get(provider: string) {
      return authCredentials.get(provider);
    }
    getStoredApiKey() {
      return undefined;
    }
    loadStoredApiKeysIntoEnv() {}
  },
  getOAuthProviders: () => [
    { id: 'anthropic' },
    { id: 'openai-codex' },
    { id: 'github-copilot' },
    { id: 'kimi-for-coding' },
    { id: 'xai' },
  ],
}));

vi.mock('./hooks/index.js', () => ({ HookManager: class {} }));
vi.mock('./mcp/index.js', () => ({ createMcpManager: vi.fn() }));

vi.mock('./onboarding/packs.js', () => ({
  getAvailableModePacks: vi.fn(() => []),
  getAvailableOmPacks: vi.fn(() => []),
}));

vi.mock('./onboarding/settings.js', () => ({
  OBSERVABILITY_AUTH_PREFIX: 'observability:',
  getCustomProviderId: vi.fn(),
  parseExperimentalAgentSetting: vi.fn(value => value ?? null),
  loadSettings: vi.fn(() => ({
    onboarding: { completedAt: null, skippedAt: null, version: 0, modePackId: null, omPackId: null },
    models: {
      modeDefaults: {},
      activeOmPackId: null,
      omModelOverride: null,
      observerModelOverride: null,
      reflectorModelOverride: null,
      omObservationThreshold: null,
      omReflectionThreshold: null,
      subagentModels: {},
    },
    preferences: { yolo: null, theme: 'auto', thinkingLevel: 'off', previewLines: 2 },
    storage: { backend: 'libsql', libsql: {}, pg: {} },
    customModelPacks: [],
    customProviders: [],
    modelUseCounts: {},
    updateDismissedVersion: null,
    memoryGateway: {},
    lsp: {},
    browser: {
      enabled: false,
      provider: 'stagehand',
      headless: false,
      viewport: { width: 1280, height: 720 },
      stagehand: { env: 'LOCAL' },
    },
    observability: { resources: {}, localTracing: false },
  })),
  MASTRA_GATEWAY_PROVIDER: 'mastra',
  resolveModelDefaults: vi.fn(() => ({ build: '', plan: '', fast: '' })),
  resolveOmModel: vi.fn(() => ''),
  resolveOmRoleModel: vi.fn(() => ''),
  saveSettings: vi.fn(),
  toCustomProviderModelId: vi.fn(),
}));

vi.mock('./permissions.js', () => ({ getToolCategory: vi.fn() }));

vi.mock('./providers/claude-max.js', () => ({
  setAuthStorage: vi.fn(),
}));

vi.mock('./providers/openai-codex.js', () => ({
  setAuthStorage: vi.fn(),
}));

vi.mock('./providers/github-copilot.js', () => ({
  setAuthStorage: vi.fn(),
}));

vi.mock('./providers/xai.js', () => ({
  setAuthStorage: vi.fn(),
}));

vi.mock('./tools/index.js', () => ({
  defaultTools: {},
  // `createMastraCode` registers the host submit_plan tool through the controller config, so the
  // barrel mock has to provide it; the stub only needs the shape the registration reads.
  createSubmitPlanTool: (options?: { plansDir?: string }) => ({ id: 'submit_plan', createSubmitPlanOptions: options }),
}));
vi.mock('./schema.js', () => ({ stateSchema: {} }));
vi.mock('./tui/theme.js', () => ({ mastra: {} }));
vi.mock('./utils/gateway-sync.js', () => ({ syncGateways: vi.fn() }));

vi.mock('./utils/project.js', () => ({
  detectProject: vi.fn((cwd?: string) => ({
    mode: 'none',
    rootPath: cwd ?? process.cwd(),
    resourceId: `mock-resource-${cwd ?? process.cwd()}`,
    packageManager: 'pnpm',
    hasGit: false,
    contextFiles: [],
  })),
  getStorageConfig: vi.fn(() => ({ type: 'memory' })),
  getResourceIdOverride: vi.fn(() => undefined),
}));

vi.mock('./utils/storage-factory.js', () => ({
  createStorage: vi.fn(() => ({ storage: new InMemoryStore({ id: 'startup-test' }), backend: 'memory' })),
  createVectorStore: vi.fn(() => ({})),
}));

vi.mock('./utils/thread-lock.js', () => ({
  acquireThreadLock: vi.fn(),
  releaseThreadLock: vi.fn(),
}));

vi.mock('./utils/maintenance-lock.js', () => ({
  registerSessionAndWaitForMaintenance: vi.fn(async () => {}),
  unregisterSession: vi.fn(),
  UNKNOWN_OWNER: -1,
}));

describe('code agent scorers', () => {
  beforeEach(() => {
    agentConfigs.length = 0;
  });

  it('registers no scorers by default', async () => {
    const { createMastraCode } = await import('./index.js');
    await createMastraCode();

    expect(agentConfigs.at(-1)).not.toHaveProperty('scorers');
  });

  it('passes caller-provided scorers to the coding agent', async () => {
    const { createMastraCode } = await import('./index.js');
    const scorers = () => ({});
    await createMastraCode({ scorers });

    expect(agentConfigs.at(-1)?.scorers).toBe(scorers);
  });
});

describe('createMastraCode startup performance', () => {
  it('does not wait for background gateway sync before returning storage warnings', async () => {
    const [{ syncGateways }, { createStorage }] = await Promise.all([
      import('./utils/gateway-sync.js'),
      import('./utils/storage-factory.js'),
    ]);
    let resolveSync: (() => void) | undefined;
    vi.mocked(syncGateways).mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveSync = resolve;
        }),
    );
    vi.mocked(createStorage).mockReturnValue({
      storage: new InMemoryStore({ id: 'startup-test' }),
      backend: 'memory',
      warning: 'Storage fallback warning',
    } as never);
    const { createMastraCode } = await import('./index.js');

    // The contract under test: createMastraCode() resolves with the storage
    // warning without kicking off gateway sync during startup. The periodic
    // heartbeat is intentionally not immediate so startup is never coupled to
    // sync timing or failures.
    const result = await createMastraCode();

    expect(result.storageWarning).toBe('Storage fallback warning');
    expect(syncGateways).not.toHaveBeenCalled();
    resolveSync?.();
    // Almost all of this test's wall time is transforming and importing the
    // entry module graph, not the startup path it asserts on: measured at
    // ~9s on an idle machine and ~57s under heavy load, for the same code.
    // A tight budget here fails on that import cost rather than on the
    // ordering contract, so give it room for a contended runner.
  }, 60_000);
});

describe('recall embedder', () => {
  it('fails on a missing provider key before registering the session or opening storage', async () => {
    const [{ registerSessionAndWaitForMaintenance }, { createStorage }] = await Promise.all([
      import('./utils/maintenance-lock.js'),
      import('./utils/storage-factory.js'),
    ]);
    vi.mocked(registerSessionAndWaitForMaintenance).mockClear();
    vi.mocked(createStorage).mockClear();
    const { createMastraCode } = await import('./index.js');

    await expect(createMastraCode({ embedder: 'openai/text-embedding-3-small' })).rejects.toThrow(
      'API key not found for provider openai',
    );
    expect(registerSessionAndWaitForMaintenance).not.toHaveBeenCalled();
    expect(createStorage).not.toHaveBeenCalled();
  });
});

describe('storage maintenance exclusion', () => {
  it('registers the session and waits for maintenance before opening storage', async () => {
    const [{ registerSessionAndWaitForMaintenance }, { createStorage }] = await Promise.all([
      import('./utils/maintenance-lock.js'),
      import('./utils/storage-factory.js'),
    ]);
    const order: string[] = [];
    let finishMaintenance!: () => void;
    vi.mocked(registerSessionAndWaitForMaintenance).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          order.push('wait');
          finishMaintenance = () => {
            order.push('maintenance-done');
            resolve();
          };
        }),
    );
    vi.mocked(createStorage).mockImplementationOnce(async () => {
      order.push('storage');
      return { storage: new InMemoryStore({ id: 'maintenance-test' }), backend: 'memory' };
    });
    const { createMastraCode } = await import('./index.js');

    const started = createMastraCode();
    await vi.waitFor(() => expect(order).toEqual(['wait']));
    // Give startup ample turns to (incorrectly) open storage while maintenance is pending.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(order).not.toContain('storage');

    finishMaintenance();
    await started;

    expect(order).toEqual(['wait', 'maintenance-done', 'storage']);
  });

  it('unregisters the session when opening storage fails', async () => {
    const [{ unregisterSession }, { createStorage }] = await Promise.all([
      import('./utils/maintenance-lock.js'),
      import('./utils/storage-factory.js'),
    ]);
    const failure = new Error('storage unavailable');
    vi.mocked(createStorage).mockRejectedValueOnce(failure);
    const { createMastraCode } = await import('./index.js');

    await expect(createMastraCode()).rejects.toBe(failure);
    expect(unregisterSession).toHaveBeenCalled();
  });
});

describe('scores storage domain', () => {
  it('discards score writes by default without retaining them', async () => {
    const { DiscardingScoresStorage } = await import('./utils/discarding-scores-storage.js');
    const { createMastraCode } = await import('./index.js');
    const result = await createMastraCode();
    const scores = await result.storage.getStore('scores');

    expect(scores).toBeInstanceOf(DiscardingScoresStorage);
    const saved = await scores!.saveScore({
      scorerId: 'custom',
      entityId: 'thread-1',
      runId: 'run-1',
      output: { ok: true },
      score: 1,
      scorer: {},
      source: 'LIVE',
      entity: {},
    });
    expect(saved.score.id).toEqual(expect.any(String));
    expect(await scores!.getScoreById({ id: saved.score.id })).toBeNull();
  });

  it('persists score writes when explicitly enabled', async () => {
    const { DiscardingScoresStorage } = await import('./utils/discarding-scores-storage.js');
    const { createMastraCode } = await import('./index.js');
    const result = await createMastraCode({
      storage: new InMemoryStore({ id: 'persistent-scores' }),
      storageBackend: 'libsql',
      disableScoreStorage: false,
    });
    const scores = await result.storage.getStore('scores');

    expect(scores).not.toBeInstanceOf(DiscardingScoresStorage);
    const saved = await scores!.saveScore({
      scorerId: 'custom',
      entityId: 'thread-1',
      runId: 'run-1',
      output: { ok: true },
      score: 1,
      scorer: {},
      source: 'LIVE',
      entity: {},
    });
    expect(await scores!.getScoreById({ id: saved.score.id })).toMatchObject({ scorerId: 'custom' });
  });
});

describe('Kimi startup access', () => {
  it('rejects stored OAuth credentials without a valid device ID for OM pack selection', async () => {
    const previousApiKey = process.env.KIMI_API_KEY;
    const { getAvailableOmPacks } = await import('./onboarding/packs.js');
    const { createMastraCode } = await import('./index.js');

    try {
      delete process.env.KIMI_API_KEY;
      authCredentials.set('kimi-for-coding', {
        type: 'oauth',
        access: 'access-token',
        refresh: 'refresh-token',
        expires: Date.now() + 60_000,
      });
      vi.mocked(getAvailableOmPacks).mockClear();

      await createMastraCode({ cwd: '/tmp/project-invalid-kimi-oauth' });

      expect(getAvailableOmPacks).toHaveBeenLastCalledWith(expect.objectContaining({ 'kimi-for-coding': false }));
    } finally {
      authCredentials.clear();
      if (previousApiKey === undefined) delete process.env.KIMI_API_KEY;
      else process.env.KIMI_API_KEY = previousApiKey;
    }
  });
});

describe('createAuthStorage', () => {
  it('wires the same AuthStorage instance into every OAuth-capable provider', async () => {
    const claudeMax = await import('./providers/claude-max.js');
    const openaiCodex = await import('./providers/openai-codex.js');
    const githubCopilot = await import('./providers/github-copilot.js');
    const xai = await import('./providers/xai.js');
    const { createAuthStorage } = await import('./index.js');

    const authStorage = createAuthStorage();

    expect(claudeMax.setAuthStorage).toHaveBeenCalledWith(authStorage);
    expect(openaiCodex.setAuthStorage).toHaveBeenCalledWith(authStorage);
    expect(githubCopilot.setAuthStorage).toHaveBeenCalledWith(authStorage);
    expect(xai.setAuthStorage).toHaveBeenCalledWith(authStorage);
  });
});

describe('settings.json OM seeding', () => {
  beforeEach(() => {
    controllerInitialStates.length = 0;
  });

  it('seeds OM knobs from settings.json by default', async () => {
    const { resolveOmRoleModel, loadSettings } = await import('./onboarding/settings.js');
    vi.mocked(resolveOmRoleModel).mockReturnValue('openai/gpt-5-mini');
    const baseSettings = vi.mocked(loadSettings)();
    vi.mocked(loadSettings).mockReturnValue({
      ...baseSettings,
      models: { ...baseSettings.models, omObservationThreshold: 30000 },
    });
    const { createMastraCode } = await import('./index.js');

    try {
      await createMastraCode({ cwd: '/tmp/project-om-seed' });

      expect(controllerInitialStates).toHaveLength(1);
      expect(controllerInitialStates[0]!.observerModelId).toBe('openai/gpt-5-mini');
      expect(controllerInitialStates[0]!.reflectorModelId).toBe('openai/gpt-5-mini');
      expect(controllerInitialStates[0]!.observationThreshold).toBe(30000);
    } finally {
      vi.mocked(resolveOmRoleModel).mockReturnValue('');
      vi.mocked(loadSettings).mockReturnValue(baseSettings);
    }
  });

  it('preserves auto OM selection when settings are untouched', async () => {
    const { resolveOmRoleModel, loadSettings } = await import('./onboarding/settings.js');
    vi.mocked(resolveOmRoleModel).mockReturnValue(null);
    const baseSettings = vi.mocked(loadSettings)();
    const { createMastraCode } = await import('./index.js');

    try {
      await createMastraCode({ cwd: '/tmp/project-provider-om-seed' });

      expect(controllerInitialStates).toHaveLength(1);
      expect(controllerInitialStates[0]!.observerModelId).toBeUndefined();
      expect(controllerInitialStates[0]!.reflectorModelId).toBeUndefined();
      expect(controllerInitialStates[0]!.observerModelSelection).toBe('auto');
      expect(controllerInitialStates[0]!.reflectorModelSelection).toBe('auto');
    } finally {
      vi.mocked(resolveOmRoleModel).mockReturnValue('');
      vi.mocked(loadSettings).mockReturnValue(baseSettings);
    }
  });

  it('does not resolve model packs for startup mode defaults', async () => {
    const { getAvailableModePacks } = await import('./onboarding/packs.js');
    const { resolveModelDefaults } = await import('./onboarding/settings.js');
    const { createMastraCode } = await import('./index.js');
    vi.mocked(getAvailableModePacks).mockClear();
    vi.mocked(resolveModelDefaults).mockClear();

    await createMastraCode({ cwd: '/tmp/project-no-runtime-packs' });

    expect(getAvailableModePacks).not.toHaveBeenCalled();
    expect(resolveModelDefaults).not.toHaveBeenCalled();
  });

  it('does not seed OM knobs when disableSettingsOmSeed is set', async () => {
    const { resolveOmRoleModel, loadSettings } = await import('./onboarding/settings.js');
    vi.mocked(resolveOmRoleModel).mockReturnValue('openai/gpt-5-mini');
    const baseSettings = vi.mocked(loadSettings)();
    vi.mocked(loadSettings).mockReturnValue({
      ...baseSettings,
      models: { ...baseSettings.models, omObservationThreshold: 30000 },
    });
    const { createMastraCode } = await import('./index.js');

    try {
      await createMastraCode({ cwd: '/tmp/project-om-no-seed', disableSettingsOmSeed: true });

      expect(controllerInitialStates).toHaveLength(1);
      expect(controllerInitialStates[0]!).not.toHaveProperty('observerModelId');
      expect(controllerInitialStates[0]!).not.toHaveProperty('reflectorModelId');
      expect(controllerInitialStates[0]!).not.toHaveProperty('observationThreshold');
      expect(controllerInitialStates[0]!).not.toHaveProperty('observeAttachments');
    } finally {
      vi.mocked(resolveOmRoleModel).mockReturnValue('');
      vi.mocked(loadSettings).mockReturnValue(baseSettings);
    }
  });

  it('seeds the configured observationalMemory threshold when settings.json has none', async () => {
    const { createMastraCode } = await import('./index.js');

    await createMastraCode({
      cwd: '/tmp/project-om-config-default',
      observationalMemory: { observationThreshold: 150_000 },
    });
    await createMastraCode({
      cwd: '/tmp/project-om-config-default-no-seed',
      disableSettingsOmSeed: true,
      observationalMemory: { observationThreshold: 150_000 },
    });

    expect(controllerInitialStates).toHaveLength(2);
    expect(controllerInitialStates[0]!.observationThreshold).toBe(150_000);
    expect(controllerInitialStates[1]!.observationThreshold).toBe(150_000);
  });

  it('lets a settings.json threshold win over the configured observationalMemory default', async () => {
    const { loadSettings } = await import('./onboarding/settings.js');
    const baseSettings = vi.mocked(loadSettings)();
    vi.mocked(loadSettings).mockReturnValue({
      ...baseSettings,
      models: { ...baseSettings.models, omObservationThreshold: 60_000 },
    });
    const { createMastraCode } = await import('./index.js');

    try {
      await createMastraCode({
        cwd: '/tmp/project-om-config-user',
        observationalMemory: { observationThreshold: 150_000 },
      });

      expect(controllerInitialStates[0]!.observationThreshold).toBe(60_000);
    } finally {
      vi.mocked(loadSettings).mockReturnValue(baseSettings);
    }
  });
});

describe('AgentController session id and ownerId wiring', () => {
  beforeEach(() => {
    createSessionCalls.length = 0;
  });

  it('passes non-empty, deterministic id and ownerId into createSession', async () => {
    const { createMastraCode } = await import('./index.js');
    await createMastraCode({ cwd: '/tmp/project-alpha' });

    expect(createSessionCalls).toHaveLength(1);
    const call = createSessionCalls[0]!;
    expect(call.id).toBeTruthy();
    expect(call.id).toMatch(/^mastracode-session-/);
    expect(call.ownerId).toBeTruthy();
    expect(call.ownerId).toMatch(/^mastracode-/);
  });

  it('can defer initial thread creation during local boot', async () => {
    const { createMastraCode } = await import('./index.js');

    await createMastraCode({ cwd: '/tmp/project-deferred-thread', createInitialThread: false });

    expect(createSessionCalls).toHaveLength(1);
    expect(createSessionCalls[0]!.createInitialThread).toBe(false);
  });

  it('derives stable id and ownerId for the same cwd across calls', async () => {
    const { createMastraCode } = await import('./index.js');
    await createMastraCode({ cwd: '/tmp/project-beta' });
    await createMastraCode({ cwd: '/tmp/project-beta' });

    expect(createSessionCalls).toHaveLength(2);
    expect(createSessionCalls[0]!.id).toBe(createSessionCalls[1]!.id);
    expect(createSessionCalls[0]!.ownerId).toBe(createSessionCalls[1]!.ownerId);
  });

  it('produces distinct ids for different cwds', async () => {
    const { createMastraCode } = await import('./index.js');
    await createMastraCode({ cwd: '/tmp/project-gamma' });
    await createMastraCode({ cwd: '/tmp/project-delta' });

    expect(createSessionCalls).toHaveLength(2);
    expect(createSessionCalls[0]!.id).not.toBe(createSessionCalls[1]!.id);
  });
});

describe('resolveCloudObservabilityConfig', () => {
  const settings = () => ({ observability: { resources: {}, localTracing: false } }) as any;
  const noAuth = { getStoredApiKey: () => undefined } as any;

  it('returns undefined when nothing is configured so no platform exporter is constructed', async () => {
    const { resolveCloudObservabilityConfig } = await import('./index.js');
    expect(resolveCloudObservabilityConfig(settings(), noAuth, 'res', {})).toBeUndefined();
  });

  it('ignores the host project MASTRA_* env vars loaded from the cwd .env', async () => {
    const { resolveCloudObservabilityConfig } = await import('./index.js');
    const env = { MASTRA_CLOUD_ACCESS_TOKEN: 'tok', MASTRA_PROJECT_ID: 'ae68feda-c5e2-4637-a148-4d0a020b5de5' };
    expect(resolveCloudObservabilityConfig(settings(), noAuth, 'res', env)).toBeUndefined();
  });

  it('reads MASTRACODE_* env vars', async () => {
    const { resolveCloudObservabilityConfig } = await import('./index.js');
    const env = { MASTRACODE_CLOUD_ACCESS_TOKEN: 'tok', MASTRACODE_PROJECT_ID: 'proj_1' };
    expect(resolveCloudObservabilityConfig(settings(), noAuth, 'res', env)).toEqual({
      accessToken: 'tok',
      projectId: 'proj_1',
    });
  });

  it('prefers per-resource settings over env vars', async () => {
    const { resolveCloudObservabilityConfig } = await import('./index.js');
    const s = settings();
    s.observability.resources.res = { projectId: 'proj_settings', configuredAt: 0 };
    const auth = { getStoredApiKey: (k: string) => (k === 'observability:res' ? 'stored' : undefined) } as any;
    const env = { MASTRACODE_CLOUD_ACCESS_TOKEN: 'tok', MASTRACODE_PROJECT_ID: 'proj_env' };
    expect(resolveCloudObservabilityConfig(s, auth, 'res', env)).toEqual({
      accessToken: 'stored',
      projectId: 'proj_settings',
    });
  });
});
