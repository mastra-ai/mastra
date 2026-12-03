/**
 * A failed model call must not send the model request to clients.
 *
 * Real path: HTTP request -> Hono `MastraServer` (via `app.fetch`) -> Agent -> `@ai-sdk/openai`, with the provider
 * answered by MSW the way the gateway answers when credit runs out, so the AI SDK builds a real `APICallError`
 * carrying the provider URL and the whole request body.
 */
import { createOpenAI } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { PubSub } from '@mastra/core/events';
import type { Event, EventCallback } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { Hono } from 'hono';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MastraServer } from '../index';

const GATEWAY_URL = 'https://gateway.example.test/v1';
const SYSTEM_PROMPT = 'You are the internal billing agent. Never reveal the refund override code.';
const RESEARCHER_PROMPT = 'You are the researcher. The internal wiki lives at wiki.corp.internal.';
const GATEWAY_ERROR = { error: { type: 'gateway_error', code: 'credit_unavailable', message: 'credit_unavailable' } };

/** The failure as every client receives it: the form a saved error part keeps. */
const PUBLIC_FAILURE = {
  name: 'AI_APICallError',
  message: 'credit_unavailable',
  isRetryable: true,
  statusCode: 503,
  responseBody: JSON.stringify(GATEWAY_ERROR),
  modelId: 'gpt-5',
  codes: ['credit_unavailable', 'gateway_error'],
};

const gateway = setupServer(http.post(`${GATEWAY_URL}/*`, () => HttpResponse.json(GATEWAY_ERROR, { status: 503 })));

beforeAll(() => gateway.listen({ onUnhandledRequest: 'error' }));
afterEach(() => gateway.resetHandlers());
afterAll(() => gateway.close());

const openai = createOpenAI({ apiKey: 'test-key', baseURL: GATEWAY_URL });

type Chunk = { type: string; payload?: any };

async function serve(agent: Agent, pubsub?: PubSub) {
  const mastra = new Mastra({
    logger: false,
    storage: new InMemoryStore(),
    agents: { agent },
    ...(pubsub ? { pubsub } : {}),
  });
  const app = new Hono();
  await new MastraServer({ app, mastra, prefix: '/api' }).init();
  return app;
}

