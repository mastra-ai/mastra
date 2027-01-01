import { randomUUID } from 'node:crypto';
import { createSignalAdmissionTest, createThreadMoveTest } from '@internal/storage-test-utils';
import { MongoClient } from 'mongodb';
import { afterAll, describe, vi } from 'vitest';
import { MongoDBStore } from '../../index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Two stores with their own clients on one database stand in for two processes.
describe.skipIf(!process.env.MONGODB_REPLICA_SET_URL)('MongoDB signal run admission', () => {
  const uri = process.env.MONGODB_REPLICA_SET_URL || 'mongodb://localhost:27019/?directConnection=true';
  const dbName = `admission_${randomUUID().replaceAll('-', '')}`;
  const [storage, peerStorage] = ['a', 'b'].map(id => new MongoDBStore({ id: `admission-${id}`, uri, dbName }));
  const client = new MongoClient(uri);
  const db = client.db(dbName);

  afterAll(async () => {
    await db.dropDatabase();
    await Promise.all([client, storage!, peerStorage!].map(open => open.close()));
  });

  createThreadMoveTest({
    storage: storage!,
    refuseOwner: resourceId =>
      db.command({ collMod: 'mastra_messages', validator: { resourceId: { $ne: resourceId } } }),
  });

  createSignalAdmissionTest({
    storage: storage!,
    peerStorage: peerStorage!,
    iterations: 30,
    inspect: {
      async signalRows(threadId) {
        const ids = ['pending', 'taken', 'queued'].map(state => `mastra-queue:${state}:${threadId}`);
        const rows = await db
          .collection('mastra_messages')
          .find({ thread_id: { $in: ids } })
          .sort({ id: 1 })
          .toArray();
        return Object.fromEntries(rows.map(row => [row.id, row.thread_id.replace(threadId, 'T')]));
      },
      async fenceGeneration(runId) {
        const fence = await db.collection<{ _id: string }>('mastra_memory_run_fences').findOne({ _id: runId });
        return (fence as { generation?: number } | null)?.generation;
      },
    },
  });
});
