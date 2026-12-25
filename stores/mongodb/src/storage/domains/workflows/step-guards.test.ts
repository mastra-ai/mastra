import { randomUUID } from 'node:crypto';
import { createWorkflowStepGuardTests } from '@internal/storage-test-utils';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, vi } from 'vitest';
import { MongoDBStore } from '../../index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.skipIf(!process.env.MONGODB_REPLICA_SET_URL)('MongoDB workflow step guards', () => {
  const uri = process.env.MONGODB_REPLICA_SET_URL || 'mongodb://localhost:27019/?directConnection=true';
  const dbName = `step_guards_${randomUUID().replaceAll('-', '')}`;
  const client = new MongoClient(uri);
  // Each store has its own client, as separate processes share one database.
  const connect = (id: string) => new MongoDBStore({ id, uri, dbName });
  const store = connect('step-guards');
  const peerStorage = connect('step-guards-peer');

  beforeAll(async () => {
    await store.init();
    expect((await store.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
  });
  afterAll(async () => {
    await client.db(dbName).dropDatabase();
    await Promise.all([client.close(), store.close(), peerStorage.close()]);
  });

  createWorkflowStepGuardTests({ storage: store, peerStorage });
});
