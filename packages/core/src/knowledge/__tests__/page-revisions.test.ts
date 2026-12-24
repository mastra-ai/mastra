import { describe, expect, it, vi } from 'vitest';
import type { KnowledgePropertySchema } from '../../storage/domains/knowledge';
import { KnowledgeConflictError } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { KnowledgeImporter } from '../importers';
import type { KnowledgeImporterContext } from '../importers';
import { Knowledge } from '../index';
import type { KnowledgeMovePagesToRevisionInput } from '../index';

const scope = 'org:acme';
const define = (revision: string | undefined, type: 'number' | 'string', required = ['price']) =>
  ({
    strict: true,
    ...(revision && { revision }),
    types: { book: { propertiesSchema: { type: 'object', properties: { price: { type } }, required } } },
  }) satisfies KnowledgePropertySchema;
const r1 = define('r1', 'number', []);
const r2 = define('r2', 'number');

function setup() {
  const storage = new InMemoryStore();
  const open = (books: KnowledgePropertySchema, importers?: InstanceType<ReturnType<typeof KnowledgeImporter>>[]) =>
    new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      propertySchemas: { books },
      ...(importers && { importers: importers as never }),
    });
  const add = async (
    books: KnowledgePropertySchema,
    path: string,
    properties: Record<string, unknown> = { price: 1 },
  ) => (await open(books).upsertPage({ scope, path, name: path, schema: 'books', type: 'book', properties })).page;
  const read = async (id: string) => (await (await open(r1).getStorage()).getPage({ id, read: 'all' }))!;
  const edits = async (pageId: string) =>
    (await (await open(r1).getStorage()).listPageActivity({ pageId, read: 'all', limit: 50 })).events.filter(
      event => event.action === 'page-updated',
    );
  return { open, add, read, edits };
}

/** Calls until there is no cursor. */
async function moveAll(
  knowledge: Knowledge,
  input: Partial<KnowledgeMovePagesToRevisionInput> = {},
  between?: (call: number) => Promise<unknown>,
) {
  let moved = 0;
  let unfit: Awaited<ReturnType<Knowledge['movePagesToRevision']>>['unfit'] = [];
  let cursor: string | undefined;
  for (let call = 1; call < 50; call++) {
    const result = await knowledge.movePagesToRevision({ schema: 'books', revision: 'r2', limit: 2, ...input, cursor });
    moved += result.moved;
    unfit = [...unfit, ...result.unfit];
    if (!result.cursor) return { moved, unfit, calls: call };
    cursor = result.cursor;
    await between?.(call);
  }
  throw new Error('The move never finished.');
}

