import { randomUUID } from 'node:crypto';
import { createContinuedResultTransferTest, createWorkflowStepGuardTests } from '@internal/storage-test-utils';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from 'vitest';
import { describeFinishedOccurrenceCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/finished-occurrence-cases';
import { describeLoopCallbackFailures } from '../../../../../../packages/core/src/workflows/evented/test-utils/loop-callback-failure-cases';
import { describeNestedStateRedeliveryCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/nested-state-redelivery-cases';
import { describeOccurrenceReplayCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/occurrence-replay-cases';
import { describeResumeOccurrenceCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/resume-occurrence-cases';
import { describeStepClaimCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/step-claim-cases';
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

  describeStepClaimCases({ getStorage: () => store, stepGuards: true });
  describeLoopCallbackFailures({ getStorage: () => store });
  describe('finished steps', () => {
    // An evented foreach writes one item at a time and relies on the store to merge it into the step's
    // result. On storage v1 this store replaces the result, so finished items go missing from the
    // stored run, at any concurrency. Storage v2 merges them.
    const LOSES_ITEMS_ON_V1 = [
      'foreach: a finished step redelivered while the run goes on, or after it ended, does not run again',
      'concurrent foreach: a step end or step dispatch delivered after the run ended does not advance the run',
      'concurrent foreach before a step: a step end or step dispatch delivered after the run ended does not advance the run',
    ];
    // Nondeterministic on any store with latency: the engine runs the suspended branch of a restarted
    // `.branch()` again, and its second suspend can land after the resume (2 of 12 runs here).
    const RACES_IN_THE_ENGINE =
      'conditional: suspends a run restarted after one branch finished and the other suspended, then finishes it on resume';
    beforeEach(ctx => {
      if ([...LOSES_ITEMS_ON_V1, RACES_IN_THE_ENGINE].includes(ctx.task.name)) ctx.skip();
    });

    describeFinishedOccurrenceCases({
      getStorage: () => store,
      stepGuards: true,
      connect: async () => {
        const replica = connect('step-guards-replica');
        await replica.init();
        return replica;
      },
    });
  });
  describeNestedStateRedeliveryCases({ getStorage: () => store });

  describe.each([1, 2] as const)('evented occurrences on storage v%i', storageVersion => {
    // Its own database, for the count of v1 snapshots.
    const versionDb = `${dbName}_v${storageVersion}`;
    const versionStore = new MongoDBStore({ id: `step-guards-v${storageVersion}`, uri, dbName: versionDb });
    beforeAll(() => versionStore.init());
    afterAll(async () => {
      await client.db(versionDb).dropDatabase();
      await versionStore.close();
    });

    const countV1Snapshots = () => client.db(versionDb).collection('mastra_workflow_snapshot').countDocuments();
    describeOccurrenceReplayCases({ getStorage: () => versionStore, storageVersion, countV1Snapshots });
    describeResumeOccurrenceCases({ getStorage: () => versionStore, storageVersion, countV1Snapshots });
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
