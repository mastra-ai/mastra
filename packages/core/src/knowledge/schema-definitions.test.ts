import { describe, expect, it, vi } from 'vitest';
import type { KnowledgePropertySchema } from '../storage/domains/knowledge';
import { InMemoryStore } from '../storage/mock';
import { KnowledgeImporter } from './importers';
import type { KnowledgeImporterContext } from './importers';
import { Knowledge } from './index';

const define = (properties: Record<string, { type: 'string' }>): KnowledgePropertySchema => ({
  types: { book: { propertiesSchema: { type: 'object', properties } } },
});
const first = define({ title: { type: 'string' } });
const second = define({ title: { type: 'string' }, region: { type: 'string' } });
const facts = { schema: 'books', type: 'book', properties: { title: 'Dune' } };

describe('a schema that changes while a page is being saved', () => {
  /** Every read of the stored schemas finds a different definition from the read before it. */
  async function changing(name: string) {
    const storage = new InMemoryStore();
    const store = (await storage.getStore('knowledge'))!;
    let reads = 0;
    vi.spyOn(store, 'getSchemas').mockImplementation(async () => ({ [name]: reads++ % 2 ? second : first }));
    return { storage, store };
  }

  it('stores the definition the page was checked against', async () => {
    const { storage, store } = await changing('books');
    const knowledge = new Knowledge({ storage, scopes: { 'docs:$id': {} } });
    const { page } = await knowledge.upsertPage({ scope: 'docs:acme', path: 'dune', name: 'Dune', ...facts });
    const { name, fingerprint } = page.schemaBinding!;
    expect(await store.getSchemaDefinition!({ name, fingerprint })).not.toBeNull();
  });

  it('stores the definition an imported page was checked against', async () => {
    const { storage, store } = await changing('books/books');
    class Books extends KnowledgeImporter({ id: 'books', label: 'Books', propertySchemas: { books: first } }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        await ctx.items.upsert({ sourceId: 'dune', title: 'Dune', body: '', ...facts });
      }
    }
    const knowledge = new Knowledge({
      storage,
      scopes: { 'docs:$id': {} },
      importers: [new Books({ id: 'b1', target: 'docs:acme#library' })],
    });
    expect(await knowledge.importers!.run('b1')).toMatchObject({ outcome: 'succeeded', counts: { created: 1 } });
    const node = await store.importers!.getNode('b1', 'dune');
    const page = await store.getPage({ id: node!.pageId!, read: 'all' });
    const { name, fingerprint } = page!.schemaBinding!;
    expect(await store.getSchemaDefinition!({ name, fingerprint })).not.toBeNull();
  });
});
