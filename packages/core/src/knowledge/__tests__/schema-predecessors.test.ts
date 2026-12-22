import { describe, expect, it, vi } from 'vitest';
import type { KnowledgePage, KnowledgePropertySchema } from '../../storage/domains/knowledge';
import { knowledgeSchemaFingerprint } from '../../storage/domains/knowledge/schemas';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import {
  createKnowledgeImporterHost,
  Knowledge,
  KnowledgeImporterHostError,
  knowledgeImporterFlushDigest,
  validateKnowledgePageRecord,
} from '../index';
import type { KnowledgeImporterOp, KnowledgeSchemaPredecessors } from '../index';

const scope = 'org:acme';
const define = (
  properties: Record<string, { type: 'number' | 'string' }>,
  over: Partial<KnowledgePropertySchema> = {},
) =>
  ({
    strict: true,
    revision: 'v1',
    types: {
      issue: { propertiesSchema: { type: 'object', properties, required: ['count'] } },
      label: { label: 'Label' },
    },
    ...over,
  }) satisfies KnowledgePropertySchema;
const before = define({ count: { type: 'number' } });
const after = define({ count: { type: 'number' }, note: { type: 'string' } });
const facts = { schema: 'tickets', type: 'issue', properties: { count: 1 } };
const at = (path: string) => ({ scope, path, name: path.split('/').at(-1)! });

async function setup(original: KnowledgePropertySchema = before) {
  const storage = new InMemoryStore();
  const open = (tickets: KnowledgePropertySchema, schemaPredecessors?: Record<string, KnowledgeSchemaPredecessors>) =>
    new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      propertySchemas: { tickets },
      ...(schemaPredecessors && { schemaPredecessors }),
    });
  const first = open(original);
  const { page } = await first.upsertPage({ ...at('issue'), ...facts });
  const store = await first.getStorage();
  const bind = (tickets: KnowledgePropertySchema) => ({
    ...page.schemaBinding!,
    fingerprint: knowledgeSchemaFingerprint(tickets),
  });
  const known = (current: KnowledgePropertySchema = after, bindings = [page.schemaBinding!]) => ({
    tickets: { current: knowledgeSchemaFingerprint(current), bindings },
  });
  return { storage, store, first, page, open, bind, known };
}

describe('schema predecessors', () => {
  it('edits and moves a page bound to a known predecessor and keeps its original binding', async () => {
    const { page, open, bind, known, store } = await setup();
    const knowledge = open(after, known());
    const { page: edited } = await knowledge.upsertPage({ ...at('issue'), body: 'changed' });
    expect(edited).toMatchObject({ body: 'changed', properties: { count: 1 }, version: page.version + 1 });
    const { page: replaced } = await knowledge.upsertPage({
      ...at('issue'),
      properties: { count: 2, note: 'new field' },
      expected: { id: edited.id, version: edited.version },
    });
    expect(replaced.properties).toEqual({ count: 2, note: 'new field' });
    await knowledge.upsertPage({ ...at('reviewed'), requireStrictPages: true });
    const moved = await knowledge.movePage({ scope, path: 'issue', parent: 'reviewed' });
    expect(moved.schemaBinding).toEqual(page.schemaBinding);
    expect((await store.getPage({ id: page.id, read: 'all' }))?.schemaBinding).toEqual(page.schemaBinding);
    const { page: created } = await knowledge.upsertPage({ ...at('later'), ...facts });
    expect(created.schemaBinding).toEqual(bind(after));
  });

  it('checks new values against the current rules', async () => {
    const narrowed = define({ count: { type: 'string' } });
    const { page, open, known, store } = await setup();
    await expect(open(narrowed, known(narrowed)).upsertPage({ ...at('issue'), body: 'changed' })).rejects.toThrow(
      /count/,
    );
    await expect(
      open(after, known()).upsertPage({
        ...at('issue'),
        properties: { count: 1, note: 2 },
        expected: { id: page.id, version: page.version },
      }),
    ).rejects.toThrow(/note/);
    expect(await store.getPage({ id: page.id, read: 'all' })).toEqual(page);
  });

  it('refuses drift that the host has not listed exactly', async () => {
    const { page, open, bind, known, store } = await setup();
    const binding = page.schemaBinding!;
    const { fingerprint: current } = bind(after);
    const withBinding = (change: Partial<typeof binding>) => ({
      tickets: { current, bindings: [{ ...binding, ...change }] },
    });
    const cases: [string, KnowledgePropertySchema, Record<string, KnowledgeSchemaPredecessors> | undefined][] = [
      ['no list', after, undefined],
      ['empty list', after, { tickets: { current, bindings: [] } }],
      ['another schema', after, { other: known().tickets }],
      ['a list for another current definition', after, { tickets: { current: 'stale', bindings: [binding] } }],
      ['fingerprint', after, withBinding({ fingerprint: 'unknown' })],
      ['name', after, withBinding({ name: 'other' })],
      ['type', after, withBinding({ typeId: 'tickets:label' })],
      ['version', after, withBinding({ version: 2 as 1 })],
      ['revision', after, withBinding({ revision: 'v0' })],
      ['strictness', after, withBinding({ strict: false })],
    ];
    for (const over of [{ revision: 'v2' }, { revision: undefined }, { strict: false }]) {
      const changed = define({ count: { type: 'number' } }, over);
      cases.push([JSON.stringify(over), changed, known(changed)]);
    }
    for (const [reason, schema, predecessors] of cases) {
      await expect(open(schema, predecessors).upsertPage({ ...at('issue'), body: 'changed' }), reason).rejects.toThrow(
        /pinned definition/,
      );
    }
    expect(await store.getPage({ id: page.id, read: 'all' })).toEqual(page);
  });

  it('never applies to a definition an importer registered', async () => {
    const { store, open } = await setup();
    const save = (tickets: KnowledgePropertySchema) =>
      store.saveImporterSchemas({ importer: 'jira', propertySchemas: { tickets } });
    const loose = { types: before.types };
    await save(loose);
    const name = 'jira/tickets';
    const validate = (current?: KnowledgePage, schemaPredecessors?: Record<string, KnowledgeSchemaPredecessors>) =>
      validateKnowledgePageRecord({
        storage: store,
        propertySchemas: {},
        ...(schemaPredecessors && { schemaPredecessors }),
        input: current ? {} : { ...facts, schema: name },
        ...(current && { current }),
      });
    const { page } = await open(before).upsertPage({ ...at('imported'), ...facts, schema: name });
    await save({ types: { ...before.types, bug: { label: 'Bug' } } });
    const { fingerprint } = (await validate())!.schemaBinding!;
    await expect(
      validate(page, { [name]: { current: fingerprint, bindings: [page.schemaBinding!] } }),
    ).rejects.toMatchObject({ name: 'PageRecordInvalidError', field: 'schema' });
  });

  it('gives direct record validation the same rule', async () => {
    const { page, store, known } = await setup();
    const args = { storage: store, propertySchemas: { tickets: after }, current: page, input: {} };
    await expect(validateKnowledgePageRecord(args)).rejects.toMatchObject({ field: 'schema' });
    const record = await validateKnowledgePageRecord({ ...args, schemaPredecessors: known() });
    expect(record).toEqual({ ...facts, schemaBinding: page.schemaBinding });
  });
});

