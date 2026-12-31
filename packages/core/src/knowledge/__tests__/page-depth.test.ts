import { expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { knowledgePageRefs } from '../page-refs';
import { KnowledgeScopeRuntime } from '../scope-runtime';

async function setup() {
  const store = await new InMemoryStore().getStore('knowledge');
  if (!store) throw new Error('Missing Knowledge store');
  const provenance = { author: 'host' };
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance,
  });
  const root = await store.createPage({ parentId: scope.id, key: 'docs', name: 'Docs', provenance });
  const parent = await store.createPage({ parentId: root.id, key: 'api', name: 'API', provenance });
  const leaf = await store.createPage({ parentId: parent.id, key: 'read', name: 'Read', provenance });
  return { store, scope, parent, leaf };
}

it('checks a nested template with one parent read', async () => {
  const { store, leaf } = await setup();
  const runtime = new KnowledgeScopeRuntime(
    {
      'org:$orgId': {
        access: [{ principal: 'self', role: 'owner' }],
        pages: [
          { key: 'docs', name: 'Docs', pages: [{ key: 'api', name: 'API', pages: [{ key: 'read', name: 'Read' }] }] },
        ],
      },
    },
    async () => store,
    vi.fn(),
  );
  const parents = vi.spyOn(store, 'getPageParents');
  const single = vi.spyOn(store, 'getPage');
  expect(await runtime.templatePageRef(leaf)).toBe('org:acme#docs/api/read');
  expect(parents).toHaveBeenCalledTimes(1);
  expect(single).not.toHaveBeenCalled();
});

it('loads missing ref ancestors together and keeps deleted ancestors out of paths', async () => {
  const { store, scope, parent, leaf } = await setup();
  const chains = vi.spyOn(store, 'getPageChains');
  const levels = vi.spyOn(store, 'getPages');
  const read = { addresses: ['org:acme'], prefixes: [], children: [] };
  const { refs } = await knowledgePageRefs(store, read, [parent, leaf]);
  expect(refs.get(leaf.id)).toBe('org:acme#docs/api/read');
  expect(refs.get(parent.id)).toBe('org:acme#docs/api');
  expect(chains).toHaveBeenCalledTimes(1);
  expect(levels).not.toHaveBeenCalled();
  await store.deletePage({ id: leaf.id, expectedVersion: leaf.version, deletedBy: 'host' });
  await store.deletePage({ id: parent.id, expectedVersion: parent.version, deletedBy: 'host' });
  const result = await knowledgePageRefs(store, read, [leaf]);
  expect(result.refs.get(leaf.id)).toBe(leaf.id);
  expect(result.scopes.get(scope.id)).toBe(scope.address);
});
