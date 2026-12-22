import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore, MastraCompositeStore } from '../../storage';
import { KnowledgeUnsupportedCapabilityError, MAX_KNOWLEDGE_DELETE_PAGES } from '../../storage/domains/knowledge';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import type { KnowledgeChangeEvent } from '../changes';
import { Knowledge } from '../index';
import { deleteKnowledgeScope } from '../scope-delete';
import type { KnowledgeSemanticIndex } from '../semantic';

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
    return { inner, knowledge, storage };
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

  it('deletes a scope over several chunks, removing note and item vectors', async () => {
    const { inner, knowledge, storage } = await hosted();
    const { page: log } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'log', name: 'Log' });
    await knowledge.addNote({ scope: 'docs:acme', path: 'log', text: 'Weekly' });
    await inner.sequences!.markSequence({ pageId: log.id, orderBy: 'timeline' });
    const [item] = await inner.sequences!.upsertItems({
      sequenceId: log.id,
      items: [
        { externalId: 'e1', occurredAt: new Date('2026-01-01T00:00:00Z'), body: 'Shipped', resolvedSchema: null },
      ],
    });
    for (let index = 0; index < 500; index++) {
      await inner.createPage({
        parentId: log.scopeId,
        key: `p${index}`,
        name: `P${index}`,
        provenance: { author: 'host' },
      });
    }
    const realChunk = inner.deleteScopeChunk.bind(inner);
    let chunks = 0;
    inner.deleteScopeChunk = input => (chunks++, realChunk(input));
    const semantic = { removePage: vi.fn(async () => {}), remove: vi.fn(async (_ids: string[]) => {}) };

    expect(
      await deleteKnowledgeScope(
        {
          runtime: undefined as never,
          getStorage: async () => (await storage.getStore('knowledge'))!,
          semantic: semantic as unknown as KnowledgeSemanticIndex,
        },
        { scope: 'docs:acme', expectedPages: 502 },
      ),
    ).toMatchObject({ status: 'completed', deleted: 502, kept: 0 });
    expect(chunks).toBe(2);
    const vectorIds = semantic.remove.mock.calls.flatMap(([ids]) => ids);
    expect(vectorIds).toContain(`item:${log.id}/${item!.item!.id}`);
    expect(vectorIds.filter(id => id.startsWith('note:'))).toHaveLength(1);
    expect(semantic.removePage).toHaveBeenCalledTimes(502);
  });
});

describe('deleteScopeChunk', () => {
  it('conflicts and deletes nothing when a page is not the kind the caller says', async () => {
    const store = (await new InMemoryStore().getStore('knowledge'))!;
    const knowledge = new Knowledge({
      storage: new MastraCompositeStore({ id: 'local', domains: { knowledge: store } }),
      scopes: { 'docs:$orgId': { access: [{ principal: 'self', role: 'owner' }] } },
    });
    const { page } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide' });
    const remaining = [page, { ...page, id: page.scopeId, parentId: null, isScope: false }].map(
      ({ id, version, parentId, scopeId, isScope }) => ({ id, version, parentId, scopeId, isScope }),
    );
    const scope = (await store.getPage({ id: page.scopeId, read: 'all' }))!;
    remaining[1] = { ...remaining[1]!, version: scope.version, parentId: scope.parentId, scopeId: scope.scopeId };

    await expect(
      store.deleteScopeChunk({
        address: 'docs:acme',
        scopeId: page.scopeId,
        remaining: [{ ...remaining[0]!, isScope: true }],
        known: [],
        maxNew: 10,
        deletedBy: 'host',
      }),
    ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    await expect(
      store.deleteScopeChunk({
        address: 'docs:acme',
        scopeId: page.scopeId,
        remaining,
        known: [],
        maxNew: 10,
        deletedBy: 'host',
      }),
    ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    expect((await store.getPage({ id: page.id, read: 'all' }))?.deletedAt).toBeFalsy();
    expect(await store.getScopesByAddress(['docs:acme'])).toHaveLength(1);
  });

  it('refuses a scope that grows past the deletion page limit with a named error', async () => {
    const store = (await new InMemoryStore().getStore('knowledge'))!;
    const knowledge = new Knowledge({
      storage: new MastraCompositeStore({ id: 'local', domains: { knowledge: store } }),
      scopes: { 'docs:$orgId': { access: [{ principal: 'self', role: 'owner' }] } },
    });
    const { page } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide' });
    await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide/child', name: 'Child' });
    const { id, version, parentId, scopeId, isScope } = page;
    await expect(
      store.deleteScopeChunk({
        address: 'docs:acme',
        scopeId,
        remaining: [{ id, version, parentId, scopeId, isScope }],
        known: [],
        maxNew: 0,
        deletedBy: 'host',
      }),
    ).rejects.toMatchObject({ name: 'KnowledgeScopeDeleteTooLargeError' });
  });

  it('refuses through deleteScope when the count walk passes the deletion page limit', async () => {
    const store = (await new InMemoryStore().getStore('knowledge'))!;
    const knowledge = new Knowledge({
      storage: new MastraCompositeStore({ id: 'local', domains: { knowledge: store } }),
      scopes: { 'docs:$orgId': { access: [{ principal: 'self', role: 'owner' }] } },
    });
    const { page } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide', name: 'Guide' });
    const many = Array.from({ length: MAX_KNOWLEDGE_DELETE_PAGES + 1 }, (_, index) => ({
      ...page,
      id: `p${index}`,
    }));
    const stub = new Proxy(store, {
      get(target, key) {
        if (key === 'listChildPages') return async () => ({ pages: many });
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(
      deleteKnowledgeScope(
        { runtime: undefined as never, getStorage: async () => stub },
        { scope: 'docs:acme', expectedPages: 1 },
      ),
    ).rejects.toMatchObject({ name: 'KnowledgeScopeDeleteTooLargeError' });
  });
});
