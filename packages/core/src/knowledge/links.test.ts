import { knowledgeItemBodyLinks } from '@mastra/core/knowledge';
import { describe, expect, it, vi } from 'vitest';

import { InMemoryDB } from '../storage/domains/inmemory-db';
import type { KnowledgePage } from '../storage/domains/knowledge';
import { InMemoryKnowledgeStorage } from '../storage/domains/knowledge/inmemory';
import { knowledgeLinkRefKey, MAX_KNOWLEDGE_PAGE_BODY_LINKS } from '../storage/domains/knowledge/pages';
import { readKnowledgeItemLinks } from './explorer-pages';
import { moveKnowledgePageAndRelink } from './host-writes';
import {
  KnowledgeLinkRefreshIncompleteError,
  KnowledgeLinkRepairUnsupportedError,
  MAX_KNOWLEDGE_LINK_REFRESH_SOURCES,
  refreshKnowledgeItemLinks,
  refreshKnowledgeLinksTo,
  reindexKnowledgeItemLinks,
  reindexKnowledgeLinks,
  repairKnowledgeItemLinks,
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
    expect(Math.max(...chunks)).toBeLessThanOrEqual(MAX_KNOWLEDGE_LINK_REFRESH_SOURCES);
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

describe('a new page whose name more pages share than one lookup returns', () => {
  /** `old` pages named "Untitled" in another scope, then one here that a page links by name. */
  async function setup(old: number) {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const scopeOf = async (address: string) =>
      (
        await storage.materializeScope({
          address,
          declaration: 'org:$orgId',
          name: address,
          parentId: null,
          provenance,
        })
      ).scope;
    const other = await scopeOf('org:other');
    const here = await scopeOf('org:acme');
    const untitled = (parentId: string, key: string) =>
      storage.createPage({ parentId, key, name: 'Untitled', provenance });
    for (let i = 0; i < old; i++) await untitled(other.id, `u${i}`);
    // Pages are looked up newest first.
    await new Promise(resolve => setTimeout(resolve, 5));
    const linked = await untitled(here.id, 'linked');
    const linker = await storage.createPage({
      parentId: here.id,
      key: 'linker',
      name: 'Linker',
      body: '[[Untitled]]',
      provenance,
    });
    await syncKnowledgePageBodyLinks(storage, linker);
    const links = async () =>
      (await storage.listPageLinks({ pageIds: [linker.id], read: 'all', direction: 'out' })).map(link => link.toPageId);
    expect(await links()).toEqual([linked.id]);
    await new Promise(resolve => setTimeout(resolve, 5));
    const add = (count: number) => Promise.all(Array.from({ length: count }, (_, i) => untitled(here.id, `new${i}`)));
    const addElsewhere = async (count: number) => {
      for (let i = 0; i < count; i++) await untitled(other.id, `newer${i}`);
      await new Promise(resolve => setTimeout(resolve, 5));
    };
    const repair = (pages: KnowledgePage[]) =>
      repairKnowledgeLinks(storage, {
        synced: pages,
        refreshed: pages.map(page => ({ page, withDescendants: false })),
      });
    return { storage, links, add, addElsewhere, repair };
  }

  it('re-resolves links to the newest pages of that name in one batched repair, as one by one', async () => {
    const batched = await setup(120);
    await batched.repair(await batched.add(1));
    // Two pages here are named "Untitled" now, so the name alone links neither.
    expect(await batched.links()).toEqual([]);

    const single = await setup(120);
    await expect(refreshKnowledgeLinksTo(single.storage, await single.add(1))).rejects.toBeInstanceOf(
      KnowledgeLinkRefreshIncompleteError,
    );
    expect(await single.links()).toEqual([]);
  });

  it.each([
    [50, 50],
    [25, 97],
    [1, 120],
  ])(
    'clears a link to a page of this scope behind %i pages of the batch and %i newer ones elsewhere',
    async (own, newer) => {
      const { links, add, addElsewhere, repair } = await setup(0);
      await addElsewhere(newer);
      await repair(await add(own));
      expect(await links()).toEqual([]);
    },
  );

  it('refuses a batch whose own pages fill the lookup, which would hide the page a link reaches', async () => {
    const { links, add, repair } = await setup(0);
    await expect(repair(await add(99))).resolves.toBeDefined();
    expect(await links()).toEqual([]);

    const full = await setup(0);
    await expect(full.repair(await full.add(100))).rejects.toBeInstanceOf(KnowledgeLinkRepairUnsupportedError);
  });

  it('refuses a batch whose own pages fill the lookup of their scope, whatever newer pages exist elsewhere', async () => {
    const { add, addElsewhere, repair } = await setup(0);
    const pages = await add(100);
    await new Promise(resolve => setTimeout(resolve, 5));
    await addElsewhere(5);
    await expect(repair(pages)).rejects.toBeInstanceOf(KnowledgeLinkRepairUnsupportedError);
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

describe('timeline item body links', () => {
  async function setup() {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const { scope } = await storage.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      parentId: null,
      provenance,
    });
    const timeline = await storage.createPage({ parentId: scope.id, key: 'general', name: '#general', provenance });
    await storage.sequences.markSequence({ pageId: timeline.id });
    const write = async (externalId: string, body: string, minute = 1) => {
      const [bodyLinks] = await knowledgeItemBodyLinks(storage, timeline, [body]);
      const [result] = await storage.sequences.upsertItems({
        sequenceId: timeline.id,
        items: [
          {
            externalId,
            occurredAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
            body,
            writtenBy: 'importer:slack',
            resolvedSchema: null,
            bodyLinks,
          },
        ],
      });
      return result!.item!;
    };
    const edges = async (toPageId: string) =>
      (await storage.listPageLinks({ pageIds: [toPageId], read: 'all', direction: 'in' })).map(link => [
        link.fromPageId,
        link.kind,
        link.count,
      ]);
    return { storage, scope, timeline, write, edges };
  }

  it('re-resolves carried timeline items in the destination scope after a subtree move', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    const oldBook = await storage.createPage({ parentId: scope.id, key: 'runbook', name: 'Runbook', provenance });
    const { scope: destination } = await storage.materializeScope({
      address: 'org:other',
      declaration: 'org:$orgId',
      name: 'Other',
      parentId: null,
      provenance,
    });
    const newBook = await storage.createPage({ parentId: destination.id, key: 'runbook', name: 'Runbook', provenance });
    const folder = await storage.createPage({ parentId: scope.id, key: 'folder', name: 'Folder', provenance });
    await storage.movePage({ id: timeline.id, expectedVersion: timeline.version, parentId: folder.id, provenance });
    await write('m1', 'see [[Runbook]]');
    expect(await edges(oldBook.id)).toEqual([[timeline.id, 'body', 1]]);
    await moveKnowledgePageAndRelink(
      storage,
      message => {
        throw new Error(message);
      },
      {
        id: folder.id,
        expectedVersion: folder.version,
        parentId: destination.id,
        provenance,
      },
    );
    expect(await edges(oldBook.id)).toEqual([]);
    expect(await edges(newBook.id)).toEqual([[timeline.id, 'body', 1]]);
  });

  it('re-resolves only linking items, at most one chunk, when a timeline moves', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    const book = await storage.createPage({ parentId: scope.id, key: 'runbook', name: 'Runbook', provenance });
    const folder = await storage.createPage({ parentId: scope.id, key: 'folder', name: 'Folder', provenance });
    for (let i = 0; i < 300; i++) await write(`plain${i}`, 'no links here');
    const linkers = MAX_KNOWLEDGE_LINK_REFRESH_SOURCES + 20;
    for (let i = 0; i < linkers; i++) await write(`m${i}`, 'see [[Runbook]]');
    const replaced = vi.spyOn(storage.sequences, 'replaceItemLinks');
    const warnings: string[] = [];
    await moveKnowledgePageAndRelink(storage, message => warnings.push(message), {
      id: timeline.id,
      expectedVersion: (await storage.getPage({ id: timeline.id, read: 'all' }))!.version,
      parentId: folder.id,
      provenance,
    });
    expect(replaced.mock.calls.length).toBeLessThanOrEqual(MAX_KNOWLEDGE_LINK_REFRESH_SOURCES);
    expect(replaced.mock.calls.every(([input]) => input.bodyLinks.length > 0)).toBe(true);
    expect(warnings).toEqual([expect.stringContaining('timeline items on "#general"')]);
    expect(await edges(book.id)).toEqual([[timeline.id, 'body', linkers]]);
  });

  it('re-resolves at most one chunk of linking items when a page they link moves', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    const book = await storage.createPage({ parentId: scope.id, key: 'runbook', name: 'Runbook', provenance });
    const folder = await storage.createPage({ parentId: scope.id, key: 'folder', name: 'Folder', provenance });
    const linkers = MAX_KNOWLEDGE_LINK_REFRESH_SOURCES + 20;
    for (let i = 0; i < linkers; i++) await write(`m${i}`, 'see [[Runbook]]');
    const replaced = vi.spyOn(storage.sequences, 'replaceItemLinks');
    const warnings: string[] = [];
    await moveKnowledgePageAndRelink(storage, message => warnings.push(message), {
      id: book.id,
      expectedVersion: book.version,
      parentId: folder.id,
      provenance,
    });
    expect(replaced.mock.calls.length).toBeLessThanOrEqual(MAX_KNOWLEDGE_LINK_REFRESH_SOURCES);
    expect(warnings).toEqual([expect.stringContaining('more pages or timeline items link to "Runbook"')]);
    // The page keeps its id, so the links left for later still point at it.
    expect(await edges(book.id)).toEqual([[timeline.id, 'body', linkers]]);
  });

  it.each(['immediate', 'batched'])('discovers unresolved item refs after a timeline rename (%s)', async mode => {
    const { storage, scope, timeline, write, edges } = await setup();
    const target = await storage.createPage({ parentId: scope.id, key: 'old', name: 'Old', provenance });
    await storage.sequences.markSequence({ pageId: target.id });
    const result = await storage.sequences.upsertItem({
      sequenceId: target.id,
      externalId: 'target',
      body: 'decision',
      occurredAt: new Date(0),
      writtenBy: 'host',
      resolvedSchema: null,
    });
    const ref = `Future@${result.item!.id}`;
    await write('source', `[[${ref}]]`);
    expect(await edges(target.id)).toEqual([]);
    const renamed = await storage.updatePage({
      id: target.id,
      expectedVersion: target.version,
      name: 'Future',
      provenance,
    });
    if (mode === 'immediate') await refreshKnowledgeLinksTo(storage, [renamed]);
    else {
      const repaired = await repairKnowledgeLinks(storage, {
        synced: [renamed],
        refreshed: [{ page: renamed, withDescendants: false }],
      });
      await repairKnowledgeItemLinks(storage, repaired.items, { limit: 100 });
    }
    expect(await edges(target.id)).toEqual([[timeline.id, 'body', 1]]);
  });

  it('includes sequence and item reads in the immediate refresh lookup budget', async () => {
    const { storage, scope, timeline } = await setup();
    const sources = [];
    for (let n = 0; n < 3; n++) {
      const source = await storage.createPage({
        parentId: scope.id,
        key: `source-${n}`,
        name: `Source ${n}`,
        body: Array.from({ length: 400 }, (_, i) => `[[#general@missing-${n}-${i}]]`).join(' '),
        provenance,
      });
      await storage.replacePageBodyLinks({
        pageId: source.id,
        links: [{ ref: '#general', toPageId: timeline.id, count: 1 }],
      });
      sources.push(source);
    }
    await expect(refreshKnowledgeLinksTo(storage, [timeline])).rejects.toBeInstanceOf(
      KnowledgeLinkRefreshIncompleteError,
    );
    const remaining = await storage.listPageLinks({ pageIds: [timeline.id], direction: 'in', read: 'all' });
    expect(remaining).toHaveLength(2);
  });

  it('checks target item visibility in one scan and keeps self-item detail without page self-edges', async () => {
    const { storage, timeline, write } = await setup();
    const items = [];
    for (let i = 0; i < 20; i++) items.push(await write(`item-${i}`, 'entry', i));
    const body = items.map(item => `[[#general@${item.id}]]`).join(' ');
    const page = await storage.updatePage({ id: timeline.id, expectedVersion: timeline.version, body, provenance });
    await syncKnowledgePageBodyLinks(storage, page);
    const state = storage.sequences.snapshot();
    const scans = vi.spyOn(state.items, 'values');
    storage.sequences.restore(state);
    const window = await storage.listItemLinkWindow({
      pageId: timeline.id,
      itemIds: items.map(item => item.id),
      read: 'all',
    });
    expect(window.map(item => item.in.edges.length)).toEqual(items.map(() => 1));
    expect(scans.mock.calls.length).toBeLessThanOrEqual(2);
    expect(await storage.listPageLinks({ pageIds: [timeline.id], read: 'all' })).toEqual([]);
  });

  it('resolves item [[refs]] like page body refs and counts them as links from the timeline', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    const runbook = await storage.createPage({ parentId: scope.id, key: 'runbook', name: 'Runbook', provenance });
    await write('m1', 'see [[runbook]] and [[ Runbook ]]', 1);
    await write('m2', 'also [[org:acme#runbook]]', 2);
    await write('m3', '`[[Runbook]]` in code is not a link', 3);
    expect(await edges(runbook.id)).toEqual([[timeline.id, 'body', 2]]);
  });

  // Known limitation: creating the whole-name page does not refresh page-body links already resolved to an item.
  // The changeset directs callers to reindexLinks(); changing refresh semantics is outside this follow-up.
  it.fails('refreshes an indexed item link when a whole-name page is created later', async () => {
    const { storage, scope, write, edges } = await setup();
    const targetItem = await write('target', 'decision');
    const ref = `#general@${targetItem.id}`;
    const source = await storage.createPage({
      parentId: scope.id,
      key: 'source',
      name: 'Source',
      body: `[[${ref}]]`,
      provenance,
    });
    await syncKnowledgePageBodyLinks(storage, source);
    const named = await storage.createPage({ parentId: scope.id, key: 'whole-name', name: ref, provenance });
    await refreshKnowledgeLinksTo(storage, [named]);
    expect(await edges(named.id)).toEqual([[source.id, 'body', 1]]);
  });

  it.each([
    [
      'a page sync',
      (storage: InMemoryKnowledgeStorage, notes: KnowledgePage) => syncKnowledgePageBodyLinks(storage, notes),
    ],
    [
      'an importer flush repair',
      (storage: InMemoryKnowledgeStorage, notes: KnowledgePage) =>
        repairKnowledgeLinks(storage, { synced: [notes], refreshed: [] }),
    ],
  ])('keeps a valid item link when the same body also names the item id in another case, after %s', async (_, link) => {
    const { storage, scope, timeline, write } = await setup();
    const item = await write('m1', 'the decision');
    const renamed = await storage.updatePage({
      id: timeline.id,
      expectedVersion: timeline.version,
      name: 'Incidents',
      provenance,
    });
    expect(item.id).not.toEqual(item.id.toLowerCase());
    const notes = await storage.createPage({
      parentId: scope.id,
      key: 'notes',
      name: 'Notes',
      body: `[[Incidents@${item.id.toLowerCase()}]] then [[incidents@${item.id}]]`,
      provenance,
    });
    await link(storage, notes);
    const [window] = await storage.listItemLinkWindow({ pageId: renamed.id, itemIds: [item.id], read: 'all' });
    expect(window!.in.edges.map(edge => edge.from.pageId)).toEqual([notes.id]);
  });

  it('links a page name with an @ once a page of that name in another case appears', async () => {
    const { storage, scope, edges } = await setup();
    const source = await storage.createPage({
      parentId: scope.id,
      key: 'src',
      name: 'Src',
      body: '[[Alice@Example.com]]',
      provenance,
    });
    await syncKnowledgePageBodyLinks(storage, source);
    const named = await storage.createPage({ parentId: scope.id, key: 'alice', name: 'alice@example.com', provenance });
    await refreshKnowledgeLinksTo(storage, [named]);
    expect(await edges(named.id)).toEqual([[source.id, 'body', 1]]);
  });

  it('links a slash-padded item path once the timeline moves to that path', async () => {
    const { storage, scope, timeline, write } = await setup();
    const other = await storage.createPage({ parentId: scope.id, key: 'other', name: '#other', provenance });
    await storage.sequences.markSequence({ pageId: other.id });
    const [placed] = await storage.sequences.upsertItems({
      sequenceId: other.id,
      items: [
        {
          externalId: 'o1',
          occurredAt: new Date(Date.UTC(2026, 0, 1)),
          body: 'the decision',
          writtenBy: 'importer:slack',
          resolvedSchema: null,
          bodyLinks: [],
        },
      ],
    });
    const item = placed!.item!;
    const linker = await write('m1', `see [[org:acme#/archive//other@${item.id}]]`);
    const archive = await storage.createPage({ parentId: scope.id, key: 'archive', name: 'Archive', provenance });
    await moveKnowledgePageAndRelink(
      storage,
      message => {
        throw new Error(message);
      },
      { id: other.id, expectedVersion: other.version, parentId: archive.id, provenance },
    );
    const [window] = await storage.listItemLinkWindow({ pageId: other.id, itemIds: [item.id], read: 'all' });
    expect(window!.in.edges.map(edge => [edge.from.pageId, edge.from.itemId])).toEqual([[timeline.id, linker.id]]);
  });

  it('resolves <page>@<item> to the timeline page, unless a page has that whole name', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    const first = await write('m1', 'the decision');
    const second = await write('m2', 'another decision', 2);
    // A page whose name is the whole ref answers first.
    const named = await storage.createPage({
      parentId: scope.id,
      key: 'odd',
      name: `#general@${second.id}`,
      provenance,
    });
    const notes = await storage.createPage({
      parentId: scope.id,
      key: 'notes',
      name: 'Notes',
      body: `[[org:acme#general@${first.id}]], [[#general@${second.id}]] and [[#general@nope]]`,
      provenance,
    });
    await syncKnowledgePageBodyLinks(storage, notes);
    expect(await edges(timeline.id)).toEqual([[notes.id, 'body', 1]]);
    expect(await edges(named.id)).toEqual([[notes.id, 'body', 1]]);
    expect(await storage.listPageBodyLinkSources({ refs: [knowledgeLinkRefKey('#general@nope')] })).toEqual([notes.id]);
  });

  it.each(['immediate', 'batched'])('does not resolve an ambiguous whole page name as an item (%s)', async mode => {
    const { storage, scope, timeline, write } = await setup();
    const item = await write('decision', 'a decision');
    const name = `#general@${item.id}`;
    for (const key of ['first', 'second']) {
      await storage.createPage({ parentId: scope.id, key, name, provenance });
    }
    const source = await storage.createPage({
      parentId: scope.id,
      key: 'source',
      name: 'Source',
      body: `[[${name}]]`,
      provenance,
    });
    if (mode === 'immediate') await syncKnowledgePageBodyLinks(storage, source);
    else await repairKnowledgeLinks(storage, { synced: [source], refreshed: [] }, { limit: 100 });
    expect(await storage.listPageLinks({ pageIds: [source.id], read: 'all' })).toEqual([]);
    expect((await knowledgeItemBodyLinks(storage, timeline, [`[[${name}]]`]))[0]?.map(link => link.toPageId)).toEqual([
      null,
    ]);
  });

  it('drops the backlink to a removed item, with no fallback to its page, after reindexing', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    const item = await write('decision', 'a decision');
    const source = await storage.createPage({
      parentId: scope.id,
      key: 'source',
      name: 'Source',
      body: `[[org:acme#general@${item.id}]] [[org:acme#general@unknown]]`,
      provenance,
    });
    await syncKnowledgePageBodyLinks(storage, source);
    expect(await edges(timeline.id)).toEqual([[source.id, 'body', 1]]);
    await storage.sequences.removeItems({
      sequenceId: timeline.id,
      items: [{ externalId: 'decision', writtenBy: 'test' }],
    });
    await reindexKnowledgeLinks(storage);
    expect(await edges(timeline.id)).toEqual([]);
    expect(await storage.listItemLinkWindow({ pageId: timeline.id, itemIds: [item.id], read: 'all' })).toEqual([]);
  });

  it('links an item only when nothing pads the @, as a rename finds item refs by `<page key>@`', async () => {
    const { storage, timeline, write } = await setup();
    const item = await write('decision', 'a decision');
    const [links] = await knowledgeItemBodyLinks(storage, timeline, [
      `[[#general @${item.id}]] [[#general@ ${item.id}]] [[#general@${item.id}]]`,
    ]);
    expect(links?.map(link => [link.ref, link.toPageId, link.toItemId])).toEqual([
      [`#general @${item.id}`, null, null],
      [`#general@ ${item.id}`, null, null],
      [`#general@${item.id}`, timeline.id, item.id],
    ]);
  });

  it.each([2, 200])('uses two page lookup passes for an unresolved ref with %i @ characters', async count => {
    const { storage, timeline } = await setup();
    const getPages = vi.spyOn(storage, 'getPages');
    const getScopes = vi.spyOn(storage, 'getScopesByAddress');
    const findPages = vi.spyOn(storage, 'findPagesByName');
    const [links] = await knowledgeItemBodyLinks(storage, timeline, [`[[missing${'@x'.repeat(count)}]]`]);
    expect(links?.map(link => [link.toPageId, link.toItemId])).toEqual([[null, null]]);
    expect(getPages).toHaveBeenCalledTimes(2);
    expect(getScopes).toHaveBeenCalledTimes(2);
    expect(findPages).toHaveBeenCalledTimes(4);
  });

  it('treats the page prefix literally while preserving @ in page names and whole-name priority', async () => {
    const { storage, scope, timeline, write } = await setup();
    const decision = await write('m1', 'decision');
    const name = 'General@archive';
    await storage.updatePage({ id: timeline.id, expectedVersion: timeline.version, name, provenance });
    const wholeName = `${name}@${decision.id}`;
    const named = await storage.createPage({ parentId: scope.id, key: 'whole', name: wholeName, provenance });
    const [links] = await knowledgeItemBodyLinks(storage, timeline, [
      `[[${name}@${decision.id}]] [[org:acme#general@${decision.id}]] [[org:acme#general@${decision.id}@${decision.id}]]`,
    ]);
    expect(links?.map(link => [link.toPageId, link.toItemId])).toEqual([
      [named.id, null],
      [timeline.id, decision.id],
      [null, null],
    ]);
    const other = await write('m2', 'another decision', 2);
    const [itemLinks] = await knowledgeItemBodyLinks(storage, timeline, [`[[${name}@${other.id}]]`]);
    expect(itemLinks?.map(link => [link.toPageId, link.toItemId])).toEqual([[timeline.id, other.id]]);
  });

  it('keeps the item a <page>@<item> ref names, in its case, and lists the link under that item', async () => {
    const { storage, scope, timeline, write } = await setup();
    const decision = await write('m1', 'the decision');
    // A name ref is matched in lower case; the item id must survive in its own case.
    const runbook = await storage.createPage({ parentId: scope.id, key: 'runbook', name: 'Runbook', provenance });
    await storage.updatePage({
      id: timeline.id,
      expectedVersion: timeline.version,
      name: 'General',
      provenance,
    });
    const notes = await storage.createPage({
      parentId: scope.id,
      key: 'notes',
      name: 'Notes',
      body: `[[General@${decision.id}]] and [[Runbook]]`,
      provenance,
    });
    await syncKnowledgePageBodyLinks(storage, notes);
    const reply = await write('m2', `per [[org:acme#general@${decision.id}]]`, 2);

    const linked = await readKnowledgeItemLinks(storage, {
      pageId: timeline.id,
      itemIds: [decision.id, reply.id],
      read: 'all',
    });
    const [into, outOf] = linked!.items;
    expect(into!.in.edges.map(edge => [edge.from.pageId, edge.from.itemId, edge.count])).toEqual(
      [
        [notes.id, null, 1],
        [timeline.id, reply.id, 1],
      ].sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    );
    expect(outOf!.out.edges.map(edge => [edge.to.pageId, edge.to.itemId])).toEqual([[timeline.id, decision.id]]);
    expect(linked?.pages.map(page => page.id)).toEqual([notes.id]);
    // The page-level edge stays on the timeline; the page link carries no item.
    expect(
      (await storage.listPageLinks({ pageIds: [notes.id], read: 'all', direction: 'out' })).map(edge => edge.toPageId),
    ).toEqual([timeline.id, runbook.id].sort());
  });

  it('a page created later resolves the item links that named it, re-reading only those items', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    for (let i = 0; i < 20; i++) await write(`other${i}`, `no links here ${i}`, i);
    await write('m1', 'ask [[Rota]]', 30);
    const getItem = vi.spyOn(storage.sequences, 'getItem');
    const rota = await storage.createPage({ parentId: scope.id, key: 'rota', name: 'Rota', provenance });
    await refreshKnowledgeLinksTo(storage, [rota]);
    expect(await edges(rota.id)).toEqual([[timeline.id, 'body', 1]]);
    expect(getItem).toHaveBeenCalledTimes(1);
  });

  it.each(['immediate', 'batched'])('repairs namesake item links after a local claim or ambiguity (%s)', async mode => {
    const { storage, scope, timeline, write, edges } = await setup();
    const { scope: other } = await storage.materializeScope({
      address: 'org:other',
      declaration: 'org:$orgId',
      name: 'Other',
      parentId: null,
      provenance,
    });
    const old = await storage.createPage({ parentId: other.id, key: 'rota', name: 'Rota', provenance });
    await write('by-name', '[[Rota]]');
    await write('by-path', '[[org:other#rota]]');
    const refresh = async (page: typeof old) => {
      if (mode === 'immediate') await refreshKnowledgeLinksTo(storage, [page]);
      else {
        const repaired = await repairKnowledgeLinks(storage, {
          synced: [],
          refreshed: [{ page, withDescendants: false }],
        });
        await repairKnowledgeItemLinks(storage, repaired.items, { limit: 100 });
      }
    };
    const local = await storage.createPage({ parentId: scope.id, key: 'local', name: 'Rota', provenance });
    await refresh(local);
    expect(await edges(local.id)).toEqual([[timeline.id, 'body', 1]]);
    expect(await edges(old.id)).toEqual([[timeline.id, 'body', 1]]);
    const tie = await storage.createPage({ parentId: scope.id, key: 'tie', name: 'Rota', provenance });
    await refresh(tie);
    expect(await edges(local.id)).toEqual([]);
    expect(await edges(old.id)).toEqual([[timeline.id, 'body', 1]]);
  });

  it('bounds the item-source query by the remaining page-write budget plus one overflow row', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    const page = await storage.createPage({
      parentId: scope.id,
      key: 'source',
      name: 'Source',
      body: '[[Rota]]',
      provenance,
    });
    await syncKnowledgePageBodyLinks(storage, page);
    for (let i = 0; i < 150; i++) await write(`m${i}`, '[[Rota]]');
    const listed = vi.spyOn(storage.sequences, 'listItemLinkSources');
    const rota = await storage.createPage({ parentId: scope.id, key: 'rota', name: 'Rota', provenance });
    await expect(refreshKnowledgeLinksTo(storage, [rota])).rejects.toBeInstanceOf(KnowledgeLinkRefreshIncompleteError);
    expect(listed.mock.calls[0]![0].limit).toBe(MAX_KNOWLEDGE_LINK_REFRESH_SOURCES);
    expect((await listed.mock.results[0]!.value).length).toBe(MAX_KNOWLEDGE_LINK_REFRESH_SOURCES);
    expect(await edges(rota.id)).toEqual(
      expect.arrayContaining([
        [timeline.id, 'body', MAX_KNOWLEDGE_LINK_REFRESH_SOURCES - 1],
        [page.id, 'body', 1],
      ]),
    );
  });

  it('a batched repair leaves item links to repairKnowledgeItemLinks, which resolves them', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    await write('m1', 'ask [[Rota]]');
    const rota = await storage.createPage({ parentId: scope.id, key: 'rota', name: 'Rota', provenance });
    const listed = vi.spyOn(storage.sequences, 'listItemLinkSources');
    const repaired = await repairKnowledgeLinks(storage, {
      synced: [],
      refreshed: [{ page: rota, withDescendants: false }],
    });
    expect(listed).not.toHaveBeenCalled();
    expect(await edges(rota.id)).toEqual([]);
    expect(repaired.items.toPageIds).toEqual([rota.id]);
    const items = await repairKnowledgeItemLinks(storage, repaired.items, { limit: 100 });
    expect(items).toEqual({ repaired: 1, left: { refs: [], toPageIds: [] } });
    expect(await edges(rota.id)).toEqual([[timeline.id, 'body', 1]]);
  });

  it('repairKnowledgeItemLinks stops at its limit and returns the targets it did not look up', async () => {
    const { storage, write } = await setup();
    const names = Array.from({ length: 150 }, (_, i) => `P${i}`);
    for (const [i, name] of names.entries()) await write(`m${i}`, `see [[${name}]]`);
    const targets = { refs: names.map(name => knowledgeLinkRefKey(name)).sort(), toPageIds: [] };
    const first = await repairKnowledgeItemLinks(storage, targets, { limit: 1 });
    expect(first.repaired).toBe(1);
    expect(first.left.refs).toEqual(targets.refs.slice(100));
    expect(first.left.current?.refs).toEqual(targets.refs.slice(0, 100));
    const rest = await repairKnowledgeItemLinks(storage, first.left, { limit: 1000 });
    expect(rest).toEqual({ repaired: 149, left: { refs: [], toPageIds: [] } });
  });

  it('reindexKnowledgeLinks rebuilds item links from item text', async () => {
    const { storage, scope, timeline, write, edges } = await setup();
    const runbook = await storage.createPage({ parentId: scope.id, key: 'runbook', name: 'Runbook', provenance });
    const item = await write('m1', 'see [[Runbook]]');
    await storage.sequences.replaceItemLinks({ sequenceId: timeline.id, itemId: item.id, bodyLinks: [] });
    expect(await edges(runbook.id)).toEqual([]);
    await reindexKnowledgeLinks(storage);
    expect(await edges(runbook.id)).toEqual([[timeline.id, 'body', 1]]);
  });
});