describe('moving pages to a new schema revision', () => {
  it('moves every page that fits, in batches, without marking it as edited', async () => {
    const { open, add, read, edits } = setup();
    const pages = [];
    for (let i = 0; i < 5; i++) pages.push(await add(r1, `book-${i}`));
    const current = await add(r2, 'current');
    expect(await moveAll(open(r2))).toMatchObject({ moved: 5, unfit: [] });
    for (const page of pages) {
      const { schemaBinding, version, ...rest } = await read(page.id);
      const { schemaBinding: _, version: __, ...before } = page;
      expect(rest).toEqual(before);
      expect(version).toBe(page.version + 1);
      expect(schemaBinding).toEqual(current.schemaBinding);
      expect(await edits(page.id)).toEqual([]);
    }
    expect(await read(current.id)).toEqual(current);
    expect(await moveAll(open(r2))).toMatchObject({ moved: 0, unfit: [] });
  });

  it('leaves a page that does not fit on its revision, still editable, and names the field', async () => {
    const { open, add, read } = setup();
    const good = await add(r1, 'good');
    const bad = await add(r1, 'bad', {});
    const { unfit, moved } = await moveAll(open(r2));
    expect(moved).toBe(1);
    expect(new Map(unfit.map(entry => [entry.id, entry.field]))).toEqual(new Map([[bad.id, 'properties.price']]));
    expect(await read(bad.id)).toEqual(bad);
    expect((await read(good.id)).schemaBinding?.revision).toBe('r2');
    await open(r2).upsertPage({ scope, path: 'bad', name: 'bad', body: 'still editable' });
  });

  it('is not finished while a page saved behind the cursor is on the old revision', async () => {
    const { open, add, read } = setup();
    for (let i = 0; i < 4; i++) await add(r1, `book-${i}`);
    const late: string[] = [];
    await moveAll(open(r2), {}, async call => {
      // An older process is still creating pages.
      if (call <= 2) for (let i = 0; i < 4; i++) late.push((await add(r1, `late-${call}-${i}`)).id);
    });
    expect(late).toHaveLength(8);
    for (const id of late) expect((await read(id)).schemaBinding?.revision).toBe('r2');
  });

  it('keeps an edit that lands between the read and the move', async () => {
    const { open, add, read } = setup();
    const page = await add(r1, 'book');
    const knowledge = open(r2);
    const store = await knowledge.getStorage();
    const replace = store.replacePageRecord!.bind(store);
    const spy = vi.spyOn(store, 'replacePageRecord').mockImplementationOnce(async input => {
      await open(r1).upsertPage({
        scope,
        path: 'book',
        name: 'book',
        properties: { price: 7 },
        expected: { id: page.id, version: page.version },
      });
      return replace(input);
    });
    expect(await moveAll(knowledge)).toMatchObject({ moved: 1, unfit: [] });
    spy.mockRestore();
    expect(await read(page.id)).toMatchObject({ properties: { price: 7 }, schemaBinding: { revision: 'r2' } });
  });

  it('skips a page that keeps changing, and moves it on the next pass', async () => {
    const { open, add, read } = setup();
    const pages = [await add(r1, 'one'), await add(r1, 'two'), await add(r1, 'three')];
    const busy = pages.toSorted((a, b) => (a.id < b.id ? -1 : 1))[0]!;
    const knowledge = open(r2);
    const store = await knowledge.getStorage();
    const replace = store.replacePageRecord!.bind(store);
    let edits = 0;
    vi.spyOn(store, 'replacePageRecord').mockImplementation(async input => {
      if (input.id === busy.id && edits++ < 8)
        await open(r1).upsertPage({ scope, path: busy.name, name: busy.name, body: `edit ${edits}` });
      return replace(input);
    });
    const move = (cursor?: string) => knowledge.movePagesToRevision({ schema: 'books', revision: 'r2', cursor });
    const first = await move();
    expect(first).toMatchObject({ moved: 2, skipped: 1, unfit: [], pass: 1, cursor: expect.any(String) });
    const second = await move(first.cursor);
    expect(second).toMatchObject({ moved: 1, skipped: 0, pass: 2, cursor: expect.any(String) });
    expect(await move(second.cursor)).toEqual({ moved: 0, skipped: 0, unfit: [], pass: 3 });
    expect(await read(busy.id)).toMatchObject({ body: 'edit 8', schemaBinding: { revision: 'r2' } });
  });

  it('starts another pass when the last one only skipped pages', async () => {
    const { open, add } = setup();
    await add(r1, 'busy');
    const knowledge = open(r2);
    vi.spyOn(await knowledge.getStorage(), 'replacePageRecord').mockImplementation(async ({ id }) => {
      throw new KnowledgeConflictError(`${id} changed`);
    });
    expect(await knowledge.movePagesToRevision({ schema: 'books', revision: 'r2' })).toEqual({
      moved: 0,
      skipped: 1,
      unfit: [],
      pass: 1,
      cursor: expect.any(String),
    });
  });

  it('passes over a page deleted between the read and the move', async () => {
    const { open, add } = setup();
    const page = await add(r1, 'book');
    const knowledge = open(r2);
    const store = await knowledge.getStorage();
    const replace = store.replacePageRecord!.bind(store);
    vi.spyOn(store, 'replacePageRecord').mockImplementationOnce(async input => {
      await open(r1).removePage({ scope, path: page.name });
      return replace(input);
    });
    expect(await knowledge.movePagesToRevision({ schema: 'books', revision: 'r2' })).toEqual({
      moved: 0,
      skipped: 0,
      unfit: [],
      pass: 1,
    });
  });

  it('shows in one dry pass what would move and what does not fit, and writes nothing', async () => {
    const { open, add, read } = setup();
    const pages = [];
    for (const price of [1, 2, 3, 4]) pages.push(await add(r1, `book-${price}`, { price }));
    const knowledge = open(r2);
    const store = await knowledge.getStorage();
    const convert = ({ properties }: { properties?: Record<string, unknown> }) =>
      properties!.price === 2 ? {} : { price: Number(properties!.price) * 100 };
    const result = await moveAll(knowledge, { dryRun: true, convert });
    expect(result).toMatchObject({ moved: 3, unfit: [{ id: pages[1]!.id, field: 'properties.price' }] });
    expect(result.calls).toBe(3);
    for (const page of pages) expect(await read(page.id)).toEqual(page);
    const stored = await store.listSchemaDefinitions!({ name: 'books' });
    expect(stored.map(({ definition }) => definition.revision)).toEqual(['r1']);
  });

  it('refuses a cursor from another schema, another revision or a dry run', async () => {
    const { open, add } = setup();
    for (const path of ['one', 'two']) await add(r1, path);
    const input = { schema: 'books', revision: 'r2', limit: 1 };
    const { cursor } = await open(r2).movePagesToRevision({ ...input, dryRun: true });
    await expect(open(r2).movePagesToRevision({ ...input, cursor })).rejects.toThrow(/cursor/i);
    const started = await open(r2).movePagesToRevision(input);
    const r3 = open(define('r3', 'number'));
    await expect(r3.movePagesToRevision({ ...input, revision: 'r3', cursor: started.cursor })).rejects.toThrow(
      /cursor/i,
    );
    const papers = new Knowledge({
      storage: new InMemoryStore(),
      scopes: knowledgeMemoryScopes(),
      propertySchemas: { papers: r2 },
    });
    await expect(papers.movePagesToRevision({ ...input, schema: 'papers', cursor: started.cursor })).rejects.toThrow(
      /cursor/i,
    );
  });

  it('converts values once, and records each converted page as edited by the author', async () => {
    const { open, add, read, edits } = setup();
    const page = await add(r1, 'book', { price: 3 });
    const same = await add(r1, 'free', { price: 0 });
    const convert = vi.fn(({ properties }: { properties?: Record<string, unknown> }) => ({
      price: Number(properties!.price) * 100,
    }));
    expect(await moveAll(open(r2), { convert, author: 'ana' })).toMatchObject({ moved: 2 });
    expect(await moveAll(open(r2), { convert, author: 'ana' })).toMatchObject({ moved: 0 });
    expect(convert).toHaveBeenCalledTimes(2);
    expect(await read(page.id)).toMatchObject({ properties: { price: 300 }, updatedBy: { author: 'ana' } });
    expect(await edits(page.id)).toHaveLength(1);
    expect(await edits(same.id)).toEqual([]);
  });

  it('lists a page whose converted values do not fit, and does not change it', async () => {
    const { open, add, read } = setup();
    const page = await add(r1, 'book');
    const { unfit } = await moveAll(open(r2), { convert: () => ({ price: 'three' }) });
    expect(unfit).toEqual([expect.objectContaining({ id: page.id, field: 'properties.price' })]);
    expect(await read(page.id)).toEqual(page);
  });

  it('refuses a revision that is not the current one, and moves nothing', async () => {
    const { open, add, read } = setup();
    const page = await add(r1, 'book');
    await expect(open(define('r3', 'number')).movePagesToRevision({ schema: 'books', revision: 'r2' })).rejects.toThrow(
      /current revision/,
    );
    await expect(open(r2).movePagesToRevision({ schema: 'missing', revision: 'r2' })).rejects.toThrow(/no definition/);
    await expect(open(r2).movePagesToRevision({ schema: 'books', revision: 'r2', cursor: 'nope' })).rejects.toThrow(
      /cursor/i,
    );
    expect(await read(page.id)).toEqual(page);
  });

  it('keeps the strict policy of a collection that is itself a typed page', async () => {
    const { open, read } = setup();
    const { page: parent } = await open(r1).upsertPage({
      scope,
      path: 'shelf',
      name: 'Shelf',
      schema: 'books',
      type: 'book',
      properties: { price: 1 },
      requireStrictPages: true,
    });
    const { page: child } = await open(r1).upsertPage({
      scope,
      path: 'shelf/dune',
      name: 'Dune',
      schema: 'books',
      type: 'book',
      properties: { price: 2 },
    });
    expect(await moveAll(open(r2))).toMatchObject({ moved: 2, unfit: [] });
    expect(await read(parent.id)).toMatchObject({ requireStrictPages: true, schemaBinding: { revision: 'r2' } });
    expect((await read(child.id)).schemaBinding?.revision).toBe('r2');
  });

  it('makes an importer keep the body of a page whose values were converted', async () => {
    const { open, read } = setup();
    let body = 'first text';
    class Shop extends KnowledgeImporter({ id: 'shop', label: 'Shop' }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        await ctx.items.upsert({
          sourceId: 'dune',
          title: 'Dune',
          body,
          schema: 'books',
          type: 'book',
          properties: { price: 3 },
        });
      }
    }
    const importers = [new Shop({ id: 'b1', target: `${scope}#shop` })];
    expect(await open(r1, importers).importers!.run('b1')).toMatchObject({ outcome: 'succeeded' });
    const knowledge = open(r2, importers);
    const store = await knowledge.getStorage();
    const { pageId } = (await store.importers!.getNode('b1', 'dune'))!;
    await moveAll(knowledge, { convert: () => ({ price: 300 }), author: 'ana' });
    // Its source is left out, then included again.
    await store.importers!.deleteNode('b1', 'dune');
    body = 'second text';
    expect(await knowledge.importers!.run('b1')).toMatchObject({ outcome: 'succeeded', counts: { refused: 0 } });
    expect((await read(pageId!)).body).toBe('second text');
    const { notes } = await store.listNotes({ pageId: pageId!, read: 'all', limit: 10 });
    expect(notes.map(note => note.text)).toEqual([expect.stringContaining('first text')]);
  });
});
