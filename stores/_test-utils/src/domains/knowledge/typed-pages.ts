import type { KnowledgeStorage } from '@mastra/core/storage';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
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
