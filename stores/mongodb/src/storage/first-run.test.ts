import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { ConsoleLogger } from '@mastra/core/logger';
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoDBStore } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const REPLICA_SET_URL = process.env.MONGODB_REPLICA_SET_URL;

// The store learns what the deployment supports from its first connection, which is after `new Mastra()`
// built the agents. None of these connection strings names the replica set.
describe.each([
  { deployment: 'standalone server', uri: process.env.MONGODB_URL || 'mongodb://localhost:27017', version: 1 },
  ...(REPLICA_SET_URL ? [{ deployment: 'replica set', uri: REPLICA_SET_URL, version: 2 }] : []),
])('first durable agent run of a server on a $deployment', ({ uri, version }) => {
  const dbName = `first_run_${randomUUID().replaceAll('-', '')}`;
  const client = new MongoClient(uri);
  const threads = client.db(dbName).collection('mastra_threads');
  const connect = (disableInit: boolean) => new MongoDBStore({ id: randomUUID(), uri, dbName, disableInit });

  beforeAll(async () => {
    const migrations = connect(false);
    await migrations.init();
    await migrations.close();
  });
  afterAll(async () => {
    await client.db(dbName).dropDatabase();
    await client.close();
  });

  const stores = [
    { store: 'store', disableInit: false, composite: false },
    { store: 'store with disableInit', disableInit: true, composite: false },
    { store: 'composite store', disableInit: false, composite: true },
    { store: 'composite store with disableInit', disableInit: true, composite: true },
  ];
  const agents = [
    { kind: 'durable', create: createDurableAgent },
    { kind: 'evented', create: createEventedAgent },
  ];
  const cases = stores.flatMap(store => agents.map(agent => ({ ...store, ...agent })));

  it.each(cases)('$kind agent, $store', async ({ disableInit, composite, create }) => {
    const mongo = connect(disableInit);
    const storage = composite ? new MastraCompositeStore({ id: randomUUID(), default: mongo, disableInit }) : mongo;
    const logger = new ConsoleLogger({ level: 'warn' });
    // On the prototype: each component logs through a child logger.
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    const thread = randomUUID();
    let holder: unknown;
    const model = {
      specificationVersion: 'v2',
      provider: 'mock',
      modelId: 'mock',
      supportedUrls: {},
      doStream: async () => {
        holder = (await threads.findOne({ id: thread }))?.signalRunId;
        return {
          stream: ReadableStream.from([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: '1' },
            { type: 'text-delta', id: '1', delta: 'hello' },
            { type: 'text-end', id: '1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        };
      },
    } as any;
    const memory = new Memory({ options: { lastMessages: 5 } });
    const agent = new Agent({ id: 'support', name: 'support', instructions: 'Reply.', model, memory });
    const support = create({ agent, storageVersion: 2, shouldPersistSnapshot: () => true });
    const mastra = new Mastra({ logger, storage, agents: { support: support as any } });
    try {
      const { output, runId } = await support.stream('hi', { memory: { thread, resource: 'user-1' } });
      expect(await output.text).toBe('hello');

      const { runs } = await (await mongo.getStore('workflows'))!.listWorkflowRuns();
      expect(runs.find(run => run.runId === runId)?.storageVersion ?? 1).toBe(version);
      expect(holder).toBe(version === 2 ? runId : undefined);
      const warnings = warn.mock.calls.map(([message]) => String(message)).filter(m => m.includes('storageVersion'));
      expect(warnings).toEqual(version === 2 ? [] : [expect.stringContaining('storing new runs as version 1')]);
    } finally {
      warn.mockRestore();
      await mastra.shutdown();
      await mongo.close();
    }
  });
});
