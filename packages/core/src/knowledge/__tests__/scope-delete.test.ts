import { describe, expect, it } from 'vitest';
import { InMemoryStore, MastraCompositeStore } from '../../storage';
import { KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import type { KnowledgeChangeEvent } from '../changes';
import { Knowledge } from '../index';

function setup() {
  return new Knowledge({
    storage: new InMemoryStore(),
    scopes: { 'docs:$orgId': { access: [{ principal: 'self', role: 'owner' }] } },
  });
}

it('removes every note when deleting a page with more than one note batch', async () => {
  const knowledge = setup();
  const { page } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide' });
  const storage = await knowledge.getStorage();
  for (let index = 0; index < 501; index++) {
    await storage.addNote({
      pageId: page.id,
      text: `Note ${index}`,
      stampScopeIds: [page.scopeId],
      mentions: [],
      provenance: { author: 'host' },
    });
  }
  expect(await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 2 })).toMatchObject({
    status: 'completed',
    deleted: 2,
  });
  const notes = [];
  let cursor: string | undefined;
  do {
    const batch = await storage.listNotes({ pageId: page.id, read: 'all', includeDeleted: true, cursor });
    notes.push(...batch.notes);
    cursor = batch.nextCursor;
  } while (cursor);
  expect(notes).toHaveLength(501);
  expect(notes.filter(note => !note.deletedAt)).toEqual([]);
});

it('deletes a parent scope after its child scope retires', async () => {
  const knowledge = setup();
  const storage = await knowledge.getStorage();
  const { scope } = await storage.materializeScope({
    address: 'docs:acme',
    declaration: 'docs:$orgId',
    name: 'Docs',
    provenance: { author: 'host' },
    children: [{ address: 'docs:acme/internal', declaration: 'docs:$orgId/internal', name: 'Internal' }],
  });
  const child = (await storage.listChildScopes({ parentId: scope.id })).pages[0]!;
  expect(await storage.countChildScopes({ parentIds: [scope.id], read: 'all' })).toEqual({ [scope.id]: 1 });
  await storage.retireScope({ id: child.id, expectedVersion: child.version, deletedBy: 'host' });
  expect(await storage.listChildScopes({ parentId: scope.id })).toMatchObject({ pages: [] });
  expect(await storage.countChildScopes({ parentIds: [scope.id], read: 'all' })).toEqual({ [scope.id]: 0 });
  expect(await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 1 })).toMatchObject({
    status: 'completed',
    deleted: 1,
    kept: 0,
  });
  expect(await storage.getScopesByAddress(['docs:acme'])).toEqual([]);
});

it('clears outgoing links while preserving links from live pages', async () => {
  const knowledge = setup();
  const { page: target } = await knowledge.upsertPage({ scope: 'docs:other', path: 'target', name: 'Target' });
  const { page: source } = await knowledge.upsertPage({
    scope: 'docs:acme',
    path: 'source',
    name: 'Source',
    body: '[[docs:other#target]]',
  });
  const { page: live } = await knowledge.upsertPage({
    scope: 'docs:other',
    path: 'live',
    name: 'Live',
    body: '[[docs:other#target]]',
  });
  const storage = await knowledge.getStorage();
  expect(await storage.listPageLinks({ pageIds: [target.id], direction: 'in', read: 'all' })).toHaveLength(2);
  await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 2 });
  const links = await storage.listPageLinks({ pageIds: [target.id], direction: 'in', read: 'all' });
  expect(links.map(link => link.fromPageId)).toEqual([live.id]);
  expect(await storage.listPageBodyLinkSources({ toPageIds: [target.id] })).toEqual([live.id]);
  expect(await storage.listPageLinks({ pageIds: [source.id], direction: 'out', read: 'all' })).toEqual([]);
});

// What a caller may not do on a hosted store: open a transaction, or hold or write inside one.
const TRANSACTION_ONLY = new Set(['transaction', 'lockScopeDeletion', 'retireScope', 'deletePage', 'removeNote']);

/** A store like a hosted one: scope deletion runs where the data lives (here, on `inner`). */
function storeSideScopeDelete(inner: KnowledgeStorage): KnowledgeStorage {
  return new Proxy(inner, {
    get(target, key) {
      if (typeof key === 'string' && TRANSACTION_ONLY.has(key)) {
        return () => Promise.reject(new KnowledgeUnsupportedCapabilityError(key));
      }
      if (key === 'getCapabilities') return () => ({ ...target.getCapabilities(), supportsTransactions: false });
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('scope deletion on a store without caller transactions', () => {
  async function hosted() {
    const inner = (await new InMemoryStore().getStore('knowledge'))!;
    const storage = new MastraCompositeStore({ id: 'remote', domains: { knowledge: storeSideScopeDelete(inner) } });
    const knowledge = new Knowledge({
      storage,
      scopes: { 'docs:$orgId': { access: [{ principal: 'self', role: 'owner' }] } },
    });
    return { inner, knowledge };
  }

  it('deletes the scope, its pages and their notes, reporting each change once', async () => {
    const { inner, knowledge } = await hosted();
    const { page } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide' });
    const note = await knowledge.addNote({ scope: 'docs:acme', path: 'guide', text: 'Keep this short' });
    const changes: KnowledgeChangeEvent[] = [];
    knowledge.onChange(event => void changes.push(event));

    expect(await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 2 })).toMatchObject({
      status: 'completed',
      deleted: 2,
      kept: 0,
    });
    expect(await inner.getPage({ id: page.id, read: 'all' })).toMatchObject({ deletedAt: expect.any(Date) });
    expect(await inner.getScopesByAddress(['docs:acme'])).toEqual([]);
    expect(changes.map(({ kind, op, pageId }) => [kind, op, pageId])).toEqual([
      ['note', 'remove', page.id],
      ['page', 'delete', page.id],
      ['page', 'delete', page.scopeId],
    ]);
    expect(changes[0]).toMatchObject({ noteId: note.id });
  });

  it('keeps a page whose children were added after the count, and the new children', async () => {
    const { inner, knowledge } = await hosted();
    const { page: guide } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide' });
    await knowledge.upsertPage({ scope: 'docs:acme', path: 'other', name: 'Other' });
    // Added between the count and the delete: the store finds it under its lock.
    const realChunk = inner.deleteScopeChunk.bind(inner);
    inner.deleteScopeChunk = async input => {
      await inner.createPage({
        parentId: guide.id,
        key: 'late',
        name: 'Late',
        provenance: { author: 'host' },
      });
      inner.deleteScopeChunk = realChunk;
      return realChunk(input);
    };

    expect(await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3 })).toMatchObject({
      status: 'completed',
      deleted: 1,
      kept: 3,
    });
    expect((await inner.getPage({ id: guide.id, read: 'all' }))?.deletedAt).toBeFalsy();
  });
});
