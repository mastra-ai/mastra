import { createOpenAI } from '@ai-sdk/openai-v5';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible-v5';
import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';
import type { LLMock } from '@copilotkit/aimock';
import { MockMemory } from '../../../../memory/mock';
import { createSharedAgent, runLoopScenario, useLoopScenarioAimock, describeForAllEngines } from '../aimock-scenario';

/**
 * Model-list fallback across engines (moved from durable-agent-model-fallback,
 * dynamic-model-fallback and per-model-fallback-settings).
 *
 * Each entry in `model: [...]` is a separate AIMock model id, so the request
 * journal shows exactly which model was called, in which order, and how often.
 * `errorProcessors: []` removes the default StreamErrorRetryProcessor so the
 * journal measures model-list retry/fallback alone. AIMock 429s carry
 * `Retry-After: 1`, so each model-level retry waits ~1s of real time.
 */

const FAILED = {
  error: { message: 'primary is down', type: 'server_error', code: 'bad_request' },
  status: 400,
} as const;

const RATE_LIMITED = {
  error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' },
  status: 429,
} as const;

const UNAUTHORIZED = {
  error: { message: 'bad key', type: 'invalid_request_error', code: 'invalid_api_key' },
  status: 401,
} as const;

const SHORT_TIMEOUT_MS = 200;
const LONG_TIMEOUT_MS = 30_000;
const FIRST_CHUNK_DELAY_MS = 800;
const SLOW_FIRST_CHUNK = { streamingProfile: { ttft: FIRST_CHUNK_DELAY_MS } };

/** The structured objects saved on the thread's assistant messages. */
async function savedObjects(memory: MockMemory, threadId: string, resourceId: string) {
  const { messages } = await memory.recall({ threadId, resourceId });
  return messages
    .filter(message => message.role === 'assistant')
    .map(message => message.content.metadata?.structuredOutput);
}

function modelList(
  llm: LLMock,
  entries: Array<{ id: string; maxRetries?: number; enabled?: boolean } & Record<string, unknown>>,
  api: 'responses' | 'chat' = 'responses',
) {
  const openai = createOpenAI({ apiKey: 'test-key', baseURL: `${llm.url}/v1` });
  return () =>
    entries.map(({ id, ...rest }) => ({ id, model: api === 'chat' ? openai.chat(id) : openai(id), ...rest }));
}

function calledModels(requests: Array<{ body?: any }>) {
  return requests.map(r => r.body?.model);
}

