import { LLMock } from '@copilotkit/aimock';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import type { StorageConditionalField, StorageModelConfig, StorageModelListEntry } from '@mastra/core/storage';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { MastraEditor } from './index';

const PRIMARY = 'gpt-6-luna';
const FALLBACK = 'gpt-6.2-sol';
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
    const bodies: Array<{ model?: string; reasoning?: { effort?: string } }> = [];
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

  // Studio reorders the list and sends the single model back unchanged.
  it('runs a reordered list in its saved order', async () => {
    llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
    const agent = await storedAgent([entry(FALLBACK), entry(PRIMARY)], { provider: 'openai', name: PRIMARY });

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
});
