import { randomUUID } from 'node:crypto';
import { createTestSuite } from '@internal/storage-test-utils';
import { MongoClient } from 'mongodb';
import { afterAll, describe, vi } from 'vitest';
import { MongoDBStore } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Transactions exist only on replica sets, so the features built on them are skipped by the
// standalone run in index.test.ts.
describe.skipIf(!process.env.MONGODB_REPLICA_SET_URL)('MongoDB on a replica set', () => {
  const uri = process.env.MONGODB_REPLICA_SET_URL || 'mongodb://localhost:27019/?directConnection=true';
  const dbName = `replica_set_${randomUUID().replaceAll('-', '')}`;
  const store = new MongoDBStore({ id: 'mongodb-replica-set', uri, dbName });

  afterAll(async () => {
    const client = new MongoClient(uri);
    try {
      await client.db(dbName).dropDatabase();
    } finally {
      await Promise.all([client.close(), store.close()]);
    }
  });

  createTestSuite(store, { workflowResultsNoopWhenRunMissing: false, skillsMetadataFilter: false });
});
