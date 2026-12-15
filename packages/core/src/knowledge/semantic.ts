import { embedMany as embedManyV1 } from '@internal/ai-sdk-v4';
import { embedMany as embedManyV2 } from '@internal/ai-sdk-v5';
import { embedMany as embedManyV3 } from '@internal/ai-v6';
import { embedMany as embedManyV4 } from '@internal/ai-v7';
import { estimateTokenCount, sliceByTokens } from 'tokenx';
import { knowledgeSequenceItemSearchText } from '../storage/domains/knowledge';
import type { KnowledgeNote, KnowledgePage, KnowledgeSequenceItemRecord } from '../storage/domains/knowledge';
import type { MastraEmbeddingModel, MastraEmbeddingOptions, MastraVector } from '../vector';
import { embedV1, embedV2, embedV3, embedV4 } from '../vector/embed';
import { knowledgeBodyChunks, KNOWLEDGE_EMBED_CHUNK_TOKENS } from './page-body';

/** How many distinct pages, notes and items one semantic search looks at before it stops refilling. */
const MAX_CANDIDATES = 1000;
/** Chunk embeddings one page requests at once, when the embedder supports parallel calls. */
const EMBED_CONCURRENCY = 4;
/** Largest vector query one search sends (Pinecone's topK ceiling); chunks share it with whole pages. */
const MAX_TOP_K = 10_000;
/** Most of a chunk the page's name and description may take, so a long name can't crowd out the body. */
const MAX_HEAD_TOKENS = 500;
const OVERFETCH = 4;
/**
 * Most chunks one page is embedded as (about 200k estimated tokens of body). Past it the rest of
 * the body is found by keyword search only. Bounded so a rewrite can drop the old chunks by id,
 * which every vector store supports, without knowing how many there were.
 */
export const KNOWLEDGE_MAX_PAGE_CHUNKS = 100;

/**
 * The warning for content left out of the semantic index after every try failed, naming it (`page
 * "docs:acme#guides"`, `note <id>`) so it can be rewritten.
 * @internal
 */
export function knowledgeEmbedFailedWarning(subject: string): string {
  return `Knowledge couldn't embed ${subject} after retrying; it is findable by keyword search only until it is rewritten`;
}

/** Whether an error says trying again can't help, like an input over the embedder's limit. */
function notRetryable(error: unknown): boolean {
  const e = error as { isRetryable?: boolean; lastError?: { isRetryable?: boolean } } | undefined;
  return e?.isRetryable === false || e?.lastError?.isRetryable === false;
}

/**
 * Vector ids for a page's chunks: the first keeps the plain `page:<id>` every page had before
 * chunking, the rest are `page:<id>#<n>`.
 */
function pageChunkIds(pageId: string, from = 0, to = KNOWLEDGE_MAX_PAGE_CHUNKS): string[] {
  const ids: string[] = [];
  for (let n = from; n < to; n++) ids.push(n === 0 ? `page:${pageId}` : `page:${pageId}#${n}`);
  return ids;
}

/** A vector hit, before the caller checks the run can read it. @internal */
export type KnowledgeSemanticCandidate =
  | { kind: 'page' | 'note'; id: string }
  | { kind: 'item'; id: string; sequenceId: string };

/** An item's vector id: `item:<sequenceId>/<itemId>`, so a hit can be re-read by its sequence. */
function itemVectorId(sequenceId: string, itemId: string): string {
  return `item:${sequenceId}/${itemId}`;
}

/**
 * Whether an item gets a vector: a live item with text. A child page's item (`page:` external id)
 * is found through its page's own vectors.
 */
function itemText(item: KnowledgeSequenceItemRecord): string {
  if (item.deletedAt || item.externalId.startsWith('page:')) return '';
  return sliceByTokens(knowledgeSequenceItemSearchText(item), 0, KNOWLEDGE_EMBED_CHUNK_TOKENS);
}

/**
 * Embeds ordinary pages (name, description, body) and notes into one vector index. A page too long
 * to embed whole goes in as chunks, each led by the page's name and description; search counts a
 * page once, at its best chunk. The index holds
 * ids only: every hit is re-read through the store with the run's read scope before it counts, so a
 * stale or foreign vector can never surface content, and access filtering happens before ranking.
 * Writes index after the store commits; a failed embed only costs recall until the content next changes.
 * @internal
 */
export class KnowledgeSemanticIndex {
  /**
   * Waits between tries of an embed or vector write that fails, about 10s in all: long enough for a
   * scale-to-zero database (Neon, Lakebase) to wake, short enough not to hold a write up for long.
   */
  static retryDelaysMs: readonly number[] = [500, 2_000, 7_500];

