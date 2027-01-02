import { describe, expect, it, vi } from 'vitest';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { createToolObserve } from '../../tools/observe';
import { knowledgeMemoryScopes } from '../declarations';
import * as publicKnowledge from '../index';
import { Knowledge, validateKnowledgePageRecord } from '../index';
import { agentRunContext } from './agent-run-context';

const scope = 'org:acme';
const fields = {
  type: 'object' as const,
  properties: { count: { type: 'number' as const }, note: { type: 'string' as const } },
  required: ['count'],
};
const strict = {
  strict: true,
  revision: 'v1',
  types: { issue: { propertiesSchema: fields }, label: { label: 'Label' } },
};
const propertySchemas = {
  tickets: strict,
  other: strict,
  draft: { types: strict.types, strict: true },
  general: { propertiesSchema: fields },
};
const facts = { schema: 'tickets', type: 'issue', properties: { count: 1 } };
const page = (path: string) => ({ scope, path, name: path.split('/').at(-1)! });
function setup() {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true, propertySchemas });
  return { knowledge, storage };
}

describe('page records', () => {
  it('drops only top-level undefined properties', async () => {
    const { knowledge } = setup();
    const sparse = { a: null, b: false, c: 0, d: undefined };
    const { page: saved } = await knowledge.upsertPage({ ...page('entry'), properties: sparse });
    expect(saved.properties).toStrictEqual({ a: null, b: false, c: 0 });
    expect(sparse).toHaveProperty('d');
    const again = await knowledge.upsertPage({ ...page('entry'), expected: saved, properties: sparse });
    expect(again.status).toBe('unchanged');
    const refused = [{ a: { b: undefined } }, { a: [undefined] }, { a: undefined, b: { c: undefined } }];
    for (const properties of refused) {
      await expect(knowledge.upsertPage({ ...page('other'), properties })).rejects.toThrow(/JSON object/);
    }
    const read = vi.fn();
    const getter = Object.defineProperty({ a: undefined }, 'b', { get: read, enumerable: true });
    await expect(knowledge.upsertPage({ ...page('other'), properties: getter })).rejects.toThrow(/JSON object/);
    expect(read).not.toHaveBeenCalled();
  });

  it('limits explicit properties by UTF-8 JSON bytes before creating parents or replacing a record', async () => {
    const { knowledge } = setup();
    const store = await knowledge.getStorage();
    const exact = { x: 'é'.repeat(8188) };
    const properties = { x: exact.x + 'a' };
    await expect(knowledge.upsertPage({ ...page('missing/child'), properties })).rejects.toThrow(/16384/);
    expect(await store.getScopesByAddress([scope])).toEqual([]);
    const { page: saved } = await knowledge.upsertPage({ ...page('entry'), properties: exact });
    await expect(knowledge.upsertPage({ ...page('entry'), expected: saved, properties })).rejects.toThrow(/16384/);
    expect(await store.getPage({ id: saved.id, read: 'all' })).toEqual(saved);
  });

  it('allows nested ordinary pages, freeform facts and a general untyped schema', async () => {
    const { knowledge } = setup();
    const ordinary = await knowledge.upsertPage(page('docs/start'));
    expect(ordinary.page).not.toHaveProperty('properties');
    const properties = { extra: { value: true } };
    const free = await knowledge.upsertPage({ ...page('docs/free'), properties });
    properties.extra.value = false;
    expect(free.page.properties).toEqual({ extra: { value: true } });
    const general = { ...page('docs/general'), schema: 'general' };
    await expect(knowledge.upsertPage({ ...general, properties: { count: 'bad' } })).rejects.toThrow(/count/);
    expect((await knowledge.upsertPage({ ...general, properties: { count: 2, extra: true } })).page.properties).toEqual(
      { count: 2, extra: true },
    );
  });

  it('rejects an invalid record before creating a scope or intermediate parents', async () => {
    const { knowledge } = setup();
    for (const invalid of [
      { schema: 'missing' },
      { schema: 'tickets' },
      { ...facts, type: 'label' },
      { ...facts, type: 'unknown' },
      { ...facts, properties: {} },
      { ...facts, properties: { count: 1, extra: true } },
      { properties: { count: NaN } },
    ]) {
      await expect(knowledge.upsertPage({ ...page('new/child'), ...invalid })).rejects.toThrow();
    }
    expect(await (await knowledge.getStorage()).getScopesByAddress([scope])).toEqual([]);
  });

  it('preserves omitted fields and replaces only at the expected version', async () => {
    const { knowledge } = setup();
    const input = page('issue');
    const { page: original } = await knowledge.upsertPage({
      ...input,
      ...facts,
      properties: { count: 1, note: 'first' },
    });
    const { page: edited } = await knowledge.upsertPage({ ...input, body: 'new' });
    expect(edited.properties).toEqual(original.properties);
    expect(edited.schemaBinding).toMatchObject({
      name: 'tickets',
      typeId: 'tickets:issue',
      revision: 'v1',
      version: 1,
    });
    const replacement = { ...input, properties: { count: 2 } };
    await expect(knowledge.upsertPage(replacement)).rejects.toThrow(/expected/);
    await expect(knowledge.upsertPage({ ...replacement, expected: original })).rejects.toThrow(KnowledgeConflictError);
    for (const change of [{ schema: 'other' }, { type: 'label' }, { requireStrictPages: true }, { properties: {} }]) {
      await expect(knowledge.upsertPage({ ...input, expected: edited, ...change })).rejects.toThrow();
    }
    for (const key of ['schema', 'type', 'properties']) {
      await expect(knowledge.upsertPage({ ...input, expected: edited, [key]: null })).rejects.toThrow();
    }
    const { page: updated } = await knowledge.upsertPage({ ...replacement, expected: edited });
    expect(updated.properties).toEqual(replacement.properties);
    expect(updated.version).toBe(edited.version + 1);
    expect(await knowledge.upsertPage({ ...replacement, expected: updated })).toEqual({
      page: updated,
      status: 'unchanged',
    });
  });

  it('checks the destination on create and move, regardless of the child schema', async () => {
    const { knowledge } = setup();
    const { page: parent } = await knowledge.upsertPage({ ...page('queue'), requireStrictPages: true });
    const store = await knowledge.getStorage();
    expect((await store.getPage({ id: parent.id, read: 'all' }))?.requireStrictPages).toBe(true);
    for (const invalid of [
      {},
      { properties: { count: 1 } },
      { schema: 'general', properties: { count: 1 } },
      { ...facts, schema: 'draft' },
    ]) {
      await expect(knowledge.upsertPage({ ...page('queue/rejected'), ...invalid })).rejects.toThrow(/strict/);
    }
    await knowledge.upsertPage(page('loose'));
    await knowledge.upsertPage({ ...page('flexible'), schema: 'general', properties: { count: 1 } });
    await expect(knowledge.movePage({ scope, path: 'flexible', parent: 'queue' })).rejects.toThrow(/strict/);
    await expect(knowledge.upsertPage(page('queue/missing/nested'))).rejects.toThrow(/strict/);
    expect((await store.listChildPages({ parentId: parent.id, read: 'all' })).pages).toEqual([]);
    await expect(knowledge.movePage({ scope, path: 'loose', parent: 'queue' })).rejects.toThrow(/strict/);
    const { page: child } = await knowledge.upsertPage({ ...page('valid'), ...facts });
    expect((await knowledge.movePage({ scope, path: 'valid', parent: 'queue' })).id).toBe(child.id);
    const another = await knowledge.upsertPage({ ...page('queue/second'), ...facts, schema: 'other' });
    expect(another.page.schema).toBe('other');
    expect((await knowledge.upsertPage({ ...page('queue/second'), body: 'updated' })).page.properties).toEqual(
      facts.properties,
    );
  });

  it('requires a current version and edit access for an agent to rewrite a page', async () => {
    const { knowledge, storage } = setup();
    const { page: saved } = await knowledge.upsertPage({ ...page('issue'), ...facts });
    const next = new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      tools: true,
      propertySchemas: { tickets: { ...strict, revision: 'v2' } },
    });
    const tool = next.createTools().knowledge_page!;
    const write = async (scopes: string[], expectedVersion?: number) => {
      const { agent, requestContext } = agentRunContext('sam', scopes);
      return tool.execute!(
        { op: 'write', page: saved.id, ...facts, rewrite: true, expectedVersion },
        {
          requestContext,
          agent: { ...agent, toolCallId: 'rewrite', messages: [], suspend: async () => {} },
          observe: createToolObserve(),
        },
      );
    };
    const store = await knowledge.getStorage();
    const allowed = [scope, 'resource:u-acme'];
    for (const attempt of [
      () => write(['org:other'], saved.version),
      () => write(allowed),
      () => write(allowed, saved.version + 1),
    ]) {
      await attempt().catch(() => undefined);
      expect(await store.getPage({ id: saved.id, read: 'all' })).toEqual(saved);
    }
    await write(allowed, saved.version);
    expect(await store.getPage({ id: saved.id, read: 'all' })).toMatchObject({
      version: saved.version + 1,
      schemaBinding: { revision: 'v2' },
    });
  });

  it('refuses scoped collection overrides', async () => {
    const { knowledge } = setup();
    const tool = knowledge.createTools().knowledge_page!;
    await expect(
      tool.execute!(
        { op: 'write', scope, name: 'queue', requireStrictPages: false } as never,
        agentRunContext('sam', [scope, 'resource:u-acme']) as never,
      ),
    ).resolves.toMatchObject({ error: true, validationErrors: { errors: ['must NOT have additional properties'] } });
    expect(await (await knowledge.getStorage()).getScopesByAddress([scope])).toEqual([]);
  });

  it('keeps sequence item schemas separate and leaves page and projection untouched on refusal', async () => {
    const { knowledge } = setup();
    const store = await knowledge.getStorage();
    const parent = await knowledge.upsertPage(page('feed'));
    await store.sequences!.markSequence({ pageId: parent.page.id, itemSchema: 'general', orderBy: 'position' });
    const input = page('feed/issue');
    const { page: child } = await knowledge.upsertPage({ ...input, ...facts });
    const list = () => store.sequences!.listItems({ sequenceId: parent.page.id, read: 'all', limit: 10 });
    const before = await list();
    expect(before.items).toMatchObject([{ pageId: child.id, properties: null, type: null }]);
    await expect(
      knowledge.upsertPage({ ...input, name: 'wrong', expected: child, properties: { count: 'bad' } }),
    ).rejects.toThrow(/count/);
    await expect(knowledge.upsertPage({ ...page('feed/bad'), ...facts, properties: {} })).rejects.toThrow(/count/);
    expect(await list()).toEqual(before);
    expect(await store.getPage({ id: child.id, read: 'all' })).toEqual(child);
  });

  it('blocks text edits after a definition disappears, or drifts in a database that stored none', async () => {
    const { knowledge, storage } = setup();
    vi.spyOn(await knowledge.getStorage(), 'listSchemaDefinitions').mockResolvedValue([]);
    const { page: child } = await knowledge.upsertPage({ ...page('issue'), ...facts });
    const definitions: Record<string, typeof strict>[] = [{}, { tickets: { ...strict, revision: 'v2' } }];
    for (const schemas of definitions) {
      const reopened = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), propertySchemas: schemas });
      await expect(reopened.upsertPage({ ...page('issue'), body: 'changed' })).rejects.toThrow(/definition/);
    }
    expect(await (await knowledge.getStorage()).getPage({ id: child.id, read: 'all' })).toEqual(child);
  });

  it('refuses structured data on a legacy store without breaking ordinary pages', async () => {
    const { knowledge } = setup();
    const store = await knowledge.getStorage();
    const capabilities = store.getCapabilities();
    delete capabilities.pageRecordsV1;
    vi.spyOn(store, 'getCapabilities').mockReturnValue(capabilities);
    await expect(knowledge.upsertPage({ ...page('issue'), ...facts })).rejects.toThrow(
      KnowledgeUnsupportedCapabilityError,
    );
    await expect(knowledge.upsertPage({ ...page('queue'), requireStrictPages: true })).rejects.toThrow(
      KnowledgeUnsupportedCapabilityError,
    );
    expect((await knowledge.upsertPage(page('ordinary'))).status).toBe('created');
  });
});

