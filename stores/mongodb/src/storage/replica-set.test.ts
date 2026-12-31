import { randomUUID } from 'node:crypto';
import { createTestSuite } from '@internal/storage-test-utils';
import { Agent } from '@mastra/core/agent';
import { DurableAgent } from '@mastra/core/agent/durable';
import { ConsoleLogger } from '@mastra/core/logger';
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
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

  describe('with a connection string that names the replica set', () => {
    const named = { uri: 'mongodb://localhost:27019/?replicaSet=rs0', dbName, disableInit: true };

    // A composite takes the domains out of the store, so nothing asks the deployment first.
    it('supports the features in a composite store with disableInit', async () => {
      const mongo = new MongoDBStore({ id: 'mongodb-composite', ...named });
      const composite = new MastraCompositeStore({ id: 'composite', default: mongo, disableInit: true });
      try {
        expect((await composite.getStore('memory'))!.supportsPendingSignals).toBe(true);
        expect((await composite.getStore('workflows'))!.supportsRunJournal()).toBe(true);
      } finally {
        await mongo.close();
      }
    });

    it('stores a durable agent run as version 2 without a warning that it is not supported', async () => {
      const storage = new MongoDBStore({ id: 'mongodb-durable-agent', ...named });
      const logger = new ConsoleLogger({ level: 'warn' });
      // On the prototype: each component logs through a child logger.
      const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
      const parts = [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: '1' },
        { type: 'text-delta', id: '1', delta: 'hello' },
        { type: 'text-end', id: '1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ];
      const model = {
        specificationVersion: 'v2',
        provider: 'mock',
        modelId: 'mock',
        supportedUrls: {},
        doStream: async () => ({ stream: ReadableStream.from(parts) }),
      } as any;
      const agent = new Agent({ id: 'support', name: 'support', instructions: 'Reply.', model });
      const durable = new DurableAgent({ agent, storageVersion: 2, shouldPersistSnapshot: () => true });
      new Mastra({ logger, storage, agents: { support: durable as any } });
      try {
        const { output, runId } = await durable.stream('hi');
        expect(await output.text).toBe('hello');

        const workflows = (await storage.getStore('workflows'))!;
        const { runs } = await workflows.listWorkflowRuns();
        expect(runs.find(run => run.runId === runId)?.storageVersion).toBe(2);
        expect(warn.mock.calls.filter(([message]) => String(message).includes('storageVersion'))).toEqual([]);
      } finally {
        warn.mockRestore();
        await storage.close();
      }
    });
  });

  createTestSuite(store, { skillsMetadataFilter: false, saveMessagesReturnsStoredDate: false }, { peerStorage });
});
