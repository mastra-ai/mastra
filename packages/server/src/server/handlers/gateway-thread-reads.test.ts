import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_THREAD_BRANCH_METADATA_KEY } from '@mastra/core/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DELETE_THREAD_ROUTE,
  GET_THREAD_BY_ID_ROUTE,
  GET_WORKING_MEMORY_ROUTE,
  LIST_MESSAGES_ROUTE,
  LIST_THREADS_ROUTE,
} from './memory';
import { createTestServerContext } from './test-utils';

const RESOURCE_ID = 'resource-1';

function gatewayThread(id: string, metadata: Record<string, unknown> | null = null) {
  return {
    id,
    projectId: 'project-1',
    resourceId: RESOURCE_ID,
    title: id,
    metadata,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('gateway thread routes read only the rows they need', () => {
  const resourceThreads = Array.from({ length: 50 }, (_, index) => gatewayThread(`thread-${index}`));
  let threadsById: Map<string, ReturnType<typeof gatewayThread>>;
  let listRequests: URL[];
  let mastra: Mastra;

  beforeEach(() => {
    vi.stubEnv('MASTRA_GATEWAY_API_KEY', 'test-gateway-key');
    vi.stubEnv('MASTRA_GATEWAY_URL', 'https://gateway.example.test');
    threadsById = new Map(resourceThreads.map(thread => [thread.id, thread]));
    listRequests = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const path = url.pathname.replace(/^\/v1\/memory/, '');
      if (path === '/threads') {
        listRequests.push(url);
        const rows = [...threadsById.values()];
        const limit = Number(url.searchParams.get('limit') ?? rows.length);
        const offset = Number(url.searchParams.get('offset') ?? 0);
        return json({ threads: rows.slice(offset, offset + limit), total: rows.length });
      }
      const messages = path.match(/^\/threads\/([^/]+)\/messages$/);
      if (messages) return json({ messages: [], total: 0 });
      const single = path.match(/^\/threads\/([^/]+)$/);
      if (single) {
        const thread = threadsById.get(decodeURIComponent(single[1]!));
        if (!thread) return new Response('', { status: 404 });
        return json({ thread });
      }
      return new Response('', { status: 404 });
    });
    const agent = new Agent({
      id: 'gateway-agent',
      name: 'gateway-agent',
      instructions: 'test-instructions',
      model: 'mastra/openai/gpt-5-mini' as any,
    });
    mastra = new Mastra({ logger: false, agents: { 'gateway-agent': agent } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const context = () => ({ ...createTestServerContext({ mastra }), agentId: 'gateway-agent' });

  it('lists one requested page of gateway threads', async () => {
    const result = await LIST_THREADS_ROUTE.handler({ ...context(), resourceId: RESOURCE_ID, page: 2, perPage: 5 });

    expect(result.threads.map(thread => thread.id)).toEqual(resourceThreads.slice(10, 15).map(thread => thread.id));
    expect(result).toMatchObject({ total: 50, hasMore: true });
    expect(listRequests.map(url => [url.searchParams.get('limit'), url.searchParams.get('offset')])).toEqual([
      ['5', '10'],
    ]);
  });

  it('reads a gateway thread without listing its resource', async () => {
    const result = await GET_THREAD_BY_ID_ROUTE.handler({
      ...context(),
      threadId: 'thread-3',
      resourceId: RESOURCE_ID,
    });

    expect(result).toMatchObject({ id: 'thread-3', resourceId: RESOURCE_ID });
    expect(listRequests).toEqual([]);
  });

  it('lists gateway messages without listing the resource', async () => {
    await LIST_MESSAGES_ROUTE.handler({ ...context(), threadId: 'thread-3', resourceId: RESOURCE_ID });

    expect(listRequests).toEqual([]);
  });

  it('reads gateway working memory without listing the resource', async () => {
    await GET_WORKING_MEMORY_ROUTE.handler({ ...context(), threadId: 'thread-3', resourceId: RESOURCE_ID });

    expect(listRequests).toEqual([]);
  });

  it('deletes a gateway thread without listing the resource', async () => {
    await DELETE_THREAD_ROUTE.handler({ ...context(), threadId: 'thread-3', resourceId: RESOURCE_ID }).catch(
      () => undefined,
    );

    expect(listRequests).toEqual([]);
  });

  it('still refuses a gateway thread that carries a branch marker', async () => {
    threadsById.set(
      'branched',
      gatewayThread('branched', {
        [MASTRA_THREAD_BRANCH_METADATA_KEY]: {
          parentThreadId: 'thread-0',
          state: 'ready',
          branchPointMessageId: 'message-1',
          observationalMemoryThreadId: 'branched',
        },
      }),
    );

    await expect(
      GET_THREAD_BY_ID_ROUTE.handler({ ...context(), threadId: 'branched', resourceId: RESOURCE_ID }),
    ).rejects.toThrow('Thread branching requires a branching-capable memory implementation');
  });
});
