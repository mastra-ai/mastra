import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext } from '@mastra/core/knowledge';
import type { KnowledgePropertySchema, KnowledgeStorage } from '@mastra/core/storage';
import { MastraCompositeStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

/** Save through the public API on an already-open store with restricted grants. */
export async function saveKnowledgeDefinitionPage(store: KnowledgeStorage, path: string) {
  const books = { types: { book: { propertiesSchema: { type: 'object' as const, properties: {} } } } };
  const knowledge = new Knowledge({
    storage: new MastraCompositeStore({ id: 'definitions-role', disableInit: true, domains: { knowledge: store } }),
    scopes: { 'docs:$id': {} },
    propertySchemas: { books },
  });
  const { page } = await knowledge.upsertPage({
    scope: 'docs:acme',
    path,
    name: path,
    schema: 'books',
    type: 'book',
    properties: {},
  });
  expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({ id: page.id });
  const { name, fingerprint } = page.schemaBinding!;
  return store.getSchemaDefinition!({ name, fingerprint });
}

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
      expect(await store.saveSchemaDefinition!({ ...key, definition: first })).toBe(true);
      expect(await store.getSchemaDefinition!(key)).toEqual(first);
    });

    it.runIf(dropDefinitions)('opens twice concurrently while an older writer keeps saving pages', async () => {
      const store = await existing();
      const { page } = await open(store, first).upsertPage({ ...at('one'), ...facts });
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

    it.runIf(dropDefinitions)(
      'starts saving definitions right after storage is created, without a restart',
      async () => {
        const store = await existing();
        const knowledge = open(store, first);
        const { page } = await knowledge.upsertPage({ ...at('one'), ...facts });
        const key = { name: 'books', fingerprint: page.schemaBinding!.fingerprint };
        expect(await store.getSchemaDefinition!(key)).toBeNull();
        await (await createStore()).init();
        await knowledge.upsertPage({ ...at('two'), ...facts });
        expect(await store.getSchemaDefinition!(key)).toEqual(first);
      },
    );

    it('removes definitions with the pages', async () => {
      const store = await setup();
      const key = { name: 'books', fingerprint: 'f1' };
      expect(await store.saveSchemaDefinition!({ ...key, definition: first })).toBe(true);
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
        const store = await existing();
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
        await (await createStore()).init();
        const page = await run({ body: 'edited' });
        expect(page).toMatchObject({ body: 'edited', ...facts });
        const { name, fingerprint } = page.schemaBinding!;
        expect(await store.getSchemaDefinition!({ name, fingerprint })).toEqual(first);
      },
    );
  });
}
