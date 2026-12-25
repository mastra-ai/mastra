import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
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
    const bound = (schema: string, revision: string, properties: Record<string, unknown> = { count: 1 }) => ({
      schema,
      type: 'issue',
      properties,
      schemaBinding: {
        name: schema,
        version: 1 as const,
        revision,
        fingerprint: `${schema}-${revision}`,
        typeId: `${schema}:issue`,
        strict: true,
      },
    });
    const updates = async (store: KnowledgeStorage, pageId: string) =>
      (await store.listPageActivity({ pageId, read: 'all', limit: 50 })).events.filter(
        event => event.action === 'page-updated',
      );

    it('lists the live pages of one schema in batches', async () => {
      const { store, parentId } = await setup();
      const create = (name: string, record?: ReturnType<typeof bound>) =>
        store.createPage({ parentId, name, provenance, record });
      const tickets = [];
      for (let i = 0; i < 5; i++) tickets.push(await create(`Ticket ${i}`, bound('tickets', i % 2 ? 'r1' : 'r2')));
      await create('Other', bound('other', 'r1', { schema: 'tickets', '"schema":"tickets"': true }));
      await create('Plain');
      const gone = tickets.pop()!;
      await store.deletePage({ id: gone.id, expectedVersion: 1, deletedBy: provenance.author });

      const listed = [];
      for (let after: string | undefined; ;) {
        const batch = await store.listPagesBySchema!({ schema: 'tickets', after, limit: 3 });
        if (!batch.length) break;
        expect(batch.length).toBeLessThanOrEqual(3);
        listed.push(...batch);
        after = batch.at(-1)!.id;
      }
      const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);
      expect(new Set(listed.map(page => page.id)).size).toBe(listed.length);
      expect(listed.sort(byId)).toEqual(tickets.sort(byId));
      expect(await store.listPagesBySchema!({ schema: 'missing', limit: 3 })).toEqual([]);
    });

    it.each([
      ['a NUL character', '\u0000'],
      ['half of a surrogate pair', '\ud800'],
    ])('lists the pages of a schema when a page holds %s', async (_, text) => {
      const { store, parentId } = await setup();
      const create = (name: string, record: ReturnType<typeof bound>) =>
        store.createPage({ parentId, name, provenance, record });
      const ticket = await create('Ticket', bound('tickets', 'r1', { note: text }));
      // These name the schema in a value, so a batch can hold rows that turn out not to match.
      for (let i = 0; i < 3; i++) await create(`Other ${i}`, bound('other', 'r1', { note: text, about: 'tickets' }));
      const plain = await create('Second ticket', bound('tickets', 'r1'));
      const listed = await store.listPagesBySchema!({ schema: 'tickets', limit: 2 });
      expect(new Set(listed.map(page => page.id))).toEqual(new Set([ticket.id, plain.id]));
      expect(listed.find(page => page.id === ticket.id)!.properties).toEqual({ note: text });
    });

    it('replaces the record of one page, and changes nothing else when quiet', async () => {
      const { store, read, parentId } = await setup();
      const page = await store.createPage({
        parentId,
        name: 'Ticket',
        body: 'text',
        provenance,
        record: bound('tickets', 'r1'),
      });
      const mover = { author: 'mover' };
      const quiet = await store.replacePageRecord!({
        id: page.id,
        expectedVersion: 1,
        record: bound('tickets', 'r2'),
        provenance: mover,
        quiet: true,
      });
      expect(quiet).toEqual({ ...page, ...bound('tickets', 'r2'), version: 2 });
      expect(await read(page.id)).toEqual(quiet);
      expect(await updates(store, page.id)).toEqual([]);

      const converted = await store.replacePageRecord!({
        id: page.id,
        expectedVersion: 2,
        record: bound('tickets', 'r3', { count: 100 }),
        provenance: mover,
      });
      expect(converted).toMatchObject({ ...bound('tickets', 'r3', { count: 100 }), body: 'text', version: 3 });
      expect(converted.updatedBy).toMatchObject(mover);
      expect(await updates(store, page.id)).toHaveLength(1);
    });

    it('drops the properties a replacing record leaves out', async () => {
      const { store, read, parentId } = await setup();
      const page = await store.createPage({ parentId, name: 'Ticket', provenance, record: bound('tickets', 'r1') });
      const { properties: _, ...record } = bound('tickets', 'r2');
      await store.replacePageRecord!({ id: page.id, expectedVersion: 1, record, provenance });
      const replaced = await read(page.id);
      expect(replaced!.schemaBinding).toEqual(record.schemaBinding);
      expect(replaced!.properties).toBeUndefined();
    });

    it('refuses to replace a record from an old version, or with another schema, type or none', async () => {
      const { store, ordinary, read, parentId } = await setup();
      const record = bound('tickets', 'r1');
      const page = await store.createPage({ parentId, name: 'Ticket', provenance, record });
      const replace = (id: string, next: Record<string, unknown>, expectedVersion = 1) =>
        store.replacePageRecord!({ id, expectedVersion, record: next, provenance });
      await expect(replace(page.id, bound('tickets', 'r2'), 2)).rejects.toThrow(KnowledgeConflictError);
      const { schemaBinding: _, ...unbound } = record;
      for (const next of [bound('other', 'r1'), { ...record, type: 'note' }, unbound, {}])
        await expect(replace(page.id, next)).rejects.toThrow(/binding/);
      await expect(replace(ordinary.id, record)).rejects.toThrow(/binding/);
      // A normal edit still can't change the definition.
      await expect(
        store.updatePage({ id: page.id, expectedVersion: 1, provenance, record: bound('tickets', 'r2') }),
      ).rejects.toThrow(/binding/);
      expect(await read(page.id)).toEqual(page);
      expect(await read(ordinary.id)).toEqual(ordinary);
    });

    it('writes page records in a batch, and refuses a batched update that would drop one', async () => {
      const { store, ordinary, read, parentId } = await setup();
      if (!store.applyPageWrites) return;
      expect(store.getCapabilities().supportsBatchedPageRecords).toBe(true);
      const record = { type: 'issue', properties: { status: 'open', 'a.b': null } };
      const typed = await store.createPage({ parentId, name: 'Typed', provenance, record });
      const create = (id: string, position: string) => ({
        op: 'create' as const,
        id,
        scopeId: parentId,
        parentId,
        name: id,
        position,
        depth: 1,
        provenance,
      });
      await store.applyPageWrites({
        writes: [
          { ...create('batch-typed', 'x1'), record },
          create('batch-plain', 'x2'),
          {
            op: 'update',
            id: typed.id,
            scopeId: parentId,
            expectedVersion: 1,
            body: 'edited',
            provenance,
            record: { ...record, properties: { status: 'closed' } },
          },
          { op: 'update', id: ordinary.id, scopeId: parentId, expectedVersion: 1, body: 'edited', provenance },
        ],
      });
      expect(await read('batch-typed')).toMatchObject({ ...record, version: 1 });
      const plain = await read('batch-plain');
      expect(plain).toMatchObject({ name: 'batch-plain' });
      expect(plain).not.toHaveProperty('properties');
      expect(await read(typed.id)).toMatchObject({ type: 'issue', properties: { status: 'closed' }, version: 2 });
      expect(await read(ordinary.id)).toMatchObject({ body: 'edited' });
      await store.applyPageWrites({
        writes: [
          {
            op: 'move',
            id: 'batch-typed',
            fromScopeId: parentId,
            scopeId: parentId,
            parentId: ordinary.id,
            expectedVersion: 1,
            depth: 2,
            position: 'a0',
            provenance,
            record,
          },
        ],
      });
      expect(await read('batch-typed')).toMatchObject({ ...record, parentId: ordinary.id, version: 2 });
      // An older Core sends no records: a strict collection stays closed to its batches.
      const queue = await store.createPage({
        parentId,
        name: 'Queue',
        provenance,
        record: { requireStrictPages: true },
      });
      await expect(
        store.applyPageWrites({ writes: [{ ...create('stray', 'a0'), parentId: queue.id, depth: 2 }] }),
      ).rejects.toThrow();
      expect(await read('stray')).toBeNull();
    });
    describe.each([
      ['a NUL character', '\u0000', '\\u0000'],
      ['half of a surrogate pair', '\ud800', '\\ud800'],
    ])('when a page property holds %s', (_, odd, escaped) => {
      const read = { addresses: ['docs:books'], prefixes: [], children: [] };

      it('finds other pages by their properties', async () => {
        const { store, parentId } = await setup();
        const create = (name: string, properties: Record<string, unknown>) =>
          store.createPage({ parentId, name, body: 'needle', provenance, record: { properties } });
        await create('Odd', { status: 'closed', note: `a${odd}b` });
        const open = await create('Open', { status: 'open' });
        const input = { read, properties: { status: 'open' } };
        expect((await store.listPages(input)).pages.map(page => page.id)).toEqual([open.id]);
        expect((await store.searchPages({ ...input, query: 'needle' })).map(hit => hit.page.id)).toEqual([open.id]);
      });

      it('finds that page by the exact text', async () => {
        const { store, parentId } = await setup();
        const create = (name: string, properties: Record<string, unknown>) =>
          store.createPage({ parentId, name, body: 'needle', provenance, record: { properties } });
        const page = await create('Odd', { note: `a${odd}b` });
        // The last two are what a lossy replacement or a broken escape would turn the text into.
        for (const note of [`a${odd}c`, 'a', 'ab', 'a\ufffdb', `a${escaped}b`]) await create('Other', { note });
        const find = async (note: string) => {
          const input = { read, properties: { note } };
          const listed = (await store.listPages(input)).pages.map(page => page.id);
          expect((await store.searchPages({ ...input, query: 'needle' })).map(hit => hit.page.id)).toEqual(listed);
          return listed;
        };
        expect(await find(`a${odd}b`)).toEqual([page.id]);
        expect(await find(`a${escaped}b`)).toHaveLength(1);
        const slash = await create('Slash', { note: `\\${odd}` });
        expect(await find(`\\${odd}`)).toEqual([slash.id]);
        const two = await create('Two', { note: `${odd}${odd}` });
        expect(await find(`${odd}${odd}`)).toEqual([two.id]);
        expect(await find(`a${odd}d`)).toEqual([]);
      });

      it('saves pages under it in a batch', async () => {
        const { store, read, parentId } = await setup();
        if (!store.applyPageWrites) return;
        const record = { properties: { note: odd } };
        const parent = await store.createPage({ parentId, name: 'Odd', provenance, record });
        await store.applyPageWrites({
          writes: [
            {
              op: 'create',
              id: 'under-odd',
              scopeId: parentId,
              parentId: parent.id,
              name: 'Child',
              depth: 2,
              position: 'a0',
              provenance,
            },
          ],
        });
        expect(await read('under-odd')).toMatchObject({ parentId: parent.id });
      });
    });

    it('tells apart property texts that differ only in how an odd character is written', async () => {
      const { store, parentId } = await setup();
      const read = { addresses: ['docs:books'], prefixes: [], children: [] };
      // Stores may stand in for a character their JSON parser refuses, so each stand-in is here as real text too.
      const notes = ['\u0000', '\\u0000', '\uf8ff0000', '\uf8fff8ff0000', '\u00010000', '\u000100010000', '\\u00010000']
        .concat(['\ud800', '\\ud800', '\uf8ffd800', '\u0001d800', '\uf8ff', '\uf8fff8ff', '\u0001', '\u00010001'])
        .map(text => `a${text}b`)
        .concat(['C:\\udb12x', 'C:\\\udb12x', 'C:\udb12x', 'C:\uf8ffdb12x', 'C:\\\uf8ffdb12x', 'C:\u0001db12x']);
      const ids = new Map<string, string>();
      for (const note of notes) {
        const record = { properties: { note } };
        const page = await store.createPage({ parentId, name: 'Odd', body: 'needle', provenance, record });
        ids.set(note, page.id);
      }
      for (const [note, id] of ids) {
        const input = { read, properties: { note } };
        expect((await store.listPages(input)).pages.map(page => page.id)).toEqual([id]);
        expect((await store.searchPages({ ...input, query: 'needle' })).map(hit => hit.page.id)).toEqual([id]);
      }
    });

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
    it('edits and moves a page saved before an optional property was added, without rebinding it', async () => {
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
      const open = (books: KnowledgePropertySchema) =>
        new Knowledge({
          storage,
          scopes: { ...knowledgeMemoryScopes(), 'docs:$id': {} },
          propertySchemas: { books },
        });
      const { page } = await open(before).upsertPage({ ...at('story'), ...facts });
      const knowledge = open(after);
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
