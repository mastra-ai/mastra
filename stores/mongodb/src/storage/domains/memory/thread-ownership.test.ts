import { randomUUID } from 'node:crypto';
import { createSampleMessageV2 } from '@internal/storage-test-utils';
import type { MemoryStorage } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoDBStore } from '../../index';

const deployments = [
  { name: 'standalone', uri: process.env.MONGODB_URL || 'mongodb://localhost:27017' },
  ...(process.env.MONGODB_REPLICA_SET_URL ? [{ name: 'replica set', uri: process.env.MONGODB_REPLICA_SET_URL }] : []),
];

// Several stores on one database stand in for several processes.
describe.each(deployments)('MongoDB memory shared by processes ($name)', ({ uri }) => {
  const dbName = `ownership_${randomUUID().replaceAll('-', '')}`;
  const stores = [0, 1, 2].map(i => new MongoDBStore({ id: `ownership-${i}`, uri, dbName }));
  let memories: MemoryStorage[];
  let memory: MemoryStorage;

  beforeAll(async () => {
    await stores[0]!.init();
    memories = await Promise.all(stores.map(async store => (await store.getStore('memory'))!));
    memory = memories[0]!;
  });
  afterAll(async () => {
    const client = new MongoClient(uri);
    try {
      await client.db(dbName).dropDatabase();
    } finally {
      await Promise.all([client, ...stores].map(open => open.close()));
    }
  });

  describe('thread owner', () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const thread = (id: string) => ({
      id,
      resourceId: 'user-1',
      title: 'Original',
      metadata: {},
      createdAt,
      updatedAt: createdAt,
    });
    async function seedThread(id: string) {
      await memory.saveThread({ thread: thread(id) });
      await memory.saveMessages({
        messages: [createSampleMessageV2({ threadId: id, resourceId: 'user-1', content: { content: 'hello' } })],
      });
    }

    it('updates title and metadata but keeps the stored createdAt for the same owner', async () => {
      await seedThread('same-owner');
      const update = { title: '$renamed', metadata: { price: '$5' }, updatedAt: new Date('2026-02-01T00:00:00.000Z') };

      const saved = await memory.saveThread({
        thread: { ...thread('same-owner'), ...update, createdAt: new Date('2030-01-01T00:00:00.000Z') },
      });

      expect(saved).toEqual({ ...thread('same-owner'), ...update });
      expect(await memory.getThreadById({ threadId: 'same-owner' })).toEqual(saved);
    });

    it('refuses a different owner and leaves the thread and its messages untouched', async () => {
      await seedThread('other-owner');
      const before = await memory.getThreadById({ threadId: 'other-owner' });

      await expect(
        memory.saveThread({ thread: { ...thread('other-owner'), resourceId: 'user-2', title: 'Hijacked' } }),
      ).rejects.toMatchObject({ id: 'MASTRA_STORAGE_MONGODB_SAVE_THREAD_RESOURCE_ID_MISMATCH' });

      expect(await memory.getThreadById({ threadId: 'other-owner' })).toEqual(before);
      const { messages } = await memory.listMessages({ threadId: 'other-owner' });
      expect(messages.map(message => message.resourceId)).toEqual(['user-1']);
    });

    it('moves the thread and its messages through updateThreadResourceId', async () => {
      await seedThread('transfer');

      const moved = await memory.updateThreadResourceId({ threadId: 'transfer', resourceId: 'user-2' });

      expect(moved).toMatchObject({ resourceId: 'user-2', createdAt });
      expect(moved.updatedAt.getTime()).toBeGreaterThan(createdAt.getTime());
      const { messages } = await memory.listMessages({ threadId: 'transfer' });
      expect(messages.map(message => message.resourceId)).toEqual(['user-2']);
      expect(await memory.updateThreadResourceId({ threadId: 'transfer', resourceId: 'user-2' })).toEqual(moved);
    });

    it('finishes a move without transactions when the caller tries again after an error', async () => {
      await seedThread('interrupted');
      const client = new MongoClient(uri);
      let failures = 1;
      const getCollection = async (name: string) =>
        new Proxy(client.db(dbName).collection(name), {
          get(collection, key) {
            if (key === 'updateMany' && name === 'mastra_messages' && failures-- > 0) {
              return async () => Promise.reject(new Error('connection lost'));
            }
            const value = Reflect.get(collection, key, collection);
            return typeof value === 'function' ? value.bind(collection) : value;
          },
        });
      const store = new MongoDBStore({
        id: 'interrupted',
        connectorHandler: { getCollection, close: () => client.close() } as any,
        disableInit: true,
      });
      const app = new Memory({ storage: store });
      const move = () => app.updateThreadResourceId({ threadId: 'interrupted', resourceId: 'user-2' });
      try {
        await expect(move()).rejects.toThrow('connection lost');
        expect((await move()).resourceId).toBe('user-2');
        const { messages } = await memory.listMessages({ threadId: 'interrupted' });
        expect(messages.map(message => message.resourceId)).toEqual(['user-2']);
      } finally {
        await store.close();
      }
    });

    it('rejects the move of a thread that does not exist', async () => {
      await expect(memory.updateThreadResourceId({ threadId: 'missing', resourceId: 'user-2' })).rejects.toThrow(
        /not found/,
      );
    });
  });

  // https://github.com/mastra-ai/mastra/issues/24756
  describe('working memory merge', () => {
    const addField = (key: string) => (existing: string | undefined) =>
      JSON.stringify({ ...(existing ? JSON.parse(existing) : {}), [key]: true });

    it('keeps every field when many processes merge at once, including the first write', async () => {
      const resourceId = `resource-${randomUUID()}`;
      const keys = Array.from({ length: 24 }, (_, i) => `k${i}`);

      await Promise.all(
        keys.map((key, i) =>
          memories[i % memories.length]!.mergeResourceWorkingMemory({ resourceId, merge: addField(key) }),
        ),
      );

      const resource = await memory.getResourceById({ resourceId });
      expect(Object.keys(JSON.parse(resource!.workingMemory!)).sort()).toEqual([...keys].sort());
    });

    it('keeps resource metadata', async () => {
      const resourceId = `resource-${randomUUID()}`;
      await memory.updateResource({ resourceId, workingMemory: '{"a":1}', metadata: { owner: 'x' } });

      const merged = await memories[1]!.mergeResourceWorkingMemory({ resourceId, merge: addField('b') });

      expect(merged).toMatchObject({ metadata: { owner: 'x' }, workingMemory: '{"a":1,"b":true}' });
      expect(await memory.getResourceById({ resourceId })).toEqual(merged);
    });

    it('writes nothing when the merge callback throws', async () => {
      const resourceId = `resource-${randomUUID()}`;
      const boom = new Error('boom');
      const fail = () =>
        memory.mergeResourceWorkingMemory({
          resourceId,
          merge: () => {
            throw boom;
          },
        });

      await expect(fail()).rejects.toBe(boom);
      expect(await memory.getResourceById({ resourceId })).toBeNull();

      await memory.updateResource({ resourceId, workingMemory: '{"a":1}' });
      await expect(fail()).rejects.toBe(boom);
      expect((await memory.getResourceById({ resourceId }))!.workingMemory).toBe('{"a":1}');
    });
  });
});
