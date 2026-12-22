import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LLMock } from '@copilotkit/aimock';
import { EventEmitterPubSub } from '@mastra/core/events';
import { RequestContext } from '@mastra/core/request-context';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAuthenticatedCredentialTenant, setCredentialStoreProvider } from '../agents/credential-resolver.js';
import { HOST_FALLBACK_STICKY_MS } from '../agents/model.js';
import type { CredentialStore } from '../auth/types.js';
import { MIN_OBSERVATION_THRESHOLD } from '../constants.js';
import { createMastraCode } from '../index.js';
import { MODEL_FALLBACK_PART_TYPE, MODEL_FALLBACK_STATE_KEY, parseModelFallbackPart } from '../model-fallback.js';
import type { ModelFallback } from '../model-fallback.js';

vi.setConfig({ testTimeout: 60_000 });

const OWNER = { workosId: 'user-a', organizationId: 'org-1' };
const PRIMARY = 'anthropic/claude-opus-5.5';
const FALLBACK = 'openai/gpt-5.6-sol';
const OTHER_PACK_PRIMARY = 'anthropic/claude-sonnet-5.5';
const ANTHROPIC_RATE_LIMIT = {
  error: { message: 'Rate limited', type: 'rate_limit_error' },
  status: 429,
  retryAfter: 1,
};
const ANTHROPIC_OUT_OF_CREDIT = {
  error: { message: 'Your credit balance is too low to access the Anthropic API.', type: 'invalid_request_error' },
  status: 400,
};

const tenantStore = (keys: Record<string, string>): CredentialStore => ({
  allowEnvironmentFallback: false,
  reload: () => {},
  get: provider => (keys[provider] ? { type: 'api_key', key: keys[provider] } : undefined),
  getStoredApiKey: provider => keys[provider],
  getApiKey: async provider => keys[provider],
});

let directory: string;
let mock: LLMock;
let stops: Array<() => Promise<void> | void>;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'mastracode-host-fallback-'));
  mock = new LLMock({ port: 0 });
  await mock.start();
  const baseUrl = `${mock.url.replace(/\/+$/, '')}/v1`;
  vi.stubEnv('ANTHROPIC_BASE_URL', baseUrl);
  vi.stubEnv('OPENAI_BASE_URL', baseUrl);
  vi.stubEnv('ANTHROPIC_API_KEY', 'process-env-key-must-not-be-used');
  vi.stubEnv('OPENAI_API_KEY', 'process-env-key-must-not-be-used');
  vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'process-env-key-must-not-be-used');
  vi.stubEnv('MASTRA_APP_DATA_DIR', path.join(directory, 'app-data'));
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
  stops = [];
  setCredentialStoreProvider(
    () => tenantStore({ anthropic: 'tenant-anthropic-key', openai: 'tenant-openai-key' }),
    async requestContext => resolveAuthenticatedCredentialTenant(requestContext),
  );
});

afterEach(async () => {
  setCredentialStoreProvider(undefined);
  for (const stop of stops.splice(0).reverse()) await stop();
  await mock.stop();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

// The thread title is written on the side, on Haiku, and can land once the next turn has started.
const turnCalls = () =>
  mock
    .getRequests()
    .filter(request => !/haiku/.test(String((request.body as { model?: unknown } | null)?.model)))
    .map(request => `${request.path} ${request.response.status}`);

async function startSession(initialRoute?: readonly ModelFallback[]) {
  let route = initialRoute ?? [];
  const settingsPath = path.join(directory, 'settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({
      onboarding: { skippedAt: '2026-01-01T00:00:00.000Z', version: 1 },
      models: { activeModelPackId: null, modeDefaults: { build: PRIMARY, plan: PRIMARY } },
    }),
  );
  const storage = new LibSQLStore({ id: 'host-fallback', url: `file:${path.join(directory, 'mastra.db')}` });
  const code = await createMastraCode({
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath,
    storage,
    storageBackend: 'libsql',
    pubsub: new EventEmitterPubSub(),
    disableMcp: true,
    disableHooks: true,
    disableEnvFile: true,
    disablePlugins: true,
    disableGithubSignals: true,
    createInitialThread: false,
    resolveModelRoute: initialRoute ? () => route : undefined,
  });
  stops.push(() => code.controller.shutdown?.());
  const session = await code.controller.createSession({
    id: 'session-a',
    resourceId: 'session-a',
    ownerId: OWNER.workosId,
    requestContext: new RequestContext([['user', { ...OWNER }]]),
  });
  const threadId = session.thread.getId();
  expect(threadId).toBeTruthy();
  const errors: string[] = [];
  const pendingMarkers: unknown[] = [];
  const infos: string[] = [];
  session.subscribe(event => {
    if (event.type === 'error') errors.push(event.error.message);
    if (event.type === 'info') infos.push(event.message);
    if (event.type === 'state_changed' && event.changedKeys.includes(MODEL_FALLBACK_STATE_KEY)) {
      pendingMarkers.push(event.state[MODEL_FALLBACK_STATE_KEY]);
    }
  });

  const send = async (content: string, requestEntries: Array<[string, unknown]> = []) => {
    await session.sendMessage({
      content,
      requestContext: new RequestContext([['user', { ...OWNER }], ...requestEntries]),
    });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 30_000 });
  };
  const savedMessages = () => session.thread.listMessages({ threadId: threadId! });
  const savedHops = async () =>
    (await savedMessages())
      .flatMap(message => message.content.parts)
      .filter(part => part.type === MODEL_FALLBACK_PART_TYPE)
      .map(part => parseModelFallbackPart((part as { data?: unknown }).data));
  const lastReply = async () => {
    const reply = (await savedMessages()).filter(message => message.role === 'assistant').at(-1);
    return reply?.content.parts.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('');
  };
  const setRoute = (next: readonly ModelFallback[]) => {
    route = next;
  };
  return { session, send, savedHops, lastReply, errors, infos, pendingMarkers, setRoute, storage };
}

