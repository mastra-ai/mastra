import { createKnowledgeManifestTests } from '@internal/storage-test-utils';
import { MongoClient } from 'mongodb';
import { afterAll, beforeEach, describe, expect } from 'vitest';
import { KnowledgeMongoDB } from './index';
describe.skipIf(!process.env.MONGODB_REPLICA_SET_URL)('replicated index records', () => {
  const client = new MongoClient(process.env.MONGODB_REPLICA_SET_URL ?? 'mongodb://localhost:27019');
  const store = new KnowledgeMongoDB({ client, dbName: 'knowledge_manifest_test' });
  beforeEach(async () => {
    await store.init();
    expect(store.getCapabilities().supportsIndexRecords).toBe(true);
    await store.dangerouslyClearAll();
  });
  afterAll(() => client.close());
  createKnowledgeManifestTests(() => store);
});
