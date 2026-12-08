import { createPool } from 'mysql2/promise';
import { afterAll, describe, expect, it } from 'vitest';

import { StoreOperationsMySQL } from '../operations';
import { KnowledgeMySQL } from './index';

// The public domain must return empty reads without connecting: this adapter has no sequences.
const pool = createPool({ host: '127.0.0.1', port: 1 });
const store = new KnowledgeMySQL({ pool, operations: new StoreOperationsMySQL({ pool, database: 'unused' }) });
afterAll(() => pool.end());

describe('MySQL item link reads', () => {
  it.each([0, 101, 1.5])('refuse limit %s like the stores with sequences', async limit => {
    await expect(store.listItemLinkWindow({ pageId: 'p', itemIds: ['i'], read: 'all', limit })).rejects.toThrow(
      RangeError,
    );
    await expect(store.listItemLinksTo({ pageId: 'p', read: 'all', limit })).rejects.toThrow(RangeError);
  });

  it('find nothing for a valid limit', async () => {
    expect(await store.listItemLinkWindow({ pageId: 'p', itemIds: ['i'], read: 'all', limit: 20 })).toEqual([]);
    expect(await store.listItemLinksTo({ pageId: 'p', read: 'all', limit: 20 })).toEqual({ edges: [], more: false });
  });
});
