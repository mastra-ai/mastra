import { describe, expect, it } from 'vitest';

import { KnowledgeMongoDB } from './index';

// The public domain must return empty reads without connecting: this adapter has no sequences.
const store = new KnowledgeMongoDB({
  uri: 'mongodb://localhost:1/?serverSelectionTimeoutMS=1',
  dbName: 'unused',
});

describe('MongoDB item link reads', () => {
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
