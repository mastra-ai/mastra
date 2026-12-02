import { LLMock } from '@copilotkit/aimock';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import type { StorageModelListEntry } from '@mastra/core/storage';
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
 * The model is aimock at the wire level. aimock's journal drops the Responses `reasoning` field when it normalizes a
 * request, so the reasoning effort is read from the HTTP body itself, through a fetch spy that still calls through.
 */
describe('stored agent with a model list', () => {
  let llm: LLMock;
  const previousBaseUrl = process.env.OPENAI_BASE_URL;
  const previousKey = process.env.OPENAI_API_KEY;

  beforeAll(async () => {
    llm = new LLMock({ port: 0 });
    await llm.start();
    process.env.OPENAI_BASE_URL = `${llm.url.replace(/\/+$/, '')}/v1`;
    process.env.OPENAI_API_KEY = 'aimock-test-key';
  });

  afterEach(() => {
    llm.clearFixtures();
    llm.clearRequests();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await llm?.stop();
    // Assigning undefined would store the string "undefined", so remove variables that weren't set before.
    if (previousBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = previousBaseUrl;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  });

  async function storedAgent(modelList: StorageModelListEntry[]) {
    const storage = new InMemoryStore();
    const editor = new MastraEditor();
    new Mastra({ logger: false, storage, editor });
    const agents = await storage.getStore('agents');
    await agents!.create({
      agent: {
        id: 'release-notes',
        name: 'Release notes',
        instructions: 'Be brief.',
        model: { provider: 'openai', name: modelList[0]!.modelId },
        modelList,
      },
    });
    const agent = await editor.agent.getById('release-notes');
    if (!agent) throw new Error('stored agent did not load');
    return agent;
  }

  /** The models the agent called, in order, deduplicated: the provider retries a failing model before falling back. */
  const modelsTried = () => [
    ...new Set(llm.getRequests().map(request => (request.body as { model?: string } | null)?.model)),
  ];

  /** The JSON bodies sent to the OpenAI Responses endpoint, read before aimock normalizes them. */
  function recordResponsesBodies() {
    const bodies: Array<{ model?: string; reasoning?: { effort?: string } }> = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/v1/responses') && typeof init?.body === 'string') bodies.push(JSON.parse(init.body));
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
      const bodiesTo = recordResponsesBodies();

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
});
