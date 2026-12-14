import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MastraPlatform } from '../mastra-platform';

const TOKEN = 'session-a';
const ORG = 'org_1';

type Instance = { id: string; projectId: string; status: string; memory: Memory };

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  return new Promise<{ server: Server; url: string }>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
  });
}

/** Text of a stored message's text parts, as the Memory service's `content` field joins them. */
function text(parts: { type: string; text?: string }[]) {
  return parts
    .filter(part => part.type === 'text')
    .map(part => part.text)
    .join('');
}

/**
 * A stand-in for the API's read-only Memory explorer (servers/api `readMemoryExplorer`): it
 * resolves the instance within the project in the path (404 otherwise), answers 409 until the
 * instance is ready, validates `page`/`perPage`/`resourceId`/`order`, and returns
 * `{ threads, hasMore }` or `{ messages, hasMore }` from the instance's real Mastra storage.
 */
async function explorerStandIn(redirectTarget: () => string) {
  const instances = new Map<string, Instance>();
  const add = (id: string, projectId: string, status = 'ready') => {
    const memory = new Memory({ storage: new InMemoryStore() });
    instances.set(id, { id, projectId, status, memory });
    return memory;
  };
  const docs = add('mem_a', 'proj_a');
  add('mem_b', 'proj_b');
  add('mem_new', 'proj_a', 'provisioning');

  for (let i = 0; i < 5; i++) {
    await docs.saveThread({
      thread: {
        id: `thread-${i}`,
        resourceId: i < 3 ? 'user-1' : 'user-2',
        title: `Thread ${i}`,
        metadata: {},
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
      },
    });
  }
  await docs.saveMessages({
    messages: Array.from({ length: 5 }, (_, i) => ({
      id: `m-${i}`,
      threadId: 'thread-0',
      resourceId: 'user-1',
      role: i % 2 ? ('assistant' as const) : ('user' as const),
      createdAt: new Date(Date.UTC(2026, 0, 1, 1, i)),
      content: {
        format: 2 as const,
        parts: [
          ...(i === 1 ? [{ type: 'reasoning' as const, reasoning: 'hidden', details: [] }] : []),
          { type: 'text' as const, text: `message ${i}` },
        ],
      },
    })),
  });

  const seen: string[] = [];
  const { server, url } = await listen(async (req, res) => {
    const parsed = new URL(req.url!, 'http://local');
    seen.push(`${req.method} ${parsed.pathname}${parsed.search}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: 'Unauthorized' });
    if (req.method !== 'GET') return json(405, { error: 'Method not allowed' });
    if (parsed.pathname.startsWith('/redirect/')) {
      res.writeHead(307, { location: `${redirectTarget()}${parsed.pathname}` });
      return res.end();
    }
    const route = parsed.pathname.match(
      /^\/v1\/server\/projects\/([^/]+)\/memory\/([^/]+)\/threads(?:\/([^/]+)\/messages)?$/,
    );
    if (!route) return json(404, { error: 'Not found' });
    const [, project, instanceId, threadId] = route.map(part => part && decodeURIComponent(part));
    const instance = instances.get(instanceId!);
    if (!instance || instance.projectId !== project) return json(404, { error: 'Memory instance not found' });
    if (instance.status !== 'ready') return json(409, { error: 'Memory instance is not ready' });

    const query = Object.fromEntries(parsed.searchParams);
    const page = Number(query.page ?? 0);
    const perPage = Number(query.perPage ?? 40);
    if (!Number.isInteger(page) || page < 0 || !Number.isInteger(perPage) || perPage < 1 || perPage > 200) {
      return json(400, { error: 'Invalid pagination or resource filter' });
    }
    const store = await instance.memory.storage.getStore('memory');
    if (threadId) {
      const result = await store!.listMessages({
        threadId,
        page,
        perPage,
        orderBy: { field: 'createdAt', direction: query.order === 'asc' ? 'ASC' : 'DESC' },
      });
      return json(200, {
        messages: result.messages.map(message => ({
          id: message.id,
          role: message.role,
          content: text(message.content.parts as never),
          parts: message.content.parts,
          createdAt: message.createdAt,
        })),
        hasMore: result.hasMore,
      });
    }
    const result = await store!.listThreads({
      page,
      perPage,
      orderBy: { field: 'updatedAt', direction: 'DESC' },
      ...(query.resourceId && { filter: { resourceId: query.resourceId } }),
    });
    return json(200, {
      threads: result.threads.map(thread => ({ ...thread, title: thread.title ?? null })),
      hasMore: result.hasMore,
    });
  });
  return { url, seen, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

let api: Awaited<ReturnType<typeof explorerStandIn>>;
let elsewhere: { server: Server; url: string; seen: string[] };

beforeAll(async () => {
  const seen: string[] = [];
  const target = await listen((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"threads":[],"hasMore":false}');
  });
  elsewhere = { ...target, seen };
  api = await explorerStandIn(() => elsewhere.url);
});
afterAll(async () => {
  await api.close();
  await new Promise<void>(resolve => elsewhere.server.close(() => resolve()));
});
afterEach(() => {
  api.seen.length = 0;
  elsewhere.seen.length = 0;
  vi.restoreAllMocks();
});

function project(projectId = 'proj_a', fetchImpl?: typeof fetch, apiUrl = api.url) {
  return new MastraPlatform({
    accessToken: TOKEN,
    apiUrl,
    organizationId: ORG,
    ...(fetchImpl && { fetch: fetchImpl }),
  }).getProject(projectId);
}

describe('inspectMemory', () => {
  it('pages through threads without repeating one, and filters them by resource', async () => {
    const memory = project().inspectMemory('mem_a');
    const ids: string[] = [];
    for (let page = 0; ; page++) {
      const result = await memory.listThreads({ page, perPage: 2 });
      expect(result).toMatchObject({ page, perPage: 2 });
      ids.push(...result.threads.map(thread => thread.id));
      if (!result.hasMore) break;
    }
    // Saving its messages made thread-0 the most recently updated.
    expect(ids).toEqual(['thread-0', 'thread-4', 'thread-3', 'thread-2', 'thread-1']);
    expect(api.seen).toEqual([
      'GET /v1/server/projects/proj_a/memory/mem_a/threads?page=0&perPage=2',
      'GET /v1/server/projects/proj_a/memory/mem_a/threads?page=1&perPage=2',
      'GET /v1/server/projects/proj_a/memory/mem_a/threads?page=2&perPage=2',
    ]);

    const owned = await memory.listThreads({ resourceId: 'user-2' });
    expect(owned.threads.map(thread => [thread.id, thread.resourceId])).toEqual([
      ['thread-4', 'user-2'],
      ['thread-3', 'user-2'],
    ]);
    expect(owned).toMatchObject({ hasMore: false, page: 0, perPage: 20 });
  });

  it("pages through a thread's messages in either order and keeps their stored parts", async () => {
    const memory = project().inspectMemory('mem_a');
    const first = await memory.listMessages('thread-0', { perPage: 2, order: 'asc' });
    expect(first.messages.map(message => message.id)).toEqual(['m-0', 'm-1']);
    expect(first.hasMore).toBe(true);
    // Reasoning stays a part; it is not in the joined text.
    expect(first.messages[1]!.content).toBe('message 1');
    expect(first.messages[1]!.parts.map(part => part.type)).toEqual(['reasoning', 'text']);

    const second = await memory.listMessages('thread-0', { page: 1, perPage: 2, order: 'asc' });
    expect(second.messages.map(message => message.id)).toEqual(['m-2', 'm-3']);
    const newest = await memory.listMessages('thread-0', { perPage: 1 });
    expect(newest.messages.map(message => message.id)).toEqual(['m-4']);
  });

  it("reports another project's instance and one that isn't ready instead of reading them", async () => {
    await expect(project().inspectMemory('mem_b').listThreads()).rejects.toThrow(/404.*Memory instance not found/);
    await expect(project().inspectMemory('mem_new').listMessages('thread-0')).rejects.toThrow(/409.*not ready/);
    // Project B reads its own instance.
    await expect(project('proj_b').inspectMemory('mem_b').listThreads()).resolves.toMatchObject({ threads: [] });
  });

  it('checks input before sending anything', async () => {
    expect(() => project().inspectMemory(' ')).toThrow();
    const memory = project().inspectMemory('mem_a');
    await expect(memory.listThreads({ perPage: 0 })).rejects.toThrow();
    await expect(memory.listThreads({ perPage: 201 })).rejects.toThrow();
    await expect(memory.listThreads({ page: -1 })).rejects.toThrow();
    await expect(memory.listMessages('')).rejects.toThrow();
    await expect(memory.listMessages('thread-0', { order: 'sideways' as never })).rejects.toThrow();
    expect(api.seen).toEqual([]);
  });

  it("sends every read through the project's configured fetch", async () => {
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    const recorder: typeof fetch = (input, init) => {
      calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return realFetch(input, init);
    };
    const global = vi.spyOn(globalThis, 'fetch');
    const memory = project('proj_a', recorder).inspectMemory('mem_a');
    await memory.listThreads();
    await memory.listMessages('thread-0');
    expect(calls).toEqual([
      'GET /v1/server/projects/proj_a/memory/mem_a/threads',
      'GET /v1/server/projects/proj_a/memory/mem_a/threads/thread-0/messages',
    ]);
    expect(global).not.toHaveBeenCalled();
  });

  it('does not follow a redirect away from the API', async () => {
    const memory = project('proj_a', undefined, `${api.url}/redirect`).inspectMemory('mem_a');
    await expect(memory.listThreads()).rejects.toThrow();
    expect(api.seen).toHaveLength(1);
    expect(elsewhere.seen).toEqual([]);
  });

  it('stops a read when its signal aborts', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(project().inspectMemory('mem_a').listThreads({ signal: controller.signal })).rejects.toThrow(/abort/i);
  });
});
