import { expect, it } from 'vitest';
import { InMemoryStore } from '../../storage';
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
