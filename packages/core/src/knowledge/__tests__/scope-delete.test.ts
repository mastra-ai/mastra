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
  const notes = await storage.listNotes({ pageId: page.id, read: 'all', includeDeleted: true, limit: 1000 });
  expect(notes.notes).toHaveLength(501);
  expect(notes.notes.filter(note => !note.deletedAt)).toEqual([]);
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
  expect((await storage.listPageLinks({ pageIds: [target.id], direction: 'in', read: 'all' })).links).toHaveLength(2);
  await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 2 });
  const links = await storage.listPageLinks({ pageIds: [target.id], direction: 'in', read: 'all' });
  expect(links.links.map(link => link.fromPageId)).toEqual([live.id]);
  expect(await storage.listPageBodyLinkSources({ toPageIds: [target.id] })).toEqual([live.id]);
  expect((await storage.listPageLinks({ pageIds: [source.id], direction: 'out', read: 'all' })).links).toEqual([]);
});