describe('an item link refresh that resolved before a newer one wrote', () => {
  /**
   * Holds the stale run's last lookup after it read, so it resolves against what was there then and
   * writes after the newer change has landed.
   */
  function holdLookup(storage: InMemoryKnowledgeStorage, method: 'getPages' | 'findPagesByName') {
    const original = (storage[method] as (input: unknown) => Promise<unknown>).bind(storage);
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const held = new Promise<void>(resolve => (reached = resolve));
    let first = true;
    vi.spyOn(storage, method).mockImplementation((async (input: { scopeId?: string }) => {
      const result = await original(input);
      if (first && !(method === 'findPagesByName' && input.scopeId)) {
        first = false;
        reached();
        await gate;
      }
      return result;
    }) as never);
    return { held, release };
  }

  async function setup() {
    const storage = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const scopeOf = async (address: string) =>
      (
        await storage.materializeScope({
          address,
          declaration: 'org:$orgId',
          name: address,
          parentId: null,
          provenance,
        })
      ).scope;
    const scope = await scopeOf('org:acme');
    const folder = await storage.createPage({ parentId: scope.id, key: 'folder', name: 'Folder', provenance });
    const timeline = await storage.createPage({ parentId: folder.id, key: 'general', name: '#general', provenance });
    await storage.sequences.markSequence({ pageId: timeline.id });
    const write = async (body: string) => {
      const [bodyLinks] = await knowledgeItemBodyLinks(storage, timeline, [body]);
      const [result] = await storage.sequences.upsertItems({
        sequenceId: timeline.id,
        items: [
          {
            externalId: 'm1',
            occurredAt: new Date(Date.UTC(2026, 0, 1)),
            body,
            writtenBy: 'importer:slack',
            resolvedSchema: null,
            bodyLinks,
          },
        ],
      });
      return result!.item!;
    };
    const edges = async (toPageId: string) =>
      (await storage.listPageLinks({ pageIds: [toPageId], read: 'all', direction: 'in' })).map(link => [
        link.fromPageId,
        link.kind,
        link.count,
      ]);
    return { storage, scopeOf, scope, folder, timeline, write, edges };
  }

  const stale = {
    refresh: (storage: InMemoryKnowledgeStorage, timeline: KnowledgePage, itemId: string) =>
      refreshKnowledgeItemLinks(storage, [{ sequenceId: timeline.id, itemId }]),
    reindex: (storage: InMemoryKnowledgeStorage, timeline: KnowledgePage) =>
      reindexKnowledgeItemLinks(storage, timeline),
  };

  it.each(['refresh', 'reindex'] as const)('keeps the link a page created meanwhile repaired (%s)', async kind => {
    const { storage, scope, timeline, write, edges } = await setup();
    const item = await write('see [[Runbook]]');
    const { held, release } = holdLookup(storage, 'findPagesByName');
    const older = stale[kind](storage, timeline, item.id);
    await held;
    const runbook = await storage.createPage({ parentId: scope.id, key: 'runbook', name: 'Runbook', provenance });
    await refreshKnowledgeLinksTo(storage, [runbook]);
    expect(await edges(runbook.id)).toEqual([[timeline.id, 'body', 1]]);
    release();
    await older;
    expect(await edges(runbook.id)).toEqual([[timeline.id, 'body', 1]]);
  });

  it.each(['refresh', 'reindex'] as const)(
    'keeps the destination scope links of a timeline moved meanwhile (%s)',
    async kind => {
      const { storage, scopeOf, scope, folder, timeline, write, edges } = await setup();
      const oldBook = await storage.createPage({ parentId: scope.id, key: 'runbook', name: 'Runbook', provenance });
      const destination = await scopeOf('org:other');
      const newBook = await storage.createPage({
        parentId: destination.id,
        key: 'runbook',
        name: 'Runbook',
        provenance,
      });
      const item = await write('see [[Runbook]]');
      expect(await edges(oldBook.id)).toEqual([[timeline.id, 'body', 1]]);
      const { held, release } = holdLookup(storage, 'getPages');
      const older = stale[kind](storage, timeline, item.id);
      await held;
      await moveKnowledgePageAndRelink(
        storage,
        message => {
          throw new Error(message);
        },
        { id: folder.id, expectedVersion: folder.version, parentId: destination.id, provenance },
      );
      expect(await edges(newBook.id)).toEqual([[timeline.id, 'body', 1]]);
      release();
      await older;
      expect(await edges(oldBook.id)).toEqual([]);
      expect(await edges(newBook.id)).toEqual([[timeline.id, 'body', 1]]);
    },
  );
});
