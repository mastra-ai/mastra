import { randomUUID } from 'node:crypto';
import { createTestSuite } from '@internal/storage-test-utils';
import { Mastra } from '@mastra/core/mastra';
import { MongoClient } from 'mongodb';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { MongoDBStore } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Transactions exist only on replica sets, so the features built on them are skipped by the
// standalone run in index.test.ts. The peer store stands in for a second process.
describe.skipIf(!process.env.MONGODB_REPLICA_SET_URL)('MongoDB on a replica set', () => {
  const uri = process.env.MONGODB_REPLICA_SET_URL || 'mongodb://localhost:27019/?directConnection=true';
  const dbName = `replica_set_${randomUUID().replaceAll('-', '')}`;
  const store = new MongoDBStore({ id: 'mongodb-replica-set', uri, dbName });
  const peerStorage = new MongoDBStore({ id: 'mongodb-replica-set-peer', uri, dbName });

  afterAll(async () => {
    const client = new MongoClient(uri);
    try {
      await client.db(dbName).dropDatabase();
    } finally {
      await Promise.all([client.close(), store.close(), peerStorage.close()]);
    }
  });

  // A deployment that runs its migrations apart never calls `init()` in the app.
  it.each([
    { deployment: 'replica set', url: uri, supported: true },
    { deployment: 'standalone server', url: process.env.MONGODB_URL || 'mongodb://localhost:27017', supported: false },
  ])('knows what a $deployment supports with disableInit', async ({ url, supported }) => {
    const app = new Mastra({
      logger: false,
      storage: new MongoDBStore({ id: 'mongodb-disable-init', uri: url, dbName, disableInit: true }),
    });
    const storage = app.getStorage()!;
    try {
      expect((await storage.getStore('memory'))!.supportsPendingSignals).toBe(supported);
      expect((await storage.getStore('workflows'))!.supportsRunJournal()).toBe(supported);
    } finally {
      await storage.close();
    }
  });

  createTestSuite(store, { skillsMetadataFilter: false }, { peerStorage });
});
