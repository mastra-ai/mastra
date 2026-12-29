import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { standardSchemaToJSONSchema } from '../../schema';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { MAX_KNOWLEDGE_SEQUENCE_TYPE_FILTER } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { KnowledgeImporter } from '../importers/define';
import type { KnowledgeImporterContext } from '../importers/define';
import { knowledgeImporterFlushDigest } from '../importers/host';
import { Knowledge } from '../index';
import { KnowledgeSemanticIndex } from '../semantic';
import { agentRunContext } from './agent-run-context';
import type { EmbedderState } from './semantic-fixtures';
import { conceptEmbedder, MemoryVector } from './semantic-fixtures';

type Result = Record<string, any>;
const RETRY_DELAYS = KnowledgeSemanticIndex.retryDelaysMs;

describe('Knowledge semantic search over sequence items', () => {
  let storage: InMemoryStore;
  let store: KnowledgeStorage;
  let vector: MemoryVector;
  let embedder: EmbedderState;
  let warnings: string[];
  let knowledge: Knowledge;

  const as = (held: string[], agentId = 'sam') => {
    const tools = knowledge.createTools();
    return async (tool: string, input: Record<string, unknown>): Promise<Result> =>
      (await tools[tool]!.execute!(input as never, agentRunContext(agentId, held) as never)) as Result;
  };
  const acme = () => as(['org:acme', 'resource:u-acme']);
  const globex = () => as(['org:globex', 'resource:u-globex'], 'gil');
  const itemTexts = (result: Result) =>
    result.results.filter((hit: Result) => hit.type === 'item').map((hit: Result) => hit.item.body ?? hit.item.title);

  async function log(name: string, scope = 'org:acme', run = acme()) {
    const page = (await run('knowledge_page', { op: 'write', scope, name, sequence: { orderBy: 'timeline' } })).page;
    return { id: page.id as string, ref: page.ref as string };
  }
  const append = (run: ReturnType<typeof as>, ref: string, body: string, extra: Record<string, unknown> = {}) =>
    run('knowledge_sequence', { op: 'append', in: ref, body, ...extra });

  beforeEach(async () => {
    storage = new InMemoryStore();
    store = (await storage.getStore('knowledge'))!;
    vector = new MemoryVector();
    embedder = { fail: false, calls: 0 };
    warnings = [];
    knowledge = new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      tools: true,
      vector,
      embedder: conceptEmbedder(embedder),
    });
    (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };
    KnowledgeSemanticIndex.retryDelaysMs = [1, 1, 1];
  });
  afterEach(() => {
    KnowledgeSemanticIndex.retryDelaysMs = RETRY_DELAYS;
  });

  it('refuses a property or cursor search when the store does not promise to apply it', async () => {
    const run = acme();
    const page = await log('Releases');
    await append(run, page.ref, 'release notes');
    const capabilities = { ...store.getCapabilities() };
    Reflect.deleteProperty(capabilities, 'supportsItemSearchOptions');
    vi.spyOn(store, 'getCapabilities').mockReturnValue(capabilities);
    for (const options of [{ properties: { edition: 2 } }, { cursor: 'last' }]) {
      await expect(run('knowledge_search', { query: 'release', ...options })).rejects.toMatchObject({
        name: 'KnowledgeUnsupportedCapabilityError',
      });
    }
    expect(itemTexts(await run('knowledge_search', { query: 'release' }))).toEqual(['release notes']);
  });

  it('filters item properties before ranking and pages beyond fifty even with semantic search enabled', async () => {
    const run = acme();
    const page = await log('Releases');
    for (let i = 0; i < 51; i++) {
      await append(run, page.ref, `release ${i}`, { properties: { edition: 2 } });
      await append(run, page.ref, `release launch ${i}`, { properties: { edition: '2' } });
    }
    const query = { query: 'release launch', properties: { edition: 2 }, limit: 50 };
    const first = await run('knowledge_search', query);
    expect(first.results).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await run('knowledge_search', { ...query, cursor: first.nextCursor });
    expect(second.results).toHaveLength(1);
    expect(second.nextCursor).toBeUndefined();
    expect(new Set([...itemTexts(first), ...itemTexts(second)])).toEqual(
      new Set(Array.from({ length: 51 }, (_, i) => `release ${i}`)),
    );
  });

  it('reads sequence items only for sequence pages in a mixed listing', async () => {
    const support = await log('Support');
    await append(acme(), support.ref, 'First call');
    await knowledge.upsertPage({ scope: 'org:acme', path: 'other', name: 'Other', body: 'Plain page' });
    const summaries = vi.spyOn(store.sequences!, 'listSequenceSummaries');
    const lookups = vi.spyOn(store.sequences!, 'getSequence');
    const result = await knowledge.reembed({ limit: 2 });
    expect(result.embedded).toEqual({ pages: 2, notes: 0, items: 1 });
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(lookups.mock.calls.every(([input]) => input.pageId === support.id)).toBe(true);
  });

  it('finds a sequence item semantically with revision IDs after migration', async () => {
    await vector.createIndex({ indexName: 'knowledge_pages_dimension_4', dimension: 4 });
    const support = await log('Log');
    const body = 'Customer asked for their money back';
    await append(acme(), support.ref, body);
    const search = () => acme()('knowledge_search', { query: 'reimbursement', in: support.ref });
    expect(itemTexts(await search())).toEqual([]);
    expect((await knowledge.reembed()).failed).toEqual([]);
    expect(itemTexts(await search())).toEqual([body]);
    expect(vector.ids().every(id => /^[a-f0-9]{64}$/.test(id))).toBe(true);
  });

  it('finds an item by meaning that shares no word with the query, mixed in and with `in`', async () => {
    const support = await log('Support log');
    await append(acme(), support.ref, 'Customer asked for their money back');
    await append(acme(), support.ref, 'Courier lost the parcel');

    expect(await store.sequences!.searchItems({ query: 'reimbursement', read: 'all', limit: 10 })).toEqual([]);
    expect(itemTexts(await acme()('knowledge_search', { query: 'reimbursement' }))[0]).toBe(
      'Customer asked for their money back',
    );
    expect(itemTexts(await acme()('knowledge_search', { query: 'reimbursement', in: support.ref }))[0]).toBe(
      'Customer asked for their money back',
    );
  });

  it('returns the newer item when it changes between keyword and semantic reads', async () => {
    const support = await log('Support log');
    const item = (await append(acme(), support.ref, 'Refund issued yesterday')).item;
    const query = vector.query.bind(vector);
    vector.query = async input => {
      vector.query = query;
      await acme()('knowledge_sequence', {
        op: 'edit',
        item: item.ref,
        version: item.version,
        body: 'Refund issued today',
      });
      return query(input);
    };
    expect(itemTexts(await acme()('knowledge_search', { query: 'refund', in: support.ref }))).toEqual([
      'Refund issued today',
    ]);
  });

  it('warns about stale meaning matches when embedding a committed edit fails', async () => {
    const support = await log('Support log');
    const item = (await append(acme(), support.ref, 'Customer wants money back')).item;
    embedder.fail = true;
    const edited = await acme()('knowledge_sequence', {
      op: 'edit',
      item: item.ref,
      version: item.version,
      body: 'Holiday rota posted',
    });
    expect(edited.item.body).toBe('Holiday rota posted');
    expect(warnings.some(warning => warning.includes('missing or stale'))).toBe(true);
    expect(warnings.some(warning => warning.includes('keyword-only'))).toBe(false);
  });

  it("never returns another scope's items, and they take no result slots", async () => {
    const theirs = await log('Globex log', 'org:globex', globex());
    for (let i = 0; i < 25; i++) await append(globex(), theirs.ref, `refund refund money back ${i}`);
    const ours = await log('Acme log');
    await append(acme(), ours.ref, 'reimbursement sent');

    const found = await acme()('knowledge_search', { query: 'refund', limit: 3 });
    expect(itemTexts(found)).toEqual(['reimbursement sent']);
  });

  it('drops stamped items the reader cannot see before they take result slots', async () => {
    await log('Globex log', 'org:globex', globex());
    const [globexScope] = await store.getScopesByAddress(['org:globex']);
    const ours = await log('Acme log');
    for (let i = 0; i < 3; i++) {
      const item = (await append(acme(), ours.ref, `refund refund money back ${i}`)).item;
      const [record] = (
        await store.sequences!.listItems({ sequenceId: ours.id, read: 'all', limit: 100 })
      ).items.filter(row => row.body === item.body);
      await store.sequences!.upsertItem({
        resolvedSchema: null,
        sequenceId: ours.id,
        externalId: record!.externalId,
        occurredAt: record!.occurredAt,
        body: record!.body,
        writtenBy: record!.writtenBy,
        stampScopeIds: [globexScope!.id],
      });
    }
    await append(acme(), ours.ref, 'reimbursement sent');
    await append(acme(), ours.ref, 'reimbursement queued');

    const found = await acme()('knowledge_search', { query: 'refund', limit: 2 });
    expect(itemTexts(found).sort()).toEqual(['reimbursement queued', 'reimbursement sent']);
  });

  it('drops an item from meaning search when it is removed, and follows an edit', async () => {
    const support = await log('Support log');
    const a = (await append(acme(), support.ref, 'Customer wants money back')).item;
    const b = (await append(acme(), support.ref, 'Holiday rota posted')).item;

    const itemVectors = () => vector.ids().filter(id => vector.label(id).startsWith('item:'));
    expect(itemVectors()).toHaveLength(2);

    // Meaning search returns the nearest live items, so the removed one is gone and the other is next.
    await acme()('knowledge_sequence', { op: 'remove', item: a.ref, version: a.version });
    expect(itemVectors()).toHaveLength(1);
    expect(itemTexts(await acme()('knowledge_search', { query: 'reimbursement', in: support.ref }))).toEqual([
      'Holiday rota posted',
    ]);

    // The edit replaces the vector: the new text ranks for its meaning, under the same id.
    const before = vector.indexes.values().next().value!.rows.get(itemVectors()[0]!);
    await acme()('knowledge_sequence', { op: 'edit', item: b.ref, version: b.version, body: 'Refund issued' });
    expect(itemVectors()).toHaveLength(1);
    expect(vector.indexes.values().next().value!.rows.get(itemVectors()[0]!)).not.toEqual(before);
    expect(itemTexts(await acme()('knowledge_search', { query: 'reimbursement', in: support.ref }))).toEqual([
      'Refund issued',
    ]);
  });

  it('leaves no vector for an item removed while its edit was embedding', async () => {
    const inner = conceptEmbedder(embedder);
    let pause: (() => Promise<void>) | undefined;
    knowledge = new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      tools: true,
      vector,
      embedder: {
        ...inner,
        doEmbed: async (options: never) => {
          const hook = pause;
          pause = undefined;
          await hook?.();
          return (inner.doEmbed as (o: never) => Promise<unknown>)(options);
        },
      } as never,
    });
    (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };
    const support = await log('Support log');
    const a = (await append(acme(), support.ref, 'Customer wants money back')).item;
    const itemVectors = () => vector.ids().filter(id => vector.label(id).startsWith('item:'));
    expect(itemVectors()).toHaveLength(1);

    // The edit has committed version 2; the remove lands before its vector write.
    pause = async () => {
      await acme()('knowledge_sequence', { op: 'remove', item: a.ref, version: 2 });
    };
    await acme()('knowledge_sequence', { op: 'edit', item: a.ref, version: 1, body: 'Refund issued' });
    expect(itemVectors()).toEqual([]);
  });

  it('leaves the newest text indexed when an older edit finishes its vector write last', async () => {
    const inner = conceptEmbedder(embedder);
    let pause: (() => Promise<void>) | undefined;
    knowledge = new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      tools: true,
      vector,
      embedder: {
        ...inner,
        doEmbed: async (options: never) => {
          const hook = pause;
          pause = undefined;
          await hook?.();
          return (inner.doEmbed as (o: never) => Promise<unknown>)(options);
        },
      } as never,
    });
    (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };
    const support = await log('Support log');
    const a = (await append(acme(), support.ref, 'Customer wants money back')).item;
    // The concept axis an item's vector leans on: 1 shipping, 2 holiday.
    const axis = () => {
      const [row] = [...vector.indexes.values()].flatMap(index =>
        [...index.rows].filter(([id]) => vector.label(id).startsWith('item:')).map(([, v]) => v),
      );
      return row!.indexOf(Math.max(...row!));
    };

    // Edit v2 has committed; edit v3 commits and indexes while v2 is still embedding.
    pause = async () => {
      await acme()('knowledge_sequence', { op: 'edit', item: a.ref, version: 2, body: 'Planning a holiday' });
    };
    await acme()('knowledge_sequence', { op: 'edit', item: a.ref, version: 1, body: 'Lost in shipping' });
    expect(axis()).toBe(2);
  });

  it.each(['remove', 'edit', 'exhaust'] as const)(
    'rechecks storage after a %s during a repair write',
    async operation => {
      const inner = conceptEmbedder(embedder);
      let pause: (() => Promise<void>) | undefined;
      knowledge = new Knowledge({
        storage,
        scopes: knowledgeMemoryScopes(),
        tools: true,
        vector,
        embedder: {
          ...inner,
          doEmbed: async (options: never) => {
            const hook = pause;
            pause = undefined;
            await hook?.();
            return (inner.doEmbed as (o: never) => Promise<unknown>)(options);
          },
        } as never,
      });
      (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };
      const support = await log('Support log');
      const a = (await append(acme(), support.ref, 'Customer wants money back')).item;
      pause = async () => {
        await acme()('knowledge_sequence', { op: 'edit', item: a.ref, version: 2, body: 'Planning a holiday' });
        // The old edit will now repair to v3. Commit the next change while that repair embeds.
        let version = 3;
        const duringRepair = async () => {
          await acme()('knowledge_sequence', {
            op: operation === 'remove' ? 'remove' : 'edit',
            item: a.ref,
            version: version++,
            ...(operation !== 'remove' ? { body: `Refund issued ${version}` } : {}),
          });
          if (operation === 'exhaust' && version < 6) pause = duringRepair;
        };
        pause = duringRepair;
      };
      await acme()('knowledge_sequence', { op: 'edit', item: a.ref, version: 1, body: 'Lost in shipping' });
      const rows = [...vector.indexes.values()].flatMap(index =>
        [...index.rows].filter(([id]) => vector.label(id).startsWith('item:')).map(([, v]) => v),
      );
      if (operation === 'exhaust') {
        expect(
          warnings.some(warning =>
            warning.includes(`exhausted 3 repairs for sequence item ${a.ref.split('@').at(-1)}`),
          ),
        ).toBe(true);
        expect(embedder.calls).toBeLessThanOrEqual(10);
      } else if (operation === 'remove') expect(rows).toEqual([]);
      else {
        expect(rows).toHaveLength(1);
        expect(rows[0]!.indexOf(Math.max(...rows[0]!))).toBe(0);
      }
    },
  );

  it('keeps a committed edit when the read after its vector write fails', async () => {
    const support = await log('Support log');
    const a = (await append(acme(), support.ref, 'Customer wants money back')).item;
    const sequences = store.sequences!;
    const read = sequences.getItemsByExternalId.bind(sequences);
    // The recheck read after the vector write fails once.
    const upsert = vector.upsert.bind(vector);
    vector.upsert = async input => {
      vector.upsert = upsert;
      sequences.getItemsByExternalId = async () => {
        sequences.getItemsByExternalId = read;
        throw new Error('Connection terminated');
      };
      return upsert(input);
    };
    const edited = await acme()('knowledge_sequence', { op: 'edit', item: a.ref, version: 1, body: 'Refund issued' });
    expect(edited.item).toMatchObject({ body: 'Refund issued', version: 2 });
    expect(
      warnings.some(
        warning => warning.includes('semantic index recheck failed') && warning.includes('Connection terminated'),
      ),
    ).toBe(true);
  });

  it("hides a deleted sequence page's items with no reindex", async () => {
    // The run owns its resource scope, so it may delete the page there.
    const support = await log('Support log', 'resource:u-acme');
    await append(acme(), support.ref, 'Customer wants money back');
    expect(itemTexts(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual([
      'Customer wants money back',
    ]);
    const vectors = vector.ids().length;
    await acme()('knowledge_page', { op: 'delete', page: support.ref });
    expect(itemTexts(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual([]);
    expect(vector.ids().length).toBeLessThanOrEqual(vectors);
  });

  it('applies item filters to meaning hits', async () => {
    const support = await log('Support log');
    await append(acme(), support.ref, 'Customer wants money back', { type: 'ticket' });
    await append(acme(), support.ref, 'Refund approved', { type: 'note' });
    expect(
      itemTexts(await acme()('knowledge_search', { query: 'reimbursement', in: support.ref, types: ['ticket'] })),
    ).toEqual(['Customer wants money back']);
    expect(
      itemTexts(
        await acme()('knowledge_search', {
          query: 'reimbursement',
          in: support.ref,
          until: new Date(Date.now() - 3_600_000).toISOString(),
        }),
      ),
    ).toEqual([]);
  });

  it('treats `types` with `untyped` as either, the same as keyword item search', async () => {
    const support = await log('Support log');
    await append(acme(), support.ref, 'Customer wants money back', { type: 'ticket' });
    await append(acme(), support.ref, 'Refund approved');
    const search = (filters: Record<string, unknown>) =>
      acme()('knowledge_search', { query: 'reimbursement', in: support.ref, ...filters });
    expect(itemTexts(await search({ types: ['ticket'], untyped: true })).sort()).toEqual([
      'Customer wants money back',
      'Refund approved',
    ]);
    expect(itemTexts(await search({ types: ['ticket'] }))).toEqual(['Customer wants money back']);
    expect(itemTexts(await search({ untyped: true }))).toEqual(['Refund approved']);
    // Type keys and the filter size are in the input schema, so input validation refuses them first.
    expect(await search({ types: ['Not A Key'] })).toMatchObject({
      error: true,
      message: expect.stringMatching(/types\.0: must match pattern/),
    });
    const tooMany = Array.from({ length: MAX_KNOWLEDGE_SEQUENCE_TYPE_FILTER + 1 }, (_, i) => `t${i}`);
    expect(await search({ types: tooMany })).toMatchObject({
      error: true,
      message: expect.stringMatching(/types: must NOT have more than 20 items/),
    });
    expect(warnings.filter(w => w.includes('semantic search failed'))).toEqual([]);
  });

  it('keeps an item write when the embedder is down, warns, and still finds it by keyword', async () => {
    const support = await log('Support log');
    embedder.fail = true;
    const appended = await append(acme(), support.ref, 'Customer wants a refund');
    expect(appended.item.body).toBe('Customer wants a refund');
    expect(warnings.some(w => /item/.test(w))).toBe(true);
    embedder.fail = false;
    expect(itemTexts(await acme()('knowledge_search', { query: 'refund', in: support.ref }))).toEqual([
      'Customer wants a refund',
    ]);
  });

  it('describes search the same way whether or not this Knowledge has semantic search', async () => {
    // A host can list tools from one Knowledge and search through another that has the index,
    // so the description must not say how matching works.
    const plain = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    const tool = knowledge.createTools().knowledge_search!;
    expect(plain.createTools().knowledge_search!.description).toBe(tool.description);
    const text = JSON.stringify([
      tool.description,
      standardSchemaToJSONSchema(tool.inputSchema as never, { io: 'input' }),
    ]);
    expect(text).toContain('A search term or short phrase.');
    expect(text).toContain('Paged search can return fewer items than an unpaged search for the same query.');
    expect(text).not.toMatch(/keyword|meaning|semantic|hybrid/i);
  });

  describe('importer flushes', () => {
    class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed' }) {
      async import(_ctx: KnowledgeImporterContext<Record<string, never>, never>) {}
    }
    const message = (externalId: string, body: string) => ({
      op: 'sequenceItem' as const,
      sequence: 'general',
      sequenceItem: { externalId, occurredAt: '2026-11-29T10:00:00.000Z', body },
    });

    it.each([
      ['remove', false],
      ['edit', false],
      ['remove', true],
      ['edit', true],
      ['exhaust', false],
    ] as const)('rechecks importer items after concurrent %s (during repair: %s)', async (action, repair) => {
      const model = conceptEmbedder(embedder);
      if (model.specificationVersion !== 'v2') throw new Error('Expected v2 test embedder');
      knowledge = new Knowledge({
        storage,
        scopes: { ...knowledgeMemoryScopes(), 'docs:$orgId': {} },
        tools: true,
        vector,
        embedder: model,
        importers: [new Feed({ id: 'b1', target: 'docs:acme#feed' })],
      });
      (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };
      const host = knowledge.importers!.host;
      const started = await host.startRun('b1');
      if (started.status === 'skipped') throw new Error('skipped');
      const flush = async (seq: number, ops: Parameters<typeof knowledgeImporterFlushDigest>[0]['ops']) =>
        host.flush({
          runId: started.runId,
          generation: started.generation,
          seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
      await flush(1, [{ op: 'upsert', item: { sourceId: 'general', title: 'General', body: '', sequence: {} } }]);
      // Repairs can reuse a published digest without an upsert. Interrupt the embedding itself.
      const embed = model.doEmbed.bind(model);
      let overlapped = false;
      let inNestedFlush = false;
      let writes = 0;
      vi.spyOn(model, 'doEmbed').mockImplementation(async input => {
        if (!inNestedFlush) {
          writes++;
          if (writes === 1 || (repair && writes === 2) || action === 'exhaust') {
            overlapped = true;
            inNestedFlush = true;
            await flush(
              writes + 2,
              action === 'exhaust'
                ? [message('m1', `Refund issued ${writes}`)]
                : repair && writes === 1
                  ? [message('m1', 'Refund issued')]
                  : action === 'remove'
                    ? [{ op: 'removeSequenceItem', sequence: 'general', externalId: 'm1' }]
                    : [message('m1', 'Holiday rota posted')],
            );
            inNestedFlush = false;
          }
        }
        return embed(input);
      });
      await flush(2, [message('m1', 'Courier lost the parcel')]);
      expect(overlapped).toBe(true);
      const ids = vector.ids().filter(id => vector.label(id).startsWith('item:'));
      if (action === 'remove') expect(ids).toEqual([]);
      else if (action === 'exhaust') {
        expect(writes).toBe(4);
        expect(warnings.some(w => w.includes('m1') && w.includes('stopped after 3 repairs'))).toBe(true);
      } else {
        const rows = [...vector.indexes.values()].flatMap(index => [...index.rows.entries()]);
        const v = rows.find(([id]) => id === ids[0])![1];
        expect(v.indexOf(Math.max(...v))).toBe(2);
      }
    });

    it.each(['during indexing', 'in the same flush'] as const)(
      'keeps repairing a live item when vector deletion is unavailable and an item is removed %s',
      async when => {
        knowledge = new Knowledge({
          storage,
          scopes: { ...knowledgeMemoryScopes(), 'docs:$orgId': {} },
          tools: true,
          vector,
          embedder: conceptEmbedder(embedder),
          importers: [new Feed({ id: 'b1', target: 'docs:acme#feed' })],
        });
        (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };
        const host = knowledge.importers!.host;
        const started = await host.startRun('b1');
        if (started.status === 'skipped') throw new Error('skipped');
        const flush = async (seq: number, ops: Parameters<typeof knowledgeImporterFlushDigest>[0]['ops']) =>
          host.flush({
            runId: started.runId,
            generation: started.generation,
            seq,
            digest: await knowledgeImporterFlushDigest({ ops }),
            ops,
          });
        await flush(1, [{ op: 'upsert', item: { sourceId: 'general', title: 'General', body: '', sequence: {} } }]);
        const first = [message('m1', 'Customer wants money back'), message('m2', 'Courier lost the parcel')];
        if (when === 'in the same flush') await flush(2, first);
        // Like Astra: the store can't delete vectors by id.
        vector.failDeletes = true;
        const upsert = vector.upsert.bind(vector);
        let overlapped = false;
        vector.upsert = async input => {
          if (!overlapped && input.metadata?.some(m => m.kind === 'item')) {
            overlapped = true;
            // While the outer flush embeds, a newer flush edits m2 (and, during indexing, removes m1).
            await flush(
              when === 'during indexing' ? 3 : 4,
              when === 'during indexing'
                ? [
                    { op: 'removeSequenceItem', sequence: 'general', externalId: 'm1' },
                    message('m2', 'Holiday rota posted'),
                  ]
                : [message('m2', 'Holiday rota posted')],
            );
          }
          return upsert(input);
        };
        await flush(
          when === 'during indexing' ? 2 : 3,
          when === 'during indexing'
            ? first
            : [{ op: 'removeSequenceItem', sequence: 'general', externalId: 'm1' }, message('m2', 'Refund issued')],
        );
        expect(overlapped).toBe(true);

        const rows = [...vector.indexes.values()].flatMap(index => [...index.rows.entries()]);
        const items = await store.sequences!.getItemsByExternalId({
          sequenceId: (await store.getPageByPath({
            scopeId: (await store.getScopesByAddress(['docs:acme']))[0]!.id,
            path: ['feed', 'general'],
            read: 'all',
          }))!.id,
          externalIds: ['m2'],
        });
        const m2 = items.get('m2')!;
        // Physical rows can include retired versions when the adapter cannot delete by ID.
        const manifest = await new KnowledgeSemanticIndex(
          vector,
          conceptEmbedder(embedder),
          async () => store,
        ).manifest();
        const { state } = (await manifest.state())!;
        const active = await manifest.active({ kind: 'item', sequenceId: m2.sequenceId, id: m2.id }, state.indexName);
        const v = rows.find(([id]) => id === active.batch!.ids[0])![1];
        // Axis 2 is holiday: m2's vector follows its edit, not the text the outer flush embedded.
        expect(v.indexOf(Math.max(...v))).toBe(2);
        expect(await manifest.list(`debt:${state.indexName}:`, 1)).toHaveLength(1);
        if (when === 'in the same flush')
          expect(warnings.some(w => w.includes('deleteVectors is not supported'))).toBe(true);
      },
    );

    it('repairs the published prefix when a later embedding batch fails after an overlapping edit', async () => {
      const base = conceptEmbedder(embedder);
      let overlap: (() => Promise<void>) | undefined;
      knowledge = new Knowledge({
        storage,
        scopes: { ...knowledgeMemoryScopes(), 'docs:$orgId': {} },
        tools: true,
        vector,
        embedder: {
          ...base,
          maxEmbeddingsPerCall: 1,
          supportsParallelCalls: false,
          doEmbed: async (input: { values: string[] }) => {
            if (input.values.some(text => text.toLowerCase().includes('courier'))) {
              const hook = overlap;
              overlap = undefined;
              await hook?.();
              throw new Error('later batch failed');
            }
            return (base as any).doEmbed(input);
          },
        } as never,
        importers: [new Feed({ id: 'b1', target: 'docs:acme#feed' })],
      });
      (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };
      const host = knowledge.importers!.host;
      const started = await host.startRun('b1');
      if (started.status === 'skipped') throw new Error('skipped');
      const flush = async (seq: number, ops: Parameters<typeof knowledgeImporterFlushDigest>[0]['ops']) =>
        host.flush({
          runId: started.runId,
          generation: started.generation,
          seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
      await flush(1, [{ op: 'upsert', item: { sourceId: 'general', title: 'General', body: '', sequence: {} } }]);
      overlap = async () => {
        await flush(3, [message('m1', 'Holiday rota posted')]);
      };
      await flush(2, [message('m1', 'Customer wants money back'), message('m2', 'Courier lost the parcel')]);
      const [scope] = await store.getScopesByAddress(['docs:acme']);
      const page = await store.getPageByPath({ scopeId: scope!.id, path: ['feed', 'general'], read: 'all' });
      const item = (await store.sequences!.getItemsByExternalId({ sequenceId: page!.id, externalIds: ['m1'] })).get(
        'm1',
      )!;
      const row = [...vector.indexes.values()]
        .map(index => [...index.rows].find(([id]) => vector.label(id) === `item:${page!.id}/${item.id}`)?.[1])
        .find(Boolean)!;
      expect(row.indexOf(Math.max(...row))).toBe(2);
      expect(item.body).toBe('Holiday rota posted');
      expect(item.version).toBe(2);
      expect(warnings.some(warning => warning.includes('later batch failed'))).toBe(true);
    });

    it('embeds a flush of items in one batch after commit, and searches them by meaning', async () => {
      const batches: number[] = [];
      const base = conceptEmbedder(embedder);
      let visibleAtEmbed: number | undefined;
      knowledge = new Knowledge({
        storage,
        scopes: { ...knowledgeMemoryScopes(), 'docs:$orgId': { access: [{ principal: 'self', role: 'viewer' }] } },
        tools: true,
        vector,
        embedder: {
          ...base,
          maxEmbeddingsPerCall: 100,
          doEmbed: async (input: { values: string[] }) => {
            batches.push(input.values.length);
            // The item batch embeds after commit: the rows are already readable outside the flush.
            if (input.values.length > 1) {
              const sequenceId = await channelId();
              visibleAtEmbed = sequenceId
                ? (await store.sequences!.listItems({ sequenceId, read: 'all', limit: 10 })).items.length
                : 0;
            }
            return (base as any).doEmbed(input);
          },
        } as never,
        importers: [new Feed({ id: 'b1', target: 'docs:acme#feed' })],
      });
      (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };
      const channelId = async () => {
        const [scope] = await store.getScopesByAddress(['docs:acme']);
        return (await store.getPageByPath({ scopeId: scope!.id, path: ['feed', 'general'], read: 'all' }))?.id;
      };
      const host = knowledge.importers!.host;
      const started = await host.startRun('b1');
      if (started.status === 'skipped') throw new Error('skipped');
      const ops = [
        { op: 'upsert' as const, item: { sourceId: 'general', title: 'General', body: '', sequence: {} } },
        message('m1', 'Customer wants money back'),
        message('m2', 'Courier lost the parcel'),
        message('m3', 'Holiday rota posted'),
      ];
      const digest = await knowledgeImporterFlushDigest({ ops });
      batches.length = 0;
      await host.flush({ runId: started.runId, generation: started.generation, seq: 1, digest, ops });
      // The channel page embeds on its own; its three items embed in one call.
      expect(batches.filter(n => n > 1)).toEqual([3]);
      expect(batches.filter(n => n === 1).length).toBeLessThanOrEqual(2);
      expect(visibleAtEmbed).toBe(3);

      const items = (await store.sequences!.listItems({ sequenceId: (await channelId())!, read: 'all', limit: 10 }))
        .items;
      expect(
        vector
          .sources()
          .filter(id => vector.label(id).startsWith('item:'))
          .sort(),
      ).toEqual(items.map(item => `item:${item.sequenceId}/${item.id}`).sort());

      // A reader of the importer's target finds an imported item by meaning, with no shared word.
      const reader = as(['docs:acme', 'resource:u-acme']);
      expect(itemTexts(await reader('knowledge_search', { query: 'reimbursement' }))[0]).toBe(
        'Customer wants money back',
      );

      // A second flush that removes one item drops its vector after commit.
      const removeOps = [{ op: 'removeSequenceItem' as const, sequence: 'general', externalId: 'm2' }];
      await host.flush({
        runId: started.runId,
        generation: started.generation,
        seq: 2,
        digest: await knowledgeImporterFlushDigest({ ops: removeOps }),
        ops: removeOps,
      });
      expect(vector.ids().filter(id => vector.label(id).startsWith('item:'))).toHaveLength(2);
    });
  });
});
