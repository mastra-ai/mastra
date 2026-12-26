import { estimateTokenCount } from 'tokenx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeConflictError } from '../../storage/domains/knowledge';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import type { MastraEmbeddingModel } from '../../vector';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { KnowledgeSemanticIndex } from '../semantic';
import { SemanticManifest } from '../semantic-manifest';
import { agentRunContext } from './agent-run-context';
import type { EmbedderState } from './semantic-fixtures';
import { conceptEmbedder, MemoryVector } from './semantic-fixtures';

type Result = Record<string, any>;
const RETRY_DELAYS = KnowledgeSemanticIndex.retryDelaysMs;

describe('Knowledge semantic search', () => {
  let store: KnowledgeStorage;
  let vector: MemoryVector;
  let embedder: EmbedderState;
  let warnings: string[];
  let knowledge: Knowledge;
  let composite: InMemoryStore;

  const as = (held: string[]) => {
    const tools = knowledge.createTools();
    return async (tool: string, input: Record<string, unknown>): Promise<Result> => {
      return (await tools[tool]!.execute!(input as never, agentRunContext('a', held) as never)) as Result;
    };
  };
  const acme = () => as(['org:acme', 'resource:u-acme']);
  const globex = () => as(['org:globex', 'resource:u-globex']);
  const titles = (result: Result) =>
    result.results.map((hit: Result) => (hit.type === 'note' ? `note:${hit.note.text}` : hit.page.name));

  beforeEach(async () => {
    const storage = new InMemoryStore();
    composite = storage;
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

  it('retries the first chunk after briefly losing ownership of a targeted page', async () => {
    const scopes = knowledgeMemoryScopes();
    const model = conceptEmbedder(embedder);
    const index = new Knowledge({ storage: composite, scopes, vector, embedder: model });
    const host = new Knowledge({ storage: composite, scopes });
    await index.upsertPage({ scope: 'org:acme', path: 'seed', name: 'Seed', body: 'seed' });
    const send = vi.spyOn(model, 'doEmbed');
    const { page } = await host.upsertPage({
      scope: 'org:acme',
      path: 'long',
      name: 'Long',
      body: 'STARTMARKER ' + 'refund '.repeat(12000),
    });
    let checks = 0;
    const refresh = () =>
      index.reconcileSearchPages({ pageIds: [page.id], isCurrent: async ids => (++checks === 2 ? [] : ids) });
    expect((await refresh()).indexed).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect((await refresh()).indexed).toEqual([page.id]);
    expect(send.mock.calls[0]![0].values[0]).toContain('STARTMARKER');
    expect(send.mock.calls.length).toBeGreaterThan(1);
  });

  it('excludes scope pages from targeted refresh', async () => {
    const { page } = await knowledge.upsertPage({ scope: 'org:acme', path: 'seed', name: 'Seed', body: 'seed' });
    const before = embedder.calls;
    expect(await knowledge.reconcileSearchPages({ pageIds: [page.scopeId], isCurrent: async ids => ids })).toEqual({
      indexed: [],
      unchanged: [],
    });
    expect(embedder.calls).toBe(before);
  });
  it.each(['changed', 'generation', 'ownership', 'long'])(
    'rechecks a partial targeted batch after vector I/O: %s',
    async mode => {
      const scopes = knowledgeMemoryScopes();
      const model = Object.assign(conceptEmbedder(embedder), { maxEmbeddingsPerCall: 2 });
      const index = new Knowledge({ storage: composite, scopes, vector, embedder: model });
      const host = new Knowledge({ storage: composite, scopes });
      const input = { scope: 'org:acme', path: 'first', name: 'First', body: 'refund' };
      await index.upsertPage({ ...input, path: 'seed', name: 'Seed' });
      const ids: string[] = [];
      for (let n = 0; n < 3; n++)
        ids.push(
          (
            await host.upsertPage({
              ...input,
              path: `p${n}`,
              name: `P${n}`,
              body: n === 2 && mode === 'long' ? 'refund '.repeat(12000) : 'refund',
            })
          ).page.id,
        );
      const before = embedder.calls;
      const original = vector.upsert.bind(vector);
      vi.spyOn(vector, 'upsert').mockImplementationOnce(async opts => {
        const written = await original(opts);
        if (mode === 'changed') await host.upsertPage({ ...input, path: 'p0', name: 'P0', body: 'different' });
        if (mode === 'generation') {
          const manifest = await new KnowledgeSemanticIndex(vector, model, async () => store).manifest();
          const state = (await manifest.state())!;
          await manifest.commit([
            {
              key: state.row.key,
              expected: state.row.version,
              value: JSON.stringify({ ...state.state, generation: 'new', indexName: 'replacement' }),
            },
          ]);
        }
        return written;
      });
      const refresh = () =>
        index.reconcileSearchPages({
          pageIds: ids,
          isCurrent: async ids => (mode === 'ownership' && embedder.calls > before ? [] : ids),
        });
      const result = await refresh();
      if (mode === 'generation' || mode === 'ownership') {
        expect(embedder.calls - before).toBe(1);
        expect(result.indexed).toEqual([]);
        return;
      }
      expect(result.indexed).toEqual(mode === 'changed' ? ids.slice(1) : ids);
      if (mode === 'long') {
        expect(vector.ids().length).toBeGreaterThan(4);
        const calls = embedder.calls;
        expect((await refresh()).unchanged).toEqual(ids);
        expect(embedder.calls).toBe(calls);
      }
    },
  );
  it('stops targeted refresh on a disabled generation or a pause before sending the next batch', async () => {
    const scopes = knowledgeMemoryScopes();
    const index = new Knowledge({ storage: composite, scopes, vector, embedder: conceptEmbedder(embedder) });
    const host = new Knowledge({ storage: composite, scopes });
    const page = { scope: 'org:acme', name: 'seed', path: 'seed', body: 'seed' };
    await index.upsertPage(page);
    const pageIds = [];
    for (const path of ['p0', 'p1']) pageIds.push((await host.upsertPage({ ...page, path, name: path })).page.id);
    const before = embedder.calls;
    expect((await index.reconcileSearchPages({ pageIds, isCurrent: async () => [] })).indexed).toEqual([]);
    expect(embedder.calls).toBe(before);
    embedder.fail = true;
    const result = await index.reconcileSearchPages({ pageIds, isCurrent: async ids => ids, pauseOnError: () => true });
    expect(result.paused).toBe(true);
    expect(embedder.calls - before).toBe(1);
    embedder.fail = false;
    expect((await index.reconcileSearchPages({ pageIds, isCurrent: async ids => ids })).indexed).toEqual(pageIds);
  });

  it.each(['same', 'lease', 'edit', 'rejected'])('refreshes pending pages together: %s', async mode => {
    const model = Object.assign(conceptEmbedder(embedder), { maxEmbeddingsPerCall: 20 });
    const scopes = knowledgeMemoryScopes();
    const index = new Knowledge({ storage: composite, scopes, vector, embedder: model });
    const host = new Knowledge({ storage: composite, scopes });
    await index.upsertPage({ scope: 'org:acme', path: 'seed', name: 'seed', body: 'seed' });
    const pageIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { page } = await host.upsertPage({
        scope: 'org:acme',
        path: `p${i}`,
        name: `p${i}`,
        body: i === 0 ? 'refund '.repeat(100) : 'holiday',
      });
      pageIds.push(page.id);
    }
    if (mode === 'rejected') embedder.maxTokens = 30;
    const calls = embedder.calls,
      writes = vector.upserts;
    const isCurrent = async (ids: string[]) =>
      ids.filter(id => embedder.calls === calls || (mode !== 'lease' && (mode !== 'edit' || id !== pageIds[0])));
    const refresh = () => index.reconcileSearchPages({ pageIds, isCurrent });
    const result = await refresh();
    expect(result.indexed).toEqual(mode === 'lease' ? [] : mode === 'same' ? pageIds : pageIds.slice(1));
    expect(vector.ids()).toHaveLength(1 + result.indexed.length);
    if (mode === 'same') {
      expect(embedder.calls - calls).toBe(1);
      expect(vector.upserts - writes).toBe(1);
      expect((await refresh()).unchanged).toEqual(pageIds);
      expect(embedder.calls - calls).toBe(1);
    }
  });

  it('reconciles only the changed source and retires deleted pages without billing retries', async () => {
    const host = new Knowledge({ storage: composite, scopes: knowledgeMemoryScopes() });
    const input = { scope: 'org:acme', path: 'policy', name: 'Policy', body: 'refund' };
    const { page } = await host.upsertPage(input);
    const ref = { kind: 'page' as const, id: page.id };
    const reconcile = () => knowledge.reconcileSearchSource({ source: ref, isCurrent: async () => true });
    await expect(reconcile()).resolves.toMatchObject({ status: 'indexed', eligible: true, storedChunks: 1 });
    const calls = embedder.calls;
    await expect(reconcile()).resolves.toMatchObject({ status: 'unchanged' });
    expect(embedder.calls).toBe(calls);
    const edit = await host.upsertPage({ ...input, body: 'holiday' });
    await expect(reconcile()).resolves.toMatchObject({ status: 'indexed' });
    await store.deletePage({ id: page.id, expectedVersion: edit.page.version, deletedBy: 'host' });
    await expect(reconcile()).resolves.toMatchObject({ status: 'removed', eligible: false });
    expect(vector.ids()).toEqual([]);
    expect(embedder.calls).toBe(calls + 1);
  });

  it.each(['inactive', 'unguarded', 'activate first', 'activate during CAS', 'rollover', 'wrong index'])(
    'binds retirement to the inspected index: %s',
    async mode => {
      const host = new Knowledge({ storage: composite, scopes: knowledgeMemoryScopes() });
      const { page } = await host.upsertPage({ scope: 'org:acme', path: 'policy', name: 'Policy', body: 'refund' });
      const source = { kind: 'page' as const, id: page.id };
      const reconcile = () => knowledge.reconcileSearchSource({ source, isCurrent: async () => true });
      expect((await reconcile()).status).toBe('indexed');
      const probe = new SemanticManifest(store, vector, 'test', () => true);
      const [model] = await probe.list('state:', 1);
      const identity = model!.key.slice('state:'.length);
      const manifest = new SemanticManifest(store, vector, identity, () => true);
      const { state } = (await manifest.state())!;
      expect(state.ready).toBe(false);
      await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
      expect(await knowledge.cleanupEmbeddings()).toMatchObject({ generationWork: true });
      expect(vector.ids()).toHaveLength(1);
      if (mode === 'unguarded') Object.defineProperty(store, 'lockEmbeddingSource', { value: undefined });
      if (mode === 'activate first') await manifest.activate(state.indexName);
      if (mode === 'wrong index') {
        const { row, batch } = await manifest.active(source, state.indexName);
        expect(
          await manifest.commit([
            { key: row!.key, expected: row!.version, value: JSON.stringify({ ...batch, indexName: 'other' }) },
          ]),
        ).toBe(true);
      }
      if (mode === 'activate during CAS' || mode === 'rollover') {
        const commit = store.commitIndexRecords.bind(store);
        vi.spyOn(store, 'commitIndexRecords').mockImplementationOnce(async input => {
          // Change the model version after detach read its guards, before the conditional write.
          const next =
            mode === 'rollover'
              ? { ...state, indexName: 'replacement', generation: 'replacement' }
              : { ...state, ready: true };
          expect(
            await commit({
              namespace: manifest.namespace,
              changes: [
                { key: model!.key, expected: model!.version, value: JSON.stringify(next) },
                ...(mode === 'rollover' ? [] : [{ key: 'active', expected: null, value: JSON.stringify(identity) }]),
              ],
            }),
          ).toBe(true);
          return commit(input);
        });
      }
      const stale = ['activate during CAS', 'rollover', 'wrong index'].includes(mode);
      expect((await reconcile()).status).toBe(stale ? 'retry' : 'removed');
      expect(vector.ids()).toHaveLength(stale ? 1 : 0);
      if (mode === 'unguarded') expect(await manifest.list('unverified:' + state.indexName + ':', 1)).toHaveLength(1);
      if (mode === 'inactive') {
        expect(await manifest.read(['active'])).toEqual([]);
        await manifest.activate(state.indexName);
        expect((await manifest.state())?.state.ready).toBe(true);
      }
    },
  );

  it('keeps a source row republished between inspection and retirement', async () => {
    const { page } = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'returns',
      name: 'Returns',
      body: 'refund',
    });
    await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
    const manifest = new SemanticManifest(store, vector, 'test', () => true);
    const [row] = await manifest.list('source:', 1);
    const ids = vector.ids();
    expect(ids).toHaveLength(1);
    // Refresh the same batch, so only the version distinguishes the newer publication.
    const isCurrent = vi
      .fn(async () => true)
      .mockImplementationOnce(async () => {
        expect(await manifest.commit([{ key: row!.key, expected: row!.version, value: row!.value }])).toBe(true);
        return true;
      });
    const result = await knowledge.reconcileSearchSource({ source: { kind: 'page', id: page.id }, isCurrent });
    expect(result.status).toBe('retry');
    const [current] = await manifest.read([row!.key]);
    expect(current?.value).toBe(row!.value);
    expect(current?.version).not.toBe(row!.version);
    expect(vector.ids()).toEqual(ids);
  });

  it('keeps the active batch when a deletion is superseded before retirement', async () => {
    const { page } = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'returns',
      name: 'Returns',
      body: 'refund',
    });
    await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
    const ids = vector.ids();
    expect(ids).toHaveLength(1);
    let checks = 0;
    const result = await knowledge.reconcileSearchSource({
      source: { kind: 'page', id: page.id },
      isCurrent: async () => ++checks === 1,
    });
    expect(result.status).toBe('retry');
    expect(vector.ids()).toEqual(ids);
  });

  it('preserves source ownership when the lease expires while acquiring the embedding lock', async () => {
    const { page } = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'returns',
      name: 'Returns',
      body: 'refund',
    });
    await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
    const manifest = new SemanticManifest(store, vector, 'test', () => true);
    const rows = await manifest.list('source:', 1);
    const ids = vector.ids();
    expect(rows).toHaveLength(1);
    expect(ids).toHaveLength(1);
    let current = true;
    vi.spyOn(store, 'lockEmbeddingSource').mockImplementationOnce(async () => {
      current = false;
    });
    const result = await knowledge.reconcileSearchSource({
      source: { kind: 'page', id: page.id },
      isCurrent: async () => current,
    });
    expect(current).toBe(false);
    expect(result.status).toBe('retry');
    expect(await manifest.list('source:', 1)).toEqual(rows);
    expect(await manifest.list('debt:', 1)).toEqual([]);
    expect(vector.ids()).toEqual(ids);
  });

  it('does not publish a superseded source after vector I/O', async () => {
    const host = new Knowledge({ storage: composite, scopes: knowledgeMemoryScopes() });
    const { page } = await host.upsertPage({ scope: 'org:acme', path: 'policy', name: 'Policy', body: 'refund' });
    let current = true;
    const upsert = vector.upsert.bind(vector);
    vi.spyOn(vector, 'upsert').mockImplementationOnce(async input => {
      current = false;
      return upsert(input);
    });
    await expect(
      knowledge.reconcileSearchSource({ source: { kind: 'page', id: page.id }, isCurrent: async () => current }),
    ).resolves.toMatchObject({ status: 'retry' });
    expect(vector.ids()).toEqual([]);
  });

  describe('automatic model retirement', () => {
    const query = { query: 'reimbursement', read: 'all' as const };
    const write = (path: string) => knowledge.upsertPage({ scope: 'org:acme', path, name: path, body: 'refund' });
    const replacement = () =>
      new Knowledge({
        storage: composite,
        scopes: knowledgeMemoryScopes(),
        vector,
        embedder: { ...conceptEmbedder(embedder), modelId: 'replacement' },
      });
    const advance = () => vi.setSystemTime(Date.now() + 301_000);
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await write('returns');
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    it('refuses to activate another generation during cursor resume', async () => {
      await write('second');
      const next = replacement();
      const { nextCursor } = await next.reembed({ limit: 1 });
      expect(nextCursor).toBeTruthy();
      const model = { ...conceptEmbedder(embedder), modelId: 'replacement' };
      const manifest = await new KnowledgeSemanticIndex(vector, model, async () => store).forBackfill().manifest();
      const upsert = vector.upsert.bind(vector);
      vi.spyOn(vector, 'upsert').mockImplementationOnce(async options => {
        await manifest.open(4, true);
        return upsert(options);
      });
      await expect(next.reembed({ cursor: nextCursor })).rejects.toThrow(/reembed/);
      expect((await manifest.state())?.state.ready).toBe(false);
    });
    it('rejects dimension drift on a foreground publication', async () => {
      const m = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      const before = await m.state();
      await expect(m.open(8)).rejects.toThrow(/reembed/);
      expect(await m.state()).toEqual(before);
    });
    it('reports failed backfill when every publication expires', async () => {
      const m = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      const upsert = vector.upsert.bind(vector);
      vector.upsert = async options => {
        const [reservation] = await m.list('pending:', 1);
        await m.commit([{ key: reservation!.key, expected: reservation!.version, value: null }]);
        return upsert(options);
      };
      const result = await replacement().reembed();
      expect(result.failed).toHaveLength(1);
      expect(result.embedded.pages).toBe(0);
      expect(await m.list('retire:', 1)).toEqual([]);
    });
    it('does not count a live revision after a lost source commit', async () => {
      const m = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      const commit = m.commit.bind(m);
      m.commit = async changes => (changes.some(c => c.key.startsWith('source:')) ? false : commit(changes));
      await expect(
        m.publish({ source: { kind: 'page', id: 'lost' }, digest: 'live' }, [[1, 0, 0, 0]], async () => true),
      ).rejects.toThrow(/publish/);
    });
    it('collects a due retirement before a future ticket with a smaller identity', async () => {
      const m = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      await m.commit([{ key: 'retire:0', value: String(Date.now() + 900000), expected: null }]);
      await replacement().reembed();
      advance();
      await replacement().searchPages(query);
      expect(vector.indexes.size).toBe(1);
    });
    it('recovers a created index when state persistence and immediate deletion fail', async () => {
      const m = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      const commit = m.commit.bind(m);
      m.commit = async changes => {
        if (changes.some(c => c.key.startsWith('state:'))) throw new Error('store offline');
        return commit(changes);
      };
      vi.spyOn(vector, 'deleteIndex').mockRejectedValueOnce(new Error('offline'));
      await expect(m.open(4, true)).rejects.toThrow('store offline');
      m.commit = commit;
      advance();
      await m.maintain();
      await m.maintain();
      expect(vector.indexes.size).toBe(1);
    });
    it('reclaims an index created after maintenance drained its expired intent', async () => {
      const m = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      const original = (await m.state())!.state;
      const create = vector.createIndex.bind(vector);
      vi.spyOn(vector, 'createIndex').mockImplementationOnce(async options => {
        advance();
        await m.maintain();
        expect(await m.list('creating:', 1)).toEqual([]);
        expect(await m.list('garbage:', 1)).toEqual([]);
        await create(options);
      });
      await m.open(4, true);
      await m.maintain();
      expect(await vector.listIndexes()).toEqual([original.indexName]);
      expect((await m.state())!.state).toEqual(original);
    });
    it('keeps the published index if its state commit loses the acknowledgement', async () => {
      const m = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      const commit = m.commit.bind(m);
      m.commit = async changes => {
        const ok = await commit(changes);
        if (ok && changes.some(c => c.key.startsWith('state:'))) throw new Error('lost acknowledgement');
        return ok;
      };
      await expect(m.open(4, true)).rejects.toThrow('lost acknowledgement');
      m.commit = commit;
      const published = (await m.state())!.state.indexName;
      await m.activate(published);
      expect(await vector.listIndexes()).toEqual([published]);
    });
    it('reaches rank 401 within the refill budget', async () => {
      const id = vector.ids()[0]!;
      vector.query = async ({ topK = 10 }) => {
        vector.topKs.push(topK);
        return Array.from({ length: topK }, (_, i) => ({ id: i === 400 ? id : `missing${i}`, score: 1 }));
      };
      expect(await knowledge.searchPages({ ...query, limit: 50 })).toHaveLength(1);
      expect(vector.topKs.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1000);
    });
    it('clears retired vectors and records across concurrent cleanup passes', async () => {
      const old = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      const name = (await old.state())!.state.indexName;
      await replacement().reembed();
      advance();
      await Promise.all([replacement().searchPages(query), replacement().searchPages(query)]);
      expect(vector.indexes.has(name)).toBe(false);
      expect(await old.state()).toBeUndefined();
      for (const kind of ['hit', 'source', 'pending', 'debt'])
        expect(await old.list(`${kind}:${name}:`, 1)).toEqual([]);
    });
    it('starts the grace period only after the last successful batch', async () => {
      await write('second');
      const next = replacement();
      const first = await next.reembed({ limit: 1 });
      expect(first.nextCursor).toBeTruthy();
      advance();
      await next.searchPages(query);
      expect(await knowledge.searchPages(query)).toHaveLength(2);
      await next.reembed({ cursor: first.nextCursor });
      expect(vector.indexes.size).toBe(2);
      advance();
      await next.searchPages(query);
      expect(vector.indexes.size).toBe(1);
    });
    it('allows an old writer during the grace period without reversing the switch', async () => {
      const next = replacement();
      await next.reembed();
      await Promise.all([write('late'), next.searchPages(query)]);
      expect(await knowledge.searchPages(query)).toHaveLength(2);
      advance();
      await next.searchPages(query);
      expect(vector.indexes.size).toBe(1);
      expect(await next.searchPages(query)).toHaveLength(1);
    });
    it('activates despite a foreground publication between reading and committing the staged generation', async () => {
      const model = { ...conceptEmbedder(embedder), modelId: 'replacement' };
      const manifest = await new KnowledgeSemanticIndex(vector, model, async () => store).forBackfill().manifest();
      const staged = await manifest.open(4);
      const commit = manifest.commit.bind(manifest);
      manifest.commit = async changes => {
        if (changes.some(c => c.key === 'active')) {
          manifest.commit = commit;
          await manifest.publish(
            { source: { kind: 'page', id: 'parallel' }, digest: 'parallel' },
            [[1, 0, 0, 0]],
            async () => true,
          );
        }
        return commit(changes);
      };
      await manifest.activate(staged.indexName);
      expect((await manifest.state())?.state.ready).toBe(true);
      advance();
      await manifest.maintain();
      expect(await vector.listIndexes()).toEqual([staged.indexName]);
    });
    it('publishes 32 independent sources under the same generation fence', async () => {
      const manifest = await new KnowledgeSemanticIndex(
        vector,
        conceptEmbedder(embedder),
        async () => store,
      ).manifest();
      const name = (await manifest.state())!.state.indexName;
      const sources = Array.from({ length: 32 }, (_, i) => ({ kind: 'page' as const, id: `parallel-${i}` }));
      await Promise.all(
        sources.map(source => manifest.publish({ source, digest: source.id }, [[1, 0, 0, 0]], async () => true)),
      );
      for (const source of sources) expect((await manifest.active(source, name)).batch?.digest).toBe(source.id);
    });
    it('fences a late publication after detach even if the old vector index still exists', async () => {
      const old = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      const name = (await old.state())!.state.indexName;
      const next = replacement();
      await next.reembed();
      const commit = old.commit.bind(old);
      old.commit = async changes => {
        if (changes.some(c => c.key.startsWith('source:'))) {
          old.commit = commit;
          advance();
          vi.spyOn(vector, 'deleteIndex').mockRejectedValueOnce(new Error('offline'));
          await next.searchPages(query);
          expect(await old.state()).toBeUndefined();
        }
        return commit(changes);
      };
      const source = { kind: 'page' as const, id: 'late' };
      await expect(old.publish({ source, digest: 'late' }, [[1, 0, 0, 0]], async () => true)).rejects.toThrow(
        /reembed/,
      );
      expect((await old.active(source, name)).batch).toBeUndefined();
      expect(await old.list('debt:' + name + ':', 1)).toEqual([]);
    });
    it('does not recreate a detached model on an ordinary write', async () => {
      const next = replacement();
      await next.reembed();
      advance();
      await next.searchPages(query);
      await write('late');
      expect(vector.indexes.size).toBe(1);
      expect((await knowledge.reembed()).failed).toEqual([]);
      expect(await knowledge.searchPages(query)).toHaveLength(2);
    });
    it('discards an orphan ticket instead of blocking the next model', async () => {
      const old = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
      await old.commit([{ key: 'retire:0', expected: null, value: '0' }]);
      await replacement().reembed();
      advance();
      await replacement().searchPages(query);
      await replacement().searchPages(query);
      expect(vector.indexes.size).toBe(1);
    });
    it('retries a failed delete on the next search without losing results', async () => {
      const next = replacement();
      await next.reembed();
      advance();
      const remove = vi.spyOn(vector, 'deleteIndex').mockRejectedValueOnce(new Error('offline'));
      expect(await next.searchPages(query)).toHaveLength(1);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(vector.indexes.size).toBe(2);
      expect(await replacement().searchPages(query)).toHaveLength(1);
      expect(vector.indexes.size).toBe(1);
    });
  });

  it('filters keyword and semantic page hits without changing item filters', async () => {
    await knowledge.upsertPage({ scope: 'org:acme', path: 'policy', name: 'Policy', body: 'refund' });
    const properties = { status: 'open' };
    const read = 'all' as const;
    expect(await knowledge.searchPages({ read, query: 'reimbursement', properties })).toEqual([]);
    const [page] = (await store.listPages({ read })).pages;
    await store.updatePage({
      id: page!.id,
      expectedVersion: page!.version,
      record: { properties },
      provenance: { author: 'host' },
    });
    expect((await store.listPages({ read, properties })).pages).toHaveLength(1);
    expect(titles(await acme()('knowledge_search', { query: '', pageProperties: properties }))).toEqual(['Policy']);
    expect(titles(await acme()('knowledge_search', { query: 'refund', pageProperties: { status: 'closed' } }))).toEqual(
      [],
    );
    expect(
      titles(await acme()('knowledge_search', { query: 'reimbursement', pageProperties: { status: 'closed' } })),
    ).toEqual([]);
  });
  it('keeps a moved page searchable only in its new scope', async () => {
    await knowledge.upsertPage({ scope: 'org:acme', path: 'policy', name: 'Policy', body: 'refund' });
    await knowledge.movePage({ scope: 'org:acme', path: 'policy', toScope: 'org:globex' });
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual([]);
    expect(titles(await globex()('knowledge_search', { query: 'reimbursement' }))).toEqual(['Policy']);
  });
  it('does not activate a first write over pre-existing content', async () => {
    await new Knowledge({ storage: composite, scopes: knowledgeMemoryScopes() }).upsertPage({
      scope: 'org:acme',
      path: 'old',
      name: 'Old',
      body: 'refund',
    });
    await knowledge.upsertPage({ scope: 'org:acme', path: 'new', name: 'New', body: 'refund' });
    expect((await acme()('knowledge_search', { query: 'reimbursement' })).semanticWarning).toContain(
      'knowledge.reembed()',
    );
  });
  it('does not mistake an overlapping first index creation for an old model', async () => {
    const manifest = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
    const create = vector.createIndex.bind(vector);
    vector.createIndex = async options => {
      vector.createIndex = create;
      await create(options);
      await manifest.open(4);
    };
    await knowledge.upsertPage({ scope: 'org:acme', path: 'new', name: 'New', body: 'refund' });
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual(['New']);
  });
  it('removes all superseded generations after two rebuilds', async () => {
    const manifest = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
    await manifest.open(4);
    await manifest.open(4, true);
    const latest = await manifest.open(4, true);
    await manifest.activate(latest.indexName);
    expect(await vector.listIndexes()).toEqual([latest.indexName]);
  });
  it('removes an upsert that outlives its pending reservation', async () => {
    const manifest = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
    const upsert = vector.upsert.bind(vector);
    vector.upsert = async options => {
      const [pending] = await manifest.list('pending:', 1);
      await manifest.commit([{ key: pending!.key, expected: pending!.version, value: null }]);
      return upsert(options);
    };
    await knowledge.upsertPage({ scope: 'org:acme', path: 'new', name: 'New', body: 'refund' });
    expect(vector.ids()).toEqual([]);
  });

  it('checks each denied source revision once across refill rounds', async () => {
    const index = new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store);
    for (let i = 0; i < 5; i++)
      await knowledge.upsertPage({ scope: 'org:acme', path: `p${i}`, name: `Policy ${i}`, body: 'refund' });
    const checked: string[] = [];
    await index.search('refund', 1, async hit => {
      checked.push(hit.id);
      return null;
    });
    expect(checked).toHaveLength(5);
    expect(new Set(checked).size).toBe(5);
  });

  it('reclaims a full generation without ID deletion and keeps source writes available', async () => {
    const manifest = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
    const { indexName } = await manifest.open(4);
    vector.failDeletes = true;
    const prefix = `debt:${indexName}:`;
    await manifest.commit(
      Array.from({ length: 10 }, (_, n) => ({
        key: prefix + n,
        expected: null,
        value: JSON.stringify({
          indexName,
          ids: Array.from({ length: 100 }, (_, i) => String(100 * n + i).padStart(64, '0')),
        }),
      })),
    );
    await knowledge.upsertPage({ scope: 'org:acme', path: 'fresh', name: 'Fresh', body: 'refund' });
    expect(titles(await acme()('knowledge_search', { query: 'fresh' }))).toEqual(['Fresh']);
    expect(vector.ids()).toHaveLength(0);
    let cursor: string | undefined;
    do {
      const result = await knowledge.reembed({ cursor, limit: 1 });
      expect(result.failed).toEqual([]);
      cursor = result.nextCursor;
    } while (cursor);
    expect(vector.indexes.has(indexName)).toBe(false);
    expect(await manifest.list(prefix, 1)).toEqual([]);
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual(['Fresh']);
  });

  it('rejects an outranking stale chunk when the new embedding fails', async () => {
    const page = { scope: 'org:acme', path: 'policy', name: 'Policy' };
    await knowledge.upsertPage({ ...page, body: 'refund' });
    await knowledge.upsertPage({ ...page, path: 'live', name: 'Live', body: 'shipping' });
    embedder.fail = true;
    await knowledge.upsertPage({ ...page, body: 'holiday' });
    embedder.fail = false;
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual(['Live']);
  });

  it('rejects retired IDs before ranking even when vector deletes fail', async () => {
    const page = { scope: 'org:acme', path: 'policy', name: 'Policy' };
    await knowledge.upsertPage({ ...page, body: 'refund' });
    const retired = vector.ids()[0]!;
    vector.failDeletes = true;
    await knowledge.upsertPage({ ...page, body: 'shipping' });
    const current = vector.ids().find(id => id !== retired);
    expect(current).toBeDefined();
    const m = await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest();
    const { indexName } = (await m.state())!.state;
    expect(await m.candidates(indexName, [retired])).toEqual([]);
    vector.query = async () => [{ id: retired, score: 1 }];
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual([]);
    vector.query = async () => [
      { id: retired, score: 1 },
      { id: current!, score: 0.5 },
    ];
    expect(titles(await acme()('knowledge_search', { query: 'delivery' }))).toEqual(['Policy']);
  });

  it('keeps legacy indexes isolated and warns until a full backfill completes', async () => {
    const indexName = 'knowledge_pages_dimension_4';
    await vector.createIndex({ indexName, dimension: 4 });
    await knowledge.upsertPage({ scope: 'org:acme', path: 'policy', name: 'Policy', body: 'refund' });
    const search = () => acme()('knowledge_search', { query: 'reimbursement' });
    expect(titles(await search())).toEqual([]);
    expect(warnings.join(' ')).toContain('knowledge.reembed()');
    let result = await knowledge.reembed({ limit: 1 });
    while (result.nextCursor) {
      expect(titles(await search())).toEqual([]);
      result = await knowledge.reembed({ limit: 1, cursor: result.nextCursor });
    }
    expect(titles(await search())).toEqual(['Policy']);
    expect(vector.indexes.get(indexName)?.rows.size).toBe(0);
  });

  it.each(['tool', 'explorer'])(
    'does not serve stale keyword hits after interrupted %s authorization',
    async surface => {
      await acme()('knowledge_page', {
        op: 'write',
        scope: 'org:acme',
        name: 'Refund policy',
        body: 'Refunds within 30 days.',
      });
      const read = await knowledge.readScopeFor(['org:acme', 'resource:u-acme']);
      const query = vector.query.bind(vector);
      const conflict = new KnowledgeConflictError('page placement');
      vi.spyOn(vector, 'query').mockImplementationOnce(async input => {
        const results = await query(input);
        vi.spyOn(store, 'getPage').mockRejectedValueOnce(conflict);
        return results;
      });
      const lookup =
        surface === 'tool'
          ? acme()('knowledge_search', { query: 'Refund' })
          : knowledge.searchPages({ query: 'Refund', read });
      await expect(lookup).rejects.toBe(conflict);
      expect(warnings.some(w => w.includes('returning keyword results only'))).toBe(false);
    },
  );

  it('finds a page by meaning that keyword search misses', async () => {
    await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Refund policy',
      body: 'Refunds within 30 days.',
    });
    await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Courier contacts',
      body: 'Shipping partners.',
    });

    // Keyword search alone finds nothing for the synonym.
    expect(await store.searchPages({ query: 'reimbursement', read: 'all' })).toEqual([]);
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))[0]).toBe('Refund policy');
  });

  it('25 better-scoring hidden pages neither take slots nor hide the one visible match (§ semantic filtering)', async () => {
    for (let i = 0; i < 25; i++) {
      await globex()('knowledge_page', {
        op: 'write',
        scope: 'org:globex',
        name: `Globex refund ${i}`,
        body: 'refund refund refund money back reimbursement',
      });
    }
    await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Acme handbook',
      body: 'Refunds, plus office hours and parking.',
    });

    vector.topKs = [];
    const result = await acme()('knowledge_search', { query: 'reimbursement', limit: 1 });
    expect(titles(result)).toEqual(['Acme handbook']);
    // It had to refill past the hidden hits: 4, then 16, then 64.
    expect(vector.topKs).toEqual([4, 8, 16, 32]);
    // And the other tenant still sees its own.
    expect(titles(await globex()('knowledge_search', { query: 'reimbursement', limit: 3 }))).toHaveLength(3);
  });

  it('gives authorized semantic page hits a body snippet only when the body holds a query word (r397)', async () => {
    await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Finance handbook',
      body: `Office hours are 9 to 5. Any reimbursement over $500 needs a manager's sign-off. Parking is free.`,
    });
    await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Refund policy',
      body: 'Refunds within 30 days.',
    });
    await globex()('knowledge_page', {
      op: 'write',
      scope: 'org:globex',
      name: 'Globex money',
      body: 'GLOBEX-SECRET reimbursement terms: refund refund money back.',
    });

    const result = await acme()('knowledge_search', { query: 'reimbursement' });
    const byName = Object.fromEntries(result.results.map((hit: Result) => [hit.page.name, hit.page]));
    expect(byName['Finance handbook'].snippet).toContain("reimbursement over $500 needs a manager's sign-off");
    // A semantic-only hit whose body has no query word gets no snippet.
    expect(byName['Refund policy']).toBeDefined();
    expect(byName['Refund policy'].snippet).toBeUndefined();
    // The other tenant's page is a semantic candidate but never reaches the result, nor does its body.
    expect(byName['Globex money']).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('GLOBEX-SECRET');
  });

  it('notes are indexed, and only surface where the note itself is readable', async () => {
    const { page } = await acme()('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Ops', body: 'misc' });
    await acme()('knowledge_note', {
      op: 'add',
      page: page.id,
      scope: ['resource:u-acme'],
      text: 'Vacation requests go to HR.',
    });

    expect(titles(await acme()('knowledge_search', { query: 'holiday' }))[0]).toBe('note:Vacation requests go to HR.');
    // Same org, different user: the page is readable but the note's only stamp is not.
    expect(titles(await as(['org:acme', 'resource:u-other'])('knowledge_search', { query: 'holiday' }))).toEqual([
      'Ops',
    ]);
  });

  it('keeps the index in step with edits, note removal and merges', async () => {
    await acme()('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Notes', body: 'Refunds and vacation.' });
    const { page } = await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Desk',
      body: 'Courier pickups at 3pm.',
    });
    expect(titles(await acme()('knowledge_search', { query: 'delivery' }))[0]).toBe('Desk');

    await acme()('knowledge_page', { op: 'write', page: page.id, body: 'Vacation vacation calendar.' });
    expect(titles(await acme()('knowledge_search', { query: 'holiday' }))[0]).toBe('Desk');
    expect(titles(await acme()('knowledge_search', { query: 'delivery' }))[0]).toBe('Notes');

    const { note } = await acme()('knowledge_note', {
      op: 'add',
      page: page.id,
      scope: ['org:acme'],
      text: 'Shipping cutoff is noon.',
    });
    expect(vector.sources()).toContain(`note:${note.id}`);
    await acme()('knowledge_note', { op: 'remove', note: note.id });
    expect(vector.sources()).not.toContain(`note:${note.id}`);

    // Merging a page away needs owner, which the user holds on their own resource scope.
    const { page: mine } = await acme()('knowledge_page', {
      op: 'write',
      scope: 'resource:u-acme',
      name: 'Mine',
      body: 'x',
    });
    const { page: other } = await acme()('knowledge_page', {
      op: 'write',
      scope: 'resource:u-acme',
      name: 'Old desk',
      body: 'x',
    });
    expect(vector.sources()).toContain(`page:${other.id}`);
    await acme()('knowledge_page', { op: 'merge', page: other.id, into: mine.id });
    expect(vector.sources()).not.toContain(`page:${other.id}`);
  });

  it('a failed embed keeps the write, warns, and the next change embeds it; a failed search falls back to keywords', async () => {
    embedder.fail = true;
    const created = await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Refund policy',
      body: 'Refunds within 30 days.',
    });
    expect(created.page.name).toBe('Refund policy');
    expect(
      warnings.some(w =>
        w.includes(
          `Knowledge couldn't embed page "${created.page.id}" after retrying; it is findable by keyword search only until it is rewritten`,
        ),
      ),
    ).toBe(true);
    expect(warnings.some(w => w.includes('reindex'))).toBe(false);

    // A query only needs an embedding when an index exists.
    await (await new KnowledgeSemanticIndex(vector, conceptEmbedder(embedder), async () => store).manifest()).open(4);
    expect(titles(await acme()('knowledge_search', { query: 'refund' }))).toEqual(['Refund policy']);
    expect(warnings.some(w => w.includes('returning keyword results only'))).toBe(true);

    embedder.fail = false;
    expect(vector.sources()).toEqual([]);
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual([]);

    await acme()('knowledge_page', { op: 'write', page: created.page.id, body: 'Refunds within 60 days.' });
    expect(vector.sources()).toEqual([`page:${created.page.id}`]);
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual(['Refund policy']);
  });

  it('an embedder of another size warns that semantic search is off until reembed, and keyword results still answer', async () => {
    await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Refund policy',
      body: 'Refunds within 30 days.',
    });
    expect(vector.sources()).toHaveLength(1);

    // Same store and index, new embedder that returns 8 numbers, not 4.
    const four = conceptEmbedder(embedder);
    const eight = {
      ...four,
      doEmbed: async (options: { values: string[] }) => {
        const { embeddings } = await (four as any).doEmbed(options);
        return { embeddings: embeddings.map((v: number[]) => [...v, ...v]) };
      },
    } as unknown as MastraEmbeddingModel<string>;
    knowledge = new Knowledge({
      storage: composite,
      scopes: knowledgeMemoryScopes(),
      tools: true,
      vector,
      embedder: eight,
    });
    (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };

    expect(titles(await acme()('knowledge_search', { query: 'refund' }))).toEqual(['Refund policy']);
    const warning = warnings.find(w => w.includes('returning keyword results only'));
    expect(warning).toContain('8');
    expect(warning).toContain('4');
    expect(warning).toContain('reembed()');
  });

  it('a failed vector removal warns that old vectors may remain, and search skips the removed page', async () => {
    const { page: mine } = await acme()('knowledge_page', {
      op: 'write',
      scope: 'resource:u-acme',
      name: 'Mine',
      body: 'x',
    });
    const { page } = await acme()('knowledge_page', {
      op: 'write',
      scope: 'resource:u-acme',
      name: 'Refund policy',
      body: 'Refunds within 30 days.',
    });
    vector.failDeletes = true;
    await acme()('knowledge_page', { op: 'merge', page: page.id, into: mine.id });
    await knowledge.upsertPage({ scope: 'org:acme', path: 'old', name: 'Old desk', body: 'x' });
    await knowledge.removePage({ scope: 'org:acme', path: 'old' });

    const removals = warnings.filter(w => w.includes('removal failed'));
    expect(removals).toHaveLength(2);
    expect(removals.every(w => w.includes('search skips content that no longer exists'))).toBe(true);
    expect(warnings.some(w => w.includes("couldn't embed"))).toBe(false);
    expect(vector.sources()).toContain(`page:${page.id}`);
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).not.toContain('Refund policy');
  });

  it('a host upsertPage whose embed failed is embedded when the page next changes', async () => {
    embedder.fail = true;
    const first = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'refunds',
      name: 'Refund policy',
      body: 'Refunds within 30 days.',
    });
    expect(first.status).toBe('created');
    expect(warnings.some(w => w.includes('page "org:acme#refunds"') && w.includes('keyword search only'))).toBe(true);
    embedder.fail = false;

    // Re-sending the same content writes nothing, so nothing is embedded either.
    const same = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'refunds',
      name: 'Refund policy',
      body: 'Refunds within 30 days.',
    });
    expect(same.status).toBe('unchanged');
    expect(vector.sources()).toEqual([]);

    const changed = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'refunds',
      name: 'Refund policy',
      body: 'Refunds within 60 days.',
    });
    expect(changed.status).toBe('updated');
    expect(vector.sources()).toEqual([`page:${first.page.id}`]);
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).toEqual(['Refund policy']);
  });

  it('a note whose embed failed is embedded when it is next changed', async () => {
    await knowledge.upsertPage({ scope: 'org:acme', path: 'ops', name: 'Ops', body: 'misc' });
    const pages = vector.sources();
    embedder.fail = true;
    const note = await knowledge.addNote({ scope: 'org:acme', path: 'ops', text: 'Vacation requests go to HR.' });
    expect(vector.sources()).toEqual(pages);
    embedder.fail = false;

    const updated = await knowledge.updateNote({ id: note.id, text: 'Vacation requests go to HR by Friday.' });
    expect(vector.sources()).toEqual([...pages, `note:${updated.id}`].sort());
    expect(titles(await acme()('knowledge_search', { query: 'holiday' }))[0]).toBe(
      'note:Vacation requests go to HR by Friday.',
    );
  });

  it('embeds through the SDK: maxRetries retries transient failures, headers and providerOptions reach the model', async () => {
    const state: EmbedderState = { fail: false, calls: 0, transient: 2, options: [] };
    knowledge = new Knowledge({
      storage: new InMemoryStore(),
      scopes: knowledgeMemoryScopes(),
      tools: true,
      vector,
      embedder: conceptEmbedder(state),
      embedderOptions: { maxRetries: 2, headers: { 'x-team': 'kb' }, providerOptions: { test: { dims: 4 } } },
    });
    (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };

    await acme()('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Refund policy', body: 'Refunds.' });
    expect(warnings).toEqual([]);
    expect(state.calls).toBe(3);
    expect(vector.sources()).toHaveLength(1);
    expect(state.options![0]).toMatchObject({ headers: { 'x-team': 'kb' }, providerOptions: { test: { dims: 4 } } });
    expect(state.options![0]).not.toHaveProperty('maxRetries');
  });

  it('a stale vector for a deleted page never surfaces', async () => {
    const { page } = await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Refund policy',
      body: 'Refunds.',
    });
    await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
    expect(vector.sources()).toContain(`page:${page.id}`);
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))).not.toContain('Refund policy');
  });

  /** About 5,000 estimated tokens of filler, with `fact` as one paragraph near the end. */
  const longBody = (fact: string) =>
    Array.from({ length: 24 }, (_, i) =>
      i === 20 ? fact : `## Part ${i}\n\n${'Lorem ipsum dolor sit amet consectetur adipiscing elit. '.repeat(25)}`,
    ).join('\n\n');
  const chunkIds = (pageId: string) => vector.sources().filter(id => id.startsWith(`page:${pageId}`));

  it('embeds a page too long for the embedder as chunks, and finds it once by meaning', async () => {
    embedder.maxTokens = 3_000;
    const body = longBody('Reimbursement goes back to the original card.');
    expect(estimateTokenCount(body)).toBeGreaterThan(4_000);
    const { page } = await acme()('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Handbook', body });
    await acme()('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Courier contacts', body: 'Shipping.' });

    expect(warnings).toEqual([]);
    const ids = chunkIds(page.id);
    expect(ids.length).toBeGreaterThan(1);
    expect(ids).toContain(`page:${page.id}`);
    expect(ids).toContain(`page:${page.id}#1`);

    const result = await acme()('knowledge_search', { query: 'money' });
    expect(titles(result)).toEqual(['Handbook', 'Courier contacts']);
    // The same hit as an unchunked page: one result, page summary only.
    expect(Object.keys(result.results[0]).sort()).toEqual(Object.keys(result.results[1]).sort());
  });

  it('a host upsertPage of a page too long for the embedder is searchable by meaning', async () => {
    embedder.maxTokens = 3_000;
    const result = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'guides/handbook',
      name: 'Handbook',
      body: longBody('Reimbursement goes back to the original card.'),
    });
    expect(result.status).toBe('created');
    expect(warnings).toEqual([]);
    expect(titles(await acme()('knowledge_search', { query: 'refund' }))).toContain('Handbook');
  });

  it('a shorter rewrite drops the old chunks, and deleting the page drops them all', async () => {
    embedder.maxTokens = 3_000;
    // A long body can only be replaced whole by the host; the tool edits it part by part.
    const write = (body: string) =>
      knowledge.upsertPage({ scope: 'org:acme', path: 'handbook', name: 'Handbook', body });
    const { page } = await write(longBody('Reimbursement goes back to the original card.'));
    expect(chunkIds(page.id).length).toBeGreaterThan(1);

    await write('Courier pickups at 3pm.');
    expect(chunkIds(page.id)).toEqual([`page:${page.id}`]);
    expect(titles(await acme()('knowledge_search', { query: 'money' }))).toEqual(['Handbook']);
    expect(titles(await acme()('knowledge_search', { query: 'delivery' }))[0]).toBe('Handbook');

    await write(longBody('Holiday calendar.'));
    expect(chunkIds(page.id).length).toBeGreaterThan(1);
    await knowledge.removePage({ scope: 'org:acme', path: 'handbook' });
    expect(chunkIds(page.id)).toEqual([]);
  });

  it('a rewrite still embeds the new body when the store cannot delete old chunks', async () => {
    await knowledge.upsertPage({ scope: 'org:acme', path: 'a', name: 'A', body: 'Courier pickups at 3pm.' });
    vector.failDeletes = true;
    await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'a',
      name: 'A',
      body: 'Reimbursement goes back to the card.',
    });
    expect(warnings).toEqual([]);
    expect(titles(await acme()('knowledge_search', { query: 'money' }))).toEqual(['A']);
  });

  it('a long name does not crowd the body out of its chunks', async () => {
    embedder.maxTokens = 3_000;
    const name = 'Handbook '.repeat(2_000);
    const { page } = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'handbook',
      name,
      body: longBody('Reimbursement goes back to the original card.'),
    });
    expect(warnings).toEqual([]);
    expect(chunkIds(page.id).length).toBeGreaterThan(1);
    expect(chunkIds(page.id).length).toBeLessThan(10);
  });

  it('a vector write that fails while the database wakes is retried, and the page is embedded', async () => {
    vector.failUpserts = 2;
    const { page } = await acme()('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Refund policy',
      body: 'Refunds within 30 days.',
    });
    const { status } = await knowledge.upsertPage({ scope: 'org:acme', path: 'desk', name: 'Desk', body: 'Courier.' });
    expect(status).toBe('created');
    vector.failUpserts = 2;
    const note = await knowledge.addNote({ scope: 'org:acme', path: 'desk', text: 'Vacation requests go to HR.' });

    expect(warnings).toEqual([]);
    expect(vector.sources()).toEqual(expect.arrayContaining([`page:${page.id}`, `note:${note.id}`]));
    expect(titles(await acme()('knowledge_search', { query: 'reimbursement' }))[0]).toBe('Refund policy');
  });

  it('retries a chunked page until every chunk is in', async () => {
    embedder.maxTokens = 3_000;
    vector.failUpserts = 3;
    const { page } = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'guides/handbook',
      name: 'Handbook',
      body: longBody('Reimbursement goes back to the original card.'),
    });
    expect(warnings).toEqual([]);
    expect(chunkIds(page.id).length).toBeGreaterThan(1);
    expect(titles(await acme()('knowledge_search', { query: 'refund' }))).toContain('Handbook');
  });

  it('when every try fails, the write stands and the warning names the page as keyword-only', async () => {
    vector.failUpserts = -1;
    const result = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'guides/cli',
      name: 'CLI',
      body: 'Refunds within 30 days.',
    });
    expect(result.status).toBe('created');
    // Four tries for the page, after four for the guides parent it created.
    expect(vector.upserts).toBe(8);
    const failed = warnings.filter(w => w.includes("couldn't embed"));
    expect(failed).toEqual([
      expect.stringContaining('page "org:acme#guides" after retrying'),
      expect.stringContaining(
        'page "org:acme#guides/cli" after retrying; it is findable by keyword search only until it is rewritten: Error: Connection terminated',
      ),
    ]);
    expect(titles(await acme()('knowledge_search', { query: 'refund' }))).toEqual(['CLI']);
  });

  it('does not retry an embed the provider says cannot pass', async () => {
    embedder.maxTokens = 1;
    await knowledge.upsertPage({ scope: 'org:acme', path: 'a', name: 'A', body: 'Refunds within 30 days.' });
    expect(embedder.calls).toBe(1);
    expect(warnings.filter(w => w.includes('page "org:acme#a"'))).toHaveLength(1);
  });

  it('needs both vector and embedder', () => {
    expect(() => new Knowledge({ scopes: {}, vector })).toThrow(/needs both `vector` and `embedder`/);
  });
});

