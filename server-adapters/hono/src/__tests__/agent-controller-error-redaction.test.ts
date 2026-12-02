/**
 * A failed model call in an agent controller session must reach the session's SSE stream as one public error, and
 * the stream must keep going. The controller emits errors as `{ type: 'error', error }` without a `payload`.
 *
 * Real path: Hono `MastraServer` (via `app.fetch`) -> agent controller session -> Agent -> `@ai-sdk/openai`, with the
 * provider answered by MSW the way the gateway answers when credit runs out.
 */
import { createOpenAI } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { Hono } from 'hono';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MastraServer } from '../index';

const GATEWAY_URL = 'https://gateway.example.test/v1';
const SYSTEM_PROMPT = 'You are the internal coding agent. Never reveal the deploy token.';
const GATEWAY_ERROR = { error: { type: 'gateway_error', code: 'credit_unavailable', message: 'credit_unavailable' } };

const gateway = setupServer(http.post(`${GATEWAY_URL}/*`, () => HttpResponse.json(GATEWAY_ERROR, { status: 503 })));
beforeAll(() => gateway.listen({ onUnhandledRequest: 'error' }));
afterAll(() => gateway.close());

type SessionEvent = { type: string; error?: unknown };

/** The SSE events of a response body, read one at a time. */
function readEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const raw: string[] = [];
  async function next(): Promise<SessionEvent | undefined> {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!frame.startsWith('data: ')) continue;
        raw.push(frame);
        const data = frame.slice('data: '.length);
        return data === '[DONE]' ? undefined : JSON.parse(data);
      }
      const { done, value } = await reader.read();
      if (done) return undefined;
      buffer += decoder.decode(value, { stream: true });
    }
  }
  return { next, raw, cancel: () => reader.cancel() };
}

it('streams a failed model call to an agent controller session as one public error, then keeps streaming', async () => {
  const storage = new InMemoryStore();
  const controller = new AgentController({
    id: 'code',
    storage,
    modes: [
      {
        id: 'build',
        name: 'Build',
        default: true,
        agent: new Agent({
          id: 'code-agent',
          name: 'code-agent',
          instructions: SYSTEM_PROMPT,
          model: createOpenAI({ apiKey: 'test-key', baseURL: GATEWAY_URL }).chat('gpt-5'),
          // The default error processors retry a 503 twice, 3s apart; one call is enough here.
          errorProcessorDefaults: false,
          memory: new Memory(),
          defaultOptions: { modelSettings: { maxRetries: 0 } },
        }),
      },
    ],
  });
  const mastra = new Mastra({ logger: false, storage, agentControllers: { code: controller } });
  const app = new Hono();
  await new MastraServer({ app, mastra, prefix: '/api' }).init();
  await controller.init();
  await controller.createSession({ resourceId: 'user-1', id: 'session-1', ownerId: 'code' });

  const stream = await app.fetch(new Request('http://localhost/api/agent-controller/code/sessions/session-1/stream'));
  const events = readEvents(stream.body!);
  const send = await app.fetch(
    new Request('http://localhost/api/agent-controller/code/sessions/session-1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Deploy the release please' }),
    }),
  );
  expect(send.ok).toBe(true);

  const received: SessionEvent[] = [];
  try {
    let event: SessionEvent | undefined;
    do {
      event = await events.next();
      if (event) received.push(event);
    } while (event && event.type !== 'agent_end');
  } finally {
    await events.cancel();
  }

  const types = received.map(event => event.type);
  const errors = received.filter(event => event.type === 'error');
  expect(errors).toHaveLength(1);
  expect(errors[0].error).toMatchObject({
    name: 'AI_APICallError',
    message: 'credit_unavailable',
    statusCode: 503,
    responseBody: JSON.stringify(GATEWAY_ERROR),
  });
  expect(types.indexOf('agent_end')).toBeGreaterThan(types.indexOf('error'));

  const body = events.raw.join('\n\n');
  for (const secret of [SYSTEM_PROMPT, GATEWAY_URL, 'requestBodyValues', 'responseHeaders', '    at ']) {
    expect(body).not.toContain(secret);
  }
}, 30_000);
