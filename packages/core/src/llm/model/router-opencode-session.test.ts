import type { LanguageModelV2CallOptions, LanguageModelV2Prompt, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelRouterLanguageModel } from './router';

const OPENCODE_GO_URL = 'https://opencode.ai/inference/go/openai/v1';
const MODEL_ID = 'opencode-go/deepseek-v4.1-flash';
const SESSION_HEADER = 'x-opencode-session';
const THREAD_HEADER = 'x-thread-id';
const RESOURCE_HEADER = 'x-resource-id';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const METHODS = ['doGenerate', 'doStream'] as const;

const prompt: LanguageModelV2Prompt = [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }];

interface CapturedRequest {
  headers: Headers;
  body: Record<string, unknown>;
}

async function drain(stream: ReadableStream<LanguageModelV2StreamPart>) {
  const reader = stream.getReader();
  while (true) {
    const { done } = await reader.read();
    if (done) return;
  }
}

function makeRouter(modelHeaders?: Record<string, string>) {
  return new ModelRouterLanguageModel({
    id: MODEL_ID,
    url: OPENCODE_GO_URL,
    apiKey: 'test-key',
    ...(modelHeaders ? { headers: modelHeaders } : {}),
  });
}

/**
 * HTTP-level regressions for the OpenCode Go session header on the custom-URL
 * route. Core memory sends `x-thread-id` per call (not per model resolution), so
 * the session must be derived from the call-time thread for each request.
 */
describe('opencode-go call-time session header (custom URL)', () => {
  const requests: CapturedRequest[] = [];

  beforeEach(() => {
    requests.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        // `init.headers` may be a plain object or a `Headers` instance; the standard
        // normalization gives case-insensitive `.get` for assertions either way.
        requests.push({ headers: new Headers(init?.headers as HeadersInit), body });

        if (!body.stream) {
          return Response.json({
            id: 'chatcmpl-1',
            object: 'chat.completion',
            created: 0,
            model: 'deepseek-v4.1-flash',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Answer' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          });
        }

        const chunks = [
          {
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'deepseek-v4.1-flash',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer' }, finish_reason: null }],
          },
          {
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'deepseek-v4.1-flash',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          },
        ];
        return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function invoke(
    method: (typeof METHODS)[number],
    router: ModelRouterLanguageModel,
    headers?: Record<string, string>,
  ) {
    const options: LanguageModelV2CallOptions = headers ? { prompt, headers } : { prompt };
    const result = await router[method](options);
    await drain(result.stream);
    return requests;
  }

  it.each(METHODS)('%s maps each call-time thread id to its own session', async method => {
    const router = makeRouter();

    const callHeaders = (threadId: string, resourceId: string) => ({
      [THREAD_HEADER]: threadId,
      [RESOURCE_HEADER]: resourceId,
    });

    await invoke(method, router, callHeaders('thread-A', 'resource-A'));
    await invoke(method, router, callHeaders('thread-B', 'resource-B'));
    await invoke(method, router, callHeaders('thread-A', 'resource-A'));

    expect(requests.map(request => request.headers.get(SESSION_HEADER))).toEqual(['thread-A', 'thread-B', 'thread-A']);
    // The memory-routing headers themselves must survive untouched.
    expect(requests.map(request => request.headers.get(THREAD_HEADER))).toEqual(['thread-A', 'thread-B', 'thread-A']);
    expect(requests.map(request => request.headers.get(RESOURCE_HEADER))).toEqual([
      'resource-A',
      'resource-B',
      'resource-A',
    ]);
  });

  it.each(METHODS)('%s keeps a mixed-case call-time session instead of deriving one', async method => {
    const router = makeRouter();

    await invoke(method, router, { 'X-OpenCode-Session': 'explicit-call', [THREAD_HEADER]: 'thread-A' });

    const session = requests[0]!.headers.get(SESSION_HEADER);
    expect(session).toBe('explicit-call');
    // A duplicate casing variant would be joined by the Headers normalization.
    expect(session).not.toContain(',');
    expect(requests[0]!.headers.get(THREAD_HEADER)).toBe('thread-A');
  });

  it.each(METHODS)('%s keeps a model-config session over the call-time thread', async method => {
    const router = makeRouter({ 'X-OpenCode-Session': 'explicit-model' });

    await invoke(method, router, { [THREAD_HEADER]: 'thread-A' });

    expect(requests[0]!.headers.get(SESSION_HEADER)).toBe('explicit-model');
    expect(requests[0]!.headers.get(THREAD_HEADER)).toBe('thread-A');
  });

  it.each(METHODS)('%s keeps one cached generated session when a call sends no headers', async method => {
    const router = makeRouter();

    await invoke(method, router);
    await invoke(method, router);

    const sessions = requests.map(request => request.headers.get(SESSION_HEADER));
    expect(sessions[0]).toMatch(UUID_RE);
    // The generated fallback must not rotate between calls of a cached model.
    expect(sessions[1]).toBe(sessions[0]);
  });

  it.each(METHODS)('%s reuses the model-resolution thread when the call has no thread', async method => {
    const router = makeRouter({ [THREAD_HEADER]: 'model-thread' });

    await invoke(method, router);

    expect(requests[0]!.headers.get(SESSION_HEADER)).toBe('model-thread');
  });

  it.each(METHODS)('%s replaces an empty model-config session with a generated UUID', async method => {
    const router = makeRouter({ 'X-OpenCode-Session': '' });

    await invoke(method, router);

    const session = requests[0]!.headers.get(SESSION_HEADER);
    expect(session).toMatch(UUID_RE);
  });

  it.each(METHODS)('%s drops an empty-only call-time session so the resolved session applies', async method => {
    const router = makeRouter();

    await invoke(method, router, { [SESSION_HEADER]: '' });

    expect(requests[0]!.headers.get(SESSION_HEADER)).toMatch(UUID_RE);
  });

  it.each(METHODS)('%s does not let an empty call-time session shadow the model-config session', async method => {
    const router = makeRouter({ 'X-OpenCode-Session': 'explicit-model' });

    await invoke(method, router, { [SESSION_HEADER]: '', [THREAD_HEADER]: 'thread-A' });

    const session = requests[0]!.headers.get(SESSION_HEADER);
    expect(session).toBe('explicit-model');
    expect(requests[0]!.headers.get(THREAD_HEADER)).toBe('thread-A');
  });
});
