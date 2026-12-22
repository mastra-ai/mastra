import { Collection, Decimal128, MongoClient, ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoDBStore } from '../../index';
import type { MemoryStorageMongoDB } from './index';

const URI = process.env.MONGODB_URL || 'mongodb://localhost:27017';
const DB = 'mastra-update-thread-metadata-test';

const dropTestDb = async () => {
  const client = new MongoClient(URI);
  try {
    await client.connect();
    await client.db(DB).dropDatabase();
  } finally {
    await client.close();
  }
};

describe('MemoryStorageMongoDB.updateThread metadata', () => {
  let store: MongoDBStore;
  let memory: MemoryStorageMongoDB;
  let otherProcess: MongoClient;

  beforeAll(async () => {
    await dropTestDb();
    store = new MongoDBStore({ id: 'update-thread-metadata', uri: URI, dbName: DB });
    await store.init();
    memory = (await store.getStore('memory')) as MemoryStorageMongoDB;
    otherProcess = new MongoClient(URI);
    await otherProcess.connect();
  });

  afterAll(async () => {
    await otherProcess.close();
    await store.close();
    await dropTestDb();
  });

  const seed = (id: string) =>
    memory.saveThread({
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
    // Another process commits new metadata just before updateThread writes.
    const threads = otherProcess.db(DB).collection('mastra_threads');
    const concurrentWrite = () =>
      threads.updateOne({ id: 'thread-race' }, { $set: { metadata: { seeded: true, progress: 'observed' } } });
    let raced = false;
    for (const method of ['updateOne', 'findOneAndUpdate'] as const) {
      const original = Collection.prototype[method] as (...args: any[]) => any;
      vi.spyOn(Collection.prototype, method).mockImplementation(async function (this: Collection, ...args: any[]) {
        if (!raced && this.collectionName === 'mastra_threads') {
          raced = true;
          await concurrentWrite();
        }
        return original.apply(this, args);
      } as any);
    }

    const updated = await memory.updateThread({ id: 'thread-race', title: 'New title' });
    vi.restoreAllMocks();

    expect(raced).toBe(true);
    const stored = await memory.getThreadById({ threadId: 'thread-race' });
    expect(stored?.title).toBe('New title');
    expect(stored?.metadata).toEqual({ seeded: true, progress: 'observed' });
    expect(updated.title).toBe('New title');
    expect(updated.metadata).toEqual({ seeded: true, progress: 'observed' });
  });

  it('still merges metadata when it is passed', async () => {
    await seed('thread-merge');
    const updated = await memory.updateThread({ id: 'thread-merge', metadata: { added: 1 } });

    expect(updated.title).toBe('Original title');
    expect(updated.metadata).toEqual({ seeded: true, added: 1 });
    expect((await memory.getThreadById({ threadId: 'thread-merge' }))?.metadata).toEqual({ seeded: true, added: 1 });
  });

  it('keeps every key when two processes merge metadata concurrently (#32651)', async () => {
    await seed('thread-concurrent');
    const other = new MongoDBStore({ id: 'update-thread-metadata-b', uri: URI, dbName: DB });
    await other.init();
    const otherMemory = (await other.getStore('memory')) as MemoryStorageMongoDB;
    const writes = 20;
    const writer = async (store: MemoryStorageMongoDB, prefix: string) => {
      for (let i = 0; i < writes; i++) {
        await store.updateThread({ id: 'thread-concurrent', metadata: { [`${prefix}${i}`]: i } });
      }
    };
    try {
      await Promise.all([writer(memory, 'a'), writer(otherMemory, 'b')]);
    } finally {
      await other.close();
    }

    const expected: Record<string, unknown> = { seeded: true };
    for (let i = 0; i < writes; i++) {
      expected[`a${i}`] = i;
      expected[`b${i}`] = i;
    }
    expect((await memory.getThreadById({ threadId: 'thread-concurrent' }))?.metadata).toEqual(expected);
  });

  it('merges into legacy metadata stored as a JSON string', async () => {
    await seed('thread-legacy');
    await otherProcess
      .db(DB)
      .collection('mastra_threads')
      .updateOne({ id: 'thread-legacy' }, { $set: { metadata: JSON.stringify({ seeded: true }) } });

    const updated = await memory.updateThread({ id: 'thread-legacy', metadata: { added: 1 } });
    expect(updated.metadata).toEqual({ seeded: true, added: 1 });
    expect((await memory.getThreadById({ threadId: 'thread-legacy' }))?.metadata).toEqual({ seeded: true, added: 1 });
  });

  it('throws not found for a metadata update of a missing thread', async () => {
    await expect(memory.updateThread({ id: 'missing', metadata: { a: 1 } })).rejects.toThrow(
      'Thread missing not found',
    );
  });

  it('throws not found for a title-only update of a missing thread', async () => {
    await expect(memory.updateThread({ id: 'missing', title: 'x' })).rejects.toThrow('Thread missing not found');
  });

  it('keeps the stored title when a title-only update passes title: null', async () => {
    await seed('thread-null-title');
    const updated = await memory.updateThread({ id: 'thread-null-title', title: null as unknown as string });

    expect(updated.title).toBe('Original title');
    expect((await memory.getThreadById({ threadId: 'thread-null-title' }))?.title).toBe('Original title');
  });

  it('keeps every nested key when two processes call updateThreadMetadata concurrently (#32651)', async () => {
    await seed('thread-nested');
    const other = new MongoDBStore({ id: 'update-thread-metadata-nested', uri: URI, dbName: DB });
    await other.init();
    const otherMemory = (await other.getStore('memory')) as MemoryStorageMongoDB;
    const writes = 20;
    const writer = async (store: MemoryStorageMongoDB, prefix: string) => {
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
    try {
      await Promise.all([writer(memory, 'a'), writer(otherMemory, 'b')]);
    } finally {
      await other.close();
    }

    const mastra: Record<string, unknown> = {};
    for (let i = 0; i < writes; i++) {
      mastra[`a${i}`] = i;
      mastra[`b${i}`] = i;
    }
    expect((await memory.getThreadById({ threadId: 'thread-nested' }))?.metadata).toEqual({ seeded: true, mastra });
  });

  it('saves the change when the updateThreadMetadata callback edits nested metadata in place', async () => {
    await seed('thread-in-place');
    await memory.updateThreadMetadata({ id: 'thread-in-place', update: () => ({ mastra: { a: 1 } }) });
    await memory.updateThreadMetadata({
      id: 'thread-in-place',
      update: thread => {
        (thread.metadata!.mastra as Record<string, unknown>).b = 2;
        return thread.metadata;
      },
    });

    expect((await memory.getThreadById({ threadId: 'thread-in-place' }))?.metadata).toEqual({
      seeded: true,
      mastra: { a: 1, b: 2 },
    });
  });

  it('updateThreadMetadata keeps BSON types already in the metadata', async () => {
    await seed('thread-bson');
    const ref = new ObjectId();
    const threads = otherProcess.db(DB).collection('mastra_threads');
    await threads.updateOne(
      { id: 'thread-bson' },
      { $set: { 'metadata.ref': ref, 'metadata.price': Decimal128.fromString('1.50') } },
    );
    await memory.updateThreadMetadata({ id: 'thread-bson', update: () => ({ changed: true }) });

    const metadata = (await threads.findOne({ id: 'thread-bson' }))?.metadata;
    expect(metadata.changed).toBe(true);
    expect(metadata.ref).toBeInstanceOf(ObjectId);
    expect(metadata.ref.equals(ref)).toBe(true);
    expect(metadata.price).toBeInstanceOf(Decimal128);
    expect(metadata.price.toString()).toBe('1.50');
  });

  it('updateThreadMetadata returns null for a missing thread or another resource, and skips the write when update returns undefined', async () => {
    await seed('thread-noop');
    const update = vi.fn(() => ({ changed: true }));
    expect(await memory.updateThreadMetadata({ id: 'missing', update })).toBeNull();
    expect(await memory.updateThreadMetadata({ id: 'thread-noop', resourceId: 'other', update })).toBeNull();
    expect(update).not.toHaveBeenCalled();

    const unchanged = await memory.updateThreadMetadata({ id: 'thread-noop', update: () => undefined });
    expect(unchanged?.metadata).toEqual({ seeded: true });
    expect((await memory.getThreadById({ threadId: 'thread-noop' }))?.updatedAt).toEqual(
      new Date('2025-01-01T00:00:00.000Z'),
    );
  });
});