describeForAllEngines('AIMock loop scenario: model fallback list', engine => {
  const getMock = useLoopScenarioAimock();

  it('falls back to the second model when the primary fails and persists only the fallback answer', async () => {
    const memory = new MockMemory();
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Hello fallback',
      memory,
      threadId: 'fallback-thread',
      resourceId: 'fallback-user',
      model: modelList(getMock(), [
        { id: 'primary-model', maxRetries: 0 },
        { id: 'fallback-model', maxRetries: 0 },
      ]),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, FAILED);
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: 'Fallback response' });
      },
    });

    expect(await output.text).toBe('Fallback response');
    expect(calledModels(requests)).toEqual(['primary-model', 'fallback-model']);
    expect(JSON.stringify(requests[1]!.body?.messages)).toContain('Hello fallback');

    const { messages } = await memory.recall({ threadId: 'fallback-thread', resourceId: 'fallback-user' });
    const assistantParts = messages.filter(m => m.role === 'assistant').flatMap(m => m.content.parts);
    expect(assistantParts.map(p => p.type)).toEqual(['text']);
    expect(assistantParts[0]).toMatchObject({ type: 'text', text: 'Fallback response' });
  });

  it('retries the primary model before falling back and stops once it succeeds', async () => {
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'hi',
      model: modelList(getMock(), [
        { id: 'primary-model', maxRetries: 1 },
        { id: 'fallback-model', maxRetries: 0 },
      ]),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model', sequenceIndex: 0 }, RATE_LIMITED);
        llm.on({ endpoint: 'chat', model: 'primary-model', sequenceIndex: 1 }, { content: 'Success after retry' });
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: 'Fallback response' });
      },
    });

    expect(await output.text).toBe('Success after retry');
    expect(calledModels(requests)).toEqual(['primary-model', 'primary-model']);
  });

  it('falls back after exhausting the primary model retries', async () => {
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'hi',
      model: modelList(getMock(), [
        { id: 'primary-model', maxRetries: 1 },
        { id: 'fallback-model', maxRetries: 0 },
      ]),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, RATE_LIMITED);
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: 'Fallback used' });
      },
    });

    expect(await output.text).toBe('Fallback used');
    expect(calledModels(requests)).toEqual(['primary-model', 'primary-model', 'fallback-model']);
  });

  // #33459: a non-retryable error skips the entry's retries; a retryable one uses them.
  describe.each(['stream', 'generate'] as const)('through %s', method => {
    async function callAgent(fixtures: (llm: LLMock) => void, expectStreamError: boolean) {
      const llm = getMock();
      const model = modelList(llm, [
        { id: 'primary-model', maxRetries: 1 },
        { id: 'fallback-model', maxRetries: 1 },
      ]);
      if (method === 'stream') {
        const { output, requests, streamError } = await runLoopScenario({
          engine,
          errorProcessors: [],
          llm,
          prompt: 'hi',
          model,
          fixtures,
          expectStreamError,
        });
        const text = expectStreamError ? undefined : await output.text;
        return { called: calledModels(requests), text, error: streamError ?? output.error };
      }
      fixtures(llm);
      const shared = await createSharedAgent(llm, { engine, errorProcessors: [], model });
      let text: string | undefined;
      let error: unknown;
      try {
        const result = await shared.agent.generate('hi', { errorProcessors: [] });
        text = result.text;
        error = result.error;
      } catch (e) {
        error = e;
      } finally {
        if (engine !== 'inngest') await shared.mastra.shutdown({ drainTimeout: 1000 });
      }
      return { called: calledModels(llm.getRequests()), text, error };
    }

    it('moves straight to the next model on a non-retryable error', async () => {
      const { called, text, error } = await callAgent(llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, UNAUTHORIZED);
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, UNAUTHORIZED);
      }, true);
      expect(called).toEqual(['primary-model', 'fallback-model']);
      expect(text).toBeUndefined();
      expect(String((error as any)?.message ?? JSON.stringify(error))).toContain('bad key');
    });

    it('uses the entry retries on a retryable error before falling back', async () => {
      const { called, text, error } = await callAgent(llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, RATE_LIMITED);
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: 'Fallback used' });
      }, false);
      expect(called).toEqual(['primary-model', 'primary-model', 'fallback-model']);
      expect(error).toBeUndefined();
      expect(text).toBe('Fallback used');
    });
  });

  it('never calls a disabled entry', async () => {
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'hi',
      model: modelList(getMock(), [
        { id: 'disabled-model', enabled: false },
        { id: 'enabled-model', enabled: true },
      ]),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'disabled-model' }, { content: 'Disabled model response' });
        llm.on({ endpoint: 'chat', model: 'enabled-model' }, { content: 'Enabled model response' });
      },
    });

    expect(await output.text).toBe('Enabled model response');
    expect(calledModels(requests)).toEqual(['enabled-model']);
  });

  it('reports an error once every model in the list is exhausted', async () => {
    const errors: Array<Error | string> = [];
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'hi',
      onError: ({ error }) => {
        errors.push(error);
      },
      model: modelList(getMock(), [
        { id: 'model-one', maxRetries: 0 },
        { id: 'model-two', maxRetries: 0 },
      ]),
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, FAILED);
      },
    });

    expect(await output.text).toBe('');
    expect(calledModels(requests)).toEqual(['model-one', 'model-two']);
    expect(errors).toHaveLength(1);
    expect(String(errors[0] instanceof Error ? errors[0].message : errors[0])).toContain('primary is down');
  });

  it('sends each entry its own headers after failover', async () => {
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'hi',
      model: modelList(getMock(), [
        { id: 'primary-model', maxRetries: 0, headers: { 'x-entry': 'primary', 'x-primary-only': '1' } },
        { id: 'fallback-model', maxRetries: 0, headers: { 'x-entry': 'fallback' } },
      ]),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, FAILED);
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: 'Fallback response' });
      },
    });

    expect(await output.text).toBe('Fallback response');
    const [primary, fallback] = requests as Array<{ headers: Record<string, string> }>;
    expect(primary!.headers['x-entry']).toBe('primary');
    expect(fallback!.headers['x-entry']).toBe('fallback');
    expect(fallback!.headers).not.toHaveProperty('x-primary-only');
  });

  // The Responses journal body is normalized to model/messages/stream; the Chat
  // Completions body is journaled verbatim, so sampling settings are visible there.
  // Real OpenAI model ids: Mastra strips temperature/topP for ids its capability
  // registry does not list as temperature-capable (stream/aisdk/v5/execute.ts).
  it('sends each entry its own settings and provider options after failover without leaking the primary ones', async () => {
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'hi',
      model: modelList(
        getMock(),
        [
          {
            id: 'gpt-4o-mini',
            maxRetries: 0,
            modelSettings: { temperature: 0.1, topP: 0.5 },
            providerOptions: { openai: { user: 'primary-user' } },
          },
          { id: 'gpt-4o', maxRetries: 0, modelSettings: { temperature: 0.9 } },
        ],
        'chat',
      ),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'gpt-4o-mini' }, FAILED);
        llm.on({ endpoint: 'chat', model: 'gpt-4o' }, { content: 'Fallback response' });
      },
    });

    expect(await output.text).toBe('Fallback response');
    const [primary, fallback] = requests as Array<{ body: Record<string, unknown> }>;
    expect(primary!.body).toMatchObject({ model: 'gpt-4o-mini', temperature: 0.1, top_p: 0.5, user: 'primary-user' });
    expect(fallback!.body).toMatchObject({ model: 'gpt-4o', temperature: 0.9 });
    expect(fallback!.body).not.toHaveProperty('top_p');
    expect(fallback!.body).not.toHaveProperty('user');
  });

  it('applies entry settings over call-time settings on every retry attempt', async () => {
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'hi',
      modelSettings: { temperature: 0.7, maxOutputTokens: 99 },
      providerOptions: { openai: { user: 'call-user' } },
      model: modelList(
        getMock(),
        [
          {
            id: 'gpt-4o-mini',
            maxRetries: 1,
            modelSettings: { temperature: 0.1 },
            providerOptions: { openai: { user: 'entry-user', store: false } },
          },
          { id: 'gpt-4o', maxRetries: 0 },
        ],
        'chat',
      ),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'gpt-4o-mini', sequenceIndex: 0 }, RATE_LIMITED);
        llm.on({ endpoint: 'chat', model: 'gpt-4o-mini', sequenceIndex: 1 }, { content: 'Success after retry' });
      },
    });

    expect(await output.text).toBe('Success after retry');
    expect(calledModels(requests)).toEqual(['gpt-4o-mini', 'gpt-4o-mini']);
    for (const request of requests as Array<{ body: Record<string, unknown> }>) {
      expect(request.body).toMatchObject({ temperature: 0.1, max_tokens: 99, user: 'entry-user', store: false });
    }
  });

  // The primary's first chunk arrives after FIRST_CHUNK_DELAY_MS. Whether that
  // trips a timeout shows which merged timeout fields the primary request ran with.
  it('keeps call-time timeout fields the entry does not override', async () => {
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'hi',
      modelSettings: { timeout: { firstChunkMs: SHORT_TIMEOUT_MS } },
      model: modelList(getMock(), [
        { id: 'primary-model', maxRetries: 0, modelSettings: { timeout: { stepMs: LONG_TIMEOUT_MS } } },
        { id: 'fallback-model', maxRetries: 0 },
      ]),
      fixtures: llm => {
        llm.on({ model: 'primary-model' }, { content: 'Primary response' }, SLOW_FIRST_CHUNK);
        llm.on({ model: 'fallback-model' }, { content: 'Fallback response' });
      },
    });

    expect(await output.text).toBe('Fallback response');
    expect(calledModels(requests)).toEqual(['primary-model', 'fallback-model']);
  });

  it('lets an entry timeout field override the same call-time field', async () => {
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'hi',
      modelSettings: { timeout: { stepMs: SHORT_TIMEOUT_MS } },
      model: modelList(getMock(), [
        { id: 'primary-model', maxRetries: 0, modelSettings: { timeout: { stepMs: LONG_TIMEOUT_MS } } },
        { id: 'fallback-model', maxRetries: 0 },
      ]),
      fixtures: llm => {
        llm.on({ model: 'primary-model' }, { content: 'Primary response' }, SLOW_FIRST_CHUNK);
        llm.on({ model: 'fallback-model' }, { content: 'Fallback response' });
      },
    });

    expect(await output.text).toBe('Primary response');
    expect(calledModels(requests)).toEqual(['primary-model']);
  });

  it('drops null optional keys when prepareStep returns the caller schema to a strict model', async () => {
    // A step that hands back the caller's own schema object keeps the run's null conversion.
    const schema = z.object({ reply: z.string(), note: z.string().optional() });
    const openai = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const { output } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Reply with a structured object.',
      structuredOutput: { schema },
      prepareStep: async () => ({ structuredOutput: { schema } }),
      model: () => [{ id: 'primary-model', model: openai('primary-model'), maxRetries: 0 }],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, { content: JSON.stringify({ reply: 'hi', note: null }) });
      },
    });

    expect(await output.finishReason).toBe('stop');
    expect(await output.object).toEqual({ reply: 'hi' });
  });

  it('drops null optional keys when a strict fallback model answers structured output', async () => {
    // The primary sends a non-strict schema; the OpenAI fallback sends a strict one and answers
    // optional keys with null, which the schema only accepts once nulls become undefined.
    const primary = createOpenAICompatible({ name: 'vllm', apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const fallback = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Reply with a structured object.',
      structuredOutput: { schema: z.object({ reply: z.string(), note: z.string().optional() }) },
      model: () => [
        { id: 'primary-model', model: primary.chatModel('primary-model'), maxRetries: 0 },
        { id: 'fallback-model', model: fallback('fallback-model'), maxRetries: 0 },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, FAILED);
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: JSON.stringify({ reply: 'hi', note: null }) });
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['primary-model', 'fallback-model']);
    expect(object).toEqual({ reply: 'hi' });
  });

  it('drops null optional keys when a non-strict fallback answers after a strict primary', async () => {
    // A strict primary has always turned nulls into undefined for the whole run, so a non-strict
    // fallback answering an optional key with null still passes validation.
    const primary = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const fallback = createOpenAICompatible({ name: 'vllm', apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Reply with a structured object.',
      structuredOutput: { schema: z.object({ reply: z.string(), note: z.string().optional() }) },
      model: () => [
        { id: 'primary-model', model: primary('primary-model'), maxRetries: 0 },
        { id: 'fallback-model', model: fallback.chatModel('fallback-model'), maxRetries: 0 },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, FAILED);
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: JSON.stringify({ reply: 'hi', note: null }) });
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['primary-model', 'fallback-model']);
    expect(object).toEqual({ reply: 'hi' });
  });

  it('drops null optional keys when prepareStep puts a non-strict model in place of a strict primary', async () => {
    const primary = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const vllm = createOpenAICompatible({ name: 'vllm', apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const replacement = vllm.chatModel('replacement-model');
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Reply with a structured object.',
      structuredOutput: { schema: z.object({ reply: z.string(), note: z.string().optional() }) },
      model: () => [{ id: 'primary-model', model: primary('primary-model'), maxRetries: 0 }],
      prepareStep: ({ model }: any) => (model.modelId === 'primary-model' ? { model: replacement } : undefined),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', model: 'replacement-model' },
          { content: JSON.stringify({ reply: 'hi', note: null }) },
        );
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['replacement-model']);
    expect(object).toEqual({ reply: 'hi' });
  });

  it('validates against a schema prepareStep sets itself in place of the agent schema', async () => {
    const openai = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const memory = new MockMemory();
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      memory,
      threadId: 'step-schema-thread',
      resourceId: 'step-schema-user',
      prompt: 'Reply with a structured object.',
      structuredOutput: { schema: z.object({ reply: z.string(), note: z.string().optional() }) },
      model: () => [{ id: 'primary-model', model: openai('primary-model'), maxRetries: 0 }],
      prepareStep: ({ structuredOutput }: any) => ({
        structuredOutput: { ...structuredOutput, schema: z.object({ answer: z.string() }) },
      }),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, { content: JSON.stringify({ answer: 'hi' }) });
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['primary-model']);
    expect(object).toEqual({ answer: 'hi' });
    expect(await savedObjects(memory, 'step-schema-thread', 'step-schema-user')).toEqual([{ answer: 'hi' }]);
  });

  it('keeps a non-strict model null when a strict fallback is configured', async () => {
    const primary = createOpenAICompatible({ name: 'vllm', apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const fallback = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const memory = new MockMemory();
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      memory,
      threadId: 'null-thread',
      resourceId: 'null-user',
      prompt: 'Reply with a structured object.',
      structuredOutput: { schema: z.object({ reply: z.string(), note: z.string().nullish() }) },
      model: () => [
        { id: 'primary-model', model: primary.chatModel('primary-model'), maxRetries: 0 },
        { id: 'fallback-model', model: fallback('fallback-model'), maxRetries: 0 },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, { content: JSON.stringify({ reply: 'hi', note: null }) });
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['primary-model']);
    expect(object).toEqual({ reply: 'hi', note: null });
    expect(await savedObjects(memory, 'null-thread', 'null-user')).toEqual([{ reply: 'hi', note: null }]);
  });

  it('keeps the null of a non-strict model prepareStep puts in place of a strict fallback', async () => {
    const vllm = createOpenAICompatible({ name: 'vllm', apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const fallback = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const replacement = vllm.chatModel('replacement-model');
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Reply with a structured object.',
      structuredOutput: { schema: z.object({ reply: z.string(), note: z.string().nullish() }) },
      model: () => [
        { id: 'primary-model', model: vllm.chatModel('primary-model'), maxRetries: 0 },
        { id: 'fallback-model', model: fallback('fallback-model'), maxRetries: 0 },
      ],
      prepareStep: ({ model }: any) => (model.modelId === 'fallback-model' ? { model: replacement } : undefined),
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, FAILED);
        llm.on(
          { endpoint: 'chat', model: 'replacement-model' },
          { content: JSON.stringify({ reply: 'hi', note: null }) },
        );
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['primary-model', 'replacement-model']);
    expect(object).toEqual({ reply: 'hi', note: null });
  });

  it('keeps the null of a non-strict model prepareStep puts in place with a copy of the structured output', async () => {
    const vllm = createOpenAICompatible({ name: 'vllm', apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const fallback = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const replacement = vllm.chatModel('replacement-model');
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Reply with a structured object.',
      structuredOutput: { schema: z.object({ reply: z.string(), note: z.string().nullish() }) },
      model: () => [
        { id: 'primary-model', model: vllm.chatModel('primary-model'), maxRetries: 0 },
        { id: 'fallback-model', model: fallback('fallback-model'), maxRetries: 0 },
      ],
      prepareStep: ({ model, structuredOutput }: any) =>
        model.modelId === 'fallback-model'
          ? { model: replacement, structuredOutput: { ...structuredOutput } }
          : undefined,
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, FAILED);
        llm.on(
          { endpoint: 'chat', model: 'replacement-model' },
          { content: JSON.stringify({ reply: 'hi', note: null }) },
        );
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['primary-model', 'replacement-model']);
    expect(object).toEqual({ reply: 'hi', note: null });
  });

  it('keeps the null of an OpenAI-compatible fallback that turns strict mode off', async () => {
    const primary = createOpenAICompatible({ name: 'vllm', apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const fallback = createOpenAICompatible({
      name: 'openai-compatible',
      apiKey: 'test-key',
      baseURL: `${getMock().url}/v1`,
      supportsStructuredOutputs: true,
    });
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Reply with a structured object.',
      structuredOutput: { schema: z.object({ reply: z.string(), note: z.string().nullish() }) },
      model: () => [
        { id: 'primary-model', model: primary.chatModel('primary-model'), maxRetries: 0 },
        {
          id: 'fallback-model',
          model: fallback.chatModel('fallback-model'),
          maxRetries: 0,
          providerOptions: { openaiCompatible: { strictJsonSchema: false } },
        },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, FAILED);
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: JSON.stringify({ reply: 'hi', note: null }) });
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['primary-model', 'fallback-model']);
    expect(object).toEqual({ reply: 'hi', note: null });
  });

  // AIMock's journal drops the response format of Responses API calls, so read the format the provider sends.
  function fallbackFormat() {
    const sent: any[] = [];
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (typeof init?.body === 'string' && init.body.startsWith('{')) sent.push(JSON.parse(init.body));
      return realFetch(input, init);
    });
    onTestFinished(() => spy.mockRestore());
    return () => {
      const body = sent.find(b => b.model === 'fallback-model');
      expect(body).toBeDefined();
      return body.text?.format ?? body.response_format;
    };
  }

  // An OpenAI fallback can send strict json_schema, but these requests do not, so its nulls are real values.

  it('keeps the null of an OpenAI fallback whose schema is injected into the prompt', async () => {
    const sentFormat = fallbackFormat();
    const primary = createOpenAICompatible({ name: 'vllm', apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const fallback = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Reply with a structured object.',
      structuredOutput: {
        schema: z.object({ reply: z.string(), note: z.string().nullish() }),
        jsonPromptInjection: true,
      },
      model: () => [
        { id: 'primary-model', model: primary.chatModel('primary-model'), maxRetries: 0 },
        { id: 'fallback-model', model: fallback('fallback-model'), maxRetries: 0 },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, FAILED);
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: JSON.stringify({ reply: 'hi', note: null }) });
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['primary-model', 'fallback-model']);
    expect(sentFormat()).toBeUndefined();
    expect(object).toEqual({ reply: 'hi', note: null });
  });

  it('keeps the null of an OpenAI fallback that sends a free-form schema non-strict', async () => {
    const sentFormat = fallbackFormat();
    const primary = createOpenAICompatible({ name: 'vllm', apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const fallback = createOpenAI({ apiKey: 'test-key', baseURL: `${getMock().url}/v1` });
    const { output, requests } = await runLoopScenario({
      engine,
      errorProcessors: [],
      llm: getMock(),
      prompt: 'Reply with a structured object.',
      structuredOutput: {
        schema: z.object({ reply: z.string(), note: z.string().nullish(), tags: z.record(z.string(), z.string()) }),
      },
      model: () => [
        { id: 'primary-model', model: primary.chatModel('primary-model'), maxRetries: 0 },
        { id: 'fallback-model', model: fallback('fallback-model'), maxRetries: 0 },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, FAILED);
        llm.on(
          { endpoint: 'chat', model: 'fallback-model' },
          { content: JSON.stringify({ reply: 'hi', note: null, tags: { tone: 'warm' } }) },
        );
      },
    });

    const object = await (output as unknown as { object: Promise<unknown> }).object.catch((error: unknown) => error);
    expect(calledModels(requests)).toEqual(['primary-model', 'fallback-model']);
    const format = sentFormat();
    expect(format?.strict ?? format?.json_schema?.strict).toBe(false);
    expect(object).toEqual({ reply: 'hi', note: null, tags: { tone: 'warm' } });
  });
});
