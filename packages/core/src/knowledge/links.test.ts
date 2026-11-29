import { describe, expect, it } from 'vitest';

import { InMemoryDB } from '../storage/domains/inmemory-db';
import { InMemoryKnowledgeStorage } from '../storage/domains/knowledge/inmemory';
import { knowledgeLinkRefKey, MAX_KNOWLEDGE_PAGE_BODY_LINKS } from '../storage/domains/knowledge/pages';
import { KnowledgeLinkRepairUnsupportedError, repairKnowledgeLinks } from './links';

const provenance = { author: 'user:alex' };

describe('repairKnowledgeLinks', () => {
  it('counts a synced page that also links to a refreshed one against the refresh lookup cap', async () => {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const { scope } = await storage.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      parentId: null,
      provenance,
    });
    const target = await storage.createPage({ parentId: scope.id, key: 't', name: 'T', provenance });
    // One by one, refreshing T reads A's body and spends the whole lookup budget on it.
    const refs = Array.from({ length: MAX_KNOWLEDGE_PAGE_BODY_LINKS }, (_, i) => `[[r${i}]]`);
    const source = await storage.createPage({
      parentId: scope.id,
      key: 'a',
      name: 'A',
      body: [...refs, '[[T]]'].join('\n'),
      provenance,
    });
    await storage.replacePageBodyLinks({
      pageId: source.id,
      links: [{ ref: knowledgeLinkRefKey('T'), toPageId: target.id, count: 1 }],
    });
    await expect(
      repairKnowledgeLinks(storage, { synced: [source], refreshed: [{ page: target, withDescendants: false }] }),
    ).rejects.toBeInstanceOf(KnowledgeLinkRepairUnsupportedError);
  });
});
