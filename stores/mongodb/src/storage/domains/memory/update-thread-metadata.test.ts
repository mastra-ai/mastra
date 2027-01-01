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

  it('keeps the stored title when a title-only update passes title: null', async () => {
    await seed('thread-null-title');
    const updated = await memory.updateThread({ id: 'thread-null-title', title: null as unknown as string });

    expect(updated.title).toBe('Original title');
    expect((await memory.getThreadById({ threadId: 'thread-null-title' }))?.title).toBe('Original title');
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
});