describe('a Factory session whose model is rate-limited, with a host fallback configured', () => {
  it('finishes the turn on the fallback, records why, and starts the next turn on the fallback', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, savedHops, lastReply, errors, infos, pendingMarkers } = await startSession([
      { modelId: PRIMARY },
      { modelId: FALLBACK },
    ]);

    await send('Review the diff.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the fallback');
    expect(mock.getRequests().map(request => `${request.path} ${request.response.status}`)).toEqual([
      '/v1/messages 429',
      '/v1/responses 200',
    ]);
    expect(await savedHops()).toEqual([
      expect.objectContaining({
        from: { entryId: PRIMARY, label: PRIMARY },
        to: { entryId: FALLBACK, label: FALLBACK },
        failure: { kind: 'rate_limited' },
      }),
    ]);
    expect(pendingMarkers).toEqual([]);
    expect(infos).toEqual([]);

    mock.clearFixtures();
    mock.clearRequests();
    mock.on({ model: /claude/ }, { content: 'Back on Opus' });
    mock.on({ model: /gpt/ }, { content: 'Still on the fallback' });
    await send('Again.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Still on the fallback');
    expect(turnCalls()).toEqual(['/v1/responses 200']);
  });

  it('still records the hop and finishes on the fallback when the thread refuses the fallback record', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, savedHops, lastReply, errors, storage } = await startSession([
      { modelId: PRIMARY },
      { modelId: FALLBACK },
    ]);
    const memory = (await storage.getStore('memory'))!;
    const saveThread = memory.saveThread.bind(memory);
    const refusedWrites: unknown[] = [];
    vi.spyOn(memory, 'saveThread').mockImplementation(async args => {
      const record = args.thread.metadata?.[MODEL_FALLBACK_STATE_KEY];
      if (!record) return saveThread(args);
      refusedWrites.push(record);
      throw new Error('Storage is unavailable');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await send('Review the diff.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the fallback');
    expect(turnCalls()).toEqual(['/v1/messages 429', '/v1/responses 200']);
    expect(refusedWrites).toEqual([expect.objectContaining({ toEntryId: FALLBACK })]);
    expect(await savedHops()).toEqual([
      expect.objectContaining({
        from: { entryId: PRIMARY, label: PRIMARY },
        to: { entryId: FALLBACK, label: FALLBACK },
      }),
    ]);
  });

  it('goes back to the route primary when the fallback fails on the next turn', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, lastReply, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);
    await send('Review the diff.');

    mock.clearFixtures();
    mock.clearRequests();
    mock.on({ model: /gpt/ }, { error: { message: 'Rate limit reached', type: 'requests' }, status: 429 });
    mock.on({ model: /claude/ }, { content: 'Back on Opus' });
    await send('Again.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Back on Opus');
    expect(turnCalls()).toEqual(['/v1/responses 429', '/v1/messages 200']);

    mock.clearRequests();
    await send('Once more.');

    expect(turnCalls()).toEqual(['/v1/messages 200']);
  });

  it('tries the route primary again once the fallback is an hour old', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, lastReply, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);
    await send('Review the diff.');

    const now = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + HOST_FALLBACK_STICKY_MS);
    mock.clearFixtures();
    mock.clearRequests();
    mock.on({ model: /claude/ }, { content: 'Back on Opus' });
    mock.on({ model: /gpt/ }, { content: 'Still on the fallback' });
    await send('Again.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Back on Opus');
    expect(turnCalls()).toEqual(['/v1/messages 200']);
  });

  it('starts another pack on its own first model, even when it holds both models of the fallback', async () => {
    mock.on({ model: /opus/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, lastReply, errors, setRoute } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);
    await send('Review the diff.');
    expect(await lastReply()).toBe('Reviewed on the fallback');

    setRoute([{ modelId: OTHER_PACK_PRIMARY }, { modelId: PRIMARY }, { modelId: FALLBACK }]);
    mock.clearRequests();
    mock.on({ model: /sonnet/ }, { content: 'Reviewed on Sonnet' });
    await send('Again.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on Sonnet');
    expect(turnCalls()).toEqual(['/v1/messages 200']);
  });

  it('answers a question asked on the fallback without calling the route primary again', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on(
      { model: /gpt/, sequenceIndex: 0 },
      { toolCalls: [{ id: 'call_ask', name: 'ask_user', arguments: '{"question":"Which file?"}' }] },
    );
    mock.on({ model: /gpt/, sequenceIndex: 1 }, { content: 'Read on the fallback' });
    const { session, lastReply, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);

    await session.sendMessage({
      content: 'Read a file.',
      requestContext: new RequestContext([['user', { ...OWNER }]]),
    });
    await vi.waitFor(() => expect(session.displayState.get().pendingSuspensions.size).toBe(1), { timeout: 30_000 });
    await session.respondToToolSuspension({
      toolCallId: 'call_ask',
      resumeData: 'notes.txt',
      requestContext: new RequestContext([['user', { ...OWNER }]]),
    });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 30_000 });

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Read on the fallback');
    expect(mock.getRequests().map(request => `${request.path} ${request.response.status}`)).toEqual([
      '/v1/messages 429',
      '/v1/responses 200',
      '/v1/responses 200',
    ]);
  });

  it('runs the session model alone once the route is empty', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, lastReply, errors, setRoute } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);
    await send('Review the diff.');
    expect(await lastReply()).toBe('Reviewed on the fallback');

    setRoute([]);
    mock.clearFixtures();
    mock.clearRequests();
    mock.on({ model: /claude/ }, { content: 'Back on Opus' });
    await send('Again.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Back on Opus');
    expect(new Set(mock.getRequests().map(request => `${request.path} ${request.response.status}`))).toEqual(
      new Set(['/v1/messages 200']),
    );
  });

  it('retries a single-model route once after the provider asks to wait', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    const { send, errors } = await startSession([{ modelId: PRIMARY }]);

    await send('Review the diff.');

    expect(errors).toHaveLength(1);
    expect(mock.getRequests().map(request => `${request.path} ${request.response.status}`)).toEqual([
      '/v1/messages 429',
      '/v1/messages 429',
    ]);
  });

  it('retries the last model of the route once after the provider asks to wait', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on(
      { model: /gpt/, sequenceIndex: 0 },
      { error: { message: 'Rate limit reached', type: 'requests' }, status: 429, retryAfter: 1 },
    );
    mock.on({ model: /gpt/, sequenceIndex: 1 }, { content: 'Reviewed after the wait' });
    const { send, lastReply, errors, savedHops } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);

    await send('Review the diff.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed after the wait');
    expect(mock.getRequests().map(request => `${request.path} ${request.response.status}`)).toEqual([
      '/v1/messages 429',
      '/v1/responses 429',
      '/v1/responses 200',
    ]);
    expect(await savedHops()).toMatchObject([
      { from: { entryId: PRIMARY }, to: { entryId: FALLBACK }, failure: { kind: 'rate_limited' } },
    ]);
  });

  it('streams the hop at the start of the reply, under the id the reply is saved with', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { session, send } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);
    const liveReplies: Array<{ id: string; partTypes: string[] }> = [];
    session.subscribe(event => {
      if (event.type === 'message_start' && event.message.role === 'assistant') {
        liveReplies.push({ id: event.message.id, partTypes: event.message.content.parts.map(part => part.type) });
      }
    });

    await send('Review the diff.');

    const saved = (await session.thread.listMessages({ threadId: session.thread.getId()! })).filter(
      message => message.role === 'assistant',
    );
    expect(liveReplies).toEqual([{ id: saved[0]?.id, partTypes: [MODEL_FALLBACK_PART_TYPE] }]);
    expect(saved.map(message => message.content.parts.map(part => part.type))).toEqual([
      [MODEL_FALLBACK_PART_TYPE, 'text'],
    ]);
  });
});

