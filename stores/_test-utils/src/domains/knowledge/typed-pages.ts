import { Knowledge, knowledgeMemoryScopes, validateKnowledgePageRecord } from '@mastra/core/knowledge';
import type { KnowledgePropertySchema, KnowledgeStorage } from '@mastra/core/storage';
import {
  KnowledgeConflictError,
  KnowledgeUnsupportedCapabilityError,
  MastraCompositeStore,
} from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

export function createKnowledgeTypedPageTests(
  createStore: () => Promise<KnowledgeStorage> | KnowledgeStorage,
  beforeCompetingWrites?: () => void,
) {
  describe('structured page storage', () => {
    const provenance = { author: 'host' };
    async function setup() {
      const store = await createStore();
      await store.init();
      await store.dangerouslyClearAll();
      expect(store.getCapabilities().pageRecordsV1).toBe(true);
      const { scope } = await store.materializeScope({
        address: 'docs:books',
        declaration: 'docs:$id',
        name: 'Books',
        provenance,
      });
      const ordinary = await store.createPage({ parentId: scope.id, name: 'Notes', body: 'legacy', provenance });
      await store.init();
      const read = (id: string) => store.getPage({ id, read: 'all' });
      expect(await read(ordinary.id)).toEqual(ordinary);
      return { store, ordinary, read, parentId: scope.id };
    }
    it('filters readable pages and their notes by exact properties before ranking and pagination', async () => {
      const { store, parentId } = await setup();
      const properties = { status: 'open', threadId: 't1', 'a.b': false, due: null };
      const read = { addresses: ['docs:books'], prefixes: [], children: [] };
      const other = await store.materializeScope({
        address: 'docs:hidden',
        declaration: 'docs:$id',
        name: 'Hidden',
        provenance,
      });
      const create = (name: string, values: Record<string, unknown>, parent = parentId) =>
        store.createPage({ parentId: parent, name, body: 'needle', provenance, record: { properties: values } });
      await create('A', { ...properties, 'a.b': 0 });
      await create('B', { status: 'open', threadId: 't1', 'a.b': false });
      await create('C', { ...properties, threadId: 't2' });
      await create('D', { ...properties, status: ['open'] });
      await create('E', properties, other.scope.id);
      const first = await create('F', properties);
      const second = await create('G', { ...properties, extra: true });
      const list = await store.listPages({ read, properties, limit: 1 });
      expect(list.pages.map(p => p.id)).toEqual([first.id]);
      expect(list.nextCursor).toBeTruthy();
      expect((await store.listPages({ read, properties, cursor: list.nextCursor })).pages.map(p => p.id)).toEqual([
        second.id,
      ]);
      const note = (pageId: string) =>
        store.addNote({ pageId, text: 'annotation', mentions: [], stampScopeIds: [parentId], provenance });
      await note(first.id);
      await note((await create('H', { ...properties, status: 'closed' })).id);
      const search = async (query: string) =>
        (await store.searchPages({ query, read, properties })).map(hit => hit.page.id).sort();
      expect(await search('needle')).toEqual([first.id, second.id].sort());
      expect(await search('annotation')).toEqual([first.id]);
      expect(await search('')).toEqual([first.id, second.id].sort());
      expect(await store.searchPages({ query: 'needle', read, properties, scopeIds: [] })).toEqual([]);
      await expect(store.listPages({ read, properties: { cost: NaN } })).rejects.toThrow(RangeError);
      await expect(store.searchPages({ read, query: 'needle', properties: { cost: Infinity } })).rejects.toThrow(
        RangeError,
      );
    });
    it('keeps ordinary and structured rows distinct and replaces facts at one version', async () => {
      const { store, ordinary, read, parentId } = await setup();
      const record = { type: 'book', properties: { tags: ['fiction'], price: 0 } };
      const book = await store.createPage({ parentId, name: 'Story', record, provenance });
      expect(book).toMatchObject(record);
      record.properties.tags.push('changed');
      expect((await read(book.id))?.properties).toEqual({ tags: ['fiction'], price: 0 });
      const edit = { id: book.id, expectedVersion: book.version, provenance };
      const updated = await store.updatePage({ ...edit, record: { type: 'book', properties: { title: 'New' } } });
      expect(updated.properties).toEqual({ title: 'New' });
      await expect(store.updatePage({ ...edit, record })).rejects.toBeInstanceOf(KnowledgeConflictError);
      expect(await read(book.id)).toEqual(updated);
      const moved = await store.movePage({
        id: book.id,
        parentId: ordinary.id,
        expectedVersion: updated.version,
        record: { type: 'book', properties: updated.properties },
        provenance,
      });
      expect(await read(book.id)).toMatchObject({
        parentId: ordinary.id,
        version: moved.version,
        properties: { title: 'New' },
      });
      expect(await read(ordinary.id)).not.toHaveProperty('properties');
    });
    it('edits and moves a page bound to a known earlier definition without rebinding it', async () => {
      const { store } = await setup();
      const define = (properties: Record<string, { type: 'number' | 'string' }>): KnowledgePropertySchema => ({
        strict: true,
        revision: 'v1',
        types: { book: { propertiesSchema: { type: 'object', properties, required: ['price'] } } },
      });
      const facts = { schema: 'books', type: 'book', properties: { price: 1 } };
      const before = define({ price: { type: 'number' } });
      const after = define({ price: { type: 'number' }, note: { type: 'string' } });
      const storage = new MastraCompositeStore({ id: 'typed-pages', domains: { knowledge: store } });
      const at = (path: string) => ({ scope: 'org:acme', path, name: path });
      const open = (
        config: Pick<ConstructorParameters<typeof Knowledge>[0], 'propertySchemas' | 'schemaPredecessors'>,
      ) => new Knowledge({ storage, scopes: { ...knowledgeMemoryScopes(), 'docs:$id': {} }, ...config });
      const { page } = await open({ propertySchemas: { books: before } }).upsertPage({ ...at('story'), ...facts });
      const fresh = await validateKnowledgePageRecord({
        storage: store,
        propertySchemas: { books: after },
        input: facts,
      });
      const known = { books: { current: fresh!.schemaBinding!.fingerprint, bindings: [page.schemaBinding!] } };
      await expect(
        open({ propertySchemas: { books: after } }).upsertPage({ ...at('story'), body: 'refused' }),
      ).rejects.toThrow(/pinned definition/);
      const knowledge = open({ propertySchemas: { books: after }, schemaPredecessors: known });
      const { page: edited } = await knowledge.upsertPage({
        ...at('story'),
        properties: { price: 2, note: 'signed' },
        expected: { id: page.id, version: page.version },
      });
      await knowledge.upsertPage({ ...at('reviewed'), requireStrictPages: true });
      const moved = await knowledge.movePage({ scope: 'org:acme', path: 'story', parent: 'reviewed' });
      expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({
        parentId: moved.parentId,
        version: edited.version + 1,
        properties: { price: 2, note: 'signed' },
        schemaBinding: page.schemaBinding,
      });
    });
    it('accepts only one competing replacement at a shared version', async () => {
      const { store, parentId, read } = await setup();
      const book = await store.createPage({
        parentId,
        name: 'Story',
        record: { properties: { revision: 0 } },
        provenance,
      });
      beforeCompetingWrites?.();
      const edits = await Promise.allSettled(
        [1, 2].map(revision =>
          store.updatePage({
            id: book.id,
            expectedVersion: book.version,
            record: { properties: { revision } },
            provenance,
          }),
        ),
      );
      expect(edits.filter(edit => edit.status === 'rejected')).toMatchObject([
        { reason: expect.any(KnowledgeConflictError) },
      ]);
      const winner = edits.findIndex(edit => edit.status === 'fulfilled');
      expect(await read(book.id)).toMatchObject({ version: book.version + 1, properties: { revision: winner + 1 } });
    });
    it('refuses invalid placement and merge without mutating either page', async () => {
      const { store, ordinary, read, parentId } = await setup();
      const collection = await store.createPage({
        parentId,
        name: 'Reviewed',
        record: { requireStrictPages: true },
        provenance,
      });
      await expect(store.createPage({ parentId: collection.id, name: 'Invalid', provenance })).rejects.toThrow(
        /strict page schema/,
      );
      await expect(
        store.movePage({ id: ordinary.id, expectedVersion: ordinary.version, parentId: collection.id, provenance }),
      ).rejects.toThrow(/strict page schema/);
      await expect(
        store.mergePages({
          sourceId: ordinary.id,
          sourceVersion: ordinary.version,
          targetId: collection.id,
          provenance,
        }),
      ).rejects.toThrow(/structured pages/);
      if (store.applyPageWrites) {
        await expect(
          store.applyPageWrites({
            writes: [
              {
                op: 'update',
                id: ordinary.id,
                scopeId: parentId,
                expectedVersion: ordinary.version,
                body: 'must roll back',
                provenance,
              },
              {
                op: 'create',
                id: 'rejected-child',
                scopeId: parentId,
                parentId: collection.id,
                depth: 2,
                position: 'a0',
                name: 'Invalid',
                provenance,
              },
            ],
          }),
        ).rejects.toThrow(/conflict|placement|sequence/i);
        expect(await read('rejected-child')).toBeNull();
      }
      expect(await read(ordinary.id)).toEqual(ordinary);
      expect(await read(collection.id)).toEqual(collection);
      if (!store.sequences?.saveImporterSchemas)
        await expect(store.saveImporterSchemas({ importer: 'books', propertySchemas: {} })).rejects.toBeInstanceOf(
          KnowledgeUnsupportedCapabilityError,
        );
    });
  });
}
