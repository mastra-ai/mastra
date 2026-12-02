import { describe, expect, it, vi } from 'vitest';

import { InMemoryDB } from '../storage/domains/inmemory-db';
import { InMemoryKnowledgeStorage } from '../storage/domains/knowledge/inmemory';
import { knowledgeLinkRefKey, MAX_KNOWLEDGE_PAGE_BODY_LINKS } from '../storage/domains/knowledge/pages';
import {
  KnowledgeLinkRefreshIncompleteError,
  MAX_KNOWLEDGE_LINK_REFRESH_SOURCES,
  refreshKnowledgeLinksTo,
  repairKnowledgeLinks,
  syncKnowledgePageBodyLinks,
} from './links';

const provenance = { author: 'user:alex' };

describe('repairKnowledgeLinks', () => {
  it('splits pages whose lookups pass the lookup cap into chunks instead of refusing the batch', async () => {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const { scope } = await storage.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      parentId: null,
      provenance,
    });
    const target = await storage.createPage({ parentId: scope.id, key: 't', name: 'T', provenance });
    // A and B each look up 600 refs: together past the cap one chunk resolves.
    const sources = [];
    for (const name of ['A', 'B']) {
      const refs = Array.from({ length: 599 }, (_, i) => `[[${name}${i}]]`);
      sources.push(
        await storage.createPage({
          parentId: scope.id,
          key: name.toLowerCase(),
          name,
          body: ['[[T]]', ...refs].join('\n'),
          provenance,
        }),
      );
    }
    expect(2 * 600).toBeGreaterThan(MAX_KNOWLEDGE_PAGE_BODY_LINKS);
    const chunks: number[] = [];
    const apply = storage.applyPageWrites!.bind(storage);
    vi.spyOn(storage, 'applyPageWrites').mockImplementation(async input => {
      chunks.push(input.writes.length);
      return apply(input);
    });
    const repaired = await repairKnowledgeLinks(storage, {
      synced: sources,
      refreshed: [{ page: target, withDescendants: false }],
    });
    expect(repaired.deferred).toEqual([]);
    expect(chunks).toEqual([1, 1]);
    const out = await storage.listPageLinks({ pageIds: sources.map(page => page.id), read: 'all', direction: 'out' });
    expect(out.map(link => link.toPageId)).toEqual([target.id, target.id]);
    expect(await storage.listPageBodyLinkSources({ refs: [knowledgeLinkRefKey('B598')] })).toEqual([sources[1]!.id]);
  });
});

describe('a renamed page with more linkers than one refresh takes', () => {
  // 250 pages link to "Home" by name; renaming it leaves their links unresolved.
  async function setup() {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const { scope } = await storage.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      parentId: null,
      provenance,
    });
    const home = await storage.createPage({ parentId: scope.id, key: 'home', name: 'Home', provenance });
    const linkers = [];
    for (let i = 0; i < 250; i++) {
      const page = await storage.createPage({
        parentId: scope.id,
        key: `p${String(i).padStart(3, '0')}`,
        name: `Page ${i}`,
        body: 'See [[Home]].',
        provenance,
      });
      await syncKnowledgePageBodyLinks(storage, page);
      linkers.push(page);
    }
    const renamed = await storage.updatePage({ id: home.id, expectedVersion: home.version, name: 'House', provenance });
    const chunks: number[] = [];
    const apply = storage.applyPageWrites!.bind(storage);
    vi.spyOn(storage, 'applyPageWrites').mockImplementation(async input => {
      chunks.push(input.writes.filter(write => write.op === 'replace-links').length);
      return apply(input);
    });
    // Where a linker's "Home" link points: null once it is unresolved.
    const target = async (page: { id: string }) =>
      (await storage.listPageLinks({ pageIds: [page.id], read: 'all', direction: 'out' }))[0]?.toPageId ?? null;
    const ids = linkers.map(page => page.id).sort();
    return { storage, home, renamed, ids, chunks, target };
  }

  it('re-resolves every linker in chunks of 100 instead of refusing the batch', async () => {
    const { storage, renamed, ids, chunks, target } = await setup();
    const repaired = await repairKnowledgeLinks(storage, {
      synced: [renamed],
      refreshed: [{ page: renamed, withDescendants: false }],
    });
    expect(repaired.deferred).toEqual([]);
    for (const id of ids) expect(await target({ id })).toBeNull();
    expect(Math.max(...chunks)).toBeLessThanOrEqual(MAX_KNOWLEDGE_LINK_REFRESH_SOURCES + 1);
    expect(chunks.reduce((a, b) => a + b, 0)).toBe(ids.length + 1);
  });

  it('re-resolves up to the limit given and hands back the rest, in page id order', async () => {
    const { storage, home, renamed, ids, target } = await setup();
    const repaired = await repairKnowledgeLinks(
      storage,
      { synced: [renamed], refreshed: [{ page: renamed, withDescendants: false }] },
      { limit: 100 },
    );
    expect(repaired.deferred).toEqual(ids.slice(100));
    expect(await target({ id: ids[99]! })).toBeNull();
    expect(await target({ id: ids[100]! })).toBe(home.id);
  });
});

