import type { Client } from '@libsql/client';
import { createClient } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MemoryLibSQL } from './index';

const TEST_DB_URL = 'file::memory:?cache=shared';

// Memory places hidden branch rows against a page by (sort field, id), so the store must break
// sort-field ties by id in the same direction.
describe('MemoryLibSQL.listThreads order', () => {
  let client: Client;
  let store: MemoryLibSQL;
  const sameTime = new Date('2025-01-01T00:00:00.000Z');

  beforeEach(async () => {
    client = createClient({ url: TEST_DB_URL });
    store = new MemoryLibSQL({ client, maxRetries: 1, initialBackoffMs: 10 });
    await store.init();
    // Saved out of id order so insertion order can't stand in for the tie-break.
    for (const id of ['tie-c', 'tie-a', 'tie-d', 'tie-b']) {
      await store.saveThread({
        thread: { id, resourceId: 'resource-1', title: id, metadata: {}, createdAt: sameTime, updatedAt: sameTime },
      });
    }
  });

  afterEach(async () => {
    await client.execute(`DELETE FROM mastra_threads`);
    client.close();
  });

  it.each([
    ['ASC', ['tie-a', 'tie-b', 'tie-c', 'tie-d']],
    ['DESC', ['tie-d', 'tie-c', 'tie-b', 'tie-a']],
  ] as const)('breaks equal createdAt by id %s across pages', async (direction, expected) => {
    const ids = [];
    for (let page = 0; page < 2; page += 1) {
      const result = await store.listThreads({
        filter: { resourceId: 'resource-1' },
        orderBy: { field: 'createdAt', direction },
        page,
        perPage: 2,
      });
      ids.push(...result.threads.map(thread => thread.id));
    }
    expect(ids).toEqual(expected);
  });
});