describe('KnowledgeSemanticIndex bounds', () => {
  it('looks at no more than 1,000 distinct candidates in one search', async () => {
    const vector = new MemoryVector();
    const store = (await new InMemoryStore().getStore('knowledge'))!;
    const index = new KnowledgeSemanticIndex(vector, conceptEmbedder({ fail: false, calls: 0 }), async () => store);
    // 3,000 notes, none the run can read: every one is a candidate that takes no slot.
    await (await index.manifest()).open(4);
    const [indexName] = await vector.listIndexes();
    const rows = vector.indexes.get(indexName!)!.rows;
    for (let i = 1; i < 3_000; i++) rows.set(`note:n${i}`, [1, 0.01, 0.01, 0.01 + i / 1e6]);

    let looked = 0;
    const warn = vi.fn();
    const found = await index.search(
      'refund',
      10,
      async () => {
        looked++;
        return null;
      },
      warn,
    );
    expect(warn).not.toHaveBeenCalled();
    expect(found).toEqual([]);
    expect(looked).toBe(0); // No reverse record means no source read.
    expect(vector.topKs.reduce((sum, n) => sum + n, 0)).toBe(1000);
  });

  it.each([
    { parallel: true, atLeast: 2, atMost: 4 },
    { parallel: false, atLeast: 1, atMost: 1 },
  ])(
    "embeds a long page's chunks a few at a time, one at a time when parallel calls is $parallel",
    async ({ parallel, atLeast, atMost }) => {
      let inFlight = 0;
      let most = 0;
      const embedder = {
        specificationVersion: 'v2',
        provider: 'test',
        modelId: 'slow',
        maxEmbeddingsPerCall: 1,
        supportsParallelCalls: parallel,
        doEmbed: async ({ values }: { values: string[] }) => {
          most = Math.max(most, ++inFlight);
          await new Promise(resolve => setTimeout(resolve, 5));
          inFlight--;
          return { embeddings: values.map(() => [1, 0, 0, 0]) };
        },
      } as unknown as MastraEmbeddingModel<string>;
      const index = new KnowledgeSemanticIndex(
        new MemoryVector(),
        embedder,
        async () => (await new InMemoryStore().getStore('knowledge'))!,
      );
      const body = Array.from(
        { length: 12 },
        (_, i) => `## Part ${i}\n\n${'Lorem ipsum dolor sit amet. '.repeat(200)}`,
      ).join('\n\n');
      await index.indexPage({ id: 'p1', name: 'Long', body, isScope: false } as never);

      expect(most).toBeGreaterThanOrEqual(atLeast);
      expect(most).toBeLessThanOrEqual(atMost);
    },
  );
});
