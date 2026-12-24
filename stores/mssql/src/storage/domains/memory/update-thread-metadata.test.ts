import type { MemoryStorage } from '@mastra/core/storage';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MSSQLStore } from '../../index';

const SERVER = {
  server: process.env.MSSQL_HOST || 'localhost',
  port: Number(process.env.MSSQL_PORT) || 1433,
  user: process.env.MSSQL_USER || 'sa',
  password: process.env.MSSQL_PASSWORD || 'Your_password123',
  options: { encrypt: true, trustServerCertificate: true },
};

const database = `update_thread_meta_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

const openStore = (id: string) =>
  new MSSQLStore({
    id,
    server: SERVER.server,
    port: SERVER.port,
    user: SERVER.user,
    password: SERVER.password,
    database,
  });

describe('MemoryMSSQL.updateThread metadata', () => {
  // Each MSSQLStore has its own pool, so two stores stand in for two processes.
  let storeA: MSSQLStore;
  let storeB: MSSQLStore;
  let a: MemoryStorage;
  let b: MemoryStorage;

  beforeAll(async () => {
    const admin = await new sql.ConnectionPool({ ...SERVER, database: 'master' }).connect();
    await admin.request().query(`CREATE DATABASE [${database}]`);
    await admin.close();
    storeA = openStore('update-thread-meta-a');
    storeB = openStore('update-thread-meta-b');
    await storeA.init();
    await storeB.init();
    a = (await storeA.getStore('memory'))!;
    b = (await storeB.getStore('memory'))!;
  }, 60_000);

  afterAll(async () => {
    await Promise.all([storeA?.close(), storeB?.close()].map(p => p?.catch(() => {})));
    const admin = await new sql.ConnectionPool({ ...SERVER, database: 'master' }).connect();
    await admin
      .request()
      .query(`ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${database}]`);
    await admin.close();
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

  it('keeps every key when two processes merge metadata concurrently (#32651)', async () => {
    await seed('thread-concurrent');
    const writes = 20;
    const writer = async (store: MemoryStorage, prefix: string) => {
      for (let i = 0; i < writes; i++) {
        await store.updateThread({ id: 'thread-concurrent', metadata: { [`${prefix}${i}`]: i } });
      }
    };
    await Promise.all([writer(a, 'a'), writer(b, 'b')]);

    const expected: Record<string, unknown> = { seeded: true };
    for (let i = 0; i < writes; i++) {
      expected[`a${i}`] = i;
      expected[`b${i}`] = i;
    }
    expect((await a.getThreadById({ threadId: 'thread-concurrent' }))?.metadata).toEqual(expected);
  });

  it('merges metadata and keeps the title when only metadata is passed', async () => {
    await seed('thread-merge');
    const updated = await a.updateThread({ id: 'thread-merge', metadata: { added: 1 } });

    expect(updated.title).toBe('Original title');
    expect(updated.metadata).toEqual({ seeded: true, added: 1 });
  });

  it('throws not found for a missing thread', async () => {
    await expect(a.updateThread({ id: 'missing', metadata: { a: 1 } })).rejects.toThrow('Thread missing not found');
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
