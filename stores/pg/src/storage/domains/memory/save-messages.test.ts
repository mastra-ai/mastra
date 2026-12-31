import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraDBMessage } from '@mastra/core/memory';
import type { QueryResult } from 'pg';
import { describe, expect, it } from 'vitest';
import type { QueryValues, TxClient } from '../../client';
import type { RecordedQuery } from './test-utils';
import { RecordingDbClientBase } from './test-utils';
import { MemoryPG } from './index';

class RecordingTxClient implements TxClient {
  queries: RecordedQuery[] = [];
  sourceMessages: Record<string, any>[] = [];

  constructor(private readonly threads: Map<string, Record<string, unknown>>) {}

  async none(query: string, values?: QueryValues): Promise<null> {
    this.queries.push({ query, values });
    return null;
  }

  async one<T = any>(): Promise<T> {
    throw new Error('not implemented');
  }

  async oneOrNone<T = any>(): Promise<T | null> {
    throw new Error('not implemented');
  }

  async any<T = any>(): Promise<T[]> {
    throw new Error('not implemented');
  }

  async manyOrNone<T = any>(query: string, values?: QueryValues): Promise<T[]> {
    // The thread lock returns the stored threads among those asked for.
    if (query.includes('FOR NO KEY UPDATE') && Array.isArray(values)) {
      this.queries.push({ query, values });
      return (values[0] as string[]).filter(id => this.threads.has(id)).map(id => ({ id })) as T[];
    }
    if (query.startsWith('INSERT INTO')) {
      this.queries.push({ query, values });
      return [];
    }
    return this.sourceMessages as T[];
  }

  async many<T = any>(): Promise<T[]> {
    throw new Error('not implemented');
  }

  async query(query: string, values?: QueryValues): Promise<QueryResult> {
    this.queries.push({ query, values });
    return { rowCount: 1, rows: [], command: 'INSERT', oid: 0, fields: [] };
  }

  async batch<T>(promises: Promise<T>[]): Promise<T[]> {
    return Promise.all(promises);
  }
}

class RecordingDbClient extends RecordingDbClientBase {
  readonly threads = new Map<string, Record<string, unknown>>();
  readonly txClient = new RecordingTxClient(this.threads);

  constructor({
    thread,
    threads,
  }: { thread?: Record<string, unknown> | null; threads?: Record<string, unknown>[] } = {}) {
    super();
    const defaultThread = {
      id: 'thread-1',
      resourceId: 'resource-1',
      title: 'Test thread',
      metadata: {},
      createdAt: new Date('2025-01-01T00:00:00.000Z'),
      updatedAt: new Date('2025-01-01T00:00:00.000Z'),
    };
    const threadsToAdd = threads ?? (thread === undefined ? [defaultThread] : thread ? [thread] : []);
    for (const threadToAdd of threadsToAdd) {
      this.threads.set(String(threadToAdd.id), threadToAdd);
    }
  }

  override async none(query: string, values?: QueryValues): Promise<null> {
    this.queries.push({ query, values });
    return null;
  }

  saveThreadResult?: Record<string, unknown> | null;

  override async oneOrNone<T = any>(query: string, values?: QueryValues): Promise<T | null> {
    if (query.includes('INSERT INTO') && Array.isArray(values)) {
      this.queries.push({ query, values });
      if (this.saveThreadResult !== undefined) return this.saveThreadResult as T | null;
      const [id, resourceId, title, metadata, createdAt, createdAtZ, updatedAt, updatedAtZ] = values;
      return { id, resourceId, title, metadata, createdAt, createdAtZ, updatedAt, updatedAtZ } as T;
    }
    const id = Array.isArray(values) ? values[0] : undefined;
    return id ? ((this.threads.get(String(id)) as T | undefined) ?? null) : null;
  }

  override async manyOrNone<T = any>(query: string): Promise<T[]> {
    if (query?.includes('information_schema.columns')) return [];
    throw new Error('not implemented');
  }

  override async tx<T>(callback: (t: TxClient) => Promise<T>): Promise<T> {
    return callback(this.txClient);
  }
}

let nextMessageId = 1;

function createMessage(overrides: Partial<MastraDBMessage> = {}): MastraDBMessage {
  return {
    id: overrides.id ?? `message-${nextMessageId++}`,
    threadId: overrides.threadId ?? 'thread-1',
    resourceId: overrides.resourceId ?? 'resource-1',
    role: overrides.role ?? 'user',
    type: overrides.type ?? 'v2',
    createdAt: overrides.createdAt ?? new Date('2025-01-01T00:00:00.000Z'),
    content: overrides.content ?? { format: 2, parts: [{ type: 'text', text: 'hello' }] },
  } as MastraDBMessage;
}