function captureAnthropicEfforts(): unknown[] {
  const originalFetch = globalThis.fetch;
  const efforts: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    if (String(input).endsWith('/v1/messages') && typeof init?.body === 'string') {
      efforts.push(JSON.parse(init.body).output_config?.effort);
    }
    return originalFetch(input, init);
  });
  return efforts;
}

describe('a Factory session whose route starts on another model than the session model', () => {
  it("runs the route's first model at the route's thinking level", async () => {
    mock.on({ model: /claude/ }, { content: 'Reviewed on the route primary' });
    mock.on({ model: /gpt/ }, { content: 'Answered on the session model' });
    const anthropicEfforts = captureAnthropicEfforts();
    const { session, send, lastReply, errors, savedHops } = await startSession([
      { modelId: PRIMARY, thinkingLevel: 'high' },
      { modelId: FALLBACK },
    ]);
    await session.model.switch(FALLBACK);
    await session.state.set({ thinkingLevel: 'low' });

    await send('Review the diff.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the route primary');
    expect(anthropicEfforts).toEqual(['high']);
    expect(await savedHops()).toEqual([]);
    expect(new Set(mock.getRequests().map(request => `${request.path} ${request.response.status}`))).toEqual(
      new Set(['/v1/messages 200']),
    );
  });
});

