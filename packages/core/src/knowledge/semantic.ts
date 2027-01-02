import { embedMany as embedManyV1 } from '@internal/ai-sdk-v4';
import { embedMany as embedManyV2 } from '@internal/ai-sdk-v5';
import { embedMany as embedManyV3 } from '@internal/ai-v6';
import { embedMany as embedManyV4 } from '@internal/ai-v7';
import { estimateTokenCount, sliceByTokens } from 'tokenx';
import { knowledgeSequenceItemSearchText } from '../storage/domains/knowledge';
import type {
  KnowledgeNote,
  KnowledgePage,
  KnowledgeSequenceItemRecord,
  KnowledgeStorage,
} from '../storage/domains/knowledge';
import type { MastraEmbeddingModel, MastraEmbeddingOptions, MastraVector } from '../vector';
import { embedV1, embedV2, embedV3, embedV4 } from '../vector/embed';
import { knowledgeBodyChunks, KNOWLEDGE_EMBED_CHUNK_TOKENS } from './page-body';
import { compatiblePrefix, SemanticManifest, hash, sourceKey, MIGRATE } from './semantic-manifest';
import type { Source, Revision } from './semantic-manifest';

/** How many distinct pages, notes and items one semantic search looks at before it stops refilling. */
const MAX_CANDIDATES = 1000;
/** Chunk embeddings one page requests at once, when the embedder supports parallel calls. */
const EMBED_CONCURRENCY = 4;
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

function inputFailure(error: unknown) {
  if (error instanceof EmbeddingPaused) return;
  const e = (error as { lastError?: unknown } | undefined)?.lastError ?? error;
  const status = (e as { statusCode?: number } | undefined)?.statusCode;
  const code = (e as { data?: { error?: { code?: unknown } } } | undefined)?.data?.error?.code;
  if (!notRetryable(e)) return;
  if ((status === 400 || status === 422) && (code === 'invalid_input' || code === 'context_length_exceeded'))
    return 'rejected';
  // A 400 or 422 can identify a bad request rather than a bad input. Isolate it,
  // but never accept it as a keyword-only source without an explicit code.
  if (status === 400 || status === 422) return 'isolate';
}

export class KnowledgeEmbeddingSizeError extends Error {
  readonly code = 'KNOWLEDGE_EMBEDDING_INPUT_SIZE';
  readonly reason = 'input_size';
  constructor(
    readonly revision: number,
    readonly characters: number,
  ) {
    super('Embedding input exceeds the model limit');
  }
}

