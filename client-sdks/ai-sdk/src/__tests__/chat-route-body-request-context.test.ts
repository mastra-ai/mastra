import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { describe, expect, it, vi } from 'vitest';

import { chatRoute } from '../chat-route';

function createAgentStream() {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: 'start', runId: 'test-run-id', payload: { id: 'test-message-id' } });
      controller.enqueue({
        type: 'finish',
        runId: 'test-run-id',
        payload: {
          stepResult: { reason: 'stop' },
          output: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        },
      });
      controller.close();
    },
  });
}

async function postChat(routes: ReturnType<typeof chatRoute>, body: Record<string, unknown>) {
  const route = Array.isArray(routes) ? routes[0] : routes;
  if (!route || !('handler' in route)) throw new Error('Expected chatRoute to return a route handler');
  const agent = { stream: vi.fn().mockResolvedValue({ fullStream: createAgentStream() }) };
  const mastra = { getAgentById: vi.fn().mockReturnValue(agent), getLogger: () => undefined };
  const json = JSON.parse(JSON.stringify(body));
  const context = {
    req: {
      raw: new Request('http://localhost/chat/test-agent', { method: 'POST', body: JSON.stringify(json) }),
      json: () => Promise.resolve(json),
      param: (name: string) => (name === 'agentId' ? 'test-agent' : undefined),
      query: () => undefined,
    },
    get: (key: string) => (key === 'mastra' ? mastra : undefined),
    json: (data: unknown, status: number) => Response.json(data, { status }),
  };
  const response = (await route.handler(context as never, async () => {})) as Response;
  await response.text();
  return { response, agent };
}

const messages = [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }];

describe('chatRoute requestContext in the JSON body (#33478)', () => {
  it.each(['v5', 'v6'] as const)('accepts a plain-object requestContext on %s', async version => {
    const { response, agent } = await postChat(chatRoute({ path: '/chat/:agentId', version }), {
      messages,
      requestContext: { userName: 'Asha' },
    });

    expect(response.status).toBe(200);
    const requestContext = agent.stream.mock.calls[0]![1].requestContext;
    expect(requestContext).toBeInstanceOf(RequestContext);
    expect(requestContext.get('userName')).toBe('Asha');
  });

  it('drops reserved keys from a body requestContext on an ordinary route', async () => {
    const { response, agent } = await postChat(chatRoute({ path: '/chat/:agentId' }), {
      messages,
      requestContext: {
        userName: 'Asha',
        [MASTRA_RESOURCE_ID_KEY]: 'someone-else',
        [MASTRA_THREAD_ID_KEY]: 'their-thread',
        organizationId: 'other-org',
      },
    });

    expect(response.status).toBe(200);
    const requestContext = agent.stream.mock.calls[0]![1].requestContext as RequestContext;
    expect(requestContext.get('userName')).toBe('Asha');
    expect(requestContext.has(MASTRA_RESOURCE_ID_KEY)).toBe(false);
    expect(requestContext.has(MASTRA_THREAD_ID_KEY)).toBe(false);
    expect(requestContext.has('organizationId')).toBe(false);
  });

  it('still rejects a body resource ID on a resumable route', async () => {
    const { response, agent } = await postChat(chatRoute({ path: '/chat/:agentId', resumable: true }), {
      id: 'thread-1',
      messages,
      requestContext: { [MASTRA_RESOURCE_ID_KEY]: 'someone-else' },
    });

    expect(response.status).toBe(400);
    expect(agent.stream).not.toHaveBeenCalled();
  });
});
