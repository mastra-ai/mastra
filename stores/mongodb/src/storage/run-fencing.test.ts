import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRunFencingTests } from '../../../_test-utils/src/domains/run-fencing';
import { MongoDBStore } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// A process whose probe of the deployment failed used to run a fenced write without its transaction,
// so a takeover could land between the check and the write.
it('refuses a fenced write when it cannot have a transaction', async () => {
  const uri = process.env.MONGODB_URL || 'mongodb://localhost:27017';
  const dbName = `fencing_${randomUUID().replaceAll('-', '')}`;
  const store = new MongoDBStore({ id: 'mongodb-unfenced', uri, dbName });
  const client = new MongoClient(uri);
  try {
    const workflows = (await store.getStore('workflows'))!;
    const run = { workflowName: 'orders', runId: 'run-1' };
    const { record } = await workflows.claimRunOwnership({ runId: run.runId, ownerId: 'a', leaseMs: 60_000 });
    const fence = { runId: run.runId, generation: record!.generation, ownerId: 'a' };

    const snapshot = { runId: run.runId, status: 'running', context: {}, value: {} } as any;
    await expect(workflows.persistWorkflowSnapshot({ ...run, snapshot, fence })).rejects.toThrow('needs transactions');
    expect(await workflows.loadWorkflowSnapshot(run)).toBeNull();
  } finally {
    await client.db(dbName).dropDatabase();
    await Promise.all([client.close(), store.close()]);
  }
});

// Fenced writes need transactions: run against a replica set, not standalone MongoDB.
describe.skipIf(!process.env.MONGODB_REPLICA_SET_URL)('MongoDB run fencing', () => {
  const uri = process.env.MONGODB_REPLICA_SET_URL || 'mongodb://localhost:27019/?directConnection=true';
  const dbName = `fencing_${randomUUID().replaceAll('-', '')}`;
  const store = new MongoDBStore({ id: 'mongodb-run-fencing', uri, dbName });

  beforeAll(() => store.init());
  afterAll(async () => {
    const client = new MongoClient(uri);
    try {
      await client.db(dbName).dropDatabase();
    } finally {
      await client.close();
      await store.close();
    }
  });

  it('declares fencing on a replica set', async () => {
    expect(await (await store.getStore('workflows'))?.supportsRunFencing()).toBe(true);
    expect(await (await store.getStore('memory'))?.supportsRunFencing()).toBe(true);
  });

  createRunFencingTests({ storage: store });
});
