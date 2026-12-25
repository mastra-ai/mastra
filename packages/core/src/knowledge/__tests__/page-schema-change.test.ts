import { describe, expect, it, vi } from 'vitest';
import type { KnowledgePropertySchema } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge, validateKnowledgePageRecord } from '../index';
import { pageRecord } from '../page-record';
import { KnowledgeSchemaRuntime } from '../schema-runtime';

const scope = 'org:acme';
const define = (
  properties: Record<string, { type: 'number' | 'string' }>,
  over: Partial<KnowledgePropertySchema> = {},
  required = ['count'],
) =>
  ({
    strict: true,
    revision: 'v1',
    types: { issue: { propertiesSchema: { type: 'object', properties, required } } },
    ...over,
  }) satisfies KnowledgePropertySchema;
const count = { type: 'number' as const };
const note = { type: 'string' as const };
const before = define({ count });
const after = define({ count, note });
const facts = { schema: 'tickets', type: 'issue', properties: { count: 1 } };
const at = (path: string) => ({ scope, path, name: path.split('/').at(-1)! });

async function setup() {
  const storage = new InMemoryStore();
  const open = (tickets?: KnowledgePropertySchema) =>
    new Knowledge({ storage, scopes: knowledgeMemoryScopes(), propertySchemas: tickets ? { tickets } : {} });
  const { page } = await open(before).upsertPage({ ...at('issue'), ...facts });
  const store = await open(before).getStorage();
  return { open, page, store, read: () => store.getPage({ id: page.id, read: 'all' }) };
}

describe('changing a schema pages already use', () => {
  it('keeps earlier pages editable and movable after an optional property is added', async () => {
    const { open, page, read } = await setup();
    const knowledge = open(after);
    const { page: edited } = await knowledge.upsertPage({ ...at('issue'), body: 'changed' });
    expect(edited).toMatchObject({ properties: { count: 1 }, schemaBinding: page.schemaBinding });
    await knowledge.upsertPage({
      ...at('issue'),
      properties: { count: 2, note: 'new' },
      expected: { id: page.id, version: edited.version },
    });
    const { page: parent } = await knowledge.upsertPage({ ...at('reviewed'), requireStrictPages: true });
    await knowledge.movePage({ scope, path: 'issue', parent: 'reviewed' });
    expect(await read()).toMatchObject({
      parentId: parent.id,
      properties: { count: 2, note: 'new' },
      schemaBinding: page.schemaBinding,
    });
  });

  it('refuses a page whose values do not fit the new definition, until they do', async () => {
    const { open, page, read } = await setup();
    const required = open(define({ count, note }, {}, ['count', 'note']));
    for (const knowledge of [required, open(define({ count: note })), open(define({ note }, {}, []))])
      await expect(knowledge.upsertPage({ ...at('issue'), body: 'changed' })).rejects.toThrow(/count|note/);
    await expect(
      open(after).upsertPage({
        ...at('issue'),
        properties: { count: 1, note: 2 },
        expected: { id: page.id, version: page.version },
      }),
    ).rejects.toThrow(/note/);
    expect(await read()).toEqual(page);

    const { page: fixed } = await required.upsertPage({
      ...at('issue'),
      properties: { count: 1, note: 'added' },
      expected: { id: page.id, version: page.version },
    });
    expect(fixed.properties).toEqual({ count: 1, note: 'added' });
  });

  it('refuses a new strictness or a missing definition', async () => {
    const { open, page, read } = await setup();
    for (const schema of [define({ count, note }, { strict: false }), undefined])
      await expect(open(schema).upsertPage({ ...at('issue'), body: 'changed' })).rejects.toThrow(/definition/);
    expect(await read()).toEqual(page);
  });

  it('keeps earlier pages editable and movable under a new revision, or without one', async () => {
    for (const revision of ['v2', undefined]) {
      const { open, page, read } = await setup();
      const knowledge = open(define({ count: note }, { revision }));
      await knowledge.upsertPage({ ...at('issue'), body: 'changed' });
      const { page: parent } = await knowledge.upsertPage({ ...at('reviewed'), requireStrictPages: true });
      await knowledge.movePage({ scope, path: 'issue', parent: 'reviewed' });
      expect(await read()).toMatchObject({
        parentId: parent.id,
        body: 'changed',
        properties: { count: 1 },
        schemaBinding: page.schemaBinding,
      });
    }
  });

  it('tries the warning lookup again after a read failure', async () => {
    const { store, page: current } = await setup();
    const warn = vi.fn();
    const schemas = new KnowledgeSchemaRuntime(
      { tickets: define({ count, note }, {}, ['count', 'note']) },
      async () => store,
      warn,
    );
    const lookup = vi.spyOn(store, 'getSchemaDefinition').mockRejectedValueOnce(new Error('read failed'));
    await expect(pageRecord(store, schemas, {}, { current })).rejects.toThrow('read failed');
    await expect(pageRecord(store, schemas, {}, { current })).rejects.toThrow(/note/);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('warns once when a change that needs a new revision keeps the old one', async () => {
    const { store, page: current } = await setup();
    const messages: string[] = [];
    const runtime = (tickets: KnowledgePropertySchema) =>
      new KnowledgeSchemaRuntime(
        { tickets },
        async () => store,
        message => messages.push(message),
      );
    const risky = runtime(define({ count, note }, {}, []));
    for (const schemas of [risky, risky, risky.inTransaction(store)]) await pageRecord(store, schemas, {}, { current });
    expect(messages).toEqual([]);
    const required = runtime(define({ count, note }, {}, ['count', 'note']));
    for (const schemas of [required, required.inTransaction(store)])
      await expect(pageRecord(store, schemas, {}, { current })).rejects.toThrow(/note/);
    expect(messages).toEqual([expect.stringMatching(/"tickets".*"v1".*types\.issue.*note.*required/)]);
  });

  it('gives direct record validation the same rule', async () => {
    const { page, store } = await setup();
    const validate = (tickets: KnowledgePropertySchema) =>
      validateKnowledgePageRecord({ storage: store, propertySchemas: { tickets }, current: page, input: {} });
    expect(await validate(after)).toMatchObject({ properties: { count: 1 }, schemaBinding: page.schemaBinding });
    await expect(validate(define({ count: note }))).rejects.toMatchObject({ field: 'properties.count' });
    expect(await validate(define({ count: note }, { revision: 'v2' }))).toMatchObject({
      schemaBinding: page.schemaBinding,
    });
    await expect(validate(define({ count }, { strict: false }))).rejects.toMatchObject({ field: 'schema' });
  });

  it('keeps imported pages editable when their importer adds a type', async () => {
    const { open, store } = await setup();
    const save = (types: NonNullable<KnowledgePropertySchema['types']>) =>
      store.saveImporterSchemas({ importer: 'jira', propertySchemas: { tickets: { types } } });
    await save(before.types);
    const { page } = await open().upsertPage({ ...at('imported'), ...facts, schema: 'jira/tickets' });
    await save({ ...before.types, bug: { label: 'Bug' } } as NonNullable<KnowledgePropertySchema['types']>);
    const { page: edited } = await open().upsertPage({ ...at('imported'), body: 'changed' });
    expect(edited).toMatchObject({ body: 'changed', schemaBinding: page.schemaBinding });
  });
});