describe('validateKnowledgePageRecord', () => {
  it('returns a pinned record for a keyless page without writing any page', async () => {
    const { knowledge } = setup();
    const storage = await knowledge.getStorage();
    const { page: parent } = await knowledge.upsertPage(page('folder'));
    const create = vi.spyOn(storage, 'createPage');
    const result = await validateKnowledgePageRecord({ storage, propertySchemas, input: facts, parent });
    expect(result).toMatchObject({
      ...facts,
      schemaBinding: {
        name: 'tickets',
        revision: 'v1',
        strict: true,
        typeId: 'tickets:issue',
        fingerprint: expect.any(String),
      },
    });
    expect(create).not.toHaveBeenCalled();
    const saved = await storage.createPage({
      parentId: parent.id,
      name: 'Keyless',
      provenance: { author: 'host' },
      record: result,
    });
    expect(saved.schemaBinding).toEqual(result?.schemaBinding);
    await expect(
      validateKnowledgePageRecord({
        storage,
        propertySchemas,
        current: saved,
        input: {},
        expectedVersion: saved.version,
      }),
    ).resolves.toEqual(result);
  });
  it('reports the bad property by field', async () => {
    const storage = await setup().knowledge.getStorage();
    await expect(
      validateKnowledgePageRecord({ storage, propertySchemas, input: { ...facts, properties: { count: 'bad' } } }),
    ).rejects.toMatchObject({ name: 'PageRecordInvalidError', field: 'properties.count' });
  });
  it('lets a public entry point consumer narrow the error and read its field', async () => {
    const storage = await setup().knowledge.getStorage();
    const error = await publicKnowledge
      .validateKnowledgePageRecord({ storage, propertySchemas, input: { ...facts, properties: { count: 'bad' } } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(publicKnowledge.PageRecordInvalidError);
    if (!(error instanceof publicKnowledge.PageRecordInvalidError)) throw error;
    expect(error.field).toBe('properties.count');
  });
  it('distinguishes a missing page type from a property named type', async () => {
    const storage = await setup().knowledge.getStorage();
    await expect(
      validateKnowledgePageRecord({ storage, propertySchemas, input: { schema: 'tickets' } }),
    ).rejects.toMatchObject({ name: 'PageRecordInvalidError', field: 'type' });
    const input = { ...facts, properties: { count: 1, type: 123 } };
    const declared = {
      ...strict,
      types: {
        issue: {
          propertiesSchema: {
            type: 'object' as const,
            properties: { ...fields.properties, type: { type: 'string' as const } },
          },
        },
      },
    };
    for (const tickets of [strict, declared]) {
      await expect(validateKnowledgePageRecord({ storage, propertySchemas: { tickets }, input })).rejects.toMatchObject(
        { name: 'PageRecordInvalidError', field: 'properties.type' },
      );
    }
  });
  it('rejects stale versions even on a facts-preserving move', async () => {
    const { knowledge } = setup();
    const storage = await knowledge.getStorage();
    const { page: current } = await knowledge.upsertPage({ ...page('issue'), ...facts });
    await expect(
      validateKnowledgePageRecord({
        storage,
        propertySchemas,
        input: {},
        current,
        expectedVersion: current.version + 1,
      }),
    ).rejects.toBeInstanceOf(KnowledgeConflictError);
  });
  it('applies the destination policy or reads the current parent when omitted', async () => {
    const { knowledge } = setup();
    const storage = await knowledge.getStorage();
    const { page: parent } = await knowledge.upsertPage({ ...page('folder'), requireStrictPages: true });
    const { page: current } = await knowledge.upsertPage(page('plain'));
    const args = { storage, propertySchemas, input: {}, current, expectedVersion: current.version };
    await expect(validateKnowledgePageRecord(args)).resolves.toBeUndefined();
    await expect(validateKnowledgePageRecord({ ...args, parent })).rejects.toMatchObject({
      name: 'PageRecordInvalidError',
      field: 'schema',
    });
    await expect(
      validateKnowledgePageRecord({ ...args, current: { ...current, parentId: parent.id } }),
    ).rejects.toMatchObject({ name: 'PageRecordInvalidError', field: 'schema' });
  });
  it('refuses to replace a pinned definition after drift in a database that stored none', async () => {
    const { knowledge } = setup();
    const storage = await knowledge.getStorage();
    vi.spyOn(storage, 'listSchemaDefinitions').mockResolvedValue([]);
    const { page: current } = await knowledge.upsertPage({ ...page('issue'), ...facts });
    await expect(
      validateKnowledgePageRecord({
        storage,
        propertySchemas: { tickets: { ...strict, revision: 'v2' } },
        current,
        input: {},
        expectedVersion: current.version,
      }),
    ).rejects.toMatchObject({ name: 'PageRecordInvalidError', field: 'schema' });
  });
});
