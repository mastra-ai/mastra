import { LLMock } from '@copilotkit/aimock';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import type { StorageConditionalField, StorageModelConfig, StorageModelListEntry } from '@mastra/core/storage';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { MastraEditor } from './index';

const PRIMARY = 'gpt-6-luna';
const FALLBACK = 'gpt-6.2-sol';
const TURNED_OFF = 'gpt-6.2-astra';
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
 * A stored agent runs its saved `model` first, then the other models of its saved list until one answers.
 * The model is aimock at the wire level, standing in for OpenAI.
 */
describe('stored agent with a model list', () => {
  let llm: LLMock;

  beforeAll(async () => {
    llm = new LLMock({ port: 0 });
    await llm.start();
    vi.stubEnv('OPENAI_BASE_URL', `${llm.url.replace(/\/+$/, '')}/v1`);
    vi.stubEnv('OPENAI_API_KEY', 'aimock-test-key');
  });

  afterEach(() => {
    llm.clearFixtures();
    llm.clearRequests();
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

  it('answers from the next model when the first one fails', { timeout: 30_000 }, async () => {
    llm.on({ model: PRIMARY }, { error: { message: 'overloaded', type: 'server_error' }, status: 500 });
    llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
    const agent = await storedAgent([entry(PRIMARY), entry(FALLBACK)]);

    const result = await agent.generate('Summarize the release.');

    expect(result.text).toBe(FALLBACK_REPLY);
    expect(modelsTried()).toEqual([PRIMARY, FALLBACK]);
  });

  it('skips a fallback that is turned off', { timeout: 30_000 }, async () => {
    llm.on({ model: PRIMARY }, { error: { message: 'overloaded', type: 'server_error' }, status: 500 });
    llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
    const agent = await storedAgent([entry(PRIMARY), entry(TURNED_OFF, { enabled: false }), entry(FALLBACK)]);

    const result = await agent.generate('Summarize the release.');

    expect(result.text).toBe(FALLBACK_REPLY);
    expect(modelsTried()).toEqual([PRIMARY, FALLBACK]);
  });

  // `model` and the list are saved apart, so they can name a different first model.
  it.each([
    ['is second in the list', [entry(PRIMARY), entry(FALLBACK)]],
    ['is turned off in the list', [entry(PRIMARY), entry(FALLBACK, { enabled: false })]],
    ['is missing from the list', [entry(PRIMARY)]],
  ])('runs the saved model first when it %s', async (_, list) => {
    llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
    const agent = await storedAgent(list, { provider: 'openai', name: FALLBACK });

    await agent.generate('Summarize the release.');

    expect(modelsTried()).toEqual([FALLBACK]);
    expect(await agent.getModelList()).toMatchObject([
      { model: { modelId: FALLBACK }, enabled: true },
      { model: { modelId: PRIMARY }, enabled: true },
    ]);
  });

  it('runs a new model first and keeps the saved list when an update changes only the model', async () => {
    llm.on({ model: FALLBACK }, { content: FALLBACK_REPLY });
    const editor = await saveStoredAgent([entry(PRIMARY), entry(FALLBACK)]);

    const agent = await editor.agent.update({ id: 'release-notes', model: { provider: 'openai', name: FALLBACK } });
    await agent.generate('Summarize the release.');

    expect(modelsTried()).toEqual([FALLBACK]);
    expect(agent.toRawConfig()?.modelList).toEqual([entry(PRIMARY), entry(FALLBACK)]);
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

  it('is shown as a list that Studio cannot edit', async () => {
    const agent = await storedAgent([entry(PRIMARY), entry(FALLBACK)]);

    expect((await agent.getModelList())?.map(({ model }) => model.modelId)).toEqual([PRIMARY, FALLBACK]);
    expect(agent.reorderModels([FALLBACK, PRIMARY])).toBe(false);
  });
});