describe('a Factory session whose fallback sets its own thinking level', () => {
  it('sends the fallback request at that level, not the session level', async () => {
    mock.on({ model: /gpt/ }, { error: { message: 'Rate limit reached', type: 'requests' }, status: 429 });
    mock.on({ model: /claude/ }, { content: 'Reviewed on the fallback' });
    const anthropicEfforts = captureAnthropicEfforts();
    const { session, send, lastReply, errors } = await startSession([
      { modelId: FALLBACK },
      { modelId: PRIMARY, thinkingLevel: 'high' },
    ]);
    await session.state.set({ thinkingLevel: 'low' });

    await send('Review the diff.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the fallback');
    expect(anthropicEfforts).toEqual(['high']);
  });
});

describe('a Factory session whose route primary the provider no longer serves', () => {
  it('hands the turn to the next model in the route', async () => {
    mock.on(
      { model: /claude/ },
      { error: { message: 'model_not_found: claude-opus-5.5 does not exist', type: 'not_found_error' }, status: 404 },
    );
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, savedHops, lastReply, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);

    await send('Review the diff.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the fallback');
    expect(await savedHops()).toEqual([
      expect.objectContaining({
        from: { entryId: PRIMARY, label: PRIMARY },
        to: { entryId: FALLBACK, label: FALLBACK },
      }),
    ]);
  });
});

describe('a Factory session whose Anthropic account is out of credit', () => {
  it('hands the turn to the fallback and records a quota failure', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_OUT_OF_CREDIT);
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, savedHops, lastReply, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);

    await send('Review the diff.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the fallback');
    expect(await savedHops()).toMatchObject([{ to: { entryId: FALLBACK }, failure: { kind: 'quota' } }]);
  });
});

describe('a Factory session whose first fallback has no tenant credential', () => {
  it('skips that fallback and hands the turn to the next one', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, savedHops, lastReply, errors } = await startSession([
      { modelId: PRIMARY },
      { modelId: 'google/gemini-3.8-flash' },
      { modelId: FALLBACK },
    ]);

    await send('Review the diff.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the fallback');
    expect(await savedHops()).toMatchObject([{ from: { entryId: PRIMARY }, to: { entryId: FALLBACK } }]);
  });
});

describe('a Factory session whose prompt is too long for its first model', () => {
  it('hands the turn to the fallback and records the context overflow', async () => {
    mock.on(
      { model: /claude/ },
      {
        error: { message: 'prompt is too long: 250000 tokens > 200000 maximum', type: 'invalid_request_error' },
        status: 400,
      },
    );
    mock.on({ model: /gpt/ }, { content: 'Reviewed on the fallback' });
    const { send, savedHops, lastReply, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);

    await send('Review the diff.');

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the fallback');
    expect(await savedHops()).toMatchObject([{ to: { entryId: FALLBACK }, failure: { kind: 'context_overflow' } }]);
  });
});

