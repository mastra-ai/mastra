import { createHash } from 'node:crypto';
import { APICallError } from '@internal/ai-sdk-v5';
import { estimateTokenCount } from 'tokenx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { MastraVector } from '../../vector';
import type {
  CreateIndexParams,
  DeleteIndexParams,
  DeleteVectorParams,
  DeleteVectorsParams,
  DescribeIndexParams,
  IndexStats,
  MastraEmbeddingModel,
  QueryResult,
  QueryVectorParams,
  UpdateVectorParams,
  UpsertVectorParams,
} from '../../vector';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { KnowledgeSemanticIndex, KNOWLEDGE_MAX_PAGE_CHUNKS } from '../semantic';

import { SemanticManifest } from '../semantic-manifest';

class MemoryVector extends MastraVector {
  indexes = new Map<string, { dimension: number; rows: Map<string, number[]> }>();
  constructor() {
    super({ id: 'memory-vector' });
  }
  async query({ indexName, topK = 10 }: QueryVectorParams): Promise<QueryResult[]> {
    return [...(this.indexes.get(indexName)?.rows.keys() ?? [])].slice(0, topK).map(id => ({ id, score: 1 }));
  }
  private labels = new Map<string, string>();
  label(id: string) {
    return this.labels.get(id) ?? id;
  }
  sources() {
    return this.ids()
      .map(id => this.label(id))
      .sort();
  }
  upserts = 0;
  /** Upserts left to fail; -1 fails them all. */
  failUpserts = 0;
  async upsert({ indexName, ids, vectors, metadata }: UpsertVectorParams): Promise<string[]> {
    this.upserts++;
    if (this.failUpserts !== 0) {
      if (this.failUpserts > 0) this.failUpserts--;
      throw new Error('Connection terminated');
    }
    const index = this.indexes.get(indexName)!;
    ids!.forEach((id, i) => {
      const source = metadata?.[i];
      if (source)
        this.labels.set(
          id,
          source.kind === 'item'
            ? `item:${source.sequenceId}/${source.id}`
            : `${source.kind}:${source.id}${source.chunk ? '#' + source.chunk : ''}`,
        );
      index.rows.set(id, vectors[i]!);
    });
    return ids!;
  }
  async createIndex({ indexName, dimension }: CreateIndexParams): Promise<void> {
    this.indexes.set(indexName, { dimension, rows: new Map() });
  }
  async listIndexes(): Promise<string[]> {
    return [...this.indexes.keys()];
  }
  async describeIndex({ indexName }: DescribeIndexParams): Promise<IndexStats> {
    const index = this.indexes.get(indexName)!;
    return { dimension: index.dimension, count: index.rows.size, metric: 'cosine' };
  }
  async deleteIndex({ indexName }: DeleteIndexParams): Promise<void> {
    this.indexes.delete(indexName);
  }
  async updateVector(_: UpdateVectorParams): Promise<void> {
    throw new Error('not used');
  }
  async deleteVector({ indexName, id }: DeleteVectorParams): Promise<void> {
    this.indexes.get(indexName)?.rows.delete(id);
  }
  async deleteVectors({ indexName, ids }: DeleteVectorsParams): Promise<void> {
    for (const id of ids ?? []) this.indexes.get(indexName)?.rows.delete(id);
  }
  ids(): string[] {
    return [...this.indexes.values()].flatMap(index => [...index.rows.keys()]).sort();
  }
}

function shouldPause(error: unknown) {
  const e = error as { statusCode?: number; lastError?: { statusCode?: number } } | undefined;
  return e?.statusCode === 422 || e?.lastError?.statusCode === 422;
}

type EmbedderState = {
  calls: number;
  /** Texts containing this word fail permanently (a 400, like an input the provider refuses). */
  reject?: string;
  rejectionCode?: string | null;
  rejectionStatus?: 400 | 422;
  pauseOn?: string;
  pauseAt?: number;
  beforeEmbed?: (call: number) => Promise<void>;
  /** How many calls answer 429 before calls succeed again; Infinity keeps rate limiting. */
  rateLimited?: number;
  inputs?: string[];
  /** Calls after this many answer 429 until it's cleared. */
  rateLimitAfter?: number;
  /** Texts containing this word answer 429 until it's cleared. */
  rateLimitOn?: string;
  /** Calls that returned a vector. */
  succeeded?: number;
  dimension?: number;
};

function embedder(state: EmbedderState): MastraEmbeddingModel<string> {
  return {
    specificationVersion: 'v2',
    provider: 'test',
    modelId: 'fake',
    maxEmbeddingsPerCall: 1,
    supportsParallelCalls: true,
    doEmbed: async ({ values }: { values: string[] }) => {
      state.calls++;
      state.inputs?.push(...values);
      const call = state.calls;
      await state.beforeEmbed?.(call);
      if (call === state.pauseAt || (state.pauseOn && values.some(value => value.includes(state.pauseOn!)))) {
        throw new APICallError({
          message: 'Input rejected',
          url: 'https://example.com',
          requestBodyValues: {},
          statusCode: 422,
          isRetryable: false,
        });
      }
      if (
        (state.rateLimited && state.rateLimited-- > 0) ||
        (state.rateLimitAfter !== undefined && state.calls > state.rateLimitAfter) ||
        (state.rateLimitOn && values.some(v => v.includes(state.rateLimitOn!)))
      ) {
        throw new APICallError({
          message: 'Too many requests',
          url: 'https://api.voyageai.com/v1/embeddings',
          requestBodyValues: {},
          statusCode: 429,
          responseHeaders: { 'retry-after': '0' },
          isRetryable: true,
        });
      }
      if (state.reject && values.some(v => v.includes(state.reject!))) {
        throw new APICallError({
          message: 'input refused',
          url: 'https://api.voyageai.com/v1/embeddings',
          requestBodyValues: {},
          statusCode: state.rejectionStatus ?? 400,
          data: {
            error: {
              code: state.rejectionCode === undefined ? 'invalid_input' : state.rejectionCode,
              type: 'invalid_request_error',
              param: null,
              message:
                state.rejectionCode === null
                  ? "Invalid 'input': maximum context length is 8192 tokens."
                  : 'bad request',
            },
          },
          isRetryable: false,
        });
      }
      state.succeeded = (state.succeeded ?? 0) + 1;
      return { embeddings: values.map(() => Array.from({ length: state.dimension ?? 4 }, () => 0.5)) };
    },
  } as unknown as MastraEmbeddingModel<string>;
}

const RETRY_DELAYS = KnowledgeSemanticIndex.retryDelaysMs;

