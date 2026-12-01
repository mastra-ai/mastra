import { describe, expect, it } from 'vitest';

import { InMemoryDB } from '../inmemory-db';
import { InMemoryKnowledgeStorage } from './inmemory';

// An importer flush reads in batches only when the store has every batch read. The reference store
// must, so the shared suite checks its answers instead of skipping them.
describe('InMemoryKnowledgeStorage batch reads', () => {
  it('implements every batch read an importer flush needs', () => {
    const store = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    expect(typeof store.getPageChains).toBe('function');
    expect(typeof store.getPagesByPaths).toBe('function');
    expect(typeof store.getLastChildPositions).toBe('function');
    expect(typeof store.listNotesByPages).toBe('function');
    expect(typeof store.importers?.getNodesByPages).toBe('function');
  });
});
