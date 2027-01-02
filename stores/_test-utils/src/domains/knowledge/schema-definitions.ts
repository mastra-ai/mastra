import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext } from '@mastra/core/knowledge';
import type { KnowledgePropertySchema, KnowledgeStorage } from '@mastra/core/storage';
import { MastraCompositeStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

/**
 * `dropDefinitions` removes the definitions table, leaving the database as an earlier version made it.
 * Leave it out for a store that has no database.
 */
export function createKnowledgeSchemaDefinitionTests(
  createStore: () => Promise<KnowledgeStorage> | KnowledgeStorage,
  dropDefinitions?: () => Promise<unknown>,
) {
  describe('stored schema definitions', () => {
    const first: KnowledgePropertySchema = {
      types: {
        book: { propertiesSchema: { type: 'object', properties: { price: { type: 'number' } }, required: ['price'] } },
      },
    };
    const second: KnowledgePropertySchema = {
      types: {
        book: {
          propertiesSchema: {
            type: 'object',
            properties: { price: { type: 'number' }, note: { type: 'string' } },
            required: ['price'],
          },
        },
      },
    };
    const facts = { schema: 'books', type: 'book', properties: { price: 1 } };
    const at = (path: string) => ({ scope: 'docs:acme', path, name: path });

    async function setup() {
      const store = await createStore();
      await store.dangerouslyReset();
      return store;
    }
    const open = (store: KnowledgeStorage, books: KnowledgePropertySchema) =>
      new Knowledge({
        storage: new MastraCompositeStore({ id: 'schema-definitions', domains: { knowledge: store } }),
        scopes: { 'docs:$id': {} },
        propertySchemas: { books },
      });
    /** A running store with the layout from before definitions were stored. */
    async function existing() {
      const store = await setup();
      // Finish this handle's automatic startup before simulating an older database.
      await open(store, first).getStorage();
      await dropDefinitions!();
      return store;
    }

    it('keeps every definition pages were saved with', async () => {
      const store = await setup();
      const { page } = await open(store, first).upsertPage({ ...at('one'), ...facts });
      const { page: later } = await open(store, second).upsertPage({ ...at('two'), ...facts });
      const definitionOf = (binding = page.schemaBinding!) =>
        store.getSchemaDefinition!({ name: binding.name, fingerprint: binding.fingerprint });

      expect(later.schemaBinding!.fingerprint).not.toBe(page.schemaBinding!.fingerprint);
      expect(await definitionOf()).toEqual(first);
      expect(await definitionOf(later.schemaBinding)).toEqual(second);
      expect(await store.getSchemaDefinition!({ name: 'books', fingerprint: 'unknown' })).toBeNull();
    });

    it('never replaces a saved definition, also when writers save at once', async () => {
      const store = await setup();
      const key = { name: 'books', fingerprint: 'f1' };
      await Promise.all(Array.from({ length: 4 }, () => store.saveSchemaDefinition!({ ...key, definition: first })));
      await store.saveSchemaDefinition!({ ...key, definition: second });
      await store.saveSchemaDefinition!({ ...key, fingerprint: 'f2', definition: second });
      expect(await store.getSchemaDefinition!(key)).toEqual(first);
      expect(await store.getSchemaDefinition!({ ...key, fingerprint: 'f2' })).toEqual(second);
    });

    it.runIf(dropDefinitions)('adds definition storage when opening an existing database', async () => {
      const store = await existing();
      await store.init();
      const { page } = await open(store, first).upsertPage({ ...at('one'), ...facts });
      const key = { name: 'books', fingerprint: page.schemaBinding!.fingerprint };
      expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject(facts);
      await store.saveSchemaDefinition!({ ...key, definition: first });
      expect(await store.getSchemaDefinition!(key)).toEqual(first);
    });

    it.runIf(dropDefinitions)('opens twice concurrently while an older writer keeps saving pages', async () => {
      const store = await setup();
      const { page } = await open(store, first).upsertPage({ ...at('one'), ...facts });
      await dropDefinitions!();
      const other = await createStore();
      const another = await createStore();
      await Promise.all([other.init(), another.init()]);
      await other.init();

      const { page: edited } = await open(store, first).upsertPage({
        ...at('one'),
        body: 'edited',
        expected: { id: page.id, version: page.version },
      });
      const { fingerprint } = edited.schemaBinding!;
      expect(await store.getSchemaDefinition!({ name: 'books', fingerprint })).toEqual(first);
    });

    it('lists the definitions stored for one schema', async () => {
      const store = await setup();
      expect(await store.listSchemaDefinitions!({ name: 'books' })).toEqual([]);
      await store.saveSchemaDefinition!({ name: 'books', fingerprint: 'f1', definition: first });
      await store.saveSchemaDefinition!({ name: 'books', fingerprint: 'f2', definition: second });
      await store.saveSchemaDefinition!({ name: 'other', fingerprint: 'f1', definition: second });
      const listed = await store.listSchemaDefinitions!({ name: 'books' });
      expect(listed.sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1))).toEqual([
        { fingerprint: 'f1', definition: first },
        { fingerprint: 'f2', definition: second },
      ]);
    });

    it('switches revision in place only on an explicit versioned rewrite, even with identical values', async () => {
      const store = await setup();
      const old = open(store, { ...first, revision: 'r1' });
      const { page } = await old.upsertPage({ ...at('one'), ...facts });
      const child = await old.upsertPage(at('one/child'));
      const note = await old.addNote({ scope: 'docs:acme', path: 'one', text: 'keep' });
      await store.addPinAudience({ pageId: page.id, audience: ['docs:acme'], createdBy: 'host' });
      await old.upsertPage({ ...at('referrer'), body: 'See [[docs:acme#one]]' });
      const next = open(store, { ...first, revision: 'r3' });
      const input = { ...at('one'), ...facts, expected: { id: page.id, version: page.version } };
      expect((await next.upsertPage(input)).page.schemaBinding?.revision).toBe('r1');
      const rewrite = { ...input, rewrite: true };
      const result = await next.upsertPage(rewrite);
      expect(result.status).toBe('updated');
      expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({
        ...facts,
        version: page.version + 1,
        schemaBinding: { revision: 'r3' },
        parentId: page.parentId,
      });
      expect(await store.getPage({ id: child.page.id, read: 'all' })).toMatchObject({ parentId: page.id });
      expect((await store.listNotes({ pageId: page.id, read: 'all' })).notes).toMatchObject([{ id: note.id }]);
      expect((await store.listPins({ audience: 'all', read: 'all' })).pins).toMatchObject([{ pageId: page.id }]);
      expect(await store.listPageLinks({ pageIds: [page.id], read: 'all', direction: 'in' })).toHaveLength(1);
      await expect(next.upsertPage(rewrite)).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    });

    it('switches type in the same revision and removes it only with explicit null', async () => {
      const store = await setup();
      const knowledge = open(store, {
        revision: 'r1',
        types: {
          ...first.types,
          review: {
            propertiesSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          },
        },
      });
      const { page } = await knowledge.upsertPage({ ...at('one'), ...facts });
      const write = {
        ...at('one'),
        schema: 'books',
        expected: { id: page.id, version: page.version },
        rewrite: true,
        properties: { text: 'ok' },
      };
      await expect(knowledge.upsertPage(write)).rejects.toThrow(/type/);
      await expect(knowledge.upsertPage({ ...write, type: 'review', properties: {} })).rejects.toThrow(/text/);
      const { page: review } = await knowledge.upsertPage({ ...write, type: 'review' });
      expect(review.properties).toEqual({ text: 'ok' });
      expect(review.schemaBinding?.typeId).toBe('books:review');
      await knowledge.upsertPage({
        ...write,
        type: null,
        properties: {},
        clear: ['text'],
        expected: { id: review.id, version: review.version },
      });
      const result = await store.getPage({ id: page.id, read: 'all' });
      expect(result?.type).toBeUndefined();
      expect(result?.properties).toEqual({});
      expect(result?.schemaBinding?.typeId).toBeNull();
    });

    it('keeps flexible extras but rejects them under a strict target', async () => {
      const store = await setup();
      const { page } = await open(store, { ...first, revision: 'r1' }).upsertPage({ ...at('one'), ...facts });
      const input = { ...at('one'), ...facts, properties: { price: 2, extra: 'ok' }, expected: page, rewrite: true };
      await expect(open(store, { ...first, revision: 'r2', strict: true }).upsertPage(input)).rejects.toThrow(/extra/);
      expect((await open(store, { ...first, revision: 'r3' }).upsertPage(input)).page.properties).toEqual(
        input.properties,
      );
    });
    it('does not increment the version when a stored binding omits its absent revision', async () => {
      const app = open(await setup(), first);
      const { page } = await app.upsertPage({ ...at('one'), ...facts });
      const saved = await app.upsertPage({ ...at('one'), ...facts, expected: page, rewrite: true });
      expect(saved.status).toBe('unchanged');
      expect(saved.page.version).toBe(page.version);
    });
    it('requires explicit clearing of a populated target optional property', async () => {
      const store = await setup();
      const { page } = await open(store, { ...second, revision: 'r1' }).upsertPage({
        ...at('one'),
        ...facts,
        properties: { price: 1, note: 'keep' },
      });
      const next = open(store, { ...second, revision: 'r3' });
      const rewrite = { ...at('one'), ...facts, rewrite: true, expected: { id: page.id, version: page.version } };
      await expect(next.upsertPage(rewrite)).rejects.toThrow(/note/);
      const cleared = { ...rewrite, clear: ['note'] };
      expect((await next.upsertPage(cleared)).page.properties).toEqual({ price: 1 });
    });

    it('keeps pages on an earlier revision editable by their own definitions', async () => {
      const store = await setup();
      const revised = (revision: string, definition: KnowledgePropertySchema) => ({
        strict: true,
        revision,
        ...definition,
      });
      const { page } = await open(store, revised('r1', first)).upsertPage({ ...at('one'), ...facts });
      // The page's first definition doesn't list `note`; a later one with the same revision does.
      const { page: noted } = await open(store, revised('r1', second)).upsertPage({
        ...at('one'),
        properties: { price: 1, note: 'kept' },
        expected: { id: page.id, version: page.version },
      });
      const third: KnowledgePropertySchema = {
        types: {
          book: { propertiesSchema: { type: 'object', properties: { isbn: { type: 'string' } }, required: ['isbn'] } },
        },
      };
      const knowledge = open(store, revised('r2', third));
      const { page: edited } = await knowledge.upsertPage({ ...at('one'), body: 'edited' });
      expect(edited).toMatchObject({
        body: 'edited',
        properties: { price: 1, note: 'kept' },
        schemaBinding: noted.schemaBinding,
      });
      const { page: created } = await knowledge.upsertPage({ ...at('two'), ...facts, properties: { isbn: '1' } });
      expect(created.schemaBinding!.revision).toBe('r2');
      await expect(
        knowledge.upsertPage({
          ...at('one'),
          properties: { isbn: '1' },
          expected: { id: page.id, version: edited.version },
        }),
      ).rejects.toThrow(/isbn|price/);
    });

    it.runIf(dropDefinitions)(
      'keeps pages on an earlier revision read-only in a database without stored definitions',
      async () => {
        const store = await setup();
        const { page } = await open(store, { ...first, revision: 'r1' }).upsertPage({ ...at('one'), ...facts });
        await dropDefinitions!();
        await store.init();
        expect(await store.listSchemaDefinitions!({ name: 'books' })).toEqual([]);
        await expect(
          open(store, { ...first, revision: 'r2' }).upsertPage({ ...at('one'), body: 'edited' }),
        ).rejects.toThrow(/definition/);
        expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject(facts);
      },
    );

    describe('an importer that declares a new revision', () => {
      const save = (store: KnowledgeStorage, books: KnowledgePropertySchema) =>
        store.saveImporterSchemas({ importer: 'shop', propertySchemas: { books } });
      const third: KnowledgePropertySchema = {
        strict: true,
        revision: 'r2',
        types: {
          book: { propertiesSchema: { type: 'object', properties: { isbn: { type: 'string' } }, required: ['isbn'] } },
        },
      };

      it('takes the revision and keeps the earlier definition, also when no page was saved with it', async ({
        skip,
      }) => {
        const store = await setup();
        if (!store.importers) return skip();
        const r1 = { strict: true, revision: 'r1', ...first };
        await save(store, r1);
        expect(await save(store, third)).toEqual({ saved: ['shop/books'] });
        expect((await store.getSchemas())['shop/books']).toMatchObject(third);
        expect((await store.listSchemaDefinitions!({ name: 'shop/books' })).map(entry => entry.definition)).toEqual([
          r1,
        ]);
        // An earlier version of the importer can run again.
        expect(await save(store, r1)).toEqual({ saved: ['shop/books'] });
        expect((await store.getSchemas())['shop/books']).toMatchObject(r1);
      });

      describe('that was used before', () => {
        const r1 = (properties: Record<string, { type: 'string' | 'number' }>, required: string[]) =>
          ({
            strict: true,
            revision: 'r1',
            types: { book: { propertiesSchema: { type: 'object', properties, required } } },
          }) satisfies KnowledgePropertySchema;
        const older = r1({ price: { type: 'number' } }, ['price']);
        const grown = r1({ price: { type: 'number' }, note: { type: 'string' } }, ['price']);
        async function bookOnR1(store: KnowledgeStorage) {
          await store.materializeScope({
            address: 'docs:acme',
            declaration: 'docs:$id',
            name: 'Acme',
            provenance: { author: 'host' },
          });
          const open = () =>
            new Knowledge({
              storage: new MastraCompositeStore({ id: 'schema-definitions', domains: { knowledge: store } }),
              scopes: { 'docs:$id': {} },
            });
          const dune = { ...at('dune'), name: 'Dune', author: 'ana' };
          await save(store, older);
          await save(store, grown);
          const { page } = await open().upsertPage({
            ...dune,
            schema: 'shop/books',
            type: 'book',
            properties: { price: 3, note: 'signed' },
          });
          return {
            page,
            edit: (body: string) =>
              open().upsertPage({ ...dune, body, expected: { id: page.id, version: page.version } }),
          };
        }

        it('keeps the optional properties saved under it, so its pages stay editable', async ({ skip }) => {
          const store = await setup();
          if (!store.importers) return skip();
          const { page, edit } = await bookOnR1(store);
          await save(store, third);
          await save(store, older);
          expect((await store.getSchemas())['shop/books']).toMatchObject(grown);
          const edited = await edit('from an older importer');
          expect(edited).toMatchObject({ status: 'updated', page: { properties: page.properties } });
        });

        it('is refused with another shape, and keeps the current schema', async ({ skip }) => {
          const store = await setup();
          if (!store.importers) return skip();
          const { edit } = await bookOnR1(store);
          await save(store, third);
          for (const reused of [r1({ isbn: { type: 'string' } }, ['isbn']), { ...older, strict: false }])
            await expect(save(store, reused)).rejects.toThrow(/"r1" already names another definition/);
          expect((await store.getSchemas())['shop/books']).toMatchObject(third);
          expect(await edit('still editable')).toMatchObject({ status: 'updated' });
        });
      });

      it('checks intervening revisions even if the original fingerprint is current again', async ({ skip }) => {
        const store = await setup();
        if (!store.importers) return skip();
        const r1 = { strict: true, revision: 'r1', ...first };
        await save(store, r1);
        const sequences = store.sequences!;
        const locked = sequences.saveImporterSchemas.bind(sequences);
        let passes = 0;
        const spy = vi.spyOn(sequences, 'saveImporterSchemas').mockImplementation(async input => {
          if (++passes === 2) {
            spy.mockRestore();
            await save(store, third);
            await save(store, r1);
          }
          return locked(input);
        });
        await expect(save(store, { ...r1, revision: 'r2' })).rejects.toThrow(/"r2" already names another definition/);
        expect((await store.getSchemas())['shop/books']).toMatchObject(r1);
      });

      it('keeps the current revision when reading previous definitions fails', async ({ skip }) => {
        const store = await setup();
        if (!store.importers || !dropDefinitions) return skip();
        const r1 = { strict: true, revision: 'r1', ...first };
        await save(store, r1);
        const keep = store.saveSchemaDefinition!.bind(store);
        vi.spyOn(store, 'saveSchemaDefinition').mockImplementationOnce(async input => {
          await keep(input);
          await dropDefinitions();
        });
        try {
          await expect(save(store, third)).rejects.toThrow(/mastra_knowledge_schema_definitions/);
          expect((await store.getSchemas())['shop/books']).toMatchObject(r1);
        } finally {
          await store.init();
        }
      });
    });

    it('refuses a new importer revision on a store that cannot list definitions', async ({ skip }) => {
      const store = await setup();
      if (!store.importers) return skip();
      const save = (revision: string) =>
        store.saveImporterSchemas({
          importer: 'shop',
          propertySchemas: { books: { strict: true, revision, ...first } },
        });
      await save('r1');
      Object.defineProperty(store, 'listSchemaDefinitions', { value: undefined });
      await expect(save('r2')).rejects.toThrow(/can only change its revision/);
      expect((await store.getSchemas())['shop/books']).toMatchObject({ revision: 'r1' });
    });

    it('removes definitions with the pages', async () => {
      const store = await setup();
      const key = { name: 'books', fingerprint: 'f1' };
      await store.saveSchemaDefinition!({ ...key, definition: first });
      await store.dangerouslyClearAll();
      expect(await store.getSchemaDefinition!(key)).toBeNull();
    });

    it("saves an importer's definition with its pages, also when an item is refused first", async ({ skip }) => {
      const store = await setup();
      if (!store.importers) return skip();
      class Books extends KnowledgeImporter({ id: 'books', label: 'Books', propertySchemas: { books: first } }) {
        async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          await ctx.items.upsert({ sourceId: 'bad', title: 'Bad', body: '', ...facts, properties: { price: 'free' } });
          await ctx.items.upsert({ sourceId: 'good', title: 'Good', body: '', ...facts });
        }
      }
      const knowledge = new Knowledge({
        storage: new MastraCompositeStore({ id: 'schema-definitions', domains: { knowledge: store } }),
        scopes: { 'docs:$id': {} },
        importers: [new Books({ id: 'b1', target: 'docs:acme#library' })],
      });
      expect(await knowledge.importers!.run('b1')).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 1, refused: 1 },
      });
      const node = await store.importers.getNode('b1', 'good');
      const page = await store.getPage({ id: node!.pageId!, read: 'all' });
      expect(page!.schemaBinding).toBeDefined();
      const { name, fingerprint } = page!.schemaBinding!;
      expect(await store.getSchemaDefinition!({ name, fingerprint })).toEqual(first);
    });

    it.runIf(dropDefinitions)(
      'saves the definition when an importer updates a page without naming its schema',
      async ({ skip }) => {
        const store = await setup();
        if (!store.importers) return skip();
        const run = async (item: { body: string } & Partial<typeof facts>) => {
          class Books extends KnowledgeImporter({ id: 'books', label: 'Books' }) {
            async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
              await ctx.items.upsert({ sourceId: 'dune', title: 'Dune', ...item });
            }
          }
          const knowledge = new Knowledge({
            storage: new MastraCompositeStore({ id: 'schema-definitions', domains: { knowledge: store } }),
            scopes: { 'docs:$id': {} },
            propertySchemas: { books: first },
            importers: [new Books({ id: 'b1', target: 'docs:acme#library' })],
          });
          expect(await knowledge.importers!.run('b1')).toMatchObject({
            outcome: 'succeeded',
            counts: { refused: 0 },
          });
          const node = await store.importers!.getNode('b1', 'dune');
          return (await store.getPage({ id: node!.pageId!, read: 'all' }))!;
        };
        await run({ body: '', ...facts });
        await dropDefinitions!();
        await (await createStore()).init();
        const page = await run({ body: 'edited' });
        expect(page).toMatchObject({ body: 'edited', ...facts });
        const { name, fingerprint } = page.schemaBinding!;
        expect(await store.getSchemaDefinition!({ name, fingerprint })).toEqual(first);
      },
    );
  });
}