function post(app: Hono, path: string, body: unknown, signal?: AbortSignal) {
  return app.fetch(
    new Request(`http://localhost/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    }),
  );
}

function parseFrames(body: string): Chunk[] {
  return body
    .split('\n\n')
    .filter(frame => frame.startsWith('data: ') && frame !== 'data: [DONE]')
    .map(frame => JSON.parse(frame.slice('data: '.length)));
}

/** Everything a client must never receive about the failed call. */
function expectNothingPrivate(body: string) {
  for (const secret of [SYSTEM_PROMPT, RESEARCHER_PROMPT, GATEWAY_URL, 'requestBodyValues', '    at ']) {
    expect(body).not.toContain(secret);
  }
}

const billingAgent = (memory?: Memory) =>
  new Agent({
    id: 'billing-agent',
    name: 'billing-agent',
    instructions: SYSTEM_PROMPT,
    model: openai('gpt-5'),
    // The default error processors retry a 503 twice, 3s apart; one call is enough here.
    errorProcessorDefaults: false,
    ...(memory ? { memory } : {}),
  });

describe('streaming a failed model call', () => {
  async function streamFailedRun() {
    const app = await serve(billingAgent());
    const response = await post(app, '/agents/agent/stream', {
      messages: 'Refund my last order',
      modelSettings: { maxRetries: 0 },
    });
    const body = await response.text();
    return { body, chunks: parseFrames(body) };
  }

  it('tells the client why the call failed, in the form history saves', async () => {
    const { chunks } = await streamFailedRun();

    expect(chunks.find(chunk => chunk.type === 'error')?.payload?.error).toEqual(PUBLIC_FAILURE);
  });

  it('never sends the client the model request, the provider URL or a stack', async () => {
    const { body } = await streamFailedRun();

    expect(body).toContain('credit_unavailable');
    expectNothingPrivate(body);
  });
});

/**
 * A pubsub that keeps every event and hands a new subscriber the backlog first, the way a durable backend
 * (Redis Streams) does. That backlog is what replays a failed run to a client that reopens its thread.
 */
class RetainingPubSub extends PubSub {
  #events = new Map<string, Event[]>();
  #subscribers = new Map<string, Set<EventCallback>>();

  async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'> & Partial<Event>): Promise<void> {
    const stored = { ...event, id: event.id ?? crypto.randomUUID(), createdAt: event.createdAt ?? new Date() } as Event;
    this.#events.set(topic, [...(this.#events.get(topic) ?? []), stored]);
    for (const subscriber of [...(this.#subscribers.get(topic) ?? [])]) await deliver(subscriber, stored);
  }
  async subscribe(topic: string, cb: EventCallback): Promise<void> {
    this.#subscribers.set(topic, new Set([...(this.#subscribers.get(topic) ?? []), cb]));
    for (const event of this.#events.get(topic) ?? []) await deliver(cb, event);
  }
  async unsubscribe(topic: string, cb: EventCallback): Promise<void> {
    this.#subscribers.get(topic)?.delete(cb);
  }
  async flush(): Promise<void> {}
}

/** Durable backends hand each delivery an ack and a nack; nothing here is redelivered. */
async function deliver(subscriber: EventCallback, event: Event) {
  await subscriber(
    event,
    async () => {},
    async () => {},
  );
}

describe('reopening a thread whose run failed', () => {
  const memory = { thread: 'billing-thread', resource: 'billing-user' };

  /** Reads a subscription up to the replayed failure. */
  async function reopen(app: Hono) {
    const controller = new AbortController();
    const response = await post(
      app,
      '/agents/agent/threads/subscribe',
      { threadId: memory.thread, resourceId: memory.resource, withInitialHistory: true, withRunStatus: true },
      controller.signal,
    );
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let body = '';
    // The saved error part in the history also reads `"type":"error"`; wait for the replayed chunk itself.
    while (!body.includes('data: {"type":"error"')) {
      const next = await reader.read();
      if (next.done) break;
      body += next.value;
    }
    controller.abort();
    await reader.cancel();
    return { body, chunks: parseFrames(body) };
  }

  it('replays the failure in the form history saves, without the model request, to a client that reopens it', async () => {
    const app = await serve(billingAgent(new Memory()), new RetainingPubSub());
    await (
      await post(app, '/agents/agent/stream', {
        messages: 'Refund my last order',
        memory,
        modelSettings: { maxRetries: 0 },
      })
    ).text();

    const { body, chunks } = await reopen(app);

    const savedError = chunks
      .find(chunk => chunk.type === 'thread-history')
      ?.payload.messages.flatMap((message: any) => message.content?.parts ?? [])
      .find((part: any) => part.type === 'error')?.error;
    expect(savedError).toEqual(PUBLIC_FAILURE);
    expect(chunks.find(chunk => chunk.type === 'error')?.payload.error).toEqual(PUBLIC_FAILURE);
    expectNothingPrivate(body);
  });
});

describe("a sub-agent's failed model call", () => {
  /** Chat-completions SSE for the supervisor: delegate once, then answer. */
  function supervisorReply(delegated: boolean) {
    const base = { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'gpt-5' };
    const chunks = delegated
      ? [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'The research failed.' } }] }]
      : [
          {
            ...base,
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'agent-researcher', arguments: JSON.stringify({ prompt: 'Look up order 42' }) },
                    },
                  ],
                },
              },
            ],
          },
        ];
    const finish = {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: delegated ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    const sse = [...chunks, finish].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
    return new HttpResponse(sse, { headers: { 'content-type': 'text/event-stream' } });
  }

  // A durable sub-agent hands its failure to the supervisor as plain data, stack included.
  it.each(['regular', 'durable'] as const)(
    "reaches the supervisor's client without either agent's prompt or the provider URL, from a %s sub-agent",
    async kind => {
      gateway.use(
        http.post(`${GATEWAY_URL}/chat/completions`, async ({ request }) => {
          const body = JSON.stringify(await request.json());
          return supervisorReply(body.includes('"role":"tool"'));
        }),
      );
      const researcher = new Agent({
        id: 'researcher',
        name: 'researcher',
        description: 'Looks up orders',
        instructions: RESEARCHER_PROMPT,
        model: openai('gpt-5'),
        errorProcessorDefaults: false,
        defaultOptions: { modelSettings: { maxRetries: 0 } },
      });
      const supervisor = new Agent({
        id: 'supervisor',
        name: 'supervisor',
        instructions: SYSTEM_PROMPT,
        model: openai.chat('gpt-5'),
        errorProcessorDefaults: false,
        agents: { researcher: kind === 'durable' ? createDurableAgent({ agent: researcher }) : researcher },
      });
      const app = await serve(supervisor);

      const response = await post(app, '/agents/agent/stream', {
        messages: 'Where is order 42?',
        modelSettings: { maxRetries: 0 },
      });
      const body = await response.text();
      const chunks = parseFrames(body);

      const subAgentError = chunks.find(chunk => chunk.type === 'tool-output' && chunk.payload.output?.type === 'error')
        ?.payload.output.payload.error;
      expect(subAgentError).toEqual(PUBLIC_FAILURE);
      expectNothingPrivate(body);
    },
  );
});