describe('a new page that shares a heavily linked name', () => {
  // 150 pages link to an older "Home" by path, one more by name. A new "Home" elsewhere can only
  // change the name link: the path links name a place, not a name.
  async function setup(pathLinkers = MAX_KNOWLEDGE_LINK_REFRESH_SOURCES + 50) {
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
    for (let i = 0; i < pathLinkers; i++) {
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

  it('reads no more bodies than one refresh takes on a store without the indexed lookup', async () => {
    const { storage, fresh, linkers, pathBodiesRead } = await setup();
    Object.defineProperty(storage, 'listPageBodyLinkSourcesByRef', { value: undefined });
    await expect(refreshKnowledgeLinksTo(storage, [fresh])).rejects.toBeInstanceOf(KnowledgeLinkRefreshIncompleteError);
    expect(linkers.length).toBeGreaterThan(MAX_KNOWLEDGE_LINK_REFRESH_SOURCES);
    expect(pathBodiesRead()).toBeLessThanOrEqual(MAX_KNOWLEDGE_LINK_REFRESH_SOURCES);
  });

  it('reads the namesake linkers once to tell them apart when they fit, on a store without the indexed lookup', async () => {
    const { storage, home, fresh, byName, linkers, rewritten, links, pathBodiesRead } = await setup(
      MAX_KNOWLEDGE_LINK_REFRESH_SOURCES - 10,
    );
    Object.defineProperty(storage, 'listPageBodyLinkSourcesByRef', { value: undefined });
    await refreshKnowledgeLinksTo(storage, [fresh]);
    expect(rewritten).toEqual([byName.id]);
    expect(pathBodiesRead()).toBe(linkers.length);
    expect(await links(byName)).toEqual([]);
    expect(await links(linkers[0]!)).toEqual([home.id]);
  });

  it('defers the unread namesake linkers in a batched repair on a store without the indexed lookup', async () => {
    const { storage, fresh, linkers, pathBodiesRead } = await setup();
    Object.defineProperty(storage, 'listPageBodyLinkSourcesByRef', { value: undefined });
    const { deferred } = await repairKnowledgeLinks(
      storage,
      { synced: [fresh], refreshed: [{ page: fresh, withDescendants: false }] },
      { limit: MAX_KNOWLEDGE_LINK_REFRESH_SOURCES },
    );
    expect(deferred.length).toBe(linkers.length + 1 - MAX_KNOWLEDGE_LINK_REFRESH_SOURCES);
    expect(pathBodiesRead()).toBeLessThanOrEqual(MAX_KNOWLEDGE_LINK_REFRESH_SOURCES);
  });
});