describe('MemoryPG.saveMessages', () => {
  it('binds UTC strings for both timestamp column variants', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });
    const createdAt = new Date('2025-07-01T12:34:56.789Z');

    await memory.saveMessages({ messages: [createMessage({ id: 'message-1', createdAt })] });

    const [, insertQuery, threadUpdateQuery] = client.txClient.queries;
    expect(insertQuery!.values![3]).toBe(createdAt.toISOString());
    expect(insertQuery!.values![4]).toBe(createdAt.toISOString());
    expect(threadUpdateQuery!.values![0]).toMatch(/Z$/);
    expect(threadUpdateQuery!.values![1]).toBe(threadUpdateQuery!.values![0]);
  });

  it('inserts multiple messages with one multi-row upsert statement', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });

    await memory.saveMessages({
      messages: [
        createMessage({ id: 'message-1' }),
        createMessage({ id: 'message-2' }),
        createMessage({ id: 'message-3' }),
      ],
    });

    expect(client.txClient.queries).toHaveLength(3);
    const [, insertQuery, threadUpdateQuery] = client.txClient.queries;
    expect(insertQuery!.query).toContain(
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8), ($9, $10, $11, $12, $13, $14, $15, $16), ($17, $18, $19, $20, $21, $22, $23, $24)',
    );
    expect(insertQuery!.values).toHaveLength(24);
    expect(threadUpdateQuery!.query).toContain('UPDATE "public"."mastra_threads"');
  });

  it('keeps last-write-wins behavior for duplicate message ids in the same batch', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });
    const firstCreatedAt = new Date('2025-01-01T00:00:00.000Z');
    const secondCreatedAt = new Date('2025-01-01T00:00:01.000Z');

    await memory.saveMessages({
      messages: [
        createMessage({ id: 'message-1', content: { content: 'first' }, createdAt: firstCreatedAt }),
        createMessage({ id: 'message-1', content: { content: 'second' }, createdAt: secondCreatedAt }),
      ],
    });

    const [, insertQuery] = client.txClient.queries;
    expect(insertQuery!.query).toContain('VALUES ($1, $2, $3, $4, $5, $6, $7, $8)');
    expect(insertQuery!.query).not.toContain('$9');
    expect(insertQuery!.values).toHaveLength(8);
    expect(insertQuery!.values![2]).toBe(JSON.stringify({ content: 'second' }));
    expect(insertQuery!.values![3]).toBe(firstCreatedAt.toISOString());
    expect(insertQuery!.values![4]).toBe(firstCreatedAt.toISOString());
  });

  it('chunks message inserts under the Postgres bind parameter limit and updates the thread once', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });
    const messages = Array.from({ length: 8192 }, (_, index) => createMessage({ id: `message-${index}` }));

    await memory.saveMessages({ messages });

    expect(client.txClient.queries).toHaveLength(4);
    const [, firstInsertQuery, secondInsertQuery, threadUpdateQuery] = client.txClient.queries;
    expect(firstInsertQuery!.query).toContain('INSERT INTO "public"."mastra_messages"');
    expect(firstInsertQuery!.values).toHaveLength(65528);
    expect(secondInsertQuery!.query).toContain('INSERT INTO "public"."mastra_messages"');
    expect(secondInsertQuery!.values).toHaveLength(8);
    expect(threadUpdateQuery!.query).toContain('UPDATE "public"."mastra_threads"');
    expect(threadUpdateQuery!.values).toHaveLength(3);
  }, 20_000);

  it('returns messages with string content parsed through MessageList', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });

    const result = await memory.saveMessages({
      messages: [
        createMessage({
          id: 'message-1',
          content: JSON.stringify({ format: 2, parts: [{ type: 'text', text: 'hello' }] }),
        }),
      ],
    });

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]!.content).toEqual({ format: 2, parts: [{ type: 'text', text: 'hello' }] });
  });

  it('does not start a transaction when a later message is missing required storage fields', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });

    await expect(
      memory.saveMessages({
        messages: [createMessage({ id: 'message-1' }), createMessage({ id: 'message-2', resourceId: '' })],
      }),
    ).rejects.toThrow("Expected to find a resourceId for message, but couldn't find one");

    expect(client.txClient.queries).toHaveLength(0);
  });

  it('does not start a transaction when a later message is missing a thread id', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });

    await expect(
      memory.saveMessages({
        messages: [createMessage({ id: 'message-1' }), createMessage({ id: 'message-2', threadId: '' })],
      }),
    ).rejects.toThrow("Expected to find a threadId for message, but couldn't find one");

    expect(client.txClient.queries).toHaveLength(0);
  });

  it('saves mixed-thread batches and updates every touched thread', async () => {
    const client = new RecordingDbClient({
      threads: [
        {
          id: 'thread-1',
          resourceId: 'resource-1',
          title: 'Test thread 1',
          metadata: {},
          createdAt: new Date('2025-01-01T00:00:00.000Z'),
          updatedAt: new Date('2025-01-01T00:00:00.000Z'),
        },
        {
          id: 'thread-2',
          resourceId: 'resource-2',
          title: 'Test thread 2',
          metadata: {},
          createdAt: new Date('2025-01-01T00:00:00.000Z'),
          updatedAt: new Date('2025-01-01T00:00:00.000Z'),
        },
      ],
    });
    const memory = new MemoryPG({ client });

    await memory.saveMessages({
      messages: [
        createMessage({ id: 'message-1', threadId: 'thread-1' }),
        createMessage({ id: 'message-2', threadId: 'thread-2', resourceId: 'resource-2' }),
      ],
    });

    expect(client.txClient.queries).toHaveLength(3);
    const [threadLock, insertQuery, threadUpdate] = client.txClient.queries;
    // Every touched thread is locked, in one statement, before any message row.
    expect(threadLock!.query).toContain('FOR NO KEY UPDATE');
    expect(threadLock!.values).toEqual([['thread-1', 'thread-2']]);
    expect(insertQuery!.query).toContain('INSERT INTO "public"."mastra_messages"');
    // Every touched thread's updatedAt is set in one statement, with one shared timestamp.
    expect(threadUpdate!.query).toContain('UPDATE "public"."mastra_threads"');
    expect(threadUpdate!.query).toContain('WHERE id = ANY($3::text[])');
    expect(threadUpdate!.values![2]).toEqual(['thread-1', 'thread-2']);
  });

  // The thread lock finds missing threads; the save no longer reads each thread before its transaction.
  it('rejects messages for any missing thread at the thread lock, before writing a message', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });

    const error = await memory
      .saveMessages({
        messages: [createMessage({ id: 'message-1' }), createMessage({ id: 'message-2', threadId: 'thread-2' })],
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MastraError);
    expect(error).toMatchObject({
      id: 'MASTRA_STORAGE_PG_SAVE_MESSAGES_FAILED',
      domain: ErrorDomain.STORAGE,
      category: ErrorCategory.THIRD_PARTY,
      message: 'Thread thread-2 not found',
      details: { threadId: 'thread-2' },
    });
    expect((error as MastraError).cause).toBeUndefined();
    expect(client.txClient.queries.map(({ query }) => query.includes('FOR NO KEY UPDATE'))).toEqual([true]);
  });

  it('rejects messages for a missing thread at the thread lock, before writing a message', async () => {
    const client = new RecordingDbClient({ thread: null });
    const memory = new MemoryPG({ client });

    await expect(memory.saveMessages({ messages: [createMessage({ id: 'message-1' })] })).rejects.toThrow(
      'Thread thread-1 not found',
    );
    expect(client.txClient.queries.map(({ query }) => query.includes('FOR NO KEY UPDATE'))).toEqual([true]);
  });
});

