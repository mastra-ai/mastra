import { randomUUID } from 'node:crypto';
import { createContinuedResultTransferTest, createWorkflowStepGuardTests } from '@internal/storage-test-utils';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, vi } from 'vitest';
import { describeEventedStoreCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/store-cases';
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

  describeEventedStoreCases(name => {
    const eventedDb = `${dbName}_${name}`;
    const stores: MongoDBStore[] = [];
    afterAll(async () => {
      await client.db(eventedDb).dropDatabase();
      await Promise.all(stores.map(store => store.close()));
    });
    return {
      connect: async () => {
        const store = new MongoDBStore({ id: name, uri, dbName: eventedDb });
        stores.push(store);
        await store.init();
        return store;
      },
      countV1Snapshots: () => client.db(eventedDb).collection('mastra_workflow_snapshot').countDocuments(),
    };
  });

  describe('continued step results', () => {
    let seen: string[] = [];
    // The store makes its own client, so its commands are recorded from the moment it connects.
    const monitored = new MongoDBStore({ id: 'transfers', uri, dbName, options: { monitorCommands: true } });
    beforeAll(async () => {
      const connectClient = MongoClient.prototype.connect;
      const recorded = new Set<MongoClient>();
      const spy = vi.spyOn(MongoClient.prototype, 'connect').mockImplementation(function (this: MongoClient) {
        if (!recorded.has(this)) {
          recorded.add(this);
          this.on('commandStarted', event => seen.push(JSON.stringify(event.command)));
          this.on('commandSucceeded', event => seen.push(JSON.stringify(event.reply)));
        }
        return connectClient.call(this);
      });
      await monitored.init();
      spy.mockRestore();
    });
    afterAll(() => monitored.close());

    createContinuedResultTransferTest({
      storage: monitored,
      transfers: {
        reset: () => {
          seen = [];
        },
        seen: () => seen.join('\n'),
      },
    });
  });
});
