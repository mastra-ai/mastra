import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

const memory = knowledgeMemoryScopes();
const provenance = { author: 'agent:a' };

function setup() {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({
    storage,
    scopes: {
      ...memory,
      'org:$orgId': { ...memory['org:$orgId'], access: [{ principal: 'self', role: 'owner' }] },
      'docs:$orgId': { belongsTo: 'org:$orgId', access: [{ principal: 'org:$orgId', role: 'viewer' }] },
    },
  });
  const store = async () => (await storage.getStore('knowledge'))!;
  const write = async (scope: string, path: string, name: string, body?: string) =>
    (await knowledge.upsertPage({ scope, path, name, body })).page;
  const out = async (pageId: string) =>
    (await (await store()).listPageLinks({ pageIds: [pageId], read: 'all', direction: 'out' })).map(l => l.toPageId);
  return { knowledge, store, write, out };
}

/** Writes made by id through the store, as a host that addresses pages by id does, then `relinkPage`. */
describe('Knowledge.relinkPage (host)', () => {
  it('body: syncs the page’s own links after a body written by id', async () => {
    const { knowledge, store, write, out } = setup();
    const target = await write('org:acme', 'target', 'Target');
    const page = await write('org:acme', 'page', 'Page', 'nothing yet');
    await (await store()).updatePage({ id: page.id, expectedVersion: 1, body: 'See [[Target]].', provenance });
    expect(await out(page.id)).toEqual([]);

    await knowledge.relinkPage({ id: page.id, change: 'body' });
    expect(await out(page.id)).toEqual([target.id]);
  });

  it('renamed: re-resolves pages that link by the new name', async () => {
    const { knowledge, store, write, out } = setup();
    const hub = await write('org:acme', 'hub', 'Hub', 'See [[Target]].');
    const page = await write('org:acme', 'page', 'Draft');
    await (await store()).updatePage({ id: page.id, expectedVersion: 1, name: 'Target', provenance });
    await knowledge.relinkPage({ id: page.id, change: 'body' });
    expect(await out(hub.id)).toEqual([]);

    await knowledge.relinkPage({ id: page.id, change: 'renamed', formerName: 'Draft' });
    expect(await out(hub.id)).toEqual([page.id]);
  });

  it('renamed: re-resolves links by the former name that the rename made unique', async () => {
    const { knowledge, store, write, out } = setup();
    const kept = await write('org:acme', 'a', 'Draft');
    const page = await write('org:acme', 'b', 'Draft');
    const hub = await write('org:acme', 'hub', 'Hub', 'See [[Draft]].');
    // Two pages answer to the name, so the link resolves to neither.
    expect(await out(hub.id)).toEqual([]);
    await (await store()).updatePage({ id: page.id, expectedVersion: 1, name: 'Target', provenance });

    await knowledge.relinkPage({ id: page.id, change: 'renamed', formerName: 'Draft' });
    expect(await out(hub.id)).toEqual([kept.id]);
  });

  it('created: re-resolves pages that link to a page created by id', async () => {
    const { knowledge, store, write, out } = setup();
    const hub = await write('org:acme', 'hub', 'Hub', 'See [[Target]] and [[org:acme#hub/target]].');
    const page = await (await store()).createPage({ parentId: hub.id, key: 'target', name: 'Target', provenance });
    expect(await out(hub.id)).toEqual([]);

    await knowledge.relinkPage({ id: page.id, change: 'created' });
    expect(await out(hub.id)).toEqual([page.id]);
  });

  it('removed: drops links to and from a page removed by id, and finds it by id once removed', async () => {
    const { knowledge, store, write, out } = setup();
    const other = await write('org:acme', 'other', 'Other');
    const page = await write('org:acme', 'page', 'Page', 'See [[Other]].');
    const hub = await write('org:acme', 'hub', 'Hub', 'See [[org:acme#page]].');
    expect(await out(hub.id)).toEqual([page.id]);
    expect(await out(page.id)).toEqual([other.id]);
    await (await store()).deletePage({ id: page.id, expectedVersion: 1, deletedBy: 'agent:a' });

    await knowledge.relinkPage({ id: page.id, change: 'removed' });
    expect(await out(hub.id)).toEqual([]);
    expect(await out(page.id)).toEqual([]);
  });

  it('moved: syncs the whole moved subtree and re-resolves links to it', async () => {
    const { knowledge, store, write, out } = setup();
    const hub = await write('org:acme', 'hub', 'Hub', 'See [[org:acme#new/doc/part]].');
    const there = await write('docs:acme', 'target', 'Target');
    await write('org:acme', 'target', 'Target');
    const doc = await write('org:acme', 'doc', 'Doc');
    const part = await write('org:acme', 'doc/part', 'Part', 'See [[Target]].');
    const destination = await write('org:acme', 'new', 'New');
    const s = await store();
    await s.movePage({ id: doc.id, expectedVersion: doc.version, parentId: destination.id, provenance });
    await knowledge.relinkPage({ id: doc.id, change: 'renamed', formerName: 'Doc' });
    expect(await out(hub.id)).toEqual([]);

    await knowledge.relinkPage({ id: doc.id, change: 'moved' });
    expect(await out(hub.id)).toEqual([part.id]);

    // To another scope: the carried child's name link now resolves in its new home.
    const [docs] = await s.getScopesByAddress(['docs:acme']);
    const movedDoc = (await s.getPage({ id: doc.id, read: 'all' }))!;
    await s.movePage({ id: doc.id, expectedVersion: movedDoc.version, parentId: docs!.id, provenance });
    expect(await out(part.id)).not.toEqual([there.id]);
    await knowledge.relinkPage({ id: doc.id, change: 'moved' });
    expect(await out(part.id)).toEqual([there.id]);
  });

  it('throws KnowledgeNotFoundError for an id no page has', async () => {
    const { knowledge } = setup();
    await expect(knowledge.relinkPage({ id: 'nope', change: 'body' })).rejects.toMatchObject({
      name: 'KnowledgeNotFoundError',
    });
  });
});