  constructor(
    private readonly vector: MastraVector,
    private readonly embedder: MastraEmbeddingModel<string>,
    private readonly embedderOptions?: MastraEmbeddingOptions,
  ) {}

  /**
   * Returns how many chunks the body made before the {@link KNOWLEDGE_MAX_PAGE_CHUNKS} cap (0 when
   * removed). `fromChunk` skips chunks an earlier call already stored. When an embed fails after
   * retrying, the chunks before it are stored anyway and the error carries how many are in
   * (`knowledgeStoredChunks`), so a caller resuming after a rate limit doesn't embed them again.
   */
  async indexPage(page: KnowledgePage, fromChunk = 0): Promise<number> {
    if (page.isScope || page.deletedAt) {
      await this.removePage(page.id);
      return 0;
    }
    const head = sliceByTokens([page.name, page.description].filter(Boolean).join('\n'), 0, MAX_HEAD_TOKENS);
    const room = Math.max(
      KNOWLEDGE_EMBED_CHUNK_TOKENS - estimateTokenCount(head) - 1,
      KNOWLEDGE_EMBED_CHUNK_TOKENS / 2,
    );
    const allChunks = page.body ? knowledgeBodyChunks(page.body, room) : [''];
    const chunks = allChunks.slice(0, KNOWLEDGE_MAX_PAGE_CHUNKS);
    const from = Math.min(fromChunk, chunks.length);
    const pMap = (await import('p-map')).default;
    const parallel = 'supportsParallelCalls' in this.embedder ? await this.embedder.supportsParallelCalls : true;
    // The earliest chunk whose embed failed; chunks not yet started after a failure are skipped.
    const failed: { at?: number; error?: unknown } = {};
    const embeddings = await pMap(
      chunks.slice(from),
      async (chunk, i) => {
        if (failed.at !== undefined) return undefined;
        try {
          return await this.#retry(() => this.#embed([head, chunk].filter(Boolean).join('\n')));
        } catch (error) {
          if (failed.at === undefined || i < failed.at) Object.assign(failed, { at: i, error });
          return undefined;
        }
      },
      { concurrency: parallel ? EMBED_CONCURRENCY : 1 },
    );
    const done = failed.at === undefined ? embeddings.length : embeddings.findIndex(e => !e);
    const stored = embeddings.slice(0, done) as number[][];
    if (stored.length) {
      const ids = pageChunkIds(page.id, from, from + stored.length);
      await this.#retry(() =>
        this.#store(
          ids,
          stored,
          ids.map((_, n) => ({ kind: 'page', pageId: page.id, chunk: from + n })),
          // A shorter rewrite leaves the old tail chunks behind; drop them once the page is complete.
          failed.at === undefined ? pageChunkIds(page.id, chunks.length) : [],
        ),
      );
    }
    if (failed.at !== undefined) {
      const error = failed.error;
      if (error && typeof error === 'object')
        (error as { knowledgeStoredChunks?: number }).knowledgeStoredChunks = from + done;
      throw error;
    }
    return allChunks.length;
  }

  /** Drops every chunk of a page from the index. */
  async removePage(pageId: string): Promise<void> {
    await this.remove(pageChunkIds(pageId));
  }

  async indexNote(note: KnowledgeNote): Promise<void> {
    if (note.deletedAt) return this.remove([`note:${note.id}`]);
    const embedding = await this.#retry(() => this.#embed(note.text));
    await this.#retry(() => this.#store([`note:${note.id}`], [embedding], [{ kind: 'note', noteId: note.id }]));
  }

  /**
   * Indexes a sequence's items, one embed call per provider batch, and drops the vectors of deleted
   * ones, child-page items and items left with no text. Returns how many item vectors it wrote.
   *
   * On an embed failure it stores the batches before the failed one and throws, with the number of
   * leading `items` handled (`knowledgeStoredItems`) and of vectors written (`knowledgeEmbeddedItems`)
   * on the error, so a caller resuming after a rate limit doesn't embed them again. A failed cleanup
   * doesn't hold back live items: it throws once they are stored, naming the items it couldn't drop
   * (`knowledgeCleanupFailed`). When an embed fails too, its error carries those names and the
   * cleanup error (`knowledgeCleanupError`) as well.
   */
  async indexItems(sequenceId: string, items: KnowledgeSequenceItemRecord[]): Promise<number> {
    const texts = items.map(itemText);
    const gone = items.filter((_, i) => !texts[i]);
    const live = items.flatMap((item, i) => (texts[i] ? [{ item, at: i, text: texts[i]! }] : []));
    let cleanup: unknown;
    if (gone.length) {
      try {
        await this.#retry(() => this.remove(gone.map(item => itemVectorId(sequenceId, item.id))));
      } catch (error) {
        cleanup = error;
      }
    }
    const perCall = 'maxEmbeddingsPerCall' in this.embedder ? await this.embedder.maxEmbeddingsPerCall : undefined;
    const size = perCall && Number.isFinite(perCall) ? perCall : live.length || 1;
    const batches: (typeof live)[] = [];
    for (let at = 0; at < live.length; at += size) batches.push(live.slice(at, at + size));
    const pMap = (await import('p-map')).default;
    const parallel = 'supportsParallelCalls' in this.embedder ? await this.embedder.supportsParallelCalls : true;
    // The earliest batch whose embed failed; batches not yet started after a failure are skipped.
    const failed: { at?: number; error?: unknown } = {};
    const embeddings = await pMap(
      batches,
      async (batch, i) => {
        if (failed.at !== undefined) return undefined;
        try {
          return await this.#retry(() => this.#embedMany(batch.map(entry => entry.text)));
        } catch (error) {
          if (failed.at === undefined || i < failed.at) Object.assign(failed, { at: i, error });
          return undefined;
        }
      },
      { concurrency: parallel ? EMBED_CONCURRENCY : 1 },
    );
    const done = failed.at === undefined ? batches.length : embeddings.findIndex(e => !e);
    const stored = batches.slice(0, done).flat();
    if (stored.length) {
      await this.#retry(() =>
        this.#store(
          stored.map(entry => itemVectorId(sequenceId, entry.item.id)),
          embeddings.slice(0, done).flat() as number[][],
          stored.map(entry => ({ kind: 'item', sequenceId, itemId: entry.item.id })),
        ),
      );
    }
    if (failed.at !== undefined) {
      const error = failed.error;
      if (error && typeof error === 'object') {
        Object.assign(error, {
          knowledgeStoredItems: live[stored.length]!.at,
          knowledgeEmbeddedItems: stored.length,
          ...(cleanup !== undefined && {
            knowledgeCleanupFailed: gone.map(item => item.id),
            knowledgeCleanupError: cleanup,
          }),
        });
      }
      throw error;
    }
    if (cleanup !== undefined) {
      throw Object.assign(new Error(`Knowledge semantic index: dropping item vectors failed: ${String(cleanup)}`), {
        cause: cleanup,
        knowledgeStoredItems: items.length,
        knowledgeEmbeddedItems: stored.length,
        knowledgeCleanupFailed: gone.map(item => item.id),
      });
    }
    return stored.length;
  }

  /** Drops item vectors by item id, e.g. after a purge. */
  async removeItems(sequenceId: string, itemIds: string[]): Promise<void> {
    if (itemIds.length) await this.remove(itemIds.map(id => itemVectorId(sequenceId, id)));
  }

  async remove(ids: string[]): Promise<void> {
    for (const indexName of await this.#indexes()) await this.vector.deleteVectors({ indexName, ids });
  }

  /**
   * The `limit` best candidates `accept` lets through, in vector order. Over-fetches and refills
   * until enough are accepted or the index runs out, so hidden content neither takes result slots
   * nor reorders what's left.
   */
  async search<T>(
    query: string,
    limit: number,
    accept: (candidate: KnowledgeSemanticCandidate) => Promise<T | null>,
    warn: (message: string) => void,
  ): Promise<T[]> {
    // Only provider failures permit fallback. A failed candidate read invalidates keyword hits too.
    const fallback = (error: unknown) => {
      warn(`Knowledge semantic search failed; returning keyword results only: ${String(error)}`);
      return [];
    };
    let embedding: number[];
    let indexName: string;
    try {
      embedding = await this.#embed(query);
      indexName = this.#indexName(embedding.length);
      const indexes = await this.#indexes();
      if (!indexes.includes(indexName)) {
        if (!indexes.length) return [];
        // Content was embedded by an embedder of another size: say so rather than find nothing.
        const sizes = indexes.map(index => index.slice(this.#prefix().length)).join(', ');
        throw new Error(
          `the embedder returns ${embedding.length} numbers but the semantic index holds embeddings of ${sizes}; run knowledge.reembed() to re-embed with the current embedder`,
        );
      }
    } catch (error) {
      return fallback(error);
    }
    const accepted: T[] = [];
    const seen = new Set<string>();
    for (let topK = limit * OVERFETCH; ; topK = Math.min(topK * OVERFETCH, MAX_TOP_K)) {
      let results;
      try {
        results = await this.vector.query({ indexName, queryVector: embedding, topK });
      } catch (error) {
        return fallback(error);
      }
      for (const result of results) {
        // A page's chunks share one candidate, ranked at the best of them (the first to come back).
        const candidate = result.id.replace(/#\d+$/, '');
        if (seen.has(candidate)) continue;
        if (seen.size >= MAX_CANDIDATES) return accepted;
        seen.add(candidate);
        const colon = candidate.indexOf(':');
        const kind = candidate.slice(0, colon);
        const rest = candidate.slice(colon + 1);
        let hit: T | null;
        if (kind === 'item') {
          const slash = rest.indexOf('/');
          if (slash < 0) continue;
          hit = await accept({ kind, sequenceId: rest.slice(0, slash), id: rest.slice(slash + 1) });
        } else if (kind === 'page' || kind === 'note') hit = await accept({ kind, id: rest });
        else continue;
        if (hit !== null) accepted.push(hit);
        if (accepted.length >= limit) return accepted;
      }
      if (results.length < topK || topK >= MAX_TOP_K || seen.size >= MAX_CANDIDATES) return accepted;
    }
  }

  /** Tries `work` again after each of `retryDelaysMs` while it fails with an error that may pass. */
  async #retry<T>(work: () => Promise<T>): Promise<T> {
    for (const delay of KnowledgeSemanticIndex.retryDelaysMs) {
      try {
        return await work();
      } catch (error) {
        if (notRetryable(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    return work();
  }

  /** Through the SDK's `embed`, so `maxRetries`, `headers`, `providerOptions` and `telemetry` mean what they do elsewhere. */
  async #embed(value: string): Promise<number[]> {
    const model = this.embedder;
    const { maxRetries, headers, providerOptions, telemetry } = this.embedderOptions ?? {};
    const options = { value, maxRetries, headers, providerOptions, experimental_telemetry: telemetry } as any;
    let embedding: number[] | undefined;
    if (model.specificationVersion === 'v4') embedding = (await embedV4({ ...options, model })).embedding;
    else if (model.specificationVersion === 'v3') embedding = (await embedV3({ ...options, model })).embedding;
    else if (model.specificationVersion === 'v2') embedding = (await embedV2({ ...options, model })).embedding;
    else embedding = (await embedV1({ ...options, model })).embedding;
    if (!embedding?.length) throw new Error('Knowledge embedder returned no vector.');
    return embedding;
  }

  async #embedMany(values: string[]): Promise<number[][]> {
    const model = this.embedder;
    const { maxRetries, headers, providerOptions, telemetry } = this.embedderOptions ?? {};
    const options = { values, maxRetries, headers, providerOptions, experimental_telemetry: telemetry } as any;
    let embeddings: number[][] | undefined;
    if (model.specificationVersion === 'v4') embeddings = (await embedManyV4({ ...options, model })).embeddings;
    else if (model.specificationVersion === 'v3') embeddings = (await embedManyV3({ ...options, model })).embeddings;
    else if (model.specificationVersion === 'v2') embeddings = (await embedManyV2({ ...options, model })).embeddings;
    else embeddings = (await embedManyV1({ ...options, model })).embeddings;
    if (embeddings?.length !== values.length || embeddings.some(e => !e?.length))
      throw new Error('Knowledge embedder returned no vector.');
    return embeddings;
  }

  async #store(
    ids: string[],
    embeddings: number[][],
    metadata: Array<Record<string, string | number>>,
    stale: string[] = [],
  ): Promise<void> {
    const indexName = this.#indexName(embeddings[0]!.length);
    const indexes = await this.#indexes();
    if (!indexes.includes(indexName)) await this.vector.createIndex({ indexName, dimension: embeddings[0]!.length });
    // A changed embedder dimension leaves the old copy in another index; drop it there.
    for (const other of indexes)
      if (other !== indexName) await this.vector.deleteVectors({ indexName: other, ids: [...ids, ...stale] });
    await this.vector.upsert({ indexName, ids, vectors: embeddings, metadata });
    // Best effort, after the new vectors are in: some stores (Astra) can't delete by id, and a stale
    // tail chunk only points search at the same page, which is re-read before it counts.
    if (stale.length && indexes.includes(indexName)) {
      await this.vector.deleteVectors({ indexName, ids: stale }).catch(() => {});
    }
  }

  async #indexes(): Promise<string[]> {
    const prefix = this.#prefix();
    return (await this.vector.listIndexes()).filter(index => index.startsWith(prefix));
  }

  #prefix(): string {
    const separator = this.vector.indexSeparator ?? '_';
    return `knowledge${separator}pages${separator}dimension${separator}`;
  }

  #indexName(dimension: number): string {
    return `${this.#prefix()}${dimension}`;
  }
}