describe('Knowledge reembed()', () => {
  let storage: InMemoryStore;
  let plain: Knowledge;
  let vector: MemoryVector;
  let state: EmbedderState;
  let knowledge: Knowledge;

  const withEmbedder = (s: EmbedderState, maxRetries = 0) =>
    new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      vector,
      embedder: embedder(s),
      embedderOptions: { maxRetries },
    });

  beforeEach(async () => {
    storage = new InMemoryStore();
    // Content written before any embedder was configured.
    plain = new Knowledge({ storage, scopes: knowledgeMemoryScopes() });
    for (const n of [1, 2, 3, 4, 5]) {
      await plain.upsertPage({ scope: 'org:acme', path: `p${n}`, name: `Acme ${n}`, body: `Acme body ${n}` });
    }
    await plain.upsertPage({ scope: 'org:globex', path: 'g1', name: 'Globex 1', body: 'Globex body' });
    await plain.addNote({ scope: 'org:acme', path: 'p1', text: 'A note on acme 1' });
    vector = new MemoryVector();
    state = { calls: 0 };
    knowledge = withEmbedder(state);
    KnowledgeSemanticIndex.retryDelaysMs = [1, 1, 1];
  });
  afterEach(() => {
    KnowledgeSemanticIndex.retryDelaysMs = RETRY_DELAYS;
  });

  const pageIds = async (scope: string) => {
    const store = (await storage.getStore('knowledge'))!;
    const [s] = await store.getScopesByAddress([scope]);
    return (await store.listPages({ read: 'all', scopeId: s!.id })).pages;
  };

  it('checks for notes and sequences once per listing, not once per page', async () => {
    const store = (await storage.getStore('knowledge'))!;
    const counts = vi.spyOn(store, 'countNotes');
    const notes = vi.spyOn(store, 'listNotes');
    const summaries = vi.spyOn(store.sequences!, 'listSequenceSummaries');
    const sequence = vi.spyOn(store.sequences!, 'getSequence');
    const result = await knowledge.reembed({ limit: 6 });
    expect(result.embedded).toEqual({ pages: 6, notes: 1, items: 0 });
    expect(notes).toHaveBeenCalledTimes(1);
    expect(sequence).not.toHaveBeenCalled();
    expect(counts).toHaveBeenCalledTimes(1);
    expect(summaries).toHaveBeenCalledTimes(1);
  });

  it('still reads notes when a store cannot count them', async () => {
    const store = (await storage.getStore('knowledge'))!;
    vi.spyOn(store, 'countNotes').mockRejectedValue(new KnowledgeUnsupportedCapabilityError('countNotes'));
    expect((await knowledge.reembed({ limit: 6 })).embedded.notes).toBe(1);
  });

  describe('mixed embedding batches', () => {
    const scope = 'org:acme';
    const batches: string[][] = [];
    const make = (limit = 3, bytes = 1000, tokens = 8192) => {
      const model = embedder(state);
      return new Knowledge({
        storage,
        scopes: knowledgeMemoryScopes(),
        vector,
        embedder: {
          ...model,
          maxEmbeddingsPerCall: limit,
          [Symbol.for('vercel.ai.embeddingModel.maxInputBytesPerCall')]: bytes,
          [Symbol.for('vercel.ai.embeddingModel.maxInputTokensPerCall')]: tokens,
          doEmbed(options) {
            batches.push(options.values);
            return model.doEmbed(options);
          },
        },
        embedderOptions: { maxRetries: 0 },
      });
    };
    beforeEach(() => {
      batches.length = 0;
    });
    describe('publishing a batch', () => {
      const records = async (prefix: string) => {
        const store = (await storage.getStore('knowledge'))!;
        const namespace = createHash('sha256')
          .update(JSON.stringify(['knowledge-models-v1', vector.id]))
          .digest('hex');
        return (await store.listIndexRecords({ namespace, prefix, limit: 1000 })).map(row => JSON.parse(row.value));
      };
      const published = async () => (await records('source:')).map(row => row.source.id).sort();
      /** Every vector left in the store belongs to a published source. */
      const expectNoStrays = async () => {
        const ids = (await records('source:')).flatMap(row => row.ids);
        expect([...vector.indexes.values()].flatMap(index => [...index.rows.keys()]).sort()).toEqual(ids.sort());
      };
      /** Runs `change` once, after the batch's vectors are written and before they are published. */
      const duringUpsert = (change: () => Promise<unknown>) => {
        const upsert = vector.upsert.bind(vector);
        vi.spyOn(vector, 'upsert').mockImplementationOnce(async input => {
          const ids = await upsert(input);
          await change();
          return ids;
        });
      };

      it('writes index records a fixed number of times, however many pages the batch has', async () => {
        const store = (await storage.getStore('knowledge'))!;
        const count = async (limit: number) => {
          vector = new MemoryVector();
          Object.assign(vector, { id: `vector-${limit}` });
          const reads = vi.spyOn(store, 'readIndexRecords');
          const commits = vi.spyOn(store, 'commitIndexRecords');
          vector.upserts = 0;
          await make(8).reembed({ limit });
          const calls = { reads: reads.mock.calls.length, commits: commits.mock.calls.length, upserts: vector.upserts };
          reads.mockRestore();
          commits.mockRestore();
          return calls;
        };
        const two = await count(2);
        const five = await count(5);
        expect(five.upserts).toBe(1);
        expect(five.commits).toBe(two.commits);
      });

      it.each(['edit', 'delete'] as const)('lets an %s made while the batch is stored win', async change => {
        const pages = await pageIds(scope);
        const changed = pages.find(page => page.name === 'Acme 2')!;
        const store = (await storage.getStore('knowledge'))!;
        duringUpsert(() =>
          change === 'edit'
            ? plain.upsertPage({ scope, path: 'p2', name: 'Acme 2', body: 'New body' })
            : store.deletePage({ id: changed.id, expectedVersion: changed.version, provenance: { author: 'host' } }),
        );
        await make(8).reembed({ scope });
        const ids = await published();
        expect(ids).not.toContain(changed.id);
        for (const page of pages) if (page.id !== changed.id) expect(ids).toContain(page.id);
        await expectNoStrays();
      });

      it('publishes the other pages when another writer publishes one of them first', async () => {
        const pages = await pageIds(scope);
        duringUpsert(() => withEmbedder({ calls: 0 }).reembed({ scope, limit: 1 }));
        const result = await make(8).reembed({ scope });
        expect(result.failed).toEqual([]);
        for (const page of pages) expect(await published()).toContain(page.id);
        await expectNoStrays();
      });

      it('publishes nothing it did not store, and finishes on the next run', async () => {
        const store = (await storage.getStore('knowledge'))!;
        const commit = store.commitIndexRecords.bind(store);
        const stop = vi.spyOn(store, 'commitIndexRecords').mockImplementation(async input => {
          if (input.changes.some(change => change.key.startsWith('source:'))) throw new Error('Process stopped');
          return commit(input);
        });
        expect((await make(8).reembed({ scope })).failed.length).toBeGreaterThan(0);
        expect(await published()).toEqual([]);
        stop.mockRestore();
        vector.failUpserts = -1;
        expect((await make(8).reembed({ scope })).failed.length).toBeGreaterThan(0);
        expect(await published()).toEqual([]);
        vector.failUpserts = 0;
        expect((await make(8).reembed({ scope })).failed).toEqual([]);
        expect(await published()).toHaveLength(6);
      });
    });
    it.each([
      [400, null],
      [400, 'unknown'],
      [422, null],
      [422, 'unknown'],
    ] as const)('isolates but never accepts an unclassified %i (%s)', async (status, code) => {
      state.rejectionStatus = status;
      state.reject = 'A note';
      state.rejectionCode = code;
      const onRejectedInput = vi.fn();
      const result = await make(8).reembed({ scope, onRejectedInput });
      expect(result.failed).toMatchObject([{ kind: 'note' }]);
      expect(result.embedded.pages).toBe(5);
      expect(onRejectedInput).not.toHaveBeenCalled();
      expect(batches.length).toBeLessThanOrEqual(7);
    });
    it('isolates a missing-code 422 unless the caller requests a pause', async () => {
      state.pauseOn = 'A note';
      const result = await make(8).reembed({ scope });
      expect(result.failed).toMatchObject([{ kind: 'note' }]);
      expect(result.embedded.pages).toBe(5);
      batches.length = 0;
      expect((await make(8).reembed({ scope, pauseOnError: shouldPause })).paused).toBe(true);
      expect(batches).toHaveLength(1);
    });
    it('refuses oversized single inputs before calling the provider', async () => {
      const result = await make(8, 1000, 1).reembed({ scope });
      expect(batches).toHaveLength(0);
      expect(result.failed).toHaveLength(6);
    });
    it('fills a call up to the token limit the model states, and up to 8,192 when it states none', async () => {
      // About 24,000 tokens, in 12 chunks of 2,000.
      const body = Array.from({ length: 24 }, () => 'refund policy '.repeat(500).trim()).join('\n\n');
      await plain.upsertPage({ scope, path: 'long', name: 'Long', body });
      const run = async (tokens: number) => {
        vector = new MemoryVector();
        Object.assign(vector, { id: `vector-${tokens}` });
        batches.length = 0;
        expect((await make(100, Infinity, tokens).reembed({ scope })).failed).toEqual([]);
        return batches.map(batch => batch.reduce((sum, text) => sum + estimateTokenCount(text), 0));
      };

      const small = await run(Infinity);
      expect(small.length).toBeGreaterThan(2);
      expect(Math.max(...small)).toBeLessThanOrEqual(8192);

      const large = await run(16_000);
      expect(large.length).toBeLessThan(small.length);
      expect(Math.max(...large)).toBeGreaterThan(8192);
      expect(Math.max(...large)).toBeLessThanOrEqual(16_000);

      expect(await run(300_000)).toHaveLength(1);
    });
    it('packs mixed sources within the count and UTF-8 budgets', async () => {
      await plain.addNote({ scope, path: 'p1', text: 'é'.repeat(15) });
      const result = await make(3, 48).reembed({ scope, pauseOnError: shouldPause });
      expect(result.embedded).toMatchObject({ pages: 5, notes: 2 });
      expect(batches.some(b => b.length > 1 && b.some(x => x.startsWith('A note')))).toBe(true);
      expect(batches.flat()).toHaveLength(7);
      for (const b of batches) {
        expect(b.length).toBeLessThanOrEqual(3);
        expect(Buffer.byteLength(b.join(''))).toBeLessThanOrEqual(48);
      }
    });
    it('resumes a mixed request after restart without replaying a saved batch', async () => {
      state.pauseAt = 2;
      const first = await make().reembed({ scope, pauseOnError: shouldPause });
      expect(first.paused).toBe(true);
      expect(batches.map(b => b.length)).toEqual([3, 3]);
      expect(vector.ids()).toHaveLength(3);
      await make().reembed({ scope, cursor: first.nextCursor, pauseOnError: shouldPause });
      expect(batches.slice(2)).toEqual([batches[1]]);
      expect(vector.ids()).toHaveLength(6);
    });
    it('isolates one refused input without blocking other sources', async () => {
      state.reject = 'A note';
      const result = await make(8).reembed({ scope, pauseOnError: shouldPause });
      expect(batches[0]).toHaveLength(6);
      expect(result.failed).toMatchObject([{ kind: 'note' }]);
      expect(vector.ids()).toHaveLength(5);
    });
    it('never splits a refusal when an older caller requests a pause', async () => {
      state.reject = 'A note';
      expect((await make(8).reembed({ scope, pauseOnError: () => true })).paused).toBe(true);
      expect(batches.map(b => b.length)).toEqual([6]);
      expect(vector.ids()).toEqual([]);
    });
    it('checks edited and deleted sources after the provider returns', async () => {
      const [a, b] = await pageIds(scope);
      state.beforeEmbed = async () => {
        state.beforeEmbed = undefined;
        await plain.upsertPage({ scope, path: a!.key, name: 'Changed', body: 'Changed' });
        const store = (await storage.getStore('knowledge'))!;
        await store.deletePage({ id: b!.id, expectedVersion: b!.version, deletedBy: 'host' });
      };
      await make(8).reembed({ scope });
      expect(batches[0]).toHaveLength(6);
      expect(vector.sources()).not.toContain(`page:${a!.id}`);
      expect(vector.sources()).not.toContain(`page:${b!.id}`);
    });
    it.each(['empty tail', 'partial', 'all'])(
      'checks the current dimension before replaying a cursor: %s',
      async saved => {
        const { nextCursor } = await make().reembed({ limit: 2 });
        expect(nextCursor).toBeDefined();
        const tail = await make().reembed({ cursor: nextCursor, limit: saved === 'partial' ? 2 : 4 });
        expect(tail.nextCursor).toBeDefined();
        const cursor = saved === 'empty tail' ? tail.nextCursor : nextCursor;
        const prior = vector.ids();
        batches.length = 0;
        state.dimension = 8;
        await expect(make().reembed({ cursor })).rejects.toThrow(/from the start/);
        expect(batches).toEqual([['dimension']]);
        expect(vector.ids()).toEqual(prior);
        const manifest = await new KnowledgeSemanticIndex(
          vector,
          embedder(state),
          async () => (await storage.getStore('knowledge'))!,
        ).manifest();
        expect((await manifest.state())?.state).toMatchObject({ dimension: 4, ready: false });
        expect((await make().reembed()).failed).toEqual([]);
        expect((await manifest.state())?.state).toMatchObject({ dimension: 8, ready: true });
        expect(vector.ids()).toHaveLength(7);
        expect(
          [...vector.indexes.values()].flatMap(index => [...index.rows.values()]).every(row => row.length === 8),
        ).toBe(true);
      },
    );
    it('probes once on same-dimension cursor replay without repeating saved inputs', async () => {
      const first = await make().reembed({ limit: 2 });
      batches.length = 0;
      await make().reembed({ cursor: first.nextCursor, limit: 4 });
      expect(batches.flat()).not.toContain('dimension');
      batches.length = 0;
      state.rateLimited = 10;
      const paused = await make().reembed({ cursor: first.nextCursor });
      expect(paused.rateLimited).toBe(true);
      expect(paused.nextCursor).toBeDefined();
      state.rateLimited = 0;
      batches.length = 0;
      expect((await make().reembed({ cursor: paused.nextCursor })).failed).toEqual([]);
      expect(batches).toEqual([['dimension']]);
    });
    it('does not reuse an incomplete generation after the model dimension changes', async () => {
      await make().reembed({ limit: 2 });
      state.dimension = 8;
      const result = await make().reembed();
      expect(result.failed).toEqual([]);
      expect([...vector.indexes.values()].filter(index => index.rows.size).map(index => index.dimension)).toEqual([8]);
      expect(vector.ids()).toHaveLength(7);
    });
    it('resumes an incomplete generation even without a pause callback', async () => {
      await make().reembed({ limit: 2 });
      const saved = batches.flat();
      expect(saved.length).toBeGreaterThan(0);
      await make().reembed({ limit: 2 });
      expect(batches.flat().filter(text => text !== 'dimension')).toEqual(saved);
    });
    it('replays a lost checkpoint without billing saved inputs in an incomplete generation', async () => {
      const options = { limit: 2, pauseOnError: shouldPause };
      await make().reembed(options);
      const saved = batches.flat();
      expect(saved.length).toBeGreaterThan(0);
      await make().reembed(options);
      expect(batches.flat().filter(text => text !== 'dimension')).toEqual(saved);
    });
    it('does not accept a stale rejection after an edit publishes a new revision', async () => {
      await seedLongPage();
      state.reject = 'Section 4.';
      const onRejectedInput = vi.fn();
      state.beforeEmbed = async () => {
        if (!batches.at(-1)?.some(text => text.includes('Section 4.'))) return;
        state.beforeEmbed = undefined;
        await make().upsertPage({ scope: 'org:busy', path: 'long', name: 'Edited', body: 'Current' });
      };
      const result = await make(2, 100000).reembed({ scope: 'org:busy', onRejectedInput });
      expect(result.failed).toMatchObject([{ kind: 'page', error: expect.stringMatching(/Source changed/) }]);
      expect(onRejectedInput).not.toHaveBeenCalled();
      expect(vector.ids()).toHaveLength(1);
    });
    it('preserves cancellation and throttling while deleting a rejected prefix', async () => {
      await seedLongPage();
      state.reject = 'Section 4.';
      const onRejectedInput = vi.fn();
      const abort = new DOMException('Cancelled', 'AbortError');
      const remove = vi.spyOn(vector, 'deleteVectors').mockRejectedValueOnce(abort);
      const options = { scope: 'org:busy', onRejectedInput };
      await expect(make(2, 100000).reembed(options)).rejects.toBe(abort);
      remove.mockRejectedValueOnce(Object.assign(new Error('Slow down'), { statusCode: 429 }));
      const paused = await make(2, 100000).reembed(options);
      expect(paused).toMatchObject({ rateLimited: true, nextCursor: expect.any(String), failed: [] });
      expect(onRejectedInput).not.toHaveBeenCalled();
      expect((await make(2, 100000).reembed({ ...options, cursor: paused.nextCursor })).failed).toEqual([]);
      expect(onRejectedInput).toHaveBeenCalledOnce();
    });
    it('continues after rejected prefix deletion fails and drains the debt on retry', async () => {
      await seedLongPage();
      const [page] = await pageIds('org:busy');
      await plain.upsertPage({ scope: 'org:busy', path: 'next', name: 'Next', body: 'Later' });
      state.reject = 'Section 4.';
      const onRejectedInput = vi.fn();
      // A verifying adapter can retry deletion from durable debt during the next scan.
      Object.assign(vector, {
        hasKnowledgeVectors: async ({ ids }: DeleteVectorsParams) => ids!.some(id => vector.ids().includes(id)),
      });
      const remove = vi.spyOn(vector, 'deleteVectors').mockRejectedValueOnce(new Error('Deletion unavailable'));
      const result = await make(2, 100000).reembed({ onRejectedInput });
      expect(result.failed).toEqual([{ kind: 'page', id: page!.id, error: 'Deletion unavailable' }]);
      expect(result.embedded.pages).toBe(7);
      expect(onRejectedInput).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalled();
      expect((await make(2, 100000).reembed({ onRejectedInput })).failed).toEqual([]);
      expect(onRejectedInput).toHaveBeenCalledOnce();
      expect(vector.sources().some(id => id.startsWith(`page:${page!.id}`))).toBe(false);
    });
    it('removes already published chunks before accepting a later rejection', async () => {
      await seedLongPage();
      const [page] = await pageIds('org:busy');
      state.reject = 'Section 4.';
      const observed: string[][] = [];
      const result = await make(2, 100000).reembed({
        onRejectedInput: () => {
          observed.push(vector.sources());
        },
      });
      expect(batches.filter(b => b.some(v => v.includes('Long'))).length).toBeGreaterThan(1);
      expect(result.failed).toEqual([]);
      expect(observed).toHaveLength(1);
      for (const rows of [...observed, vector.sources()]) {
        expect(rows.filter(id => id.startsWith(`page:${page!.id}`))).toEqual([]);
      }
    });
    it('keeps isolated provider rejections keyword-only when explicitly handled', async () => {
      state.reject = 'A note';
      const onRejectedInput = vi.fn();
      const result = await make(8).reembed({ onRejectedInput, pauseOnError: shouldPause });
      expect(result.failed).toEqual([]);
      expect(onRejectedInput).toHaveBeenCalledWith(expect.objectContaining({ kind: 'note' }));
      expect(vector.ids()).toHaveLength(6);
    });
    it('batches one reconciled page and resumes from its published chunk prefix', async () => {
      await seedLongPage();
      const [page] = await pageIds('org:busy');
      const input = {
        source: { kind: 'page' as const, id: page!.id },
        isCurrent: async () => true,
        pauseOnError: shouldPause,
      };
      state.pauseAt = 2;
      expect(await make(2, 100000).reconcileSearchSource(input)).toMatchObject({ paused: true, storedChunks: 2 });
      expect((await make(2, 100000).reconcileSearchSource(input)).status).toBe('indexed');
      expect(batches[2]).toEqual(batches[1]);
    });
  });

  it('embeds pages and notes written before an embedder was configured, without changing them', async () => {
    const before = await pageIds('org:acme');
    expect(vector.sources()).toEqual([]);

    const result = await knowledge.reembed();

    expect(result.embedded).toEqual({ pages: 6, notes: 1, items: 0 });
    expect(result.failed).toEqual([]);
    expect(result.nextCursor).toBeUndefined();
    expect(vector.sources()).toHaveLength(7);
    const after = await pageIds('org:acme');
    expect(after.map(p => [p.id, p.version, p.body, p.updatedAt])).toEqual(
      before.map(p => [p.id, p.version, p.body, p.updatedAt]),
    );
  });

  it('works in batches: a cursor resumes where the last call stopped, and every page is embedded once', async () => {
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const result = await knowledge.reembed({ limit: 2, cursor });
      seen.push(result.embedded.pages);
      cursor = result.nextCursor;
    } while (cursor);

    // Six pages in batches of two; the calls after them walk the scope tree for notes on scope pages.
    expect(seen.slice(0, 3)).toEqual([2, 2, 2]);
    expect(seen.slice(3).every(n => n === 0)).toBe(true);
    expect(vector.sources().filter(id => id.startsWith('page:'))).toHaveLength(6);
    expect(state.calls).toBe(8); // Seven content requests and one final scope-only dimension check.
  });

  it('is idempotent: running it again rewrites the same vector ids', async () => {
    await knowledge.reembed();
    const first = vector.ids();
    await knowledge.reembed();
    expect(vector.ids()).toEqual(first);
  });

  it('limits the run to one scope', async () => {
    const result = await knowledge.reembed({ scope: 'org:globex' });
    const [globex] = await pageIds('org:globex');

    expect(result.embedded).toEqual({ pages: 1, notes: 0, items: 0 });
    expect(vector.sources()).toEqual([`page:${globex!.id}`]);
  });

  it('throws for a scope that does not exist', async () => {
    await expect(knowledge.reembed({ scope: 'org:nobody' })).rejects.toThrow(/org:nobody/);
  });

  it('embeds notes written on scope pages', async () => {
    const store = (await storage.getStore('knowledge'))!;
    const [acme] = await store.getScopesByAddress(['org:acme']);
    await store.addNote({
      pageId: acme!.id,
      text: 'A note on the scope page',
      stampScopeIds: [acme!.id],
      mentions: [],
      provenance: { author: 'host' },
    });
    const result = await knowledge.reembed({ scope: 'org:acme' });
    expect(result.embedded.notes).toBe(2);
  });

  it('reports a page whose embed fails and carries on with the rest of the batch', async () => {
    state.reject = 'Acme body 3';
    const result = await knowledge.reembed({ scope: 'org:acme' });
    const p3 = (await pageIds('org:acme')).find(p => p.name === 'Acme 3')!;

    expect(result.failed).toEqual([{ kind: 'page', id: p3.id, error: expect.stringContaining('input refused') }]);
    expect(result.embedded.pages).toBe(4);
    expect(result.nextCursor).toBeUndefined();
  });

  it('reports a 429 as a rate-limited retry for a single search source', async () => {
    const [page] = await pageIds('org:acme');
    state.rateLimited = Infinity;
    const result = await knowledge.reconcileSearchSource({
      source: { kind: 'page', id: page!.id },
      isCurrent: async () => true,
    });
    expect(result).toMatchObject({ status: 'retry', rateLimited: true, storedChunks: 0 });
    expect(result.paused).toBeUndefined();
  });

  it('resumes a rate-limited dimension check before sending page content', async () => {
    Object.assign(vector, { knowledgeIndexOptions: () => ({}) });
    state.inputs = [];
    state.rateLimited = Infinity;
    const limited = await knowledge.reembed();
    expect(limited).toMatchObject({
      rateLimited: true,
      embedded: { pages: 0, notes: 0, items: 0 },
      failed: [],
      overChunkCap: [],
      nextCursor: expect.any(String),
    });
    expect(new Set(state.inputs)).toEqual(new Set(['dimension']));
    state.inputs.length = 0;
    state.rateLimited = 0;
    const resumed = await withEmbedder(state).reembed({ cursor: limited.nextCursor });
    expect(state.inputs[0]).toBe('dimension');
    expect(state.inputs.slice(1).join(' ')).toContain('Acme body');
    expect(resumed.embedded.pages).toBe(6);
  });

  it('stops early with a cursor when the provider keeps rate limiting, and the cursor retries that page', async () => {
    const first = await knowledge.reembed({ scope: 'org:acme', limit: 2 });
    expect(first.embedded.pages).toBe(2);

    state.rateLimited = Infinity;
    const limited = await knowledge.reembed({ scope: 'org:acme', limit: 2, cursor: first.nextCursor });
    expect(limited.rateLimited).toBe(true);
    expect(limited.embedded.pages).toBe(0);
    expect(limited.failed).toEqual([]);
    expect(limited.nextCursor).toBeDefined();

    state.rateLimited = 0;
    let cursor = limited.nextCursor;
    let pages = 0;
    while (cursor) {
      const result = await knowledge.reembed({ scope: 'org:acme', limit: 2, cursor });
      pages += result.embedded.pages;
      cursor = result.nextCursor;
    }
    expect(pages).toBe(3);
    expect(vector.sources().filter(id => id.startsWith('page:'))).toHaveLength(5);
  });

  it('resumes inside a window after a 429: the pages left are embedded once each, none is dropped or redone', async () => {
    for (const n of [1, 2, 3, 4, 5]) {
      await plain.upsertPage({ scope: 'org:wide', path: `w${n}`, name: `Wide ${n}`, body: `Wide body ${n}` });
    }
    const wide = await pageIds('org:wide');
    state.rateLimitAfter = 1;
    const limited = await knowledge.reembed({ scope: 'org:wide', limit: 5 });
    expect(limited.rateLimited).toBe(true);
    expect(limited.embedded.pages).toBe(1);
    const first = vector.ids();
    expect(first).toHaveLength(1);

    state.rateLimitAfter = undefined;
    state.calls = 0;
    // A resume position past the window's end would list forever; fail instead of hanging.
    const store = (await storage.getStore('knowledge'))!;
    const listPages = store.listPages.bind(store);
    let listings = 0;
    vi.spyOn(store, 'listPages').mockImplementation(async input => {
      if (++listings > 10) throw new Error('reembed listed pages more than 10 times in one call');
      return listPages(input);
    });
    const resumed = await knowledge.reembed({ scope: 'org:wide', limit: 5, cursor: limited.nextCursor });

    // One window of five: the 429 hit the second page, so the cursor sits one page in.
    expect(resumed.embedded.pages).toBe(4);
    expect(state.calls).toBe(4);
    expect(vector.sources()).toEqual(wide.map(p => `page:${p.id}`).sort());
    expect(resumed.nextCursor).toBeUndefined();
  });

  it('lists a note whose embed fails and carries on', async () => {
    state.reject = 'A note on acme 1';
    const result = await knowledge.reembed({ scope: 'org:acme' });
    const store = (await storage.getStore('knowledge'))!;
    const p1 = (await pageIds('org:acme')).find(p => p.name === 'Acme 1')!;
    const { notes } = await store.listNotes({ pageId: p1.id, read: 'all' });

    expect(result.failed).toEqual([
      { kind: 'note', id: notes[0]!.id, error: expect.stringContaining('input refused') },
    ]);
    expect(result.embedded).toEqual({ pages: 5, notes: 0, items: 0 });
    expect(result.nextCursor).toBeUndefined();
  });

  it('a whole-store run embeds the notes on every scope page', async () => {
    const store = (await storage.getStore('knowledge'))!;
    const scopes = await store.getScopesByAddress(['org:acme', 'org:globex']);
    const noteIds: string[] = [];
    for (const scope of scopes) {
      const note = await store.addNote({
        pageId: scope.id,
        text: `A note on the ${scope.name} scope page`,
        stampScopeIds: [scope.id],
        mentions: [],
        provenance: { author: 'host' },
      });
      noteIds.push(note.id);
    }

    const result = await knowledge.reembed();

    expect(result.embedded).toEqual({ pages: 6, notes: 3, items: 0 });
    expect(vector.sources()).toEqual(expect.arrayContaining(noteIds.map(id => `note:${id}`)));
  });

  it('bounds the scope walk per call: listings stay within the limit and the cursor does not grow with the number of scopes', async () => {
    const store = (await storage.getStore('knowledge'))!;
    for (let n = 0; n < 40; n++) {
      await plain.upsertPage({ scope: `org:tenant-${n}`, path: 'home', name: `Tenant ${n}`, body: `Tenant body ${n}` });
    }
    const tenants = await store.getScopesByAddress(Array.from({ length: 40 }, (_, n) => `org:tenant-${n}`));
    for (const scope of tenants) {
      await store.addNote({
        pageId: scope.id,
        text: `Scope note ${scope.name}`,
        stampScopeIds: [scope.id],
        mentions: [],
        provenance: { author: 'host' },
      });
    }
    const listings = vi.spyOn(store, 'listChildScopes');

    let cursor: string | undefined;
    let notes = 0;
    const cursorSizes: number[] = [];
    do {
      listings.mockClear();
      const result = await knowledge.reembed({ limit: 3, cursor });
      expect(listings.mock.calls.length).toBeLessThanOrEqual(3);
      notes += result.embedded.notes;
      cursor = result.nextCursor;
      if (cursor) cursorSizes.push(cursor.length);
    } while (cursor);

    // 40 tenant scope notes plus the note on acme's page 1.
    expect(notes).toBe(41);
    expect(Math.max(...cursorSizes)).toBeLessThan(200);
  });

  it('a page with more notes than one rate-limit window still finishes: each call resumes where the last stopped', async () => {
    await plain.upsertPage({ scope: 'org:busy', path: 'b1', name: 'Busy', body: 'Busy body' });
    for (let n = 1; n <= 7; n++) await plain.addNote({ scope: 'org:busy', path: 'b1', text: `Busy note ${n}` });
    const store = (await storage.getStore('knowledge'))!;
    const [busy] = await pageIds('org:busy');
    const { notes } = await store.listNotes({ pageId: busy!.id, read: 'all' });

    // The provider allows three calls per window; a window resets between reembed() calls.
    let cursor: string | undefined;
    let calls = 0;
    const results = [];
    do {
      state.rateLimitAfter = state.calls + 3;
      const result = await knowledge.reembed({ scope: 'org:busy', cursor });
      results.push(result);
      cursor = result.nextCursor;
    } while (cursor && ++calls < 10);

    expect(cursor).toBeUndefined();
    // The first call embeds the page and two notes before the window runs out, and says so.
    expect(results[0]).toMatchObject({ rateLimited: true, embedded: { pages: 1, notes: 2 } });
    expect(results.reduce((sum, r) => sum + r.embedded.notes, 0)).toBe(7);
    expect(results.reduce((sum, r) => sum + r.embedded.pages, 0)).toBe(1);
    expect(vector.sources()).toEqual([`page:${busy!.id}`, ...notes.map(n => `note:${n.id}`)].sort());
  });

  it('a page with more body chunks than one rate-limit window still finishes, and no chunk is embedded twice', async () => {
    // About 5 chunks of 2,000 tokens.
    const body = Array.from({ length: 5 }, (_, i) => `Section ${i}. ` + 'word '.repeat(1_900)).join('\n\n');
    await plain.upsertPage({ scope: 'org:busy', path: 'long', name: 'Long', body });
    const [long] = await pageIds('org:busy');

    let cursor: string | undefined;
    let calls = 0;
    const results = [];
    const before = state.succeeded ?? 0;
    do {
      state.rateLimitAfter = state.calls + 3;
      const result = await knowledge.reembed({ scope: 'org:busy', cursor });
      results.push(result);
      cursor = result.nextCursor;
    } while (cursor && ++calls < 10);

    expect(cursor).toBeUndefined();
    const chunks = vector.sources().filter(id => id.startsWith(`page:${long!.id}`));
    expect(chunks.length).toBeGreaterThan(3);
    expect(results.reduce((sum, r) => sum + r.embedded.pages, 0)).toBe(1);
    expect(results[0]).toMatchObject({ rateLimited: true, embedded: { pages: 0 } });
    // No chunk is embedded twice across the calls.
    expect((state.succeeded ?? 0) - before).toBe(chunks.length);
  });

  it('a scope page with more notes than one rate-limit window still finishes', async () => {
    await plain.upsertPage({ scope: 'org:busy', path: 'b1', name: 'Busy', body: 'Busy body' });
    const store = (await storage.getStore('knowledge'))!;
    const [scope] = await store.getScopesByAddress(['org:busy']);
    for (let n = 1; n <= 7; n++) {
      await store.addNote({
        pageId: scope!.id,
        text: `Busy scope note ${n}`,
        stampScopeIds: [scope!.id],
        mentions: [],
        provenance: { author: 'host' },
      });
    }

    let cursor: string | undefined;
    let calls = 0;
    let notes = 0;
    do {
      state.rateLimitAfter = state.calls + 3;
      const result = await knowledge.reembed({ scope: 'org:busy', cursor });
      notes += result.embedded.notes;
      cursor = result.nextCursor;
    } while (cursor && ++calls < 10);

    expect(cursor).toBeUndefined();
    expect(notes).toBe(7);
  });

  it('stops with a cursor when the 429 arrives wrapped in the AI SDK retry error', async () => {
    const wrapped = new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      vector,
      embedder: embedder(state),
      embedderOptions: { maxRetries: 1 },
    });
    state.rateLimited = Infinity;
    const result = await wrapped.reembed({ scope: 'org:acme' });

    expect(result.rateLimited).toBe(true);
    expect(result.failed).toEqual([]);
    expect(result.nextCursor).toBeDefined();
  });

  it('pauses at a selected error on the dimension probe only when requested', async () => {
    Object.assign(vector, { knowledgeIndexOptions: () => ({}) });
    state.pauseOn = 'dimension';
    await expect(knowledge.reembed()).rejects.toMatchObject({ statusCode: 422 });
    state.inputs = [];
    const paused = await knowledge.reembed({ pauseOnError: shouldPause });
    expect(paused).toMatchObject({ paused: true, nextCursor: expect.any(String), failed: [] });
    expect(paused.rateLimited).toBeUndefined();
    expect(state.inputs).toEqual(['dimension']);
    state.pauseOn = undefined;
    const resumed = await knowledge.reembed({ pauseOnError: shouldPause, cursor: paused.nextCursor });
    expect(state.inputs[1]).toBe('dimension');
    expect(resumed.embedded.pages).toBe(6);
  });

  it('resumes at a rejected note without repeating the page or previous note', async () => {
    await plain.addNote({ scope: 'org:globex', path: 'g1', text: 'First note' });
    await plain.addNote({ scope: 'org:globex', path: 'g1', text: 'Next note' });
    const { notes } = await (await storage.getStore('knowledge'))!.listNotes({
      pageId: (await pageIds('org:globex'))[0]!.id,
      read: 'all',
    });
    const scope = 'org:globex';
    state.pauseOn = notes[1]!.text;
    const normal = await knowledge.reembed({ scope });
    expect(normal.failed).toMatchObject([{ kind: 'note', error: 'Input rejected' }]);
    expect(normal.nextCursor).toBeUndefined();
    state.inputs = [];
    const paused = await knowledge.reembed({ scope, pauseOnError: shouldPause });
    expect(paused).toMatchObject({
      paused: true,
      failed: [],
      embedded: { pages: 1, notes: 1 },
      nextCursor: expect.any(String),
    });
    expect(paused.rateLimited).toBeUndefined();
    expect(state.inputs).toHaveLength(3);
    state.pauseOn = undefined;
    const resumed = await knowledge.reembed({ scope, pauseOnError: shouldPause, cursor: paused.nextCursor });
    expect(resumed.embedded).toEqual({ pages: 0, notes: 1, items: 0 });
    expect(state.inputs.slice(3)).toEqual([notes[1]!.text]);
    state.rateLimited = Infinity;
    const limited = await knowledge.reembed({ scope, pauseOnError: shouldPause });
    expect(limited.rateLimited).toBe(true);
    expect(limited.paused).toBeUndefined();
  });

  const seedLongPage = async () => {
    const body = Array.from({ length: 5 }, (_, i) => `Section ${i}. ` + 'word '.repeat(1900)).join('\n\n');
    await plain.upsertPage({ scope: 'org:busy', path: 'long', name: 'Long', body });
  };

  it.each(['embedding', 'upsert'])('discards the stored prefix when the index rolls over during %s', async phase => {
    await seedLongPage();
    const page = (await pageIds('org:busy')).find(p => p.name === 'Long')!;
    const input = {
      source: { kind: 'page' as const, id: page.id },
      isCurrent: async () => true,
      pauseOnError: shouldPause,
    };
    state.pauseAt = state.calls + 2;
    await expect(knowledge.reconcileSearchSource(input)).resolves.toMatchObject({ paused: true, storedChunks: 1 });
    const store = await knowledge.getStorage();
    const [row] = await new SemanticManifest(store, vector, 'test', () => true).list('state:', 1);
    const manifest = new SemanticManifest(store, vector, row!.key.slice('state:'.length), () => true);
    const initial = (await manifest.state())!.state;
    const rollover = async () => {
      const replacement = await manifest.open(initial.dimension, true);
      await manifest.activate(replacement.indexName);
    };
    if (phase === 'embedding') {
      state.beforeEmbed = async () => {
        state.beforeEmbed = undefined;
        await rollover();
      };
    } else {
      const upsert = vector.upsert.bind(vector);
      vi.spyOn(vector, 'upsert').mockImplementationOnce(async params => {
        const ids = await upsert(params);
        await rollover();
        return ids;
      });
    }
    await expect(knowledge.reconcileSearchSource(input)).resolves.toMatchObject({ status: 'retry', storedChunks: 0 });
    const current = (await manifest.state())!.state;
    expect(current.generation).not.toBe(initial.generation);
    expect((await manifest.active(input.source, current.indexName)).batch).toBeUndefined();
    await expect(knowledge.reconcileSearchSource(input)).resolves.toMatchObject({ status: 'indexed' });
  });

  it('inspects without embedding and reconciles only the missing page chunks', async () => {
    await seedLongPage();
    const page = (await pageIds('org:busy')).find(p => p.name === 'Long')!;
    const input = {
      source: { kind: 'page' as const, id: page.id },
      isCurrent: async () => true,
      pauseOnError: shouldPause,
    };
    state.inputs = [];
    await expect(knowledge.reconcileSearchSource({ ...input, inspectOnly: true })).resolves.toMatchObject({
      eligible: true,
      status: 'retry',
      storedChunks: 0,
    });
    expect(state.inputs).toEqual([]);
    state.pauseAt = state.calls + 2;
    await expect(knowledge.reconcileSearchSource(input)).resolves.toMatchObject({
      status: 'retry',
      paused: true,
      storedChunks: 1,
    });
    const first = state.inputs[0];
    state.inputs = [];
    await expect(knowledge.reconcileSearchSource(input)).resolves.toMatchObject({ status: 'indexed' });
    expect(state.inputs).not.toContain(first);
  });

  it('resumes a rejected chunk without embedding the stored prefix again', async () => {
    await seedLongPage();
    const options = { scope: 'org:busy', pauseOnError: shouldPause };
    state.inputs = [];
    await knowledge.reembed(options);
    const expected = state.inputs;
    expect(expected.length).toBeGreaterThan(2);
    state.inputs = [];
    state.pauseAt = state.calls + 2;
    const paused = await knowledge.reembed(options);
    expect(paused).toMatchObject({ paused: true, nextCursor: expect.any(String), embedded: { pages: 0 } });
    expect(state.inputs).toEqual(expected.slice(0, 2));
    const resumed = await knowledge.reembed({ ...options, cursor: paused.nextCursor });
    expect(resumed.embedded.pages).toBe(1);
    expect(resumed.failed).toEqual([]);
    expect(state.inputs.slice(2)).toEqual(expected.slice(1));
  });

  it('serializes parallel-capable chunk calls and stops at the first rejected call', async () => {
    await seedLongPage();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    state.beforeEmbed = async call => {
      if (call === 1) {
        await gate;
      }
    };
    state.pauseAt = 2;
    const run = knowledge.reembed({ scope: 'org:busy', pauseOnError: shouldPause });
    await vi.waitFor(() => expect(state.calls).toBeGreaterThan(0));
    await new Promise(resolve => setImmediate(resolve));
    const callsBeforeRelease = state.calls;
    release();
    const paused = await run;
    expect(callsBeforeRelease).toBe(1);
    expect(paused.paused).toBe(true);
    expect(state.calls).toBe(2);
  });

  it.each([true, false])('keeps a fresh scoped scan inactive until a full scan (pause enabled: %s)', async enabled => {
    const options = enabled ? { pauseOnError: shouldPause } : {};
    const scoped = await knowledge.reembed({ ...options, scope: 'org:globex' });
    expect(scoped.embedded.pages).toBe(1);
    const manifest = await new KnowledgeSemanticIndex(
      vector,
      embedder(state),
      async () => (await storage.getStore('knowledge'))!,
    ).manifest();
    expect((await manifest.state())?.state.ready).toBe(false);
    expect(await manifest.read(['active'])).toEqual([]);
    const query = { read: 'all' as const, query: 'unrelated' };
    expect(await knowledge.searchPages(query)).toEqual([]);
    expect((await knowledge.searchPages({ ...query, query: 'Acme' })).length).toBeGreaterThan(0);
    expect((await knowledge.reembed(options)).failed).toEqual([]);
    expect((await manifest.state())?.state.ready).toBe(true);
    expect(await manifest.read(['active'])).toHaveLength(1);
    expect((await knowledge.searchPages(query)).length).toBeGreaterThan(1);
  });

  it('keeps the full generation inactive after a completed page until successful completion', async () => {
    Object.assign(vector, { knowledgeIndexOptions: () => ({}) });
    const options = { pauseOnError: shouldPause };
    state.inputs = [];
    state.pauseAt = 3;
    const paused = await knowledge.reembed(options);
    expect(paused).toMatchObject({ paused: true, nextCursor: expect.any(String), embedded: { pages: 1 } });
    const manifest = await new KnowledgeSemanticIndex(
      vector,
      embedder(state),
      async () => (await storage.getStore('knowledge'))!,
    ).manifest();
    const current = (await manifest.state())!.state;
    expect(current.ready).toBe(false);
    expect(paused.nextCursor!.startsWith(`${current.generation}.ok.`)).toBe(true);
    const [probe, completed, rejected] = state.inputs;
    expect(probe).toBe('dimension');
    const resumed = await knowledge.reembed({ ...options, cursor: paused.nextCursor });
    expect(resumed.nextCursor).toBeUndefined();
    expect(resumed.failed).toEqual([]);
    expect(resumed.embedded.pages).toBe(5);
    expect(state.inputs[3]).toBe(rejected);
    expect(state.inputs.filter(input => input === completed || input === probe)).toEqual([probe, completed]);
    expect(new Set(state.inputs).size).toBe(8);
    expect(state.inputs).toHaveLength(9);
    expect((await manifest.state())!.state).toMatchObject({ generation: current.generation, ready: true });
  });

  it('stops without retrying when the SDK wraps a selected error', async () => {
    state.beforeEmbed = async () => {
      throw Object.assign(new Error('wrapped'), { lastError: { statusCode: 422 } });
    };
    const paused = await knowledge.reembed({ pauseOnError: shouldPause });
    expect(paused).toMatchObject({ paused: true, nextCursor: expect.any(String), failed: [] });
    expect(state.calls).toBe(1);
  });

  const retryable = (statusCode: number) =>
    new APICallError({
      message: `Retryable ${statusCode}`,
      statusCode,
      isRetryable: true,
      url: 'https://example.com',
      requestBodyValues: {},
      responseHeaders: { 'retry-after': '0' },
    });

  it.each([1, 3])('pauses before SDK retries a retryable 422 at call %i', async refusal => {
    Object.assign(vector, { knowledgeIndexOptions: () => ({}) });
    state.inputs = [];
    state.beforeEmbed = async call => {
      if (call === refusal) throw retryable(422);
    };
    const client = withEmbedder(state, 1);
    const paused = await client.reembed({ pauseOnError: shouldPause });
    expect(state.calls).toBe(refusal);
    expect(paused).toMatchObject({ paused: true, nextCursor: expect.any(String), failed: [] });
    const resumed = await client.reembed({ pauseOnError: shouldPause, cursor: paused.nextCursor });
    expect(resumed.failed).toEqual([]);
    expect(resumed.nextCursor).toBeUndefined();
    expect(state.inputs[refusal]).toBe(state.inputs[refusal - 1]);
    expect(new Set(state.inputs).size).toBe(8);
    expect(state.calls).toBe(9);
  });

  it('pauses when a retryable service error is followed by a selected error', async () => {
    state.beforeEmbed = async call => {
      if (call === 1) throw retryable(503);
      if (call === 2) throw retryable(422);
    };
    const paused = await withEmbedder(state, 2).reembed({ scope: 'org:globex', pauseOnError: shouldPause });
    expect(paused).toMatchObject({ paused: true, nextCursor: expect.any(String), failed: [] });
    expect(state.calls).toBe(2);
  });

  it('preserves SDK retries for default 422 and opted-in 429 and 503 responses', async () => {
    KnowledgeSemanticIndex.retryDelaysMs = [];
    for (const status of [422, 429, 503]) {
      const run = {
        calls: 0,
        beforeEmbed: async (call: number) => {
          if (call === 1) throw retryable(status);
        },
      };
      const result = await withEmbedder(run, 1).reembed({
        scope: 'org:globex',
        pauseOnError: status !== 422 ? shouldPause : undefined,
      });
      expect(result.embedded.pages).toBe(1);
      expect(run.calls).toBe(2);
      expect(result.nextCursor).toBeUndefined();
    }
  });

  it('retries a passing 429 and carries on', async () => {
    state.rateLimited = 1;
    const result = await knowledge.reembed({ scope: 'org:acme' });
    expect(result.rateLimited).toBeUndefined();
    expect(result.embedded.pages).toBe(5);
  });

  it('reports a typed size rejection in a scan and during a live edit', async () => {
    const model = embedder(state);
    Reflect.set(model, Symbol.for('vercel.ai.embeddingModel.maxInputBytesPerCall'), 128);
    const index = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), vector, embedder: model });
    await plain.upsertPage({ scope: 'org:globex', path: 'blank', name: 'Huge', body: ' '.repeat(4096) });
    const page = (await pageIds('org:globex')).find(p => p.name === 'Huge')!;
    const onRejectedInput = vi.fn();
    await index.reembed({ scope: 'org:globex', onRejectedInput });
    const details = { reason: 'input_size', characters: 4096, revision: page.version };
    expect(onRejectedInput).toHaveBeenCalledWith({ kind: 'page', id: page.id, ...details });
    await expect(
      index.reconcileSearchSource({ source: { kind: 'page', id: page.id }, isCurrent: async () => true }),
    ).rejects.toMatchObject({ code: 'KNOWLEDGE_EMBEDDING_INPUT_SIZE', ...details });
  });

  it.each(['source', 'pages'])('reconciles legacy page prefixes through %s', async method => {
    const store = await knowledge.getStorage();
    const namespace = createHash('sha256')
      .update(JSON.stringify(['knowledge-models-v1', vector.id]))
      .digest('hex');
    for (const [body, risky] of [
      [`${'Zg'.repeat(20000)}ü`, true],
      ['word '.repeat(8000), false],
      ['{"x":123},'.repeat(1800), false],
    ] as const) {
      await plain.upsertPage({ scope: 'org:globex', path: 'upgrade', name: 'Upgrade', body });
      const page = (await pageIds('org:globex')).find(p => p.name === 'Upgrade')!;
      const sync = () =>
        method === 'source'
          ? knowledge.reconcileSearchSource({ source: { kind: 'page', id: page.id }, isCurrent: async () => true })
          : knowledge.reconcileSearchPages({ pageIds: [page.id], isCurrent: async ids => ids });
      state.inputs = [];
      await knowledge.reembed({ scope: 'org:globex' });
      const expected = state.inputs.filter(text => text.startsWith('Upgrade\n'));
      expect(expected.length).toBeGreaterThan(1);
      if (risky) expect(expected).toHaveLength(4);
      const legacy = async (n: number) => {
        const row = (await store.listIndexRecords({ namespace, prefix: 'source:', limit: 100 })).find(
          r => JSON.parse(r.value).source.id === page.id,
        )!;
        const batch = JSON.parse(row.value);
        delete batch.splitter;
        batch.ids = batch.ids.slice(0, n);
        if (n > batch.ids.length) batch.ids.push('legacy-extra');
        await store.commitIndexRecords({
          namespace,
          changes: [{ key: row.key, expected: row.version, value: JSON.stringify(batch) }],
        });
        state.inputs = [];
      };
      for (const n of [expected.length, 1, ...(risky ? [5] : [])]) {
        await legacy(n);
        await sync();
        expect(state.inputs).toEqual(expected.slice(risky ? 0 : n));
        state.inputs = [];
        const settled = await sync();
        expect(settled).toMatchObject(method === 'source' ? { status: 'unchanged' } : { unchanged: [page.id] });
        expect(state.inputs).toEqual([]);
      }
      if (risky) {
        await legacy(4);
        state.pauseAt = state.calls + 2;
        await knowledge.reconcileSearchSource({
          source: { kind: 'page', id: page.id },
          isCurrent: async () => true,
          pauseOnError: shouldPause,
        });
        expect(state.inputs).toHaveLength(2);
        state.inputs = [];
        await sync();
        expect(state.inputs).toEqual(expected.slice(1));
      }
    }
  });
  it('lists pages over the chunk cap, embedded up to the cap', async () => {
    // About 1,000 tokens per paragraph, so the body needs well over the cap's worth of 2,000-token chunks.
    const huge = Array.from(
      { length: KNOWLEDGE_MAX_PAGE_CHUNKS * 3 },
      (_, i) => `Paragraph ${i}. ${'lorem ipsum dolor '.repeat(330)}`,
    ).join('\n\n');
    await plain.upsertPage({ scope: 'org:globex', path: 'huge', name: 'Huge', body: huge });
    const result = await knowledge.reembed({ scope: 'org:globex' });
    const page = (await pageIds('org:globex')).find(p => p.name === 'Huge')!;

    await expect(
      knowledge.reconcileSearchSource({ source: { kind: 'page', id: page.id }, isCurrent: async () => true }),
    ).resolves.toMatchObject({ status: 'unchanged', overChunkCap: true, storedChunks: KNOWLEDGE_MAX_PAGE_CHUNKS });
    expect(result.overChunkCap).toEqual([{ pageId: page.id, chunks: expect.any(Number) }]);
    expect(result.overChunkCap[0]!.chunks).toBe(KNOWLEDGE_MAX_PAGE_CHUNKS + 1);
    expect(vector.sources().filter(id => id.startsWith(`page:${page.id}`))).toHaveLength(KNOWLEDGE_MAX_PAGE_CHUNKS);
  });

  it('selects the dimension after a rejected first batch but never activates an incomplete scan', async () => {
    await knowledge.reembed();
    const rejected = await withEmbedder({ calls: 0, dimension: 8, reject: ' ' }).reembed({ limit: 1 });
    expect(rejected.failed).toContainEqual(
      expect.objectContaining({ kind: 'page', error: expect.stringContaining('input refused') }),
    );
    expect(rejected.nextCursor).toBeDefined();
    const switched = withEmbedder({ calls: 0, dimension: 8 });
    const resumed = await switched.reembed({ cursor: rejected.nextCursor });
    expect(resumed.failed).toEqual([]);
    expect(resumed.embedded.pages).toBe(5);
    const manifest = await new KnowledgeSemanticIndex(
      vector,
      embedder({ calls: 0, dimension: 8 }),
      async () => (await storage.getStore('knowledge'))!,
    ).manifest();
    expect((await manifest.state())?.state).toMatchObject({ dimension: 8, ready: false });
    expect((await switched.reembed()).failed).toEqual([]);
    expect((await manifest.state())?.state.ready).toBe(true);
  });

  it('selects a new dimension on resume if the first page was throttled before publication', async () => {
    await knowledge.reembed();
    Object.assign(vector, { knowledgeIndexOptions: () => ({}) });
    const limited = await withEmbedder({ calls: 0, dimension: 8, rateLimitAfter: 1 }).reembed();
    expect(limited).toMatchObject({ rateLimited: true, nextCursor: expect.any(String), failed: [] });
    expect([...vector.indexes.values()].map(index => index.dimension)).toEqual([4]);
    const resumed = await withEmbedder({ calls: 0, dimension: 8 }).reembed({ cursor: limited.nextCursor });
    expect(resumed.failed).toEqual([]);
    expect(resumed.embedded.pages).toBe(6);
    expect([...vector.indexes.values()].map(index => index.dimension)).toEqual([8]);
  });

  it('moves vectors to the new dimension after switching embedders', async () => {
    await knowledge.reembed();
    const switched = withEmbedder({ calls: 0, dimension: 8 });
    await switched.reembed();
    expect([...vector.indexes].filter(([, index]) => index.rows.size > 0).map(([, index]) => index.dimension)).toEqual([
      8,
    ]);
  });

  describe('sequence items', () => {
    /** A timeline sequence on `org:acme/feed` with `count` items written before any embedder. */
    const seedSequence = async (count: number, text = (n: number) => `Message ${n}`) => {
      await plain.upsertPage({ scope: 'org:acme', path: 'feed', name: 'Feed', body: '' });
      const store = (await storage.getStore('knowledge'))!;
      const [scope] = await store.getScopesByAddress(['org:acme']);
      const page = (await store.getPageByPath({ scopeId: scope!.id, path: ['feed'], read: 'all' }))!;
      await store.sequences!.markSequence({ pageId: page.id, orderBy: 'timeline' });
      await store.sequences!.upsertItems({
        sequenceId: page.id,
        items: Array.from({ length: count }, (_, i) => ({
          writtenBy: 'test',
          externalId: `m${i}`,
          occurredAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
          body: text(i),
          resolvedSchema: null,
        })),
      });
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const listing = await store.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 100, cursor });
        ids.push(...listing.items.map(item => `item:${page.id}/${item.id}`));
        cursor = listing.nextCursor ?? undefined;
      } while (cursor);
      return { page, ids: ids.sort() };
    };
    const itemVectors = () => vector.sources().filter(id => id.startsWith('item:'));

    it('counts notes and items once and excludes them after parent deletion', async () => {
      const { page, ids } = await seedSequence(1);
      const store = (await storage.getStore('knowledge'))!;
      const note = await store.addNote({
        pageId: page.id,
        text: 'policy',
        stampScopeIds: [page.scopeId],
        mentions: [],
        provenance: { author: 'host' },
      });
      const refs = [
        { kind: 'note', id: note.id },
        { kind: 'item', id: ids[0]!.split('/')[1]!, sequenceId: page.id },
      ] as const;
      const reconcile = (source: (typeof refs)[number]) =>
        knowledge.reconcileSearchSource({ source, isCurrent: async () => true });
      for (const ref of refs)
        await expect(reconcile(ref)).resolves.toMatchObject({ status: 'indexed', storedChunks: 1 });
      const calls = state.calls;
      for (const ref of refs) await expect(reconcile(ref)).resolves.toMatchObject({ status: 'unchanged' });
      const live = await store.getPage({ id: page.id, read: 'all' });
      await store.deletePage({ id: page.id, expectedVersion: live!.version, deletedBy: 'host' });
      for (const ref of refs)
        await expect(reconcile(ref)).resolves.toMatchObject({ status: 'removed', eligible: false });
      expect(state.calls).toBe(calls);
    });

    it('resumes at the rejected item batch without replaying the page, note or completed items', async () => {
      const { ids } = await seedSequence(4);
      await plain.addNote({ scope: 'org:acme', path: 'feed', text: 'Feed note' });
      const options = { scope: 'org:acme', pauseOnError: shouldPause };
      state.inputs = [];
      await knowledge.reembed(options);
      const expected = state.inputs;
      const rejected = expected.findIndex(input => input.includes('message 1'));
      expect(rejected).toBeGreaterThan(1);
      state.inputs = [];
      state.pauseOn = 'message 1';
      const paused = await knowledge.reembed(options);
      expect(paused).toMatchObject({ paused: true, nextCursor: expect.any(String), embedded: { items: 2 } });
      expect(state.inputs).toEqual(expected.slice(0, rejected + 1));
      state.pauseOn = undefined;
      const resumed = await knowledge.reembed({ ...options, cursor: paused.nextCursor });
      expect(resumed.embedded.items).toBe(2);
      expect(resumed.failed).toEqual([]);
      expect(state.inputs.slice(rejected + 1)).toEqual(expected.slice(rejected));
      expect(itemVectors()).toEqual(ids);
    });

    it('respects SDK byte limits and stops serial item calls at a selected error', async () => {
      // Exactly 60 bytes, then a refused batch, an oversized singleton and four short values limited by count.
      const valuesInOrder = ['é'.repeat(20), 'é'.repeat(10), 'a', 'a'.repeat(61), 'w', 'x', 'y', 'z'];
      await seedSequence(valuesInOrder.length, n => valuesInOrder[valuesInOrder.length - 1 - n]!);
      const calls: string[][] = [];
      let refused = false;
      const model = {
        specificationVersion: 'v4' as const,
        provider: 'test',
        modelId: 'byte-limit',
        maxEmbeddingsPerCall: 3,
        supportsParallelCalls: true,
        [Symbol.for('vercel.ai.embeddingModel.maxInputBytesPerCall')]: 60,
        async doEmbed({ values }: { values: string[] }) {
          if (valuesInOrder.includes(values[0]!)) {
            calls.push(values);
            if (!refused && values.includes('a')) {
              refused = true;
              throw retryable(422);
            }
          }
          return { embeddings: values.map(() => [1, 0, 0, 0]), warnings: [] };
        },
      };
      const client = new Knowledge({
        storage,
        scopes: knowledgeMemoryScopes(),
        vector,
        embedder: model,
        embedderOptions: { maxRetries: 1 },
      });
      const options = { pauseOnError: shouldPause };
      const paused = await client.reembed(options);
      expect(paused.paused).toBe(true);
      expect(calls).toEqual([['é'.repeat(20), 'é'.repeat(10)], ['a']]);
      const manifest = await new KnowledgeSemanticIndex(
        vector,
        model,
        async () => (await storage.getStore('knowledge'))!,
      ).manifest();
      expect((await manifest.state())?.state.ready).toBe(false);
      expect(paused.embedded.items).toBe(2);
      const resumed = await client.reembed({ ...options, cursor: paused.nextCursor });
      expect(resumed.failed).toEqual([]);
      expect(resumed.embedded.items).toBe(6);
      expect((await manifest.state())?.state.ready).toBe(true);
      expect(calls.slice(2)).toEqual([['a'], ['a'.repeat(61)], ['w', 'x', 'y'], ['z']]);
    });

    it('stops SDK retries on a retryable selected error during embedMany', async () => {
      await seedSequence(3);
      state.inputs = [];
      let refused = false;
      state.beforeEmbed = async () => {
        if (!refused && state.inputs?.at(-1) === 'message 1') {
          refused = true;
          throw retryable(422);
        }
      };
      const client = withEmbedder(state, 1);
      const options = { scope: 'org:acme', pauseOnError: shouldPause };
      const paused = await client.reembed(options);
      expect(paused).toMatchObject({ paused: true, nextCursor: expect.any(String), embedded: { items: 1 } });
      expect(state.inputs.filter(input => input.startsWith('message'))).toEqual(['message 2', 'message 1']);
      const resumed = await client.reembed({ ...options, cursor: paused.nextCursor });
      expect(resumed.embedded.items).toBe(2);
      expect(state.inputs.filter(input => input.startsWith('message'))).toEqual([
        'message 2',
        'message 1',
        'message 1',
        'message 0',
      ]);
    });

    it("embeds a sequence page's items written before an embedder was configured", async () => {
      const { ids } = await seedSequence(3);
      expect(itemVectors()).toEqual([]);

      const result = await knowledge.reembed({ scope: 'org:acme' });

      expect(result.embedded).toMatchObject({ items: 3 });
      expect(result.failed).toEqual([]);
      expect(itemVectors()).toEqual(ids);
    });

    it('walks every listing page of a long sequence, and a rerun rewrites the same ids', async () => {
      const { ids } = await seedSequence(230);
      const result = await knowledge.reembed({ scope: 'org:acme' });
      expect(result.embedded.items).toBe(230);
      expect(itemVectors()).toEqual(ids);

      await knowledge.reembed({ scope: 'org:acme' });
      expect(itemVectors()).toEqual(ids);
    });

    it('resumes inside a sequence after a 429, and every item ends up embedded', async () => {
      const { ids } = await seedSequence(150);
      // The fixture embeds one value per call: let the pages through, then rate limit mid-sequence.
      state.rateLimitAfter = 120;
      const first = await knowledge.reembed({ scope: 'org:acme' });
      expect(first.rateLimited).toBe(true);
      expect(first.nextCursor).toBeDefined();

      state.rateLimitAfter = undefined;
      let cursor = first.nextCursor;
      while (cursor) cursor = (await knowledge.reembed({ scope: 'org:acme', cursor })).nextCursor;
      expect(itemVectors()).toEqual(ids);
    });

    it('lists the items from the batch whose embed fails, keeps the batches before it, and carries on', async () => {
      // Latest first: m1 lists before m0, and the fixture embeds one value per call.
      await seedSequence(2, n => (n === 0 ? 'refuse me' : `Message ${n}`));
      state.reject = 'refuse';
      const result = await knowledge.reembed({ scope: 'org:acme' });
      expect(result.failed.filter(f => f.kind === 'item')).toHaveLength(1);
      expect(result.embedded.items).toBe(1);
      // The pages were still embedded.
      expect(result.embedded.pages).toBe(6);
    });

    it('finishes a listing longer than one rate-limit window: each call keeps the items it stored', async () => {
      const { ids } = await seedSequence(100);
      // Every call gets a quota window of 30 embed calls, less than one 100-item listing.
      let cursor: string | undefined;
      let calls = 0;
      do {
        state.rateLimitAfter = state.calls + 30;
        cursor = (await knowledge.reembed({ scope: 'org:acme', cursor })).nextCursor;
        calls++;
      } while (cursor && calls < 20);
      expect(cursor).toBeUndefined();
      expect(itemVectors()).toEqual(ids);
    });

    it('counts only the item vectors it wrote, not child-page items', async () => {
      const { page, ids } = await seedSequence(3);
      await plain.upsertPage({ scope: 'org:acme', path: 'feed/child', name: 'Child', body: 'A child page' });
      const store = (await storage.getStore('knowledge'))!;
      const listing = await store.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 100 });
      expect(listing.items.some(entry => entry.externalId.startsWith('page:'))).toBe(true);

      const result = await knowledge.reembed({ scope: 'org:acme' });

      expect(result.embedded.items).toBe(3);
      expect(itemVectors()).toEqual(ids);
    });

    it('stores live items when dropping a child-page vector fails, and lists only that item', async () => {
      const { page, ids } = await seedSequence(2);
      await plain.upsertPage({ scope: 'org:acme', path: 'feed/child', name: 'Child', body: 'A child page' });
      const store = (await storage.getStore('knowledge'))!;
      const listing = await store.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 100 });
      const child = listing.items.find(entry => entry.externalId.startsWith('page:'))!;
      // Like Astra: a store that can't delete by id.
      // Only tracked IDs need cleanup. Seed a previous publication for the now-excluded child.
      const manifest = await new KnowledgeSemanticIndex(vector, embedder(state), async () => store).manifest();
      await manifest.publish(
        { source: { kind: 'item', sequenceId: page.id, id: child.id }, digest: 'previous' },
        [[1, 0, 0, 0]],
        async () => true,
      );
      vector.deleteVectors = async () => {
        throw new Error('delete by id unsupported');
      };

      const result = await knowledge.reembed({ scope: 'org:acme' });

      expect(itemVectors()).toEqual([...ids, `item:${page.id}/${child.id}`].sort());
      expect(result.embedded.items).toBe(2);
      expect(result.failed).toEqual([expect.objectContaining({ kind: 'item', id: child.id })]);
    });

    it('resumes after a rate limit without skipping a live item when an already-embedded item is removed', async () => {
      const { page } = await seedSequence(100);
      const store = (await storage.getStore('knowledge'))!;
      state.rateLimitAfter = state.calls + 30;
      const first = await knowledge.reembed({ scope: 'org:acme' });
      expect(first.rateLimited).toBe(true);
      expect(first.embedded.items).toBeGreaterThan(0);
      // Latest first: m99 is listed first, so the first call has embedded it.
      await store.sequences!.removeItems({ sequenceId: page.id, items: [{ externalId: 'm99', writtenBy: 'test' }] });

      state.rateLimitAfter = undefined;
      let cursor = first.nextCursor;
      while (cursor) cursor = (await knowledge.reembed({ scope: 'org:acme', cursor })).nextCursor;

      const live = await store.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 100 });
      expect(live.items).toHaveLength(99);
      const vectors = new Set(itemVectors());
      expect(
        live.items.filter(item => !vectors.has(`item:${page.id}/${item.id}`)).map(item => item.externalId),
      ).toEqual([]);
    });

    it('reports a failed vector cleanup and a failed embed from the same listing', async () => {
      const { page } = await seedSequence(2, n => (n === 0 ? 'refuse me' : `Message ${n}`));
      await plain.upsertPage({ scope: 'org:acme', path: 'feed/child', name: 'Child', body: 'A child page' });
      const store = (await storage.getStore('knowledge'))!;
      const listing = await store.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 100 });
      const child = listing.items.find(entry => entry.externalId.startsWith('page:'))!;
      const refused = listing.items.find(entry => entry.externalId === 'm0')!;
      // Only tracked IDs need cleanup. Seed a previous publication for the now-excluded child.
      const manifest = await new KnowledgeSemanticIndex(vector, embedder(state), async () => store).manifest();
      await manifest.publish(
        { source: { kind: 'item', sequenceId: page.id, id: child.id }, digest: 'previous' },
        [[1, 0, 0, 0]],
        async () => true,
      );
      vector.deleteVectors = async () => {
        throw new Error('delete by id unsupported');
      };
      state.reject = 'refuse';

      const result = await knowledge.reembed({ scope: 'org:acme' });

      expect(result.embedded.items).toBe(1);
      expect(
        result.failed
          .filter(f => f.kind === 'item')
          .map(f => f.id)
          .sort(),
      ).toEqual([child.id, refused.id].sort());
    });

    it.each(['rateLimited', 'paused'] as const)('reports failed vector cleanup once on %s', async reason => {
      const { page } = await seedSequence(3, n => (n === 0 ? 'slow down' : `Message ${n}`));
      await plain.upsertPage({ scope: 'org:acme', path: 'feed/child', name: 'Child', body: 'A child page' });
      const store = (await storage.getStore('knowledge'))!;
      const listing = await store.sequences!.listItems({ sequenceId: page.id, read: 'all', limit: 100 });
      const child = listing.items.find(entry => entry.externalId.startsWith('page:'))!;
      // Only tracked IDs need cleanup. Seed a previous publication for the now-excluded child.
      const manifest = await new KnowledgeSemanticIndex(vector, embedder(state), async () => store).manifest();
      await manifest.publish(
        { source: { kind: 'item', sequenceId: page.id, id: child.id }, digest: 'previous' },
        [[1, 0, 0, 0]],
        async () => true,
      );
      vector.deleteVectors = async () => {
        throw new Error('delete by id unsupported');
      };
      if (reason === 'rateLimited') state.rateLimitOn = 'slow down';
      else state.pauseOn = 'slow down';
      const options = { scope: 'org:acme', pauseOnError: reason === 'paused' ? shouldPause : undefined };
      let result = await knowledge.reembed(options);
      expect(result[reason]).toBe(true);
      const failed = [...result.failed];
      state.rateLimitOn = state.pauseOn = undefined;
      while (result.nextCursor) {
        result = await knowledge.reembed({ ...options, cursor: result.nextCursor });
        failed.push(...result.failed);
      }

      expect(failed.filter(f => f.kind === 'item').map(f => f.id)).toEqual([child.id]);
    });
  });

  it('rejects a limit out of range and a cursor it did not issue', async () => {
    await expect(knowledge.reembed({ limit: 0 })).rejects.toThrow(/limit/);
    await expect(knowledge.reembed({ limit: 501 })).rejects.toThrow(/limit/);
    await expect(knowledge.reembed({ cursor: 'nonsense' })).rejects.toThrow(/cursor/);
  });

  it('throws without a vector store and embedder', async () => {
    await expect(plain.reembed()).rejects.toThrow(/vector/);
  });
});