describe('MemoryPG.saveThread', () => {
  it('binds UTC strings for both timestamp column variants', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });
    const createdAt = new Date('2025-07-01T12:34:56.789Z');
    const updatedAt = new Date('2025-07-02T01:02:03.456Z');

    await memory.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'Test thread',
        metadata: {},
        createdAt,
        updatedAt,
      },
    });

    expect(client.queries).toHaveLength(1);
    expect(client.queries[0]!.values).toEqual([
      'thread-1',
      'resource-1',
      'Test thread',
      '{}',
      createdAt.toISOString(),
      createdAt.toISOString(),
      updatedAt.toISOString(),
      updatedAt.toISOString(),
    ]);
  });

  it('returns the same repaired metadata that it writes', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });
    const now = new Date();
    const saved = await memory.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'Test thread',
        metadata: { text: 'a\0b', path: String.raw`literal\u0000` },
        createdAt: now,
        updatedAt: now,
      },
    });

    expect(saved.metadata).toEqual({ text: 'ab', path: String.raw`literal\u0000` });
    expect(JSON.parse(client.queries[0]!.values![3] as string)).toEqual(saved.metadata);
  });

  it('keeps resourceId and createdAt out of the conflict update and guards on the stored owner', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });
    const now = new Date();

    await memory.saveThread({
      thread: { id: 'thread-1', resourceId: 'resource-1', title: 'T', metadata: {}, createdAt: now, updatedAt: now },
    });

    const query = client.queries[0]!.query;
    const setClause = query.slice(query.indexOf('DO UPDATE SET'), query.indexOf('WHERE'));
    expect(setClause).not.toContain('"resourceId"');
    expect(setClause).not.toContain('"createdAt"');
    expect(setClause).not.toContain('"createdAtZ"');
    expect(setClause).toContain('"updatedAt" = EXCLUDED."updatedAt"');
    expect(query).toContain('WHERE t."resourceId" = EXCLUDED."resourceId"');
    expect(query).toContain('RETURNING *');
  });

  it('returns the stored createdAt instead of the input createdAt on a re-save', async () => {
    const client = new RecordingDbClient();
    const storedCreatedAt = new Date('2026-01-01T00:00:00.000Z');
    const updatedAt = new Date('2026-02-01T00:00:00.000Z');
    client.saveThreadResult = {
      id: 'thread-1',
      resourceId: 'resource-1',
      title: 'Renamed',
      metadata: '{"k":"v"}',
      createdAt: storedCreatedAt,
      createdAtZ: storedCreatedAt,
      updatedAt,
      updatedAtZ: updatedAt,
    };
    const memory = new MemoryPG({ client });

    const saved = await memory.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'Renamed',
        metadata: { k: 'v' },
        createdAt: new Date('2030-01-01T00:00:00.000Z'),
        updatedAt,
      },
    });

    expect(saved).toEqual({
      id: 'thread-1',
      resourceId: 'resource-1',
      title: 'Renamed',
      metadata: { k: 'v' },
      createdAt: storedCreatedAt,
      updatedAt,
    });
  });

  it('returns undefined metadata when the thread has none', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });

    const saved = await memory.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'No metadata',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    expect(saved.metadata).toBeUndefined();
  });

  it('refuses to move an existing thread to another resource', async () => {
    const client = new RecordingDbClient();
    client.saveThreadResult = null;
    const memory = new MemoryPG({ client });
    const now = new Date();

    const error = await memory
      .saveThread({
        thread: { id: 'thread-1', resourceId: 'resource-2', title: 'T', metadata: {}, createdAt: now, updatedAt: now },
      })
      .catch(e => e);

    expect(error).toBeInstanceOf(MastraError);
    expect(error.id).toBe('MASTRA_STORAGE_PG_SAVE_THREAD_RESOURCE_ID_MISMATCH');
    expect(error.category).toBe(ErrorCategory.USER);
    expect(error.message).toContain('updateThreadResourceId');
  });
});