describe('importer flush schemas', () => {
  const op = (properties: Record<string, unknown>, sourceId = 'a'): KnowledgeImporterOp => ({
    op: 'upsert',
    item: { sourceId, title: sourceId, body: JSON.stringify(properties), ...facts, properties },
  });

  async function run(hooked: boolean) {
    const { store, first, open, known } = await setup();
    let live: { propertySchemas: Record<string, KnowledgePropertySchema>; schemaPredecessors?: any } = {
      propertySchemas: { tickets: before },
    };
    const root = vi.fn();
    const currentSchemas = vi.fn(async (tx: unknown) => {
      root(tx === store);
      return live;
    });
    const host = createKnowledgeImporterHost(first, {
      bindings: [{ id: 'b1', importer: 'notes', target: `${scope}#tickets`, settings: {}, credentials: {} }],
      ...(hooked && { currentSchemas }),
    });
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('not started');
    let seq = 0;
    const request = async (ops: KnowledgeImporterOp[]) => ({
      runId: started.runId,
      generation: started.generation,
      seq: ++seq,
      digest: await knowledgeImporterFlushDigest({ ops }),
      ops,
    });
    const page = async () => {
      const [home] = await store.getScopesByAddress([scope]);
      const { pages } = await store.listPages({ read: 'all', scopeId: home!.id });
      return pages.find(candidate => candidate.name === 'a');
    };
    const change = async (tickets: KnowledgePropertySchema) => {
      const bindings = [(await page())!.schemaBinding!];
      live = { propertySchemas: { tickets }, schemaPredecessors: known(tickets, bindings) };
    };
    return { host, request, currentSchemas, root, change, page, open };
  }

  it('reads current schemas inside each flush, so a run started earlier can use a new field', async () => {
    const { host, request, currentSchemas, root, change, page } = await run(true);
    expect((await host.flush(await request([op({ count: 1 })]))).refused).toEqual([]);
    const { schemaBinding } = (await page())!;
    await change(after);
    const second = await request([op({ count: 1, note: 'new field' })]);
    expect((await host.flush(second)).refused).toEqual([]);
    expect(await page()).toMatchObject({ properties: { count: 1, note: 'new field' }, schemaBinding });
    expect(currentSchemas).toHaveBeenCalledTimes(2);
    expect(root).not.toHaveBeenCalledWith(true);
    await host.flush(second);
    expect(currentSchemas).toHaveBeenCalledTimes(2);
    await change(define({ count: { type: 'number' }, note: { type: 'number' } }));
    const { refused } = await host.flush(await request([op({ count: 2, note: 'still text' })]));
    expect(refused).toMatchObject([{ sourceId: 'a', reason: 'invalid' }]);
    expect(await page()).toMatchObject({ properties: { count: 1, note: 'new field' } });
  });

  it('rolls the flush back when current schemas cannot be read', async () => {
    const { host, request, currentSchemas, page } = await run(true);
    const flush = await request([op({ count: 1 })]);
    currentSchemas.mockRejectedValueOnce(new Error('internal detail'));
    await expect(host.flush(flush)).rejects.toMatchObject({
      status: 422,
      message: 'The importer host could not apply the request; nothing was applied.',
    });
    currentSchemas.mockRejectedValueOnce(new KnowledgeImporterHostError('Configuration is busy.', 503));
    await expect(host.flush(flush)).rejects.toMatchObject({ status: 503, message: 'Configuration is busy.' });
    expect(await page()).toBeUndefined();
    expect((await host.flush(flush)).created).toBe(1);
  });

  it('keeps the schemas from construction without a hook', async () => {
    const { host, request, page } = await run(false);
    expect((await host.flush(await request([op({ count: 1 })]))).refused).toEqual([]);
    const { refused } = await host.flush(await request([op({ count: 1, note: 'new field' })]));
    expect(refused).toMatchObject([{ sourceId: 'a', reason: 'invalid' }]);
    expect((await page())?.properties).toEqual({ count: 1 });
  });
});
