import { afterEach, describe, expect, it, vi } from 'vitest';
import { MastraClient } from '../client';

describe('Agent next-prompt suggestion', () => {
  const client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks the thread's suggestion route and returns its suggestion", async () => {
    const suggestion = { text: 'The 3-day one', afterMessageId: 'msg-2' };
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ suggestion })));
    vi.stubGlobal('fetch', fetchMock);

    const result = await client.getAgent('planner').suggestNextPrompt({ threadId: 'thread 1', resourceId: 'user-a' });

    expect(result).toEqual({ suggestion });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://localhost:4111/api/agents/planner/threads/thread%201/prompt-suggestion?resourceId=user-a');
    expect(init?.method).toBe('POST');
  });

  it('sends the request context, which can pick the model that writes the suggestion', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ suggestion: null })),
    );
    vi.stubGlobal('fetch', fetchMock);

    await client.getAgent('planner').suggestNextPrompt({ threadId: 'thread-1', requestContext: { tier: 'free' } });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ requestContext: { tier: 'free' } });
  });

  it("asks an agent-controller session for its thread's suggestion", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ suggestion: null })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const suggestion = await client.getAgentController('code').session('session 1').suggestNextPrompt();

    expect(suggestion).toBeNull();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/session%201/prompt-suggestion');
    expect(init?.method).toBe('POST');
  });

  it('stops waiting when the caller aborts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
          }),
      ),
    );
    const controller = new AbortController();

    const pending = client
      .getAgent('planner')
      .suggestNextPrompt({ threadId: 'thread-1', abortSignal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toBeDefined();
  });
});
