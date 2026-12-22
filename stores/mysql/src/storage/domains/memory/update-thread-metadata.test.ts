import type { MemoryStorage } from '@mastra/core/storage';
import { createPool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MySQLStore } from '../../index';

const ROOT_CONFIG = {
  host: process.env.MYSQL_HOST || 'localhost',
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_ROOT_USER || 'root',
  password: process.env.MYSQL_ROOT_PASSWORD || 'root',
  allowPublicKeyRetrieval: true,
};

const database = `update_thread_meta_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

describe('MemoryMySQL.updateThread metadata', () => {
  let storeA: MySQLStore;
  let storeB: MySQLStore;
  let a: MemoryStorage;
  let b: MemoryStorage;

  beforeAll(async () => {
    const admin = createPool({ ...ROOT_CONFIG, connectionLimit: 1 });
    await admin.query(`CREATE DATABASE \`${database}\``);
    await admin.end();
    // Each MySQLStore has its own pool, so two stores stand in for two processes.
    storeA = new MySQLStore({ ...ROOT_CONFIG, database, id: 'update-thread-meta-a' });
    storeB = new MySQLStore({ ...ROOT_CONFIG, database, id: 'update-thread-meta-b' });
    await storeA.init();
    await storeB.init();
    a = (await storeA.getStore('memory'))!;
    b = (await storeB.getStore('memory'))!;
  });

  afterAll(async () => {
    await Promise.all([storeA?.close(), storeB?.close()].map(p => p?.catch(() => {})));
    const admin = createPool({ ...ROOT_CONFIG, connectionLimit: 1 });
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.end();
  });

  const seed = (id: string) =>
    a.saveThread({
      thread: {
        id,
        resourceId: 'resource-1',
        title: 'Original title',
        metadata: { seeded: true },
        createdAt: new Date('2025-01-01T00:00:00.000Z'),
        updatedAt: new Date('2025-01-01T00:00:00.000Z'),
      },
    });

  it('keeps a metadata write that lands while a title-only update is in flight', async () => {
    await seed('thread-race');
    // Process B commits new metadata just before process A's thread UPDATE runs.
    const pool = (a as any).pool;
    const execute = pool.execute.bind(pool);
    let raced = false;
    vi.spyOn(pool, 'execute').mockImplementation((async (sql: string, args?: unknown[]) => {
      if (!raced && /^\s*UPDATE\s+`?mastra_threads/i.test(sql)) {
        raced = true;
        await b.updateThread({ id: 'thread-race', metadata: { progress: 'observed' } });
      }
      return execute(sql, args);
    }) as any);

    const updated = await a.updateThread({ id: 'thread-race', title: 'New title' });
    vi.restoreAllMocks();

    expect(raced).toBe(true);
    const stored = await a.getThreadById({ threadId: 'thread-race' });
    expect(stored?.title).toBe('New title');
    expect(stored?.metadata).toEqual({ seeded: true, progress: 'observed' });
    expect(updated.title).toBe('New title');
    expect(updated.metadata).toEqual({ seeded: true, progress: 'observed' });
  });

  it('still merges metadata when it is passed', async () => {
    await seed('thread-merge');
    const updated = await a.updateThread({ id: 'thread-merge', metadata: { added: 1 } });

    expect(updated.title).toBe('Original title');
    expect(updated.metadata).toEqual({ seeded: true, added: 1 });
    expect((await a.getThreadById({ threadId: 'thread-merge' }))?.metadata).toEqual({ seeded: true, added: 1 });
  });

  it('keeps every key when two processes merge metadata concurrently (#32651)', async () => {
    await seed('thread-concurrent');
    const writes = 20;
    const writer = async (store: MemoryStorage, prefix: string) => {
      for (let i = 0; i < writes; i++) {
        await store.updateThread({ id: 'thread-concurrent', metadata: { [`${prefix}${i}`]: i } });
      }
    };
    await Promise.all([writer(a, 'a'), writer(b, 'b')]);

    const stored = await a.getThreadById({ threadId: 'thread-concurrent' });
    const expected: Record<string, unknown> = { seeded: true };
    for (let i = 0; i < writes; i++) {
      expected[`a${i}`] = i;
      expected[`b${i}`] = i;
    }
    expect(stored?.metadata).toEqual(expected);
  });

  it('throws not found for a title-only update of a missing thread', async () => {
    await expect(a.updateThread({ id: 'missing', title: 'x' })).rejects.toThrow('Thread missing not found');
  });

  it('keeps the stored title when a title-only update passes title: null', async () => {
    await seed('thread-null-title');
    const updated = await a.updateThread({ id: 'thread-null-title', title: null as unknown as string });

    expect(updated.title).toBe('Original title');
    expect((await a.getThreadById({ threadId: 'thread-null-title' }))?.title).toBe('Original title');
  });

  it('keeps every nested key when two processes call updateThreadMetadata concurrently (#32651)', async () => {
    await seed('thread-nested');
    const writes = 20;
    const writer = async (store: MemoryStorage, prefix: string) => {
      for (let i = 0; i < writes; i++) {
        await store.updateThreadMetadata({
          id: 'thread-nested',
          resourceId: 'resource-1',
          update: thread => ({
            mastra: { ...(thread.metadata?.mastra as Record<string, unknown> | undefined), [`${prefix}${i}`]: i },
          }),
        });
      }
    };
    await Promise.all([writer(a, 'a'), writer(b, 'b')]);

    const mastra: Record<string, unknown> = {};
    for (let i = 0; i < writes; i++) {
      mastra[`a${i}`] = i;
      mastra[`b${i}`] = i;
    }
    expect((await a.getThreadById({ threadId: 'thread-nested' }))?.metadata).toEqual({ seeded: true, mastra });
  });

  it('updateThreadMetadata returns null for a missing thread or another resource, and skips the write when update returns undefined', async () => {
    await seed('thread-noop');
    const update = vi.fn(() => ({ changed: true }));
    expect(await a.updateThreadMetadata({ id: 'missing', update })).toBeNull();
    expect(await a.updateThreadMetadata({ id: 'thread-noop', resourceId: 'other', update })).toBeNull();
    expect(update).not.toHaveBeenCalled();

    const unchanged = await a.updateThreadMetadata({ id: 'thread-noop', update: () => undefined });
    expect(unchanged?.metadata).toEqual({ seeded: true });
    expect((await a.getThreadById({ threadId: 'thread-noop' }))?.updatedAt).toEqual(
      new Date('2025-01-01T00:00:00.000Z'),
    );
  });
});
