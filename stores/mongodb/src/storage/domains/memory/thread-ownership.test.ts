import { randomUUID } from 'node:crypto';
import { createSampleMessageV2, createSampleThread } from '@internal/storage-test-utils';
import { Memory } from '@mastra/memory';
import { MongoClient } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { MongoDBStore } from '../../index';

const deployments = [
  { name: 'standalone', uri: process.env.MONGODB_URL || 'mongodb://localhost:27017' },
  ...(process.env.MONGODB_REPLICA_SET_URL ? [{ name: 'replica set', uri: process.env.MONGODB_REPLICA_SET_URL }] : []),
];

describe.each(deployments)('MongoDB thread owner ($name)', ({ uri }) => {
  it('finishes a move without transactions when the caller tries again after an error', async () => {
    const dbName = `ownership_${randomUUID().replaceAll('-', '')}`;
    const store = new MongoDBStore({ id: 'ownership', uri, dbName });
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
    const interrupted = new MongoDBStore({
      id: 'interrupted',
      connectorHandler: { getCollection, close: async () => {} } as any,
      disableInit: true,
    });
    try {
      await store.init();
      const memory = (await store.getStore('memory'))!;
      const { id } = await memory.saveThread({ thread: createSampleThread({ resourceId: 'user-1' }) });
      await memory.saveMessages({ messages: [createSampleMessageV2({ threadId: id, resourceId: 'user-1' })] });

      const app = new Memory({ storage: interrupted });
      const move = () => app.updateThreadResourceId({ threadId: id, resourceId: 'user-2' });
      await expect(move()).rejects.toThrow('connection lost');
      expect((await move()).resourceId).toBe('user-2');
      const { messages } = await memory.listMessages({ threadId: id });
      expect(messages.map(message => message.resourceId)).toEqual(['user-2']);
    } finally {
      await client.db(dbName).dropDatabase();
      await Promise.all([client.close(), store.close(), interrupted.close()]);
    }
  });
});
