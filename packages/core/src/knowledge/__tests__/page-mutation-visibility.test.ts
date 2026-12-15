import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

async function fixture() {
  const scope = 'resource:lab';
  const storage = new InMemoryStore();
  const open = (role: 'owner' | 'editor') =>
    new Knowledge({
      storage,
      tools: { read: true, write: { allowBulkEdits: true } },
      scopes: { ...knowledgeMemoryScopes(), 'resource:$resourceId': { access: [{ principal: 'self', role }] } },
      propertySchemas: { records: { types: { sealed: { label: 'Private', sensitive: true } } } },
    });
  const kb = open('owner');
  const store = await kb.getStorage();
  const { page: folder } = await kb.upsertPage({ scope, path: 'folder', name: 'Folder' });
  const { page: target } = await kb.upsertPage({ scope, path: 'target', name: 'Target' });
  const { page: hidden } = await kb.upsertPage({
    scope,
    path: 'folder/private',
    name: 'Restricted',
    schema: 'records',
    type: 'sealed',
  });
  const { page: child } = await kb.upsertPage({
    scope,
    path: 'folder/private/child',
    name: 'Child',
    body: 'private body',
  });
  const tools = open('editor').createTools({ principals: [scope] });
  const owner = kb.createTools({ principals: [scope] });
  const read = (page: string) => tools.knowledge_read!.execute!({ page } as never);
  const change = (args: object) => owner.knowledge_page!.execute!(args as never);
  return { scope, kb, store, target, folder, hidden, child, read, change, tools, editor: open('editor') };
}

describe('structural visibility', () => {
  it('requires an explicit reviewed host move to remove a ceiling', async () => {
    const { kb, scope, child, read, change, target } = await fixture();
    const move = { scope, path: 'folder/private/child', parent: 'target' };
    await expect(read(child.id)).rejects.toThrow(/not found/);
    await expect(change({ op: 'move', scope, page: child.id, parent: target.id })).rejects.toThrow(/visibility/);
    await expect(change({ op: 'merge', page: child.id, into: target.id })).rejects.toThrow(/visibility/);
    await expect(kb.movePage(move)).rejects.toThrow(/visibility/);
    await expect(kb.movePage({ ...move, allowVisibilityChange: true })).rejects.toThrow(/expected/);
    await expect(read(child.id)).rejects.toThrow(/not found/);
    await kb.movePage({ ...move, allowVisibilityChange: true, expected: { id: child.id, version: child.version } });
    await expect(read(child.id)).resolves.toMatchObject({ page: { body: child.body } });
  });
  it('rejects an editor carrying an inaccessible descendant', async () => {
    const { tools, scope, folder, target, store } = await fixture();
    await expect(
      tools.knowledge_page!.execute!({ op: 'move', scope, page: folder.id, parent: target.id } as never),
    ).rejects.toThrow(/access/);
    expect(await store.getPage({ id: folder.id, read: 'all' })).toEqual(folder);
  });
  it('drops prior visibility when a page moves under a narrower ancestor', async () => {
    const { read, kb, target, scope, editor, store } = await fixture();
    const issued = await editor.readScopeFor([scope]);
    expect(await store.getPage({ id: target.id, read: issued })).toMatchObject({ id: target.id });
    await expect(read(target.id)).resolves.toMatchObject({ page: { id: target.id } });
    await kb.movePage({ scope, path: 'target', parent: 'folder/private' });
    expect(await store.getPage({ id: target.id, read: issued })).toBeNull();
    await expect(read(target.id)).rejects.toThrow(/not found/);
  });
  it.each(['destination', 'child', 'new child'])('rejects a concurrent change to the %s', async kind => {
    const { kb, store, scope, folder } = await fixture();
    const move = store.movePage.bind(store);
    vi.spyOn(store, 'movePage').mockImplementationOnce(async input => {
      const path = kind === 'destination' ? 'target' : kind === 'child' ? 'folder/private/child' : 'folder/new';
      await kb.upsertPage({ scope, path, name: 'Changed', body: 'updated' });
      return move(input);
    });
    await expect(kb.movePage({ scope, path: 'folder', parent: 'target' })).rejects.toMatchObject({
      name: 'KnowledgeConflictError',
    });
    expect(await store.getPage({ id: folder.id, read: 'all' })).toEqual(folder);
  });
  it('refuses scoped counts on a protected tree before reporting an expected size', async () => {
    const { change, folder } = await fixture();
    const args = { op: 'delete', page: folder.id };
    await expect(change(args)).rejects.toThrow(/atomic protected subtree deletion/);
    await expect(change({ ...args, withChildren: true, expectedPages: 1 })).rejects.toThrow(
      /atomic protected subtree deletion/,
    );
  });
  it('checks the outside ancestor in each native bulk delete', async () => {
    const { kb, store, scope } = await fixture();
    const { page } = await kb.upsertPage({ scope, path: 'target/root', name: 'Root' });
    const { page: leaf } = await kb.upsertPage({ scope, path: 'target/root/leaf', name: 'Leaf' });
    const remove = store.deletePage.bind(store);
    vi.spyOn(store, 'deletePage').mockImplementationOnce(async input => {
      await store.updatePage({
        id: page.parentId!,
        expectedVersion: 1,
        body: 'different',
        provenance: { author: 'host' },
      });
      return remove(input);
    });
    await expect(kb.removePage({ id: page.id, withChildren: true, expectedPages: 2 })).rejects.toMatchObject({
      name: 'KnowledgeConflictError',
    });
    expect(await store.getPage({ id: leaf.id, read: 'all' })).toEqual(leaf);
  });
  it('refuses a protected bulk delete before removing any children', async () => {
    const { kb, store, folder, child } = await fixture();
    await expect(kb.removePage({ id: folder.id, withChildren: true, expectedPages: 3 })).rejects.toThrow(
      /atomic protected subtree/,
    );
    expect(await store.getPage({ id: child.id, read: 'all' })).toEqual(child);
  });
  it('conflicts if the source ancestor changes before a leaf delete', async () => {
    const { kb, store, child, scope } = await fixture();
    const remove = store.deletePage.bind(store);
    vi.spyOn(store, 'deletePage').mockImplementationOnce(async input => {
      await kb.upsertPage({ scope, path: 'folder', name: 'Changed' });
      return remove(input);
    });
    await expect(kb.removePage({ id: child.id })).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    expect(await store.getPage({ id: child.id, read: 'all' })).toEqual(child);
  });
  it('conflicts if a merge target changes before placement', async () => {
    const { kb, store, scope, target, change, folder } = await fixture();
    const merge = store.mergePages.bind(store);
    vi.spyOn(store, 'mergePages').mockImplementationOnce(async input => {
      await kb.upsertPage({ scope, path: 'target', name: 'Changed' });
      return merge(input);
    });
    await expect(change({ op: 'merge', page: folder.id, into: target.id })).rejects.toMatchObject({
      name: 'KnowledgeConflictError',
    });
    expect(await store.getPage({ id: folder.id, read: 'all' })).toEqual(folder);
  });
  it('refuses a protected move without adapter enforcement', async () => {
    const { store, kb, scope } = await fixture();
    vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...store.getCapabilities(), pagePlacementGuard: false });
    await expect(kb.movePage({ scope, path: 'target', parent: 'folder/private' })).rejects.toThrow(
      /atomic page placement/,
    );
  });
});
