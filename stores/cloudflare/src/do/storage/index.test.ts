import { createSignalAdmissionTest, createTestSuite, createWorkflowStepGuardTests } from '@internal/storage-test-utils';
import { pendingQueueThreadId, queuedQueueThreadId, takenQueueThreadId } from '@mastra/core/storage';
import { afterAll, beforeEach, describe, vi } from 'vitest';

import { startDurableObject } from './workerd';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const object = await startDurableObject();
afterAll(() => object.stop());

/** Shared cases skipped by name, so each one stays visible in the test output. */
const SKIPPED: Record<string, string[]> = {
  'listMessages counts the messages of the thread also when perPage is 0': [
    'should handle invalid perPage values gracefully',
    'should return only included messages when perPage is 0 with include',
    'should return only included messages from different threads when perPage is 0',
    'should return empty results when perPage is 0 with empty include array',
    'should deduplicate overlapping context windows on the include-only fast path (perPage=0)',
    'should respect DESC orderBy on the include-only fast path (perPage=0)',
    'should return correct messages from a large thread with scattered includes (perPage=0)',
  ],
  'replaces a method that the store calls itself, inside the object. D1 runs this case on the same code': [
    'skips the full state when a state write lands after its rebuild, and the next append writes it',
  ],
};
beforeEach(({ task, skip }) => {
  for (const [reason, names] of Object.entries(SKIPPED)) skip(names.includes(task.name), reason);
});

const storage = object.createStore('test_');
const peerStorage = object.createStore('test_', 'peer');

createTestSuite(storage, {}, { peerStorage });

describe('step guards across two stores', () => {
  createWorkflowStepGuardTests({ storage, peerStorage });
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
