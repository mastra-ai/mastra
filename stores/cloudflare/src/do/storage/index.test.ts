import { createSignalAdmissionTest, createTestSuite, createThreadMoveTest } from '@internal/storage-test-utils';
import { pendingQueueThreadId, queuedQueueThreadId, takenQueueThreadId } from '@mastra/core/storage';
import { afterAll, beforeEach, describe, vi } from 'vitest';

import { startDurableObject } from './__tests__/workerd';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const object = await startDurableObject();
afterAll(() => object.stop());

const REPLACES_A_METHOD =
  'skips the full state when a state write lands after its rebuild, and the next append writes it';
beforeEach(({ task, skip }) =>
  skip(
    task.name === REPLACES_A_METHOD,
    'replaces a method that the store calls itself, inside the object. D1 runs this case on the same code',
  ),
);

const storage = object.createStore('test_');
const peerStorage = object.createStore('test_', 'peer');

createTestSuite(storage, {}, { peerStorage });

createThreadMoveTest({
  storage,
  refuseOwner: resourceId =>
    object.query(
      `CREATE TRIGGER refused_owner BEFORE UPDATE ON test_mastra_threads WHEN NEW.resourceId = '${resourceId}'
       BEGIN SELECT RAISE(ABORT, 'refused owner'); END`,
    ),
});

describe('signal admission', () => {
  createSignalAdmissionTest({
    storage,
    peerStorage,
    inspect: {
      async signalRows(threadId) {
        const rows = await object.query<{ id: string; thread_id: string }>(
          'SELECT id, thread_id FROM test_mastra_messages WHERE thread_id IN (?, ?, ?)',
          pendingQueueThreadId(threadId),
          takenQueueThreadId(threadId),
          queuedQueueThreadId(threadId),
        );
        return Object.fromEntries(rows.map(row => [row.id, row.thread_id.replace(threadId, 'T')]));
      },
      async fenceGeneration(runId) {
        const [row] = await object.query<{ generation: number }>(
          'SELECT generation FROM test_mastra_memory_run_fences WHERE runId = ?',
          runId,
        );
        return row?.generation;
      },
    },
  });
});
