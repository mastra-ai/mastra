const { appDataDir, previousEnv } = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/mastracode-model-kimi-${process.pid}`;
  const previous = {
    appDataDir: process.env.MASTRA_APP_DATA_DIR,
    kimiApiKey: process.env.KIMI_API_KEY,
    mastraGatewayApiKey: process.env.MASTRA_GATEWAY_API_KEY,
  };
  process.env.MASTRA_APP_DATA_DIR = dir;
  return { appDataDir: dir, previousEnv: previous };
});

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { Agent } from '@mastra/core/agent';
import { MastraGateway } from '@mastra/core/llm';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { setRequestAccountSelection } from '../auth/account-routing-context.js';
import type { CredentialStore } from '../auth/types.js';
import { MODEL_ROUTE_MAX_ENTRIES } from '../constants.js';
import { MODEL_FALLBACK_STATE_KEY } from '../model-fallback.js';
import type { PendingModelFallback } from '../model-fallback.js';
import { loadSettings } from '../onboarding/settings.js';
import { setCredentialStoreProvider, withCredentialTenantPreparation } from './credential-resolver.js';
import { MastraCodeGateway } from './mastracode-gateway.js';
import {
  activeHostRouteModelIds,
  advanceHostModelRoute,
  createRequestScopedCredentialStore,
  getActiveRouteMemoryModelId,
  getDynamicModel,
  getGoalJudgeModel,
  resolveModel,
  resolveRunHostModelRoute,
  setHostModelRoute,
  startHostModelRouteOnRecentFallback,
} from './model.js';

afterEach(() => {
  if (previousEnv.kimiApiKey === undefined) delete process.env.KIMI_API_KEY;
  else process.env.KIMI_API_KEY = previousEnv.kimiApiKey;
  if (previousEnv.mastraGatewayApiKey === undefined) delete process.env.MASTRA_GATEWAY_API_KEY;
  else process.env.MASTRA_GATEWAY_API_KEY = previousEnv.mastraGatewayApiKey;
  setCredentialStoreProvider(undefined);
  vi.restoreAllMocks();
});

afterAll(() => {
  if (previousEnv.appDataDir === undefined) delete process.env.MASTRA_APP_DATA_DIR;
  else process.env.MASTRA_APP_DATA_DIR = previousEnv.appDataDir;
  rmSync(appDataDir, { recursive: true, force: true });
});

describe('request-scoped credentials', () => {
  it('keeps concurrent request account selections independent', async () => {
    const accounts = [
      {
        type: 'oauth-account' as const,
        id: 'anthropic:a',
        label: 'Account A',
        addedAt: '2026-01-01T00:00:00.000Z',
        active: true,
        access: 'token-a',
        refresh: 'refresh-a',
        expires: Date.now() + 60_000,
      },
      {
        type: 'oauth-account' as const,
        id: 'anthropic:b',
        label: 'Account B',
        addedAt: '2026-01-01T00:00:00.000Z',
        active: false,
        access: 'token-b',
        refresh: 'refresh-b',
        expires: Date.now() + 60_000,
      },
    ];
    const base = {
      reload: vi.fn(),
      get: vi.fn(() => ({ type: 'oauth', access: 'token-a', refresh: 'refresh-a', expires: Date.now() + 60_000 })),
      getStoredApiKey: vi.fn(),
      getApiKey: vi.fn(async (_providerId: string, accountId?: string) =>
        accountId === accounts[1]!.id ? 'token-b' : 'token-a',
      ),
      getOAuthCredential: vi.fn(async (_providerId: string, accountId?: string) => ({
        type: 'oauth' as const,
        access: accountId === accounts[1]!.id ? 'token-b' : 'token-a',
        refresh: accountId === accounts[1]!.id ? 'refresh-b' : 'refresh-a',
        expires: Date.now() + 60_000,
        accountInstanceId: accountId,
      })),
      listAccounts: vi.fn(() => accounts),
    } satisfies CredentialStore;
    const requestA = new RequestContext();
    const requestB = new RequestContext();
    setRequestAccountSelection(requestA, 'anthropic', accounts[0]!.id);
    setRequestAccountSelection(requestB, 'anthropic', accounts[1]!.id);
    const scopedA = createRequestScopedCredentialStore(base, requestA);
    const scopedB = createRequestScopedCredentialStore(base, requestB);

    await expect(scopedA.getOAuthCredential?.('anthropic')).resolves.toMatchObject({ access: 'token-a' });
    await expect(scopedB.getOAuthCredential?.('anthropic')).resolves.toMatchObject({ access: 'token-b' });
    await expect(scopedA.getOAuthCredential?.('anthropic')).resolves.toMatchObject({ access: 'token-a' });
  });

  it('fails closed when a recorded selection no longer resolves to an account', () => {
    const base = {
      reload: vi.fn(),
      // The provider's active credential — the account routing passed over.
      get: vi.fn(() => ({
        type: 'oauth' as const,
        access: 'active-token',
        refresh: 'r',
        expires: Date.now() + 60_000,
      })),
      getStoredApiKey: vi.fn(),
      getApiKey: vi.fn(async () => 'active-token'),
      listAccounts: vi.fn(() => []),
    } satisfies CredentialStore;
    const requestContext = new RequestContext();
    // Selected, then removed before the credential read.
    setRequestAccountSelection(requestContext, 'anthropic', 'anthropic:gone');
    const scoped = createRequestScopedCredentialStore(base, requestContext);

    // Falling through to `base.get` would serve the active account, i.e. the
    // exhausted one routing just refused.
    expect(scoped.get('anthropic')).toBeUndefined();
    expect(base.get).not.toHaveBeenCalled();
  });

  it('still uses the base credential when the request has no selection', () => {
    const base = {
      reload: vi.fn(),
      get: vi.fn(() => ({
        type: 'oauth' as const,
        access: 'active-token',
        refresh: 'r',
        expires: Date.now() + 60_000,
      })),
      getStoredApiKey: vi.fn(),
      getApiKey: vi.fn(async () => 'active-token'),
      listAccounts: vi.fn(() => []),
    } satisfies CredentialStore;
    const scoped = createRequestScopedCredentialStore(base, new RequestContext());

    expect(scoped.get('anthropic')).toMatchObject({ access: 'active-token' });
  });

  it('fails closed on the stored API-key slot when the request selected an account', () => {
    const base = {
      reload: vi.fn(),
      get: vi.fn(),
      getStoredApiKey: vi.fn((provider: string) => (provider === 'anthropic' ? 'sk-ant-provider-wide' : 'sk-other')),
      getApiKey: vi.fn(async () => 'active-token'),
      listAccounts: vi.fn(() => [
        {
          type: 'oauth-account' as const,
          id: 'anthropic:b',
          label: 'Account B',
          addedAt: '2026-01-01T00:00:00.000Z',
          active: false,
          access: 'token-b',
          refresh: 'refresh-b',
          expires: Date.now() + 60_000,
        },
      ]),
    } satisfies CredentialStore;
    const requestContext = new RequestContext();
    setRequestAccountSelection(requestContext, 'anthropic', 'anthropic:b');
    const scoped = createRequestScopedCredentialStore(base, requestContext);

    // The `apikey:` slot is provider-wide, not the account routing selected.
    // Serving it would be an OAuth -> API-key fallback for the same provider.
    expect(scoped.getStoredApiKey('anthropic')).toBeUndefined();
    expect(base.getStoredApiKey).not.toHaveBeenCalled();
    // An unrouted provider on the same request still reads its stored key.
    expect(scoped.getStoredApiKey('openai-codex')).toBe('sk-other');
    expect(base.getStoredApiKey).toHaveBeenCalledWith('openai-codex');
  });

  it('passes the selected account through to getApiKey so the provider slot cannot answer for it', async () => {
    const base = {
      reload: vi.fn(),
      get: vi.fn(),
      getStoredApiKey: vi.fn(),
      getApiKey: vi.fn(async () => 'selected-token'),
    } satisfies CredentialStore;
    const requestContext = new RequestContext();
    setRequestAccountSelection(requestContext, 'anthropic', 'anthropic:b');
    const scoped = createRequestScopedCredentialStore(base, requestContext);

    await expect(scoped.getApiKey('anthropic')).resolves.toBe('selected-token');
    // The selection has to reach the store: with no account argument a provider
    // slot holding an API key answers the call instead of the routed account.
    expect(base.getApiKey).toHaveBeenCalledWith('anthropic', 'anthropic:b');
    // An unrouted provider on the same request is not narrowed.
    await scoped.getApiKey('openai-codex');
    expect(base.getApiKey).toHaveBeenCalledWith('openai-codex', undefined);
  });

  it('never resolves a control call on the context clone of a model call in flight', async () => {
    const lookedUp: RequestContext[] = [];
    const pending: Array<() => void> = [];
    setCredentialStoreProvider(
      () => undefined,
      requestContext =>
        new Promise(resolve => {
          lookedUp.push(requestContext);
          pending.push(() => resolve(undefined));
        }),
    );
    const requestContext = new RequestContext();
    const model = resolveModel('anthropic/claude-opus-5-5', { requestContext }) as unknown as {
      doStream(options: unknown): Promise<unknown>;
      resolveApiProviderId(): Promise<string | undefined>;
    };

    const stream = model.doStream({ prompt: [] }).catch(() => undefined);
    await vi.waitFor(() => expect(lookedUp).toHaveLength(1));
    const providerId = model.resolveApiProviderId();
    await vi.waitFor(() => expect(lookedUp).toHaveLength(2));

    // Each call prepares credentials on its own copy of the request context.
    expect(lookedUp[1]).not.toBe(lookedUp[0]);
    expect(lookedUp).not.toContain(requestContext);
    for (const settle of pending) settle();
    await expect(providerId).resolves.toBeUndefined();
    await stream;
  });
});

describe('Kimi and Copilot model ids', () => {
  it.each(['kimi-code-plan-cn/k3', 'kimi-for-coding/k3', 'mastracode/kimi-for-coding/k3'])(
    'resolves %s through the Kimi For Coding subscription provider',
    modelId => {
      process.env.KIMI_API_KEY = 'kimi-test-key';

      const model = resolveModel(modelId) as unknown as { provider: string; modelId: string };

      expect(model.provider).toBe('kimi-for-coding');
      expect(model.modelId).toBe('k3');
    },
  );

  it.each(['github-copilot/gpt-4.1', 'mastracode/github-copilot/gpt-4.1'])(
    'resolves %s through the GitHub Copilot provider',
    modelId => {
      const model = resolveModel(modelId) as unknown as { provider: string; modelId: string };

      expect(model.provider).toMatch(/^github-copilot/);
      expect(model.modelId).toBe('gpt-4.1');
    },
  );
});

describe('getDynamicModel error branches', () => {
  it('points at the missing controller context when the run has no session request context at all', () => {
    const requestContext = new RequestContext();
    expect(() => getDynamicModel({ requestContext })).toThrow(
      'No model available: this run started without a controller session context, so no model selection could be resolved.',
    );
  });

  it('keeps the /models guidance when a controller context exists but has no model selected', () => {
    const requestContext = new RequestContext();
    requestContext.set('controller', { session: { modelId: '' } });
    expect(() => getDynamicModel({ requestContext })).toThrow(
      'No model selected. Use /models to select a model first.',
    );
  });
});

describe('getDynamicModel model route', () => {
  const route = [
    { id: 'anthropic', label: 'Anthropic', modelId: 'anthropic/claude-fable-5' },
    { id: 'openai', label: 'OpenAI', modelId: 'openai/gpt-5.6-sol' },
    { id: 'github-copilot', label: 'GitHub Copilot', modelId: 'github-copilot/gpt-4.1' },
  ];

  function requestWithSession(
    modelId: string,
    options?: {
      threadId?: string;
      route?: typeof route;
      pending?: PendingModelFallback;
      threadPending?: PendingModelFallback;
    },
  ) {
    const requestContext = new RequestContext();
    requestContext.set('controller', {
      session: { modelId, modeId: 'build' },
      threadId: options?.threadId,
      getState: () => ({
        modelRoute: options?.route ? { entries: options.route } : undefined,
        mastracodePendingModelFallback: options?.pending,
      }),
      getThreadSetting: async (key: string) => (key === MODEL_FALLBACK_STATE_KEY ? options?.threadPending : undefined),
    });
    return { requestContext };
  }

  it('returns a bare model when no route is configured', () => {
    const model = getDynamicModel(requestWithSession('anthropic/claude-fable-5'));

    expect(Array.isArray(model)).toBe(false);
    expect((model as { model: { modelId?: string } }).model.modelId).toBe('claude-fable-5');
    expect((model as { id: string }).id).toBe('anthropic/claude-fable-5');
  });

  it.each(['openai/gpt-5.6-sol:fast', 'openai/gpt-5.6-sol'])(
    'keeps the resolved model canonical when the route stores %s',
    routeModelId => {
      const fastRoute = [{ ...route[1]!, modelId: routeModelId }, route[2]!];
      const models = getDynamicModel(requestWithSession('openai/gpt-5.6-sol:fast', { route: fastRoute }));
      if (!Array.isArray(models)) throw new Error('expected a model route');

      expect(models.map(entry => entry.id)).toEqual(['openai', 'github-copilot']);
      expect(models.map(entry => entry.model)).toMatchObject([
        { id: 'openai/gpt-5.6-sol', model: { modelId: 'gpt-5.6-sol' } },
        { id: 'github-copilot/gpt-4.1', model: { modelId: 'gpt-4.1' } },
      ]);
    },
  );

  it('labels a custom-provider model with its provider/model ID', () => {
    const model = getDynamicModel(requestWithSession('mastracode/anthropic/claude-fable-5'));

    expect((model as { id: string }).id).toBe('anthropic/claude-fable-5');
  });

  it('returns a bare model when the route does not start with the selected model', () => {
    const model = getDynamicModel(requestWithSession('openai/gpt-5.4-mini', { route }));

    expect(Array.isArray(model)).toBe(false);
    expect((model as { model: { modelId?: string } }).model.modelId).toBe('gpt-5.4-mini');
  });

  it('builds a fallback array from the host-supplied route', () => {
    const model = getDynamicModel(requestWithSession('anthropic/claude-fable-5', { route }));
    const entries = model as Array<{ id?: string; model: { model: { modelId?: string } } }>;

    expect(entries.map(entry => entry.id)).toEqual(['anthropic', 'openai', 'github-copilot']);
    expect(entries.map(entry => entry.model.model.modelId)).toEqual(['claude-fable-5', 'gpt-5.6-sol', 'gpt-4.1']);
    expect(entries.map(entry => (entry.model as unknown as { id: string }).id)).toEqual([
      'anthropic/claude-fable-5',
      'openai/gpt-5.6-sol',
      'github-copilot/gpt-4.1',
    ]);
  });

  it('starts at a same-thread pending route hop', () => {
    const model = getDynamicModel(
      requestWithSession('anthropic/claude-fable-5', {
        threadId: 'thread-1',
        route,
        pending: {
          fromEntryId: 'anthropic',
          toEntryId: 'openai',
          toModelId: 'openai/gpt-5.6-sol',
          threadId: 'thread-1',
          reason: 'pool-exhausted',
          at: '2026-10-05T00:00:00.000Z',
        },
      }),
    );
    const entries = model as Array<{ id?: string; model: { model: { modelId?: string } } }>;

    expect(entries.map(entry => entry.id)).toEqual(['openai', 'github-copilot']);
    expect(entries.map(entry => entry.model.model.modelId)).toEqual(['gpt-5.6-sol', 'gpt-4.1']);
  });

  it('ignores pending fallback state captured for another thread', () => {
    const model = getDynamicModel(
      requestWithSession('anthropic/claude-fable-5', {
        threadId: 'thread-2',
        route,
        pending: {
          fromEntryId: 'anthropic',
          toEntryId: 'openai',
          toModelId: 'openai/gpt-5.6-sol',
          threadId: 'thread-1',
          reason: 'pool-exhausted',
          at: '2026-10-05T00:00:00.000Z',
        },
      }),
    );
    const entries = model as Array<{ id?: string }>;

    expect(entries.map(entry => entry.id)).toEqual(['anthropic', 'openai', 'github-copilot']);
  });

  it('returns the pending model as a bare model when the pending entry is absent from the route', () => {
    const model = getDynamicModel(
      requestWithSession('anthropic/claude-fable-5', {
        threadId: 'thread-1',
        route,
        pending: {
          fromEntryId: 'anthropic',
          toEntryId: 'removed',
          toModelId: 'openai/gpt-5.4-mini',
          threadId: 'thread-1',
          reason: 'pool-exhausted',
          at: '2026-10-05T00:00:00.000Z',
        },
      }),
    );

    expect(Array.isArray(model)).toBe(false);
    expect((model as { model: { modelId?: string } }).model.modelId).toBe('gpt-5.4-mini');
  });

  it('keeps a session route whole when the pending hop was recorded for a host route', () => {
    const model = getDynamicModel(
      requestWithSession('anthropic/claude-fable-5', {
        threadId: 'thread-1',
        route,
        pending: {
          fromEntryId: 'anthropic/claude-fable-5',
          toEntryId: 'openai/gpt-5.6-sol',
          toModelId: 'openai/gpt-5.6-sol',
          threadId: 'thread-1',
          routeEntryIds: ['anthropic/claude-fable-5', 'openai/gpt-5.6-sol'],
          reason: 'pool-exhausted',
          at: '2026-10-05T00:00:00.000Z',
        },
      }),
    );

    expect((model as Array<{ id?: string }>).map(entry => entry.id)).toEqual(['anthropic', 'openai', 'github-copilot']);
  });

  it('ignores a pending hop that does not match the marker schema', () => {
    const requestContext = new RequestContext();
    requestContext.set('controller', {
      session: { modelId: 'anthropic/claude-fable-5', modeId: 'build' },
      threadId: 'thread-1',
      getState: () => ({
        modelRoute: { entries: route },
        mastracodePendingModelFallback: { toEntryId: 'openai', toModelId: 'openai/gpt-5.6-sol', threadId: 'thread-1' },
      }),
    });

    const model = getDynamicModel({ requestContext });

    expect((model as Array<{ id?: string }>).map(entry => entry.id)).toEqual(['anthropic', 'openai', 'github-copilot']);
  });

  it('caps route resolution for persisted state that bypassed schema validation', () => {
    const oversizedRoute = Array.from({ length: MODEL_ROUTE_MAX_ENTRIES + 1 }, (_, index) => ({
      id: `route-${index}`,
      label: `Route ${index}`,
      modelId: 'anthropic/claude-fable-5',
    }));
    const model = getDynamicModel(requestWithSession('anthropic/claude-fable-5', { route: oversizedRoute }));

    expect((model as Array<{ id?: string }>).map(entry => entry.id)).toHaveLength(MODEL_ROUTE_MAX_ENTRIES);
    expect((model as Array<{ id?: string }>).at(-1)?.id).toBe(`route-${MODEL_ROUTE_MAX_ENTRIES - 1}`);
  });

  it('truncates the route at an entry whose model cannot resolve', () => {
    const model = getDynamicModel(
      requestWithSession('anthropic/claude-fable-5', {
        route: [route[0]!, { id: 'invalid', label: 'Invalid', modelId: 'not-a-model-id' }, route[1]!],
      }),
    );

    expect(Array.isArray(model)).toBe(false);
    expect((model as { model: { modelId?: string } }).model.modelId).toBe('claude-fable-5');
  });

  it('gives a revisited entry id a unique occurrence suffix', () => {
    const repeatedRoute = [route[0]!, route[1]!, { ...route[0]! }];
    const model = getDynamicModel(requestWithSession('anthropic/claude-fable-5', { route: repeatedRoute }));

    expect((model as Array<{ id?: string }>).map(entry => entry.id)).toEqual(['anthropic', 'openai', 'anthropic#2']);
  });

  it('starts a host route on its first model even when an earlier request left a pending hop', () => {
    const request = requestWithSession('anthropic/claude-fable-5', {
      threadId: 'thread-1',
      pending: {
        fromEntryId: 'anthropic/claude-fable-5',
        toEntryId: 'openai/gpt-5.6-sol',
        toModelId: 'openai/gpt-5.6-sol',
        threadId: 'thread-1',
        reason: 'pool-exhausted',
        at: '2026-10-05T00:00:00.000Z',
      },
    });
    setHostModelRoute(request.requestContext, [
      { modelId: 'anthropic/claude-fable-5' },
      { modelId: 'openai/gpt-5.6-sol' },
    ]);

    const model = getDynamicModel(request);

    expect((model as Array<{ id?: string }>).map(entry => entry.id)).toEqual([
      'anthropic/claude-fable-5',
      'openai/gpt-5.6-sol',
    ]);
  });

  it('starts a host route on its first model when the fallback was recorded on the thread it was cloned from', async () => {
    const request = requestWithSession('anthropic/claude-fable-5', {
      threadId: 'thread-2',
      threadPending: {
        fromEntryId: 'anthropic/claude-fable-5',
        toEntryId: 'openai/gpt-5.6-sol',
        toModelId: 'openai/gpt-5.6-sol',
        threadId: 'thread-1',
        routeEntryIds: ['anthropic/claude-fable-5', 'openai/gpt-5.6-sol'],
        reason: 'pool-exhausted',
        at: new Date().toISOString(),
      },
    });
    setHostModelRoute(request.requestContext, [
      { modelId: 'anthropic/claude-fable-5' },
      { modelId: 'openai/gpt-5.6-sol' },
    ]);
    await startHostModelRouteOnRecentFallback(request.requestContext);

    const model = getDynamicModel(request);

    expect((model as Array<{ id?: string }>).map(entry => entry.id)).toEqual([
      'anthropic/claude-fable-5',
      'openai/gpt-5.6-sol',
    ]);
  });

  it('starts a host route on its first model when the fallback record cannot be read', async () => {
    const request = requestWithSession('anthropic/claude-fable-5');
    const controller = request.requestContext.get('controller') as { getThreadSetting: () => Promise<unknown> };
    controller.getThreadSetting = () => Promise.reject(new Error('storage unavailable'));
    setHostModelRoute(request.requestContext, [
      { modelId: 'anthropic/claude-fable-5' },
      { modelId: 'openai/gpt-5.6-sol' },
    ]);
    await startHostModelRouteOnRecentFallback(request.requestContext);

    const model = getDynamicModel(request);

    expect((model as Array<{ id?: string }>).map(entry => entry.id)).toEqual([
      'anthropic/claude-fable-5',
      'openai/gpt-5.6-sol',
    ]);
  });

  it('runs the session model alone when the host route is empty, even with a pending hop', () => {
    const request = requestWithSession('anthropic/claude-fable-5', {
      threadId: 'thread-1',
      pending: {
        fromEntryId: 'anthropic/claude-fable-5',
        toEntryId: 'openai/gpt-5.6-sol',
        toModelId: 'openai/gpt-5.6-sol',
        threadId: 'thread-1',
        reason: 'pool-exhausted',
        at: '2026-10-05T00:00:00.000Z',
      },
    });
    setHostModelRoute(request.requestContext, []);

    const model = getDynamicModel(request);

    expect(Array.isArray(model)).toBe(false);
    expect((model as { id: string }).id).toBe('anthropic/claude-fable-5');
  });

  it("runs a host route's first model instead of the session model", () => {
    const request = requestWithSession('anthropic/claude-fable-5');
    setHostModelRoute(request.requestContext, [
      { modelId: 'openai/gpt-5.6-sol', thinkingLevel: 'high' },
      { modelId: 'anthropic/claude-fable-5' },
    ]);

    const model = getDynamicModel(request);

    expect((model as Array<{ id?: string }>).map(entry => entry.id)).toEqual([
      'openai/gpt-5.6-sol',
      'anthropic/claude-fable-5',
    ]);
  });

  it('drops the models a turn already fell back from out of the active host route', async () => {
    const request = requestWithSession('anthropic/claude-fable-5');
    await setHostModelRoute(request.requestContext, [
      { modelId: 'anthropic/claude-fable-5' },
      { modelId: 'openai/gpt-5.6-sol' },
    ]);

    expect(activeHostRouteModelIds(request.requestContext)).toEqual(['anthropic/claude-fable-5', 'openai/gpt-5.6-sol']);
    advanceHostModelRoute(request.requestContext);
    expect(activeHostRouteModelIds(request.requestContext)).toEqual(['openai/gpt-5.6-sol']);
  });

  /** Gives the request the run's pins as core does: `saved` is what the run's binding holds. */
  function withRunPins(request: { requestContext: RequestContext }, saved: Record<string, unknown> = {}) {
    const controller = request.requestContext.get('controller') as Record<string, unknown>;
    controller.runPins = {
      get: (key: string) => saved[key],
      set: (key: string, value: unknown) => {
        saved[key] = value;
      },
    };
    return saved;
  }

  const modelIds = (model: ReturnType<typeof getDynamicModel>) =>
    (Array.isArray(model) ? model : [model]).map(entry => entry.id);

  // COR-1702: the host resolves its route from a selection the user can change during a run. A
  // server that rebuilt the run for a later step resolved it again and answered with another model.
  it.each([
    {
      started: 'the host route',
      pickedAtStart: [{ modelId: 'anthropic/claude-fable-5' }, { modelId: 'openai/gpt-5.6-sol' }],
      runsOn: ['anthropic/claude-fable-5', 'openai/gpt-5.6-sol'],
    },
    // Without a host route the run is on the session model alone.
    { started: 'no host route', pickedAtStart: undefined, runsOn: ['anthropic/claude-fable-5'] },
  ])('keeps $started a run started with when the host would now resolve another', async ({ pickedAtStart, runsOn }) => {
    const pickedDuringTheRun = [{ modelId: 'github-copilot/gpt-4.1' }];

    const start = requestWithSession('anthropic/claude-fable-5');
    const saved = withRunPins(start);
    await resolveRunHostModelRoute(start.requestContext, () => pickedAtStart);
    expect(modelIds(getDynamicModel(start))).toEqual(runsOn);

    // Another server gets the run's pins as a JSON copy, after the user picked another pack.
    const rebuilt = requestWithSession('anthropic/claude-fable-5');
    withRunPins(rebuilt, JSON.parse(JSON.stringify(saved)));
    await resolveRunHostModelRoute(rebuilt.requestContext, () => pickedDuringTheRun);
    expect(modelIds(getDynamicModel(rebuilt))).toEqual(runsOn);

    // The next run starts with no pins and takes the new pick.
    const next = requestWithSession('anthropic/claude-fable-5');
    withRunPins(next);
    await resolveRunHostModelRoute(next.requestContext, () => pickedDuringTheRun);
    expect(modelIds(getDynamicModel(next))).toEqual(['github-copilot/gpt-4.1']);
  });

  it('starts a kept host route on the model the run fell back to', async () => {
    const start = requestWithSession('anthropic/claude-fable-5');
    const saved = withRunPins(start);
    await resolveRunHostModelRoute(start.requestContext, () => [
      { modelId: 'anthropic/claude-fable-5' },
      { modelId: 'openai/gpt-5.6-sol' },
    ]);

    // The run fell back on the server that started it and recorded that on the thread.
    const rebuilt = requestWithSession('anthropic/claude-fable-5', {
      threadId: 'thread-1',
      threadPending: {
        fromEntryId: 'anthropic/claude-fable-5',
        toEntryId: 'openai/gpt-5.6-sol',
        toModelId: 'openai/gpt-5.6-sol',
        threadId: 'thread-1',
        routeEntryIds: ['anthropic/claude-fable-5', 'openai/gpt-5.6-sol'],
        reason: 'pool-exhausted',
        at: new Date().toISOString(),
      },
    });
    withRunPins(rebuilt, JSON.parse(JSON.stringify(saved)));
    await resolveRunHostModelRoute(rebuilt.requestContext, () => [{ modelId: 'github-copilot/gpt-4.1' }]);

    expect(modelIds(getDynamicModel(rebuilt))).toEqual(['openai/gpt-5.6-sol', 'anthropic/claude-fable-5']);
  });
});

describe('getActiveRouteMemoryModelId', () => {
  const entries = [
    { id: 'anthropic', label: 'Anthropic', modelId: 'anthropic/claude-fable-5' },
    { id: 'openai', label: 'OpenAI', modelId: 'openai/gpt-5.6-sol', memoryModelId: 'openai/gpt-5.4-mini' },
  ];

  it('returns undefined when the route sets no memory model', () => {
    expect(getActiveRouteMemoryModelId({ modelRoute: { entries: [entries[0]] } })).toBeUndefined();
  });

  it('returns Auto only when the first route entry sets memory to Auto', () => {
    expect(
      getActiveRouteMemoryModelId({ modelRoute: { entries: [{ ...entries[0], memoryModelId: 'auto' }, entries[1]] } }),
    ).toBe('auto');
    expect(getActiveRouteMemoryModelId({ modelRoute: { entries } })).toBe('openai/gpt-5.4-mini');
  });

  it('honors a pending fallback hop only for its own thread', () => {
    const state = {
      modelRoute: {
        entries: [{ ...entries[0], memoryModelId: 'anthropic/claude-haiku-4-5' }, entries[1]],
      },
      mastracodePendingModelFallback: {
        fromEntryId: 'anthropic',
        toEntryId: 'openai',
        toModelId: 'openai/gpt-5.6-sol',
        threadId: 'thread-1',
        reason: 'pool-exhausted',
        at: '2026-10-05T00:00:00.000Z',
      },
    };
    expect(getActiveRouteMemoryModelId(state, 'thread-1')).toBe('openai/gpt-5.4-mini');
    expect(getActiveRouteMemoryModelId(state, 'thread-2')).toBe('anthropic/claude-haiku-4-5');
  });
});

function anthropicTextStream(text: string): Response {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('goal judge on a deployed host', () => {
  const THREAD = 'thread-1';
  const RESOURCE = 'resource-1';
  const STORED_KEY = 'sk-ant-tenant-stored';

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // Factory judges a phase goal with the session's model, named on the goal; the
  // key lives only in the tenant's store. Before, every phase goal paused with
  // "Could not find API key process.env.ANTHROPIC_API_KEY".
  it("judges a goal with the model its record names, using the tenant's stored key", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);
    const tenantStore: CredentialStore = {
      allowEnvironmentFallback: false,
      reload() {},
      get: () => ({ type: 'api_key', key: STORED_KEY }),
      getStoredApiKey: provider => (provider === 'anthropic' ? STORED_KEY : undefined),
      getApiKey: async provider => (provider === 'anthropic' ? STORED_KEY : undefined),
    };
    setCredentialStoreProvider(
      () => tenantStore,
      async requestContext =>
        requestContext.get('user') ? { userId: 'user-1', orgId: 'org-1', credentialScope: 'factory' } : undefined,
    );

    const judgeKeys: Array<string | null> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        judgeKeys.push(new Headers(init?.headers).get('x-api-key'));
        return anthropicTextStream(JSON.stringify({ decision: 'done', reason: 'goal satisfied' }));
      }),
    );

    const agent = new Agent({
      id: 'goal-agent',
      name: 'goal-agent',
      instructions: 'You work toward goals.',
      model: createMockModel({ mockText: 'Done.' }),
      memory: new MockMemory(),
      // Mastra Code's own wiring (sdk/src/index.ts), with no `goalJudgeModel` setting.
      goal: { judge: withCredentialTenantPreparation(ctx => getGoalJudgeModel(ctx)), maxRuns: 5 },
    });
    new Mastra({ agents: { 'goal-agent': agent }, storage: new InMemoryStore(), logger: false });
    await agent.setObjective('Reach the goal', {
      threadId: THREAD,
      resourceId: RESOURCE,
      judgeModelId: 'anthropic/claude-opus-5-5',
    });

    const requestContext = new RequestContext();
    requestContext.set('user', { workosId: 'user-1', organizationId: 'org-1' });
    // AgentController stamps every run's context with its thread.
    requestContext.set(MASTRA_THREAD_ID_KEY, THREAD);
    const stream = await agent.stream('go', {
      memory: { resource: RESOURCE, thread: { id: THREAD } },
      requestContext,
      maxSteps: 5,
    });
    for await (const _chunk of stream.fullStream) {
      // drain
    }

    const record = await agent.getObjective({ threadId: THREAD });
    expect(record?.pausedReason).toBeUndefined();
    expect(record?.status).toBe('done');
    expect(judgeKeys).toContain(STORED_KEY);
  });

  it("prefers the goal's judge model over the goalJudgeModel setting, falling back to the setting", async () => {
    const settingsPath = `${appDataDir}/goal-judge-settings.json`;
    mkdirSync(appDataDir, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ models: { goalJudgeModel: 'openai/gpt-5.1' } }));

    const agent = new Agent({
      id: 'goal-agent',
      name: 'goal-agent',
      instructions: 'You work toward goals.',
      model: createMockModel({ mockText: 'Done.' }),
      memory: new MockMemory(),
    });
    const mastra = new Mastra({ agents: { 'goal-agent': agent }, storage: new InMemoryStore(), logger: false });
    await agent.setObjective('Reach the goal', {
      threadId: THREAD,
      resourceId: RESOURCE,
      judgeModelId: 'anthropic/claude-opus-5-5',
    });

    const judgeFor = async (threadId: string) => {
      const requestContext = new RequestContext();
      requestContext.set(MASTRA_THREAD_ID_KEY, threadId);
      const model = await getGoalJudgeModel({ requestContext, mastra }, settingsPath);
      return model && 'modelId' in model ? model.modelId : undefined;
    };

    expect(await judgeFor(THREAD)).toBe('claude-opus-5-5');
    expect(await judgeFor('thread-without-goal')).toBe('gpt-5.1');
  });

  // Core asks for the judge before it turns judge failures into a paused goal,
  // so a failed goal read must not throw out of the resolver.
  it('falls back to the goalJudgeModel setting when the goal cannot be read', async () => {
    const settingsPath = `${appDataDir}/goal-judge-settings.json`;
    mkdirSync(appDataDir, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ models: { goalJudgeModel: 'openai/gpt-5.1' } }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mastra = new Mastra({ storage: new InMemoryStore(), logger: false });
    vi.spyOn(mastra, 'getStorage').mockImplementation(() => {
      throw new Error('storage is down');
    });

    const requestContext = new RequestContext();
    requestContext.set(MASTRA_THREAD_ID_KEY, THREAD);
    const model = await getGoalJudgeModel({ requestContext, mastra }, settingsPath);

    expect(model && 'modelId' in model ? model.modelId : undefined).toBe('gpt-5.1');
  });
});
