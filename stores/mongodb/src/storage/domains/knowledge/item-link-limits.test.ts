import { describe, expect, it } from 'vitest';

import { resolveMongoDBConfig } from '../../db';
import { MongoKnowledgePages } from './pages';

// No sequences here, so these reads find nothing and never connect, but they refuse a limit every other store refuses.
const store = new MongoKnowledgePages({
  connector: resolveMongoDBConfig({ uri: 'mongodb://localhost:1/?serverSelectionTimeoutMS=1', dbName: 'unused' }),
  bounds: async () => ({
    assertKnowledgePageDescriptionWithinBound: () => {},
    assertKnowledgeNoteTextWithinBound: () => {},
  }),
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
