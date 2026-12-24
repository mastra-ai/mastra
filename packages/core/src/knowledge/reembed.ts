import { encodeKnowledgeSequenceCursor, KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge';
import type { KnowledgeNote, KnowledgePage, KnowledgeStorage } from '../storage/domains/knowledge';
import { EmbeddingPaused, KNOWLEDGE_MAX_PAGE_CHUNKS } from './semantic';
import type { KnowledgeSemanticIndex } from './semantic';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const NOTE_PAGE = 100;
const ITEM_PAGE = 100;

/** @experimental */
export interface KnowledgeReembedOptions {
  /** Only this scope's pages and the notes on them, e.g. `org:acme`. Default: the whole store. */
  scope?: string;
  /** Pages handled in this call, 1 to 500. A page's notes, and a sequence page's items, go with it; in a whole-store run, each scope whose page notes are embedded also counts as one. Default 50. */
  limit?: number;
  /** @experimental Return true to pause before SDK retries an embedding error. Only this call serializes embedding batches. */
  pauseOnError?: (error: unknown, batch?: { inputCount: number }) => boolean;
  /** Accept a provider-rejected page or note as keyword-only instead of failing activation. Pauses take precedence. */
  onRejectedInput?: (source: { kind: 'page' | 'note'; id: string; pageId?: string }) => void;
  /** `nextCursor` from the previous call. Omit to start. */
  cursor?: string;
}

/** @experimental */
export interface KnowledgeReembedResult {
  /** What this call embedded. */
  embedded: { pages: number; notes: number; items: number };
  /** Pages, notes and sequence items whose embed still failed after Knowledge's own retries (other than pauses); the rest of the batch went on. A later run retries them. Items embed in batches of the embedder's per-call size, so one failure lists the items of its batch and of the batches after it in that listing; a failed cleanup of a child-page or deleted item lists only those items. */
  failed: Array<{ kind: 'page' | 'note' | 'item'; id: string; error: string }>;
  /** Pages longer than the chunk cap: embedded up to it, the rest is found by keyword search only. */
  overChunkCap: Array<{ pageId: string; chunks: number }>;
  /** The embedder kept rate limiting, so the call stopped early. Wait before passing `nextCursor`, which resumes where it stopped, mid-page if need be. `embedded` and `failed` still count what this call got done. */
  rateLimited?: true;
  /** @experimental The caller requested a pause. Resume with nextCursor, the same scope and pauseOnError enabled. */
  paused?: true;
  /** Pass it to the next call to go on. Absent when everything has been handled. */
  nextCursor?: string;
}

/**
 * Where a run is: `pages` lists ordinary pages from cursor `c`, `skip` of them already handled;
 * `scopes` walks the scope tree depth first for notes on scope pages, one child per listing:
 * `path` holds, for each scope on the way down, its parent `p` and the listing cursor `c` to its
 * next child. The cursor grows with the depth of the tree, not the number of scopes.
 */
type ScopePath = Array<{ p: string | null; c?: string }>;

/**
 * Progress inside the page (or scope page) the position points at, kept when a pause stops a call
 * part way through it: `bc` body chunks already stored, `body` once the whole page is embedded, then
 * notes from listing cursor `nc` with `ns` of that listing already handled, then, on a sequence page,
 * `notes` once its notes are done and items after item cursor `ic`. `ic` names the last item
 * handled, not a row count, so removing an item between calls can't make the resume skip one.
 */
type Progress = { body: boolean; bc?: number; nc?: string; ns: number; notes?: true; ic?: string };

type Position = (
  | { scope?: string; phase: 'scope-notes' }
  | { scope?: string; phase: 'pages'; c?: string; skip: number }
  | { scope?: undefined; phase: 'scopes'; path: ScopePath }
) & { item?: Progress };

function encode(position: Position): string {
  return Buffer.from(JSON.stringify({ v: 2, ...position })).toString('base64url');
}

function decode(cursor: string, scope: string | undefined): Position {
  let position: (Position & { v?: number }) | undefined;
  try {
    position = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    position = undefined;
  }
  if (!position || position.v !== 2 || !['scope-notes', 'pages', 'scopes'].includes(position.phase)) {
    throw new Error('Knowledge reembed: the cursor is not one reembed() returned.');
  }
  if (position.scope !== scope) {
    throw new Error('Knowledge reembed: the cursor was returned for a different scope.');
  }
  return position;
}

/** Caller-selected pauses are opt-in; throttling also includes wrapped SDK retry errors. */
export function pauseReason(error: unknown): 'rateLimited' | 'paused' | undefined {
  if (error instanceof EmbeddingPaused) return 'paused';
  const e = error as { statusCode?: number; lastError?: { statusCode?: number } } | undefined;
  return e?.statusCode === 429 || e?.lastError?.statusCode === 429 ? 'rateLimited' : undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class Paused extends Error {
  constructor(readonly reason: 'rateLimited' | 'paused') {
    super(reason);
  }
}

/**
 * Embeds existing pages and notes in batches, without changing them. Each call handles up to
 * `limit` pages with their notes and returns a cursor to go on from, so a run over a large store
 * can stop and resume. Vector ids are fixed per page chunk and note, so handling a page again
 * overwrites its vectors.
 * @internal
 */
export async function reembedKnowledge(
  storage: KnowledgeStorage,
  index: KnowledgeSemanticIndex,
  options: KnowledgeReembedOptions = {},
): Promise<KnowledgeReembedResult> {
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error(`Knowledge reembed: limit must be an integer from 1 to ${MAX_LIMIT}.`);
  }
  let scopeId: string | undefined;
  if (options.scope !== undefined) {
    const [scope] = await storage.getScopesByAddress([options.scope]);
    if (!scope) throw new Error(`Knowledge reembed: no scope "${options.scope}".`);
    scopeId = scope.id;
  }
  const { item: resumeItem, ...start }: Position = options.cursor
    ? decode(options.cursor, options.scope)
    : options.scope
      ? { scope: options.scope, phase: 'scope-notes' }
      : { phase: 'pages', skip: 0 };
  let position: Position | undefined = start as Position;

  const result: KnowledgeReembedResult = {
    embedded: { pages: 0, notes: 0, items: 0 },
    failed: [],
    overChunkCap: [],
  };
  let handled = 0;
  // How far into the current page or scope page this call got, so a 429 resumes mid-way instead of
  // starting the page over: a page with more notes than one quota window would never finish.
  let item: Progress = resumeItem ?? { body: false, ns: 0 };

  const batch = await index.documentBatch(!!options.onRejectedInput);
  // The walk may already be reading a later page when a request stops. Restore
  // the exact source and listing position of the first unsent input.
  const enqueue = async (source: KnowledgePage | KnowledgeNote) => {
    const at = position;
    const progress = item;
    const kind = 'text' in source ? 'note' : 'page';
    const count = await batch.add(source, kind === 'page' ? (item.bc ?? 0) : 0, failure => {
      if (!failure) {
        result.embedded[kind === 'page' ? 'pages' : 'notes']++;
        return;
      }
      const reason = pauseReason(failure.cause);
      if (reason) {
        position = at;
        item = kind === 'page' ? { ...progress, bc: failure.offset } : progress;
        throw new Paused(reason);
      }
      if (failure.rejected && options.onRejectedInput) {
        options.onRejectedInput({ kind, id: source.id, ...('text' in source ? { pageId: source.pageId } : {}) });
        return;
      }
      result.failed.push({ kind, id: source.id, error: message(failure.cause) });
    });
    if (count > KNOWLEDGE_MAX_PAGE_CHUNKS) result.overChunkCap.push({ pageId: source.id, chunks: count });
  };

  /** Notes on one page, from where `item` says the last call stopped. */
  const notesOn = async (pageId: string) => {
    do {
      const page = await storage.listNotes({ pageId, read: 'all', cursor: item.nc, limit: NOTE_PAGE });
      for (const note of page.notes.slice(item.ns)) {
        await enqueue(note);
        item = { ...item, ns: item.ns + 1 };
      }
      if (!page.nextCursor) break;
      item = { ...item, nc: page.nextCursor, ns: 0 };
    } while (true);
  };

  /** A sequence page's live items, one embed batch per listing page, from where `item.ic` says. */
  const itemsOn = async (pageId: string) => {
    const sequences = storage.sequences;
    if (!sequences || !(await sequences.getSequence({ pageId }))) return;
    await batch.flush();
    do {
      const listing = await sequences.listItems({ sequenceId: pageId, read: 'all', limit: ITEM_PAGE, cursor: item.ic });
      const items = listing.items;
      try {
        result.embedded.items += await index.indexItems(pageId, items);
      } catch (error) {
        const e = error as {
          knowledgeStoredItems?: number;
          knowledgeEmbeddedItems?: number;
          knowledgeCleanupFailed?: string[];
          knowledgeCleanupError?: unknown;
        };
        result.embedded.items += e?.knowledgeEmbeddedItems ?? 0;
        const handled = e?.knowledgeStoredItems ?? 0;
        const cleanupFailed = new Set(e?.knowledgeCleanupFailed);
        const hasCleanupError = typeof error === 'object' && error !== null && 'knowledgeCleanupError' in error;
        const cleanupError = message(hasCleanupError ? e.knowledgeCleanupError : error);
        const failCleanup = (entries: typeof items) => {
          for (const entry of entries) {
            if (cleanupFailed.has(entry.id)) result.failed.push({ kind: 'item', id: entry.id, error: cleanupError });
          }
        };
        const reason = pauseReason(error);
        if (reason) {
          // Items after `handled` are retried on resume; report the cleanup failures before it now.
          failCleanup(items.slice(0, handled));
          // Resume after the last item handled, so a quota window smaller than one listing still moves on.
          if (handled) item = { ...item, ic: encodeKnowledgeSequenceCursor(items[handled - 1]!) };
          throw new Paused(reason);
        }
        failCleanup(items);
        for (const entry of items.slice(handled)) {
          if (!cleanupFailed.has(entry.id)) result.failed.push({ kind: 'item', id: entry.id, error: message(error) });
        }
      }
      if (!listing.nextCursor) break;
      item = { ...item, ic: listing.nextCursor };
    } while (true);
  };

  // Older stores can list details without supporting the summary reads.
  const unsupported = (error: unknown) => {
    if (!(error instanceof KnowledgeUnsupportedCapabilityError)) throw error;
    return undefined;
  };

  /** One ordinary page with its notes and, on a sequence page, its items. */
  const handlePage = async (page: KnowledgePage, hasNotes: boolean, mayBeSequence: boolean) => {
    if (!item.body) {
      await enqueue(page);
      item = { ...item, body: true, bc: undefined };
    }
    if (!item.notes) {
      if (hasNotes || item.nc || item.ns) await notesOn(page.id);
      item = { ...item, notes: true };
    }
    if (mayBeSequence || item.ic) await itemsOn(page.id);
  };

  /** Notes on a scope page (scope pages themselves aren't embedded). */
  const handleScope = (scopePageId: string) => notesOn(scopePageId);

  const done = () => {
    item = { body: false, ns: 0 };
  };

  try {
    while (position && handled < limit) {
      if (position.phase === 'scope-notes') {
        await handleScope(scopeId!);
        done();
        position = { scope: options.scope, phase: 'pages', skip: 0 };
        continue;
      }
      if (position.phase === 'pages') {
        const listing = await storage.listPages({
          read: 'all',
          scopeId,
          cursor: position.c,
          limit: position.skip + (limit - handled),
        });
        const pages = listing.pages.slice(position.skip);
        const pageIds = pages.map(page => page.id);
        const counts = pageIds.length
          ? await storage.countNotes?.({ pageIds, read: 'all' }).catch(unsupported)
          : undefined;
        const summaries = pageIds.length
          ? await storage.sequences?.listSequenceSummaries?.({ pageIds, read: 'all' }).catch(unsupported)
          : undefined;
        const sequences = summaries && new Set(summaries.map(summary => summary.pageId));
        for (const page of pages) {
          if (handled >= limit) break;
          await handlePage(page, counts?.[page.id] !== 0, sequences?.has(page.id) ?? true);
          done();
          handled++;
          position = { ...position, skip: position.skip + 1 };
        }
        if (position.skip >= listing.pages.length) {
          position = listing.nextCursor
            ? { ...position, c: listing.nextCursor, skip: 0 }
            : options.scope
              ? undefined
              : { phase: 'scopes', path: [{ p: null }] };
        }
        continue;
      }
      // Scope phase, whole-store runs only. Every listing counts toward the limit: one that finds a
      // child counts as that scope, an empty one counts on its own.
      const path: ScopePath = position.path;
      const { p, c } = path[path.length - 1]!;
      const listing = await storage.listChildScopes({ parentId: p, cursor: c, limit: 1 });
      const child = listing.pages[0];
      const rest: ScopePath = path.slice(0, -1);
      if (child) {
        await handleScope(child.id);
        done();
        const next: ScopePath = listing.nextCursor ? [{ p, c: listing.nextCursor }] : [];
        position = { phase: 'scopes', path: [...rest, ...next, { p: child.id }] };
      } else {
        position = rest.length ? { phase: 'scopes', path: rest } : undefined;
      }
      handled++;
    }
    await batch.flush();
  } catch (error) {
    if (!(error instanceof Paused)) throw error;
    result[error.reason] = true;
    if (position && (item.body || item.bc || item.ns > 0 || item.nc || item.notes)) position = { ...position, item };
  }

  if (position) result.nextCursor = encode(position);
  return result;
}
