import type { MastraStorage } from '@mastra/core/storage';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import type { Context, Hono } from 'hono';

export type MemoryRead = 'threads' | 'messages' | 'observations';

export interface MemoryControls {
  /** `METHOD /path?query` of every Memory read, in order. */
  requests: () => string[];
  /** Makes one kind of read answer with this HTTP status, or stops it failing with `undefined`. */
  fail: (read: MemoryRead, status: number | undefined) => void;
  /** Delays reads of one kind that arrive from now on until the returned function is called. */
  hold: (read: MemoryRead) => () => void;
  close: () => void;
}

/** A secret and a terminal escape planted in stored messages and metadata; neither may reach the screen. */
export const memorySecrets = ['sk-live-memory-secret', 'sk-meta-secret', 'hidden-reasoning-text', 'pwned-link'];

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute));

/** The `chat` instance: 25 threads for two end users, and one long thread with every kind of part. */
export async function chatMemory() {
  const memory = new Memory({ storage: new InMemoryStore() });
  for (let i = 1; i <= 25; i++) {
    await memory.saveThread({
      thread: {
        id: `chat-${String(i).padStart(2, '0')}`,
        resourceId: i <= 15 ? 'local-user' : 'other-user',
        title: `Chat ${i}`,
        metadata: i === 1 ? { channel: 'web', apiKey: 'sk-meta-secret' } : { channel: 'web' },
        createdAt: at(i),
        updatedAt: at(i),
      },
    });
  }
  await memory.saveMessages({
    messages: Array.from({ length: 45 }, (_, i) => {
      const role = i % 2 ? ('assistant' as const) : ('user' as const);
      const parts =
        i === 1
          ? [
              { type: 'reasoning' as const, reasoning: 'hidden-reasoning-text', details: [] },
              { type: 'text' as const, text: 'Let me check that for you.' },
            ]
          : i === 3
            ? [
                {
                  type: 'tool-invocation' as const,
                  toolInvocation: {
                    state: 'result' as const,
                    toolCallId: 'call-1',
                    toolName: 'lookup',
                    args: { topic: 'refunds' },
                    result: 'Article: refunds',
                  },
                },
                { type: 'text' as const, text: 'Refunds take five days.' },
              ]
            : i === 4
              ? [
                  {
                    type: 'text' as const,
                    text: 'My key is token=sk-live-memory-secret \u001b]8;;https://pwned-link\u0007click\u001b]8;;\u0007',
                  },
                ]
              : [{ type: 'text' as const, text: `Message ${i + 1}` }];
      return {
        id: `msg-${String(i + 1).padStart(2, '0')}`,
        threadId: 'chat-01',
        resourceId: 'local-user',
        role,
        createdAt: new Date(at(30).getTime() + i * 1000),
        content: { format: 2 as const, parts },
      };
    }),
  });
  return memory;
}

/** Text of a stored message's text parts, as the Memory service's `content` joins them. */
function joined(parts: { type: string; text?: string }[]) {
  return parts
    .filter(part => part.type === 'text')
    .map(part => part.text)
    .join('');
}

/**
 * The API's read-only Memory explorer (servers/api `readMemoryExplorer`): the instance must be the
 * project's own (404) and ready (409); it validates paging and answers `{ threads, hasMore }` or
 * `{ messages, hasMore }` from each instance's real Mastra storage. The managed agents' instance
 * reads the same storage the agents write their conversations to.
 */
export function mountMemoryExplorer(
  app: Hono,
  options: {
    instances: Record<string, { projectId: string; status: () => string; storage: MastraStorage }>;
    agentsPrefix: string;
  },
): MemoryControls {
  const requests: string[] = [];
  const failures = new Map<MemoryRead, number>();
  const holds = new Map<MemoryRead, Promise<void>>();
  const pending = new Set<() => void>();
  const gate = async (read: MemoryRead) => {
    await holds.get(read);
    const status = failures.get(read);
    return status ? Response.json({ error: 'Unable to read memory data' }, { status }) : undefined;
  };

  // Observational memory is the real Mastra route; this only records, fails or holds its reads.
  app.use(`${options.agentsPrefix}/memory/observational-memory`, async (c, next) => {
    const url = new URL(c.req.url);
    requests.push(`${c.req.method} ${url.pathname}${url.search}`);
    return (await gate('observations')) ?? next();
  });

  const read = (kind: 'threads' | 'messages') => async (c: Context) => {
    const url = new URL(c.req.url);
    requests.push(`${c.req.method} ${url.pathname}${url.search}`);
    const instance = options.instances[c.req.param('instanceId') ?? ''];
    if (!instance || instance.projectId !== c.req.param('projectId')) {
      return c.json({ error: 'Memory instance not found' }, 404);
    }
    if (instance.status() !== 'ready') return c.json({ error: 'Memory instance is not ready' }, 409);
    const failed = await gate(kind);
    if (failed) return failed;
    const page = Number(c.req.query('page') ?? 0);
    const perPage = Number(c.req.query('perPage') ?? 40);
    if (!Number.isInteger(page) || page < 0 || !Number.isInteger(perPage) || perPage < 1 || perPage > 200) {
      return c.json({ error: 'Invalid pagination or resource filter' }, 400);
    }
    const store = (await instance.storage.getStore('memory'))!;
    if (kind === 'messages') {
      const result = await store.listMessages({
        threadId: c.req.param('threadId')!,
        page,
        perPage,
        orderBy: { field: 'createdAt', direction: c.req.query('order') === 'asc' ? 'ASC' : 'DESC' },
      });
      return c.json({
        messages: result.messages.map(message => ({
          id: message.id,
          role: message.role,
          content: joined(message.content.parts as never),
          parts: message.content.parts,
          ...(message.type && { type: message.type }),
          ...(message.content.metadata && { metadata: message.content.metadata }),
          createdAt: message.createdAt,
        })),
        hasMore: result.hasMore,
      });
    }
    const resourceId = c.req.query('resourceId');
    const result = await store.listThreads({
      page,
      perPage,
      orderBy: { field: 'updatedAt', direction: 'DESC' },
      ...(resourceId && { filter: { resourceId } }),
    });
    return c.json({
      threads: result.threads.map(thread => ({
        ...thread,
        title: thread.title ?? null,
        metadata: thread.metadata ?? {},
      })),
      hasMore: result.hasMore,
    });
  };
  app.get('/v1/server/projects/:projectId/memory/:instanceId/threads', read('threads'));
  app.get('/v1/server/projects/:projectId/memory/:instanceId/threads/:threadId/messages', read('messages'));

  return {
    requests: () => [...requests],
    fail: (kind, status) => {
      if (status) failures.set(kind, status);
      else failures.delete(kind);
    },
    hold: kind => {
      let resume = () => {};
      const promise = new Promise<void>(resolve => {
        resume = resolve;
      });
      holds.set(kind, promise);
      pending.add(resume);
      return () => {
        if (holds.get(kind) === promise) holds.delete(kind);
        pending.delete(resume);
        resume();
      };
    },
    close: () => {
      for (const resume of pending) resume();
      pending.clear();
      holds.clear();
    },
  };
}
