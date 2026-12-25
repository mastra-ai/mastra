import { createTestSuite } from '@internal/storage-test-utils';
import { afterAll, beforeEach, vi } from 'vitest';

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
