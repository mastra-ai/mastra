import { describe, expect, it, vi } from 'vitest';

import { InMemoryDB } from '../storage/domains/inmemory-db';
import { InMemoryKnowledgeStorage } from '../storage/domains/knowledge/inmemory';
import { knowledgeLinkRefKey, MAX_KNOWLEDGE_PAGE_BODY_LINKS } from '../storage/domains/knowledge/pages';
import {
  KnowledgeLinkRepairUnsupportedError,
  MAX_KNOWLEDGE_LINK_REFRESH_SOURCES,
  refreshKnowledgeLinksTo,
  repairKnowledgeLinks,
  syncKnowledgePageBodyLinks,
} from './links';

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

describe('a new page that shares a heavily linked name', () => {
  // 150 pages link to an older "Home" by path, one more by name. A new "Home" elsewhere can only
  // change the name link: the path links name a place, not a name.
  async function setup() {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const { scope } = await storage.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      parentId: null,
      provenance,
    });
    const old = await storage.createPage({ parentId: scope.id, key: 'old', name: 'Old', provenance });
    const home = await storage.createPage({ parentId: old.id, key: 'home', name: 'Home', provenance });
    const linkers = [];
    for (let i = 0; i < MAX_KNOWLEDGE_LINK_REFRESH_SOURCES + 50; i++) {
      const page = await storage.createPage({
        parentId: old.id,
        key: `p${i}`,
        name: `Page ${i}`,
        body: '[[org:acme#old/home]]',
        provenance,
      });
      await syncKnowledgePageBodyLinks(storage, page);
      linkers.push(page);
    }
    const byName = await storage.createPage({
      parentId: scope.id,
      key: 'by-name',
      name: 'By name',
      body: '[[Home]]',
      provenance,
    });
    await syncKnowledgePageBodyLinks(storage, byName);
    const fresh = await storage.createPage({ parentId: scope.id, key: 'home', name: 'Home', provenance });
    const rewritten: string[] = [];
    const replace = storage.replacePageBodyLinks.bind(storage);
    vi.spyOn(storage, 'replacePageBodyLinks').mockImplementation(async input => {
      rewritten.push(input.pageId);
      return replace(input);
    });
    const apply = storage.applyPageWrites!.bind(storage);
    vi.spyOn(storage, 'applyPageWrites').mockImplementation(async input => {
      for (const write of input.writes) if (write.op === 'replace-links') rewritten.push(write.pageId);
      return apply(input);
    });
    // Bodies read: the path linkers' bodies can't change anything, so they're never fetched.
    const fetched: string[] = [];
    const getPages = storage.getPages.bind(storage);
    vi.spyOn(storage, 'getPages').mockImplementation(async input => {
      fetched.push(...(input.ids ?? []));
      return getPages(input);
    });
    const linkerIds = new Set(linkers.map(page => page.id));
    const pathBodiesRead = () => fetched.filter(id => linkerIds.has(id)).length;
    const links = async (page: { id: string }) =>
      (await storage.listPageLinks({ pageIds: [page.id], read: 'all', direction: 'out' })).map(link => link.toPageId);
    return { storage, home, fresh, byName, linkers, rewritten, links, pathBodiesRead };
  }

  it('re-resolves only the name link when refreshed one by one', async () => {
    const { storage, home, fresh, byName, linkers, rewritten, links, pathBodiesRead } = await setup();
    await refreshKnowledgeLinksTo(storage, [fresh]);
    expect(rewritten).toEqual([byName.id]);
    expect(pathBodiesRead()).toBe(0);
    // "Home" is now ambiguous; the path links still reach the old one.
    expect(await links(byName)).toEqual([]);
    expect(await links(linkers[0]!)).toEqual([home.id]);
  });

  it('re-resolves only the name link in one batched repair', async () => {
    const { storage, home, fresh, byName, linkers, rewritten, links, pathBodiesRead } = await setup();
    await repairKnowledgeLinks(storage, { synced: [fresh], refreshed: [{ page: fresh, withDescendants: false }] });
    expect(rewritten.filter(id => id !== fresh.id)).toEqual([byName.id]);
    expect(pathBodiesRead()).toBe(0);
    expect(await links(byName)).toEqual([]);
    expect(await links(linkers.at(-1)!)).toEqual([home.id]);
  });

  it('reads the namesake linkers once to tell them apart on a store without the indexed lookup', async () => {
    const { storage, home, fresh, byName, linkers, rewritten, links, pathBodiesRead } = await setup();
    Object.defineProperty(storage, 'listPageBodyLinkSourcesByRef', { value: undefined });
    await refreshKnowledgeLinksTo(storage, [fresh]);
    expect(rewritten).toEqual([byName.id]);
    expect(pathBodiesRead()).toBe(linkers.length);
    expect(await links(byName)).toEqual([]);
    expect(await links(linkers[0]!)).toEqual([home.id]);
  });
});