// A late language change in an unbroken segment can move tokenx cuts. The old
// splitter could also bisect a surrogate pair. Ordinary prose keeps its prefix.
function pageRevision(page: KnowledgePage): Revision {
  const body = page.body ?? '';
  const revision: Revision = { source: { kind: 'page', id: page.id }, digest: pageDigest(page) };
  if (body.length > 1000) {
    if (/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(body)) revision.splitter = 1;
    else
      for (const segment of body.matchAll(/[^\s.,!?;(){}[\]<>:/\\|@#$%^&*+=`~_"-]+/g)) {
        if (segment[0].length > 1000) {
          revision.splitter = 1;
          break;
        }
      }
  }
  return revision;
}

function pageInput(page: KnowledgePage) {
  const head = sliceByTokens([page.name, page.description].filter(Boolean).join('\n'), 0, MAX_HEAD_TOKENS);
  const room = Math.max(KNOWLEDGE_EMBED_CHUNK_TOKENS - estimateTokenCount(head) - 1, KNOWLEDGE_EMBED_CHUNK_TOKENS / 2);
  const allChunks = page.body ? knowledgeBodyChunks(page.body, room, undefined, KNOWLEDGE_MAX_PAGE_CHUNKS + 1) : [''];
  return { head, allChunks };
}

/** Internal checkpoint signal. Only embedding calls can request this pause. */
export class EmbeddingPaused extends Error {}

/** Caller-selected pauses are opt-in; throttling also includes wrapped SDK retry errors. */
export function pauseReason(error: unknown): 'rateLimited' | 'paused' | undefined {
  if (error instanceof EmbeddingPaused) return 'paused';
  const e = error as { statusCode?: number; lastError?: { statusCode?: number } } | undefined;
  return e?.statusCode === 429 || e?.lastError?.statusCode === 429 ? 'rateLimited' : undefined;
}

export type KnowledgeSemanticCandidate = Source & { digest: string };
export const pageDigest = (p: KnowledgePage) => hash([p.name, p.description, p.body]);
export const noteDigest = (n: KnowledgeNote) => hash(n.text);
export const itemDigest = (i: KnowledgeSequenceItemRecord) => hash(itemText(i));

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
    private readonly storage: () => Promise<KnowledgeStorage>,
    private readonly embedderOptions?: MastraEmbeddingOptions,
    private readonly backfill = false,
    private readonly pauseOnError?: (error: unknown, batch?: { inputCount: number }) => boolean,
  ) {
    if (!embedder.provider || !embedder.modelId)
      throw new Error('Knowledge requires a stable embedding provider and model ID');
  }

  // Keep permission to open a replacement local to this backfill, never a
  // mutable flag that concurrent foreground writes could inherit.
  forBackfill(full = true, pauseOnError?: (error: unknown, batch?: { inputCount: number }) => boolean) {
    const index = new KnowledgeSemanticIndex(
      this.vector,
      this.embedder,
      this.storage,
      this.embedderOptions,
      full,
      pauseOnError,
    );
    index.initiallyEmpty = full ? false : this.initiallyEmpty;
    return index;
  }
  private inspectedGeneration?: string;
  private currentSource?: () => Promise<boolean>;

  private currentPages?: (ids: string[]) => Promise<string[]>;

  async reconcilePages(pageIds: string[], isCurrent: (ids: string[]) => Promise<string[]>) {
    const manifest = await this.manifest();
    const state = (await manifest.state())?.state;
    const indexed: string[] = [],
      unchanged: string[] = [];
    const result = { indexed, unchanged };
    if (!state || !pageIds.length) return result;
    this.inspectedGeneration = state.generation;
    this.currentPages = isCurrent;
    const pages = await manifest.store.getPages({ ids: [...new Set(pageIds)], read: 'all' });
    const current = new Set(await isCurrent(pageIds));
    const inputs = new Map(
      pages.filter(p => !p.deletedAt && !p.isScope && current.has(p.id)).map(page => [page.id, page]),
    );
    if (!inputs.size) return result;
    const before = await manifest.pagePrefixes(state.indexName, [...inputs.keys()]);
    const batch = await this.documentBatch();
    const needed = new Map<string, number>();
    const already = new Set<string>();
    for (const id of new Set(pageIds)) {
      const page = inputs.get(id);
      if (!page) continue;
      const previous = before.get(id);
      const rev = pageRevision(page);
      const offset = previous?.digest === rev.digest && compatiblePrefix(previous, rev) ? previous.ids.length : 0;
      // Completion is determined by the stored prefix, not a successful embed call.
      const count = Math.min(
        await batch.add(page, offset, failure => {
          if (failure && pauseReason(failure.cause)) throw failure.cause;
        }),
        KNOWLEDGE_MAX_PAGE_CHUNKS,
      );
      needed.set(id, count);
      if (offset >= count) already.add(id);
    }
    await batch.flush();
    const after = await manifest.pagePrefixes(state.indexName, [...needed.keys()]);
    const latest = await manifest.store.getPages({ ids: [...needed.keys()], read: 'all' });
    const digests = new Map(latest.filter(p => !p.deletedAt).map(p => [p.id, pageDigest(p)]));
    const valid = new Set(await isCurrent([...needed.keys()]));
    if ((await manifest.state())?.state.generation !== state.generation) return result;
    for (const [id, count] of needed) {
      const active = after.get(id);
      if (
        valid.has(id) &&
        active &&
        active.ids.length >= count &&
        compatiblePrefix(active, pageRevision(inputs.get(id)!)) &&
        active.digest === digests.get(id) &&
        active.digest === pageDigest(inputs.get(id)!)
      )
        (already.has(id) ? unchanged : indexed).push(id);
    }
    return result;
  }

  private async sourceInput(source: Source) {
    const store = await this.storage();
    const livePage = async (id: string) => {
      const page = await store.getPage({ id, read: 'all' });
      return page && !page.deletedAt ? page : undefined;
    };
    if (source.kind === 'page') {
      const page = await livePage(source.id);
      if (!page || page.isScope) return;
      const count = pageInput(page).allChunks.length;
      return { ...pageRevision(page), count, write: (offset: number) => this.indexPage(page, offset) };
    }
    if (source.kind === 'note') {
      const note = await store.getNote({ id: source.id, read: 'all' });
      if (!note || note.deletedAt || !(await livePage(note.pageId))) return;
      return { digest: noteDigest(note), count: 1, write: () => this.indexNote(note) };
    }
    if (source.kind !== 'item' || !store.sequences) throw new Error('Expected a supported Knowledge source');
    const { sequenceId, id } = source;
    if (!(await livePage(sequenceId)) || !(await store.sequences.getSequence({ pageId: sequenceId }))) return;
    const item = await store.sequences.getItem({ sequenceId, id, read: 'all' });
    if (!item || !itemText(item)) return;
    return { digest: itemDigest(item), count: 1, write: () => this.indexItems(sequenceId, [item]) };
  }

  async reconcileSource(source: Source, isCurrent: () => Promise<boolean>, inspectOnly: boolean) {
    const manifest = await this.manifest();
    const state = await manifest.state();
    const active = state && (await manifest.active(source, state.state.indexName));
    const input = await this.sourceInput(source);
    const digest = input?.digest;
    const prefix = (batch?: { digest: string; ids: string[]; splitter?: 1 }) =>
      batch && batch.digest === digest && (!input || !('splitter' in input) || compatiblePrefix(batch, input))
        ? batch.ids.length
        : 0;
    const count = input?.count ?? 0;
    const needed = Math.min(count, KNOWLEDGE_MAX_PAGE_CHUNKS);
    const result = (status: 'retry' | 'removed' | 'indexed' | 'unchanged', storedChunks: number) => ({
      status,
      storedChunks,
      eligible: !!input,
      digest,
      overChunkCap: count > needed,
    });
    const offset = prefix(active?.batch);
    this.inspectedGeneration = state?.state.generation;
    this.currentSource = async () => (await isCurrent()) && (await this.sourceInput(source))?.digest === digest;
    if (!(await this.currentSource())) return result('retry', 0);
    if (input && offset >= needed) {
      if ((await manifest.state())?.state.indexName !== state?.state.indexName) return result('retry', 0);
      return result('unchanged', offset);
    }
    if (!input && !active?.row) return result('removed', 0);
    if (inspectOnly) return result('retry', offset);
    if (input) await input.write(offset);
    else if (state && active?.row) {
      // detach checks ownership through its transaction; currentSource would reopen storage.
      if (!(await manifest.retire(source, state.state.indexName, { version: active.row.version, isCurrent })))
        return result('retry', 0);
    }
    const end = await manifest.state();
    if (state && end?.state.generation !== state.state.generation) return result('retry', 0);
    const batch = end && (await manifest.active(source, end.state.indexName)).batch;
    const stored = prefix(batch);
    if (!(await this.currentSource())) return result('retry', 0);
    if (!input) return result(batch ? 'retry' : 'removed', 0);
    return result(stored >= needed ? 'indexed' : 'retry', stored);
  }
  private nextMaintenance = 0;
  private initiallyEmpty = true;
  async prepare(storage: KnowledgeStorage) {
    // Even a scope without pages can hold notes. Check before the first write creates a scope.
    this.initiallyEmpty = (await storage.listChildScopes({ parentId: null, limit: 1 })).pages.length === 0;
  }

  private scanManifest?: SemanticManifest;
  async manifest() {
    if (this.scanManifest) return this.scanManifest;
    const manifest = new SemanticManifest(
      await this.storage(),
      this.vector,
      hash([
        'knowledge-chunks-v1',
        this.vector.id,
        this.embedder.provider,
        this.embedder.modelId,
        this.embedderOptions?.providerOptions,
      ]),
      item => !!itemText(item),
      this.initiallyEmpty,
      this.backfill,
    );
    if (this.backfill) this.scanManifest = manifest;
    return manifest;
  }
  // Model IDs do not determine dimensions: providers also accept output-size options.
  // Use a real publication when available, otherwise probe before reusing saved work.
  private observedDimension?: number;
  async preflight(manifest: SemanticManifest, restarting = false) {
    if (manifest.vector.knowledgeIndexOptions || restarting) {
      const probe = await this.#retryEmbedding(() => this.#embed('dimension'));
      manifest.vector.knowledgeIndexOptions?.(probe.length);
      this.observedDimension = probe.length;
    }
  }
  async verifyDimension(manifest: SemanticManifest, dimension: number) {
    if (this.observedDimension === undefined) await this.preflight(manifest, true);
    if (this.observedDimension !== dimension) throw new Error(MIGRATE);
  }
  async #isLive({ source, digest }: Revision) {
    const store = await this.storage();
    if (source.kind === 'page') {
      const page = await store.getPage({ id: source.id, read: 'all' });
      return !!page && !page.deletedAt && digest === pageDigest(page);
    }
    if (source.kind === 'note') {
      const note = await store.getNote({ id: source.id, read: 'all' });
      return !!note && !note.deletedAt && digest === noteDigest(note);
    }
    const item = await store.sequences?.getItem({ sequenceId: source.sequenceId, id: source.id, read: 'all' });
    return !!item && !item.deletedAt && digest === itemDigest(item);
  }
  async #publish(revision: Revision, embeddings: number[][], offset = 0) {
    const manifest = await this.manifest();
    const live = async () =>
      (!this.currentSource || (await this.currentSource())) &&
      (!this.currentPages || (await this.currentPages([revision.source.id])).includes(revision.source.id)) &&
      this.#isLive(revision);
    await this.#retry(() => manifest.publish(revision, embeddings, live, offset, this.inspectedGeneration));
    if (this.backfill) this.observedDimension = embeddings[0]!.length;
  }
  /** Publishes one embed call's sources together and returns the positions it settled. */
  async #publishTogether(entries: { revision: Revision; embeddings: number[][]; offset: number }[]) {
    // A targeted job publishes one source, under its own checks.
    if (entries.length < 2 || this.currentSource) return new Set<number>();
    const manifest = await this.manifest();
    const isLive = async (revisions: Revision[]) => {
      const ids = revisions.flatMap(({ source }) => (source.kind === 'page' ? [source.id] : []));
      const pages = ids.length ? await manifest.store.getPages({ ids, read: 'all' }) : [];
      const current = this.currentPages && new Set(await this.currentPages(ids));
      const digests = new Map(
        pages
          .filter(page => !page.deletedAt && (!current || current.has(page.id)))
          .map(page => [page.id, pageDigest(page)]),
      );
      return Promise.all(
        revisions.map(revision =>
          revision.source.kind === 'page'
            ? digests.get(revision.source.id) === revision.digest
            : this.#isLive(revision),
        ),
      );
    };
    try {
      const settled = await manifest.publishTogether(entries, isLive, this.inspectedGeneration);
      if (this.backfill && settled.size) this.observedDimension = entries[0]!.embeddings[0]!.length;
      return settled;
    } catch {
      // Publishing one at a time retries, and names the sources that still fail.
      return new Set<number>();
    }
  }
  async #retire(source: Source) {
    const manifest = await this.manifest();
    const current = await manifest.state();
    if (current) await manifest.retire(source, current.state.indexName);
  }

  /** Group a single ordered stream; never let SDK splitting hide a completed prefix. */
  private async batchLimits() {
    const model = this.embedder;
    const size = 'maxEmbeddingsPerCall' in model ? await model.maxEmbeddingsPerCall : undefined;
    const bytes = await Reflect.get(model, Symbol.for('vercel.ai.embeddingModel.maxInputBytesPerCall'));
    const tokens = await Reflect.get(model, Symbol.for('vercel.ai.embeddingModel.maxInputTokensPerCall'));
    return {
      size: size && size > 0 ? Math.min(size, 100) : 1,
      bytes: Number.isFinite(bytes) ? bytes : Infinity,
      tokens: Number.isFinite(tokens) ? tokens : Infinity,
      // Providers disagree on the total for one request, so stay low unless the model states its own.
      callTokens: Number.isFinite(tokens) ? tokens : 8192,
    };
  }

  /** Publish each completed prefix before sending more inputs, including during bisection. */
  async documentBatch(acceptRejected = false) {
    const limits = await this.batchLimits();
    // A worker can lose its listing cursor after publication. Only reuse an
    // unfinished full scan, never a deliberate rebuild of an active index.
    const manifest = this.backfill ? await this.manifest() : undefined;
    const started = (await manifest?.state())?.state;
    // A new scan may replace an earlier generation. A resumed scan with
    // published pages cannot: it would leave the pages before the cursor behind.
    const mayReplace = manifest?.awaitingFirstPublication;
    type Document = {
      revision: Revision;
      offset: number;
      remaining: number;
      failed?: boolean;
      done: (error?: { cause: unknown; offset: number; rejected: boolean }) => void;
    };
    type Entry = { doc: Document; text: string };
    let pending: Entry[] = [];
    let bytes = 0,
      tokens = 0;
    const fail = async (doc: Document, cause: unknown, rejected: boolean) => {
      doc.failed = true;
      if (rejected && acceptRejected) {
        const { source, digest } = doc.revision;
        try {
          const owner = await this.manifest();
          await owner.discardRejected(doc.revision, async () => (await this.sourceInput(source))?.digest === digest);
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') throw error;
          // Cleanup may already have detached the prefix. Resume at the start of this source.
          doc.done({ cause: error, offset: 0, rejected: false });
          return;
        }
      }
      doc.done({ cause, offset: doc.offset, rejected });
    };
    const send = async (entries: Entry[]): Promise<void> => {
      let batch = entries.filter(({ doc }) => !doc.failed);
      if (this.currentPages && batch.length) {
        const [live, state] = await Promise.all([
          this.currentPages([...new Set(batch.map(e => e.doc.revision.source.id))]),
          (await this.manifest()).state(),
        ]);
        if (state?.state.generation !== this.inspectedGeneration) return;
        const ids = new Set(live);
        for (const { doc } of batch) if (!ids.has(doc.revision.source.id)) doc.failed = true;
        batch = batch.filter(({ doc }) => !doc.failed);
      }
      if (!batch.length) return;
      let vectors: number[][];
      try {
        vectors = await this.#retryEmbedding(async () =>
          batch.length === 1
            ? [await this.#embed(batch[0]!.text, 1)]
            : this.#embedMany(
                batch.map(e => e.text),
                batch.length,
              ),
        );
      } catch (error) {
        const failure = inputFailure(error);
        if (failure === 'isolate' && batch.length > 1) {
          for (const entry of batch) await send([entry]);
          return;
        }
        const rejected = failure === 'rejected';
        if (rejected && batch.length > 1) {
          const mid = Math.floor(batch.length / 2);
          await send(batch.slice(0, mid));
          await send(batch.slice(mid));
          return;
        }
        for (const { doc } of batch) if (!doc.failed) await fail(doc, error, rejected);
        return;
      }
      const parts: { doc: Document; revision: Revision; embeddings: number[][]; offset: number }[] = [];
      for (const [i, { doc }] of batch.entries()) {
        if (parts.at(-1)?.doc !== doc) parts.push({ doc, revision: doc.revision, embeddings: [], offset: doc.offset });
        parts.at(-1)!.embeddings.push(vectors[i]!);
      }
      const settled = await this.#publishTogether(parts);
      for (const [i, { doc, revision, embeddings, offset }] of parts.entries()) {
        try {
          if (!settled.has(i)) await this.#publish(revision, embeddings, offset);
          doc.offset += embeddings.length;
          doc.remaining -= embeddings.length;
        } catch (error) {
          doc.failed = true;
          doc.done({ cause: error, offset: doc.offset, rejected: false });
        }
        if (!doc.failed && !doc.remaining) doc.done();
      }
    };
    const flush = async () => {
      const batch = pending;
      pending = [];
      bytes = 0;
      tokens = 0;
      await send(batch);
    };
    const add = async (source: KnowledgePage | KnowledgeNote, from: number, done: Document['done']) => {
      const note = 'text' in source;
      const input = note ? undefined : pageInput(source);
      const revision: Revision = note
        ? { source: { kind: 'note', id: source.id, pageId: source.pageId }, digest: noteDigest(source) }
        : pageRevision(source);
      const texts = note
        ? [source.text]
        : input!.allChunks
            .slice(0, KNOWLEDGE_MAX_PAGE_CHUNKS)
            .map(chunk => [input!.head, chunk].filter(Boolean).join('\n'));
      if (manifest && started && (!started.ready || (revision.splitter && from > 0))) {
        const { batch } = await manifest.active(revision.source, started.indexName);
        from = 0;
        if (batch?.digest === revision.digest && compatiblePrefix(batch, revision)) {
          // Publish earlier inputs before a probe can pause at this position.
          if (this.observedDimension === undefined && pending.length) await flush();
          if (this.observedDimension === undefined) {
            try {
              await this.preflight(manifest, true);
            } catch (cause) {
              if (cause instanceof Error && cause.name === 'AbortError') throw cause;
              done({ cause, offset: 0, rejected: false });
              return texts.length;
            }
          }
          if (started.dimension === this.observedDimension) {
            from = batch.ids.length;
            manifest.beginScan(started.generation, false);
          } else if (!mayReplace) throw new Error(MIGRATE);
        }
      }
      const doc: Document = { revision, offset: from, remaining: texts.length - from, done };
      if (doc.remaining <= 0) done();
      for (const text of texts.slice(from)) {
        const length = Number.isFinite(limits.bytes) ? new TextEncoder().encode(text).length : 0;
        const cost = estimateTokenCount(text);
        if (
          pending.length &&
          (pending.length >= limits.size || bytes + length > limits.bytes || tokens + cost > limits.callTokens)
        )
          await flush();
        if (doc.failed) break;
        if (length > limits.bytes || cost > limits.tokens) {
          await fail(
            doc,
            new KnowledgeEmbeddingSizeError(source.version, note ? source.text.length : (source.body?.length ?? 0)),
            true,
          );
          break;
        }
        pending.push({ doc, text });
        bytes += length;
        tokens += cost;
      }
      return input?.allChunks.length ?? 1;
    };
    return { add, flush };
  }

  /**
   * Returns the chunk count up to one beyond the {@link KNOWLEDGE_MAX_PAGE_CHUNKS} cap (0 when
   * removed). `fromChunk` skips chunks an earlier call already stored. When an embed fails after
   * retrying, the chunks before it are stored anyway and the error carries how many are in
   * (`knowledgeStoredChunks`), so a caller resuming after a rate limit doesn't embed them again.
   */
  async indexPage(page: KnowledgePage, fromChunk = 0): Promise<number> {
    if (page.isScope || page.deletedAt) {
      await this.removePage(page.id);
      return 0;
    }
    if (this.currentSource) {
      const batch = await this.documentBatch();
      const count = await batch.add(page, fromChunk, failure => {
        if (failure) throw failure.cause;
      });
      await batch.flush();
      return count;
    }
    const { head, allChunks } = pageInput(page);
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
          return await this.#retryEmbedding(() => this.#embed([head, chunk].filter(Boolean).join('\n')));
        } catch (error) {
          if (failed.at === undefined || i < failed.at) Object.assign(failed, { at: i, error });
          return undefined;
        }
      },
      { concurrency: parallel && !this.pauseOnError ? EMBED_CONCURRENCY : 1 },
    );
    const done = failed.at === undefined ? embeddings.length : embeddings.findIndex(e => !e);
    const stored = embeddings.slice(0, done) as number[][];
    if (stored.length) {
      await this.#publish(pageRevision(page), stored, from);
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
    await this.#retire({ kind: 'page', id: pageId });
  }

  async indexNote(note: KnowledgeNote): Promise<void> {
    if (note.deletedAt) return this.remove([`note:${note.id}`]);
    const embedding = await this.#retryEmbedding(() => this.#embed(note.text));
    await this.#publish({ source: { kind: 'note', id: note.id, pageId: note.pageId }, digest: noteDigest(note) }, [
      embedding,
    ]);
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
        await this.removeItems(
          sequenceId,
          gone.map(item => item.id),
        );
      } catch (error) {
        cleanup = error;
      }
    }
    const perCall = 'maxEmbeddingsPerCall' in this.embedder ? await this.embedder.maxEmbeddingsPerCall : undefined;
    const size = perCall && Number.isFinite(perCall) ? perCall : live.length || 1;
    const batches: (typeof live)[] = [];
    // SDK v6/v7 discard earlier split results if a later call fails. Split here
    // so the cursor can advance over each completed prefix before an interruption.
    const byteLimit = this.pauseOnError
      ? await Reflect.get(this.embedder, Symbol.for('vercel.ai.embeddingModel.maxInputBytesPerCall'))
      : undefined;
    const encoder = Number.isFinite(byteLimit) ? new TextEncoder() : undefined;
    let bytes = 0;
    for (const entry of live) {
      const length = encoder?.encode(entry.text).length ?? 0;
      let batch = batches.at(-1);
      if (!batch || batch.length >= size || (encoder && bytes + length > byteLimit)) {
        batch = [];
        batches.push(batch);
        bytes = 0;
      }
      batch.push(entry);
      bytes += length;
    }
    const pMap = (await import('p-map')).default;
    const parallel = 'supportsParallelCalls' in this.embedder ? await this.embedder.supportsParallelCalls : true;
    // The earliest batch whose embed failed; batches not yet started after a failure are skipped.
    const failed: { at?: number; error?: unknown } = {};
    const embeddings = await pMap(
      batches,
      async (batch, i) => {
        if (failed.at !== undefined) return undefined;
        try {
          return await this.#retryEmbedding(() => this.#embedMany(batch.map(entry => entry.text)));
        } catch (error) {
          if (failed.at === undefined || i < failed.at) Object.assign(failed, { at: i, error });
          return undefined;
        }
      },
      { concurrency: parallel && !this.pauseOnError ? EMBED_CONCURRENCY : 1 },
    );
    const done = failed.at === undefined ? batches.length : embeddings.findIndex(e => !e);
    const stored = batches.slice(0, done).flat();
    const vectors = embeddings.slice(0, done).flat() as number[][];
    const parts = stored.map(({ item, text }, i) => ({
      revision: { source: { kind: 'item' as const, sequenceId, id: item.id }, digest: hash(text) },
      embeddings: [vectors[i]!],
      offset: 0,
    }));
    for (let start = 0; start < parts.length; start += 100) {
      const group = parts.slice(start, start + 100);
      const settled = await this.#publishTogether(group);
      for (const [i, { revision, embeddings }] of group.entries())
        if (!settled.has(i)) await this.#publish(revision, embeddings);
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
    for (const id of itemIds) await this.#retire({ kind: 'item', sequenceId, id });
  }
  async remove(ids: string[]) {
    for (const ref of ids) {
      if (ref.startsWith('note:')) await this.#retire({ kind: 'note', id: ref.slice(5) });
      else if (ref.startsWith('item:')) {
        const slash = ref.indexOf('/');
        if (slash <= 5 || slash === ref.length - 1) throw new Error('Invalid sequence item reference');
        await this.removeItems(ref.slice(5, slash), [ref.slice(slash + 1)]);
      } else throw new Error('Unknown Knowledge vector reference');
    }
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
    truncated?: () => void,
  ): Promise<T[]> {
    const manifest = await this.manifest();
    const current = await manifest.state();
    if (!current) {
      if (
        (await this.vector.listIndexes()).some(
          n => /^knowledge[_-]pages[_-]dimension[_-]/.test(n) || n.startsWith('krev'),
        )
      )
        throw new Error(MIGRATE);
      return [];
    }
    const { indexName, ready, dimension } = current.state;
    if (!ready) throw new Error(MIGRATE);
    if (Date.now() >= this.nextMaintenance) {
      this.nextMaintenance = Date.now() + 30_000;
      await manifest.maintain();
    }
    const embedding = await this.#embed(query);
    if (embedding.length !== dimension)
      throw new Error(
        `the embedder returns ${embedding.length} numbers but the semantic index holds embeddings of ${dimension}; run knowledge.reembed()`,
      );
    const accepted: T[] = [];
    const seen = new Set<string>();
    const checked = new Set<string>();
    let remaining = MAX_CANDIDATES;
    for (let round = 0; round < 8 && remaining > 0; round++) {
      // A smaller final prefix cannot reach any new ranks. Spend it now.
      const target = limit * OVERFETCH * 2 ** round;
      const topK = remaining <= 2 * target ? remaining : target;
      const results = await this.vector.query({ indexName, queryVector: embedding, topK });
      remaining -= topK;
      for (const { source, digest } of await manifest.candidates(
        indexName,
        results.slice(0, topK).map(r => r.id),
      )) {
        const key = sourceKey(source);
        const revision = key + digest;
        if (seen.has(key) || checked.has(revision)) continue;
        checked.add(revision);
        const hit = await accept({ ...source, digest });
        if (hit === null) continue;
        accepted.push(hit);
        seen.add(key);
        if (accepted.length >= limit) return accepted;
      }
      if (results.length < topK) return accepted;
    }
    truncated?.();
    return accepted;
  }

  // Intercept doEmbed before the SDK can retry a selected error. Keep the
  // original receiver for providers that use private fields.
  #sdkModel(documentInputs?: number): MastraEmbeddingModel<string> {
    const model = this.embedder;
    const pause = this.pauseOnError;
    if (!pause) return model;
    const doEmbed = new Proxy(model.doEmbed, {
      async apply(target, _receiver, args) {
        try {
          return await Reflect.apply(target, model, args);
        } catch (error) {
          const e = error as { statusCode?: number; lastError?: { statusCode?: number } } | undefined;
          if (
            e?.statusCode !== 429 &&
            e?.lastError?.statusCode !== 429 &&
            pause(error, documentInputs ? { inputCount: documentInputs } : undefined) === true
          )
            throw new EmbeddingPaused('Embedding paused', { cause: error });
          throw error;
        }
      },
    });
    // Forward SDK symbol capabilities and provider getters, including on frozen models.
    return new Proxy(Object.create(model), {
      get(_target, key) {
        if (key === 'doEmbed') return doEmbed;
        if (key === 'supportsParallelCalls') return false;
        return Reflect.get(model, key, model);
      },
    });
  }

  async #retryEmbedding<T>(work: () => Promise<T>): Promise<T> {
    if (!this.pauseOnError) return this.#retry(work);
    return this.#retry(async () => {
      try {
        return await work();
      } catch (error) {
        // A prior transient error makes the SDK wrap the final refusal.
        const last = (error as { lastError?: unknown } | undefined)?.lastError;
        if (last instanceof EmbeddingPaused) throw last;
        throw error;
      }
    });
  }

  /** Tries `work` again after each of `retryDelaysMs` while it fails with an error that may pass. */
  async #retry<T>(work: () => Promise<T>): Promise<T> {
    for (const delay of KnowledgeSemanticIndex.retryDelaysMs) {
      try {
        return await work();
      } catch (error) {
        if (
          error instanceof EmbeddingPaused ||
          notRetryable(error) ||
          (error instanceof Error && error.message === MIGRATE)
        )
          throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    return work();
  }

  /** Through the SDK's `embed`, so `maxRetries`, `headers`, `providerOptions` and `telemetry` mean what they do elsewhere. */
  async #embed(value: string, documentInputs?: number): Promise<number[]> {
    const model = this.#sdkModel(documentInputs);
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

  async #embedMany(values: string[], documentInputs?: number): Promise<number[][]> {
    const model = this.#sdkModel(documentInputs);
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
}
