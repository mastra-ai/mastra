import { afterEach, describe, expect, it, vi } from 'vitest';
import { MastraClient } from '../client';

describe('Agent thread objective', () => {
  const client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends each objective call to the thread route with its method and body', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({})));
    vi.stubGlobal('fetch', fetchMock);
    const agent = client.getAgent('coder');
    const thread = { threadId: 'thread 1', resourceId: 'user-a' };

    await agent.getObjective(thread);
    await agent.setObjective({ ...thread, objective: 'Ship it', maxRuns: 3 });
    await agent.updateObjective({ ...thread, status: 'paused' });
    await agent.clearObjective({ threadId: 'thread-2' });

    const url = 'http://localhost:4111/api/agents/coder/threads/thread%201/objective?resourceId=user-a';
    expect(fetchMock.mock.calls.map(([callUrl, init]) => [callUrl, init?.method ?? 'GET', init?.body])).toEqual([
      [url, 'GET', undefined],
      [url, 'PUT', JSON.stringify({ objective: 'Ship it', maxRuns: 3 })],
      [url, 'PATCH', JSON.stringify({ status: 'paused' })],
      ['http://localhost:4111/api/agents/coder/threads/thread-2/objective', 'DELETE', undefined],
    ]);
  });
});
