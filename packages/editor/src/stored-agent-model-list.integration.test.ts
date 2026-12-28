import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import type { ModelWithRetries } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import type { StorageConditionalField, StorageModelConfig, StorageModelListEntry } from '@mastra/core/storage';
import { MastraServer } from '@mastra/hono';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { MastraEditor } from './index';

const PRIMARY = 'gpt-6-luna';
const FALLBACK = 'gpt-6.2-sol';
const EDITED = 'gpt-5-mini';
const FALLBACK_REPLY = 'answered by the fallback model';

const entry = (modelId: string, rest: Partial<StorageModelListEntry> = {}): StorageModelListEntry => ({
  id: modelId,
  provider: 'openai',
  modelId,
  enabled: true,
  maxRetries: 0,
  ...rest,
});

/**
 * A stored agent saved with an ordered model list (Studio, or a managed agent on Platform) must run on that list:
 * the first model that answers wins, and each model gets the thinking level saved on its own entry.
 * The model is aimock at the wire level, standing in for OpenAI and for the Mastra gateway. aimock's journal drops
 * the reasoning fields when it normalizes a request, so they are read from the HTTP body itself, through a fetch spy
 * that still calls through.
 */
describe('stored agent with a model list', () => {
  let llm: LLMock;

  beforeAll(async () => {
    llm = new LLMock({ port: 0 });
    await llm.start();
    const mockUrl = llm.url.replace(/\/+$/, '');
    vi.stubEnv('OPENAI_BASE_URL', `${mockUrl}/v1`);
    vi.stubEnv('OPENAI_API_KEY', 'aimock-test-key');
    vi.stubEnv('MASTRA_GATEWAY_URL', mockUrl);
    vi.stubEnv('MASTRA_GATEWAY_API_KEY', 'msk_aimock-test-key');
  });

  afterEach(() => {
    llm.clearFixtures();
    llm.clearRequests();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await llm?.stop();
    vi.unstubAllEnvs();
  });

  async function saveStoredAgent(
    modelList: StorageModelListEntry[],
    model: StorageConditionalField<StorageModelConfig> = {
      provider: modelList[0]!.provider,
      name: modelList[0]!.modelId,
    },
  ) {
    const storage = new InMemoryStore();
    const editor = new MastraEditor();
    new Mastra({ logger: false, storage, editor });
    const agents = await storage.getStore('agents');
    await agents!.create({
      agent: { id: 'release-notes', name: 'Release notes', instructions: 'Be brief.', model, modelList },
    });
    return editor;
  }

  async function storedAgent(...args: Parameters<typeof saveStoredAgent>) {
    const agent = await (await saveStoredAgent(...args)).agent.getById('release-notes');
    if (!agent) throw new Error('stored agent did not load');
    return agent;
  }

  /** The models the agent called, in order, deduplicated: the provider retries a failing model before falling back. */
  const modelsTried = () => [
    ...new Set(llm.getRequests().map(request => (request.body as { model?: string } | null)?.model)),
  ];

  /** The JSON bodies sent to the model server, read before aimock normalizes them. */
  function recordRequestBodies() {
    const bodies: Array<{ model?: string; reasoning?: Record<string, unknown>; [option: string]: unknown }> = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(llm.url.replace(/\/+$/, '')) && typeof init?.body === 'string')
        bodies.push(JSON.parse(init.body));
      return realFetch(input, init);
    });
    return (model: string) => bodies.filter(body => body.model === model);
  }

  it(
    'answers from the next model when the first one fails, at the thinking level saved on that entry',
    { timeout: 30_000 },
    async () => {
      llm.on({ model: PRIMARY }, { error: { message: 'overloaded', type: 'server_error' }, status: 500 });
      llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
      const agent = await storedAgent([entry(PRIMARY), entry(FALLBACK, { thinkingLevel: 'high' })]);
      const bodiesTo = recordRequestBodies();

      const result = await agent.generate('Summarize the release.');

      expect(result.text).toBe(FALLBACK_REPLY);
      expect(modelsTried()).toEqual([PRIMARY, FALLBACK]);
      expect(bodiesTo(FALLBACK)[0]?.reasoning).toMatchObject({ effort: 'high' });
      expect(bodiesTo(PRIMARY)[0]?.reasoning).toBeUndefined();
    },
  );

  it('never calls a model whose entry is turned off', async () => {
    llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
    const agent = await storedAgent([entry(PRIMARY, { enabled: false }), entry(FALLBACK)]);

    const result = await agent.generate('Summarize the release.');

    expect(result.text).toBe(FALLBACK_REPLY);
    expect(modelsTried()).toEqual([FALLBACK]);
  });

  // Platform saves every managed agent's models as `mastra/<provider>/<model>`, served by the gateway's chat endpoint.
  it('sends a model routed through the Mastra gateway the thinking level saved on its entry', async () => {
    const gatewayModel = `openai/${FALLBACK}`;
    llm.on({ model: gatewayModel }, { content: FALLBACK_REPLY });
    const agent = await storedAgent([entry(gatewayModel, { provider: 'mastra', thinkingLevel: 'high' })]);
    const bodiesTo = recordRequestBodies();

    const result = await agent.generate('Summarize the release.');

    expect(result.text).toBe(FALLBACK_REPLY);
    expect(bodiesTo(gatewayModel)[0]?.reasoning).toMatchObject({ effort: 'high' });
  });

  // Older saves changed the model without the list, and such an agent ran only its model.
  it.each([
    ['is in the list', [entry(PRIMARY), entry(FALLBACK)]],
    ['is turned off in the list', [entry(PRIMARY), entry(FALLBACK, { enabled: false })]],
    ['is missing from the list', [entry(PRIMARY)]],
  ])('keeps running the saved model of an older save whose list starts with another, when it %s', async (_, list) => {
    llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
    const agent = await storedAgent(list, { provider: 'openai', name: FALLBACK });

    await agent.generate('Summarize the release.');

    expect(modelsTried()).toEqual([FALLBACK]);
  });

  it('keeps choosing a conditional model from the request context', async () => {
    llm.on({ endpoint: 'chat' }, { content: FALLBACK_REPLY });
    const agent = await storedAgent(
      [entry(PRIMARY), entry(FALLBACK)],
      [
        { value: { provider: 'openai', name: PRIMARY } },
        {
          value: { provider: 'openai', name: FALLBACK },
          rules: { operator: 'AND', conditions: [{ field: 'tier', operator: 'equals', value: 'premium' }] },
        },
      ],
    );

    await agent.generate('Summarize the release.', { requestContext: new RequestContext([['tier', 'premium']]) });

    expect(modelsTried()).toEqual([FALLBACK]);
  });

  it('follows the list when editor.agent.create gets a model that is not its first entry', async () => {
    llm.on({ model: PRIMARY }, { content: FALLBACK_REPLY });
    const editor = new MastraEditor();
    new Mastra({ logger: false, storage: new InMemoryStore(), editor });

    const agent = await editor.agent.create({
      id: 'release-notes',
      name: 'Release notes',
      instructions: 'Be brief.',
      model: { provider: 'openai', name: FALLBACK },
      modelList: [entry(PRIMARY), entry(FALLBACK)],
    });
    await agent.generate('Summarize the release.');

    expect(modelsTried()).toEqual([PRIMARY]);
  });

  describe('when editor.agent.update changes only the model', () => {
    it('runs the new model first', async () => {
      llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
      const editor = await saveStoredAgent([entry(PRIMARY), entry(FALLBACK)]);

      const agent = await editor.agent.update({
        id: 'release-notes',
        model: { provider: 'openai', name: FALLBACK },
      });
      await agent.generate('Summarize the release.');

      expect(modelsTried()).toEqual([FALLBACK]);
    });

    it('turns on the entry it selects', async () => {
      llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
      const editor = await saveStoredAgent([entry(PRIMARY), entry(FALLBACK, { enabled: false })]);

      const agent = await editor.agent.update({
        id: 'release-notes',
        model: { provider: 'openai', name: FALLBACK },
      });
      await agent.generate('Summarize the release.');

      expect(modelsTried()).toEqual([FALLBACK]);
    });
  });

  // `editor: { model: true }`: code supplies the models and their options, and Studio saves the list over them.
  describe('of a code-defined agent that lets the editor own its list', () => {
    async function delegatedAgent(model: ModelWithRetries[], modelList: StorageModelListEntry[]) {
      const storage = new InMemoryStore();
      const editor = new MastraEditor();
      const codeAgent = new Agent({
        id: 'release-notes',
        name: 'Release notes',
        instructions: 'Be brief.',
        model,
        editor: { model: true },
      });
      new Mastra({ logger: false, storage, editor, agents: { 'release-notes': codeAgent } });
      const agents = await storage.getStore('agents');
      await agents!.create({ agent: { id: 'release-notes', name: 'Release notes', modelList } });
      return editor.agent.applyStoredOverrides(codeAgent);
    }

    /** What the agent's only model is sent, given that entry's settings in code and its saved entry. */
    async function requestFor(code: Partial<ModelWithRetries>, saved: Partial<StorageModelListEntry>) {
      const { provider, modelId } = entry(FALLBACK, saved);
      llm.on({ model: modelId }, { content: FALLBACK_REPLY });
      const agent = await delegatedAgent(
        [{ id: 'only', model: `${provider}/${modelId}`, ...code }],
        [entry(modelId, { ...saved, id: 'only' })],
      );
      const bodiesTo = recordRequestBodies();

      const result = await agent.generate('Summarize the release.');

      expect(result.text).toBe(FALLBACK_REPLY);
      return bodiesTo(modelId)[0]!;
    }

    const codeOptions = { openai: { user: 'support-desk', reasoningEffort: 'low' } };

    it('asks each model to think at the level saved on its entry', { timeout: 30_000 }, async () => {
      llm.on({ model: PRIMARY }, { error: { message: 'overloaded', type: 'server_error' }, status: 500 });
      llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
      const agent = await delegatedAgent(
        [
          { id: 'primary', model: `openai/${PRIMARY}` },
          { id: 'fallback', model: `openai/${FALLBACK}` },
        ],
        [entry(PRIMARY, { id: 'primary' }), entry(FALLBACK, { id: 'fallback', thinkingLevel: 'high' })],
      );
      const bodiesTo = recordRequestBodies();

      const result = await agent.generate('Summarize the release.');

      expect(result.text).toBe(FALLBACK_REPLY);
      expect(bodiesTo(PRIMARY)[0]?.reasoning).toBeUndefined();
      expect(bodiesTo(FALLBACK)[0]?.reasoning).toMatchObject({ effort: 'high' });
    });

    it.each([
      ['an object', codeOptions],
      ['a per-request function', async () => codeOptions],
    ])(
      'replaces the thinking effort code sets and keeps its other options, given as %s',
      async (_, providerOptions) => {
        const body = await requestFor({ providerOptions }, { thinkingLevel: 'high' });

        expect(body.reasoning).toMatchObject({ effort: 'high' });
        expect(body.user).toBe('support-desk');
      },
    );

    it.each([undefined, 'off' as const])(
      'leaves the code thinking options alone when the saved level is %s',
      async thinkingLevel => {
        const body = await requestFor({ providerOptions: codeOptions }, { thinkingLevel });

        expect(body.reasoning).toMatchObject({ effort: 'low' });
        expect(body.user).toBe('support-desk');
      },
    );

    // OpenRouter takes `effort` or `max_tokens`, not both.
    it('does not send a code token budget next to the saved level', async () => {
      const providerOptions = { openrouter: { reasoning: { max_tokens: 2000 } } };

      const body = await requestFor(
        { providerOptions },
        { provider: 'mastra', modelId: `openai/${FALLBACK}`, thinkingLevel: 'high' },
      );

      expect(body.reasoning).toEqual({ effort: 'high' });
    });

    // Studio reorders and edits the list through these routes, and reads it back from the draft.
    it('keeps the saved levels of the draft when its list is reordered or an entry is edited', async () => {
      const storage = new InMemoryStore();
      const api = async (method: string, path: string, body?: unknown) => {
        // A new app and agent each time, so only storage carries the list from one request to the next.
        const agent = new Agent({
          id: 'release-notes',
          name: 'Release notes',
          instructions: 'Be brief.',
          model: [
            { id: 'primary', model: `openai/${PRIMARY}` },
            { id: 'fallback', model: `openai/${FALLBACK}` },
          ],
          editor: { model: true },
        });
        const mastra = new Mastra({
          logger: false,
          storage,
          editor: new MastraEditor(),
          agents: { 'release-notes': agent },
        });
        const app = new Hono();
        await new MastraServer({ app, mastra }).init();
        const response = await app.request(`/api${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: body && JSON.stringify(body),
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      const primary = entry(PRIMARY, { id: 'primary' });
      const fallback = entry(FALLBACK, { id: 'fallback', thinkingLevel: 'low' });
      const agents = (await storage.getStore('agents'))!;
      await agents.create({ agent: { id: 'release-notes', name: 'Release notes', modelList: [primary, fallback] } });
      const published = await agents.getLatestVersion('release-notes');
      await agents.update({ id: 'release-notes', activeVersionId: published!.id, status: 'published' });
      const savedList = async () => (await api('GET', '/stored/agents/release-notes?status=draft')).modelList;

      await api('PATCH', '/stored/agents/release-notes', {
        modelList: [primary, { ...fallback, thinkingLevel: 'high' }],
      });
      await api('POST', '/agents/release-notes/models/reorder', { reorderedModelIds: ['fallback', 'primary'] });
      expect(await savedList()).toEqual([{ ...fallback, thinkingLevel: 'high' }, primary]);

      await api('POST', '/agents/release-notes/models/primary', { enabled: false });
      await api('POST', '/agents/release-notes/models/fallback', { model: { provider: 'openai', modelId: EDITED } });
      expect(await savedList()).toEqual([
        { ...fallback, modelId: EDITED, thinkingLevel: 'high' },
        { ...primary, enabled: false },
      ]);
    });
  });
});