describe('a Factory session whose every model is rate-limited', () => {
  it('ends the turn in error and keeps the rate-limited hop in history', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on(
      { model: /gpt/ },
      { error: { message: 'Rate limit reached', type: 'requests' }, status: 429, retryAfter: 1 },
    );
    const { send, savedHops, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);

    await send('Review the diff.');

    expect(errors).toEqual(['Rate limit reached']);
    await vi.waitFor(async () =>
      expect(await savedHops()).toMatchObject([
        { from: { entryId: PRIMARY }, to: { entryId: FALLBACK }, failure: { kind: 'rate_limited' } },
      ]),
    );
  });
});

// What Factory hands every session when the user left both memory models on Auto.
const FACTORY_MEMORY_ON_AUTO: [string, unknown] = [
  'mastra__factoryMemorySettings',
  {
    observerModelId: null,
    reflectorModelId: null,
    observationThreshold: MIN_OBSERVATION_THRESHOLD,
    reflectionThreshold: null,
    observeAttachments: null,
  },
];
// Past twice the observation threshold, so the observer runs before the model call instead of in the background.
const longReview = (topic: string) =>
  `Review the diff. ${`The reviewer flagged ${topic} in the fallback path. `.repeat(700)}`;
const OBSERVATIONS = { content: '<observations>\n- user asked for a review of the fallback path\n</observations>' };
// Memory calls carry their model in the journal; the turn's own calls show only their endpoint.
const calls = () =>
  mock.getRequests().map(request => {
    const model = (request.body as { model?: unknown } | null)?.model;
    return `${typeof model === 'string' ? model : request.path} ${request.response.status}`;
  });

describe('a Factory session with observational memory on Auto', () => {
  beforeEach(() => {
    vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '');
    vi.stubEnv('MASTRACODE_DISABLE_TITLE_GENERATION', '1');
    vi.stubEnv('MASTRA_OM_SCOPE', 'thread');
  });

  it("observes on the low-cost model of the route primary's provider while the primary serves", async () => {
    mock.on({ model: /opus/ }, { content: 'Reviewed on Opus' });
    mock.on({ model: /haiku/ }, OBSERVATIONS);
    mock.on({ model: /luna/ }, OBSERVATIONS);
    const { send, lastReply, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);

    await send(longReview('the retry loop'), [FACTORY_MEMORY_ON_AUTO]);

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on Opus');
    expect(calls()).toEqual(['claude-haiku-5-5 200', '/v1/messages 200']);
  });

  it("observes on the fallback provider's low-cost model on the turns after a fallback", async () => {
    mock.on({ model: /opus/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /sol/ }, { content: 'Reviewed on the fallback' });
    mock.on({ model: /haiku/ }, OBSERVATIONS);
    mock.on({ model: /luna/ }, OBSERVATIONS);
    const { send, lastReply, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);

    await send(longReview('the retry loop'), [FACTORY_MEMORY_ON_AUTO]);

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the fallback');
    expect(calls()).toEqual(['claude-haiku-5-5 200', '/v1/messages 429', '/v1/responses 200']);

    mock.clearRequests();
    await send(longReview('the sticky record'), [FACTORY_MEMORY_ON_AUTO]);

    expect(errors).toEqual([]);
    expect(calls()).toEqual(['gpt-6-luna 200', '/v1/responses 200']);
  });

  it("observes on the fallback provider's low-cost model when the Anthropic account is out of credit", async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_OUT_OF_CREDIT);
    mock.on({ model: /sol/ }, { content: 'Reviewed on the fallback' });
    mock.on({ model: /luna/ }, OBSERVATIONS);
    const { send, lastReply, errors } = await startSession([{ modelId: PRIMARY }, { modelId: FALLBACK }]);

    await send(longReview('the retry loop'), [FACTORY_MEMORY_ON_AUTO]);

    expect(errors).toEqual([]);
    expect(await lastReply()).toBe('Reviewed on the fallback');
    expect(calls()).toEqual(['claude-haiku-5-5 400', 'gpt-6-luna 200', '/v1/messages 400', '/v1/responses 200']);
  });
});

describe('a session whose host configures no fallbacks', () => {
  it('ignores a fallback route a client smuggled into the request context', async () => {
    mock.on({ model: /claude/ }, ANTHROPIC_RATE_LIMIT);
    mock.on({ model: /gpt/ }, { content: 'Answered on the smuggled model' });
    const { send, savedHops, lastReply, errors } = await startSession();

    await send('Review the diff.', [
      [
        'mastracodeHostModelRoute',
        [
          { id: PRIMARY, label: PRIMARY, modelId: PRIMARY },
          { id: FALLBACK, label: FALLBACK, modelId: FALLBACK },
        ],
      ],
    ]);

    expect(errors).toEqual(['Rate limited']);
    expect(await savedHops()).toEqual([]);
  });
});