describe('MemoryPG.saveResource', () => {
  it('binds UTC strings for both timestamp column variants', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });
    const createdAt = new Date('2025-07-01T12:34:56.789Z');
    const updatedAt = new Date('2025-07-02T01:02:03.456Z');

    await memory.saveResource({
      resource: {
        id: 'resource-1',
        workingMemory: 'Test memory',
        metadata: {},
        createdAt,
        updatedAt,
      },
    });

    expect(client.queries).toHaveLength(1);
    expect(client.queries[0]!.values![3]).toBe(createdAt.toISOString());
    expect(client.queries[0]!.values![4]).toBe(updatedAt.toISOString());
    expect(client.queries[0]!.values![5]).toBe(createdAt.toISOString());
    expect(client.queries[0]!.values![6]).toBe(updatedAt.toISOString());
  });
});

describe('MemoryPG.copyThread', () => {
  it('copies both timestamp columns inside SQL instead of binding them from JS', async () => {
    const client = new RecordingDbClient();
    const memory = new MemoryPG({ client });
    client.txClient.sourceMessages.push({
      id: 'message-1',
      createdAt: new Date('2025-07-01T07:34:56.789Z'),
    });

    const result = await memory.copyThread({ sourceThreadId: 'thread-1', newThreadId: 'thread-2' });

    const messageInsert = client.txClient.queries[1]!;
    expect(messageInsert.query).toContain('mastra_messages');
    // INSERT … SELECT carries createdAt/createdAtZ (and content) verbatim from the source row.
    expect(messageInsert.query).toMatch(/INSERT INTO [\s\S]*SELECT \$1, \$2, content, "createdAt", "createdAtZ"/);
    // Only ids, the target resource and the source thread are bound; no timestamps or content cross into JS.
    expect(messageInsert.values).toEqual([
      result.messageIdMap!['message-1'],
      'thread-2',
      'resource-1',
      'message-1',
      'thread-1',
    ]);
    expect(messageInsert.values!.some(v => v instanceof Date || (typeof v === 'string' && v.includes('T')))).toBe(
      false,
    );
  });
});
