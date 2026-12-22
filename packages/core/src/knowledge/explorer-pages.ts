import type {
  KnowledgeNote,
  KnowledgePage,
  KnowledgePageActivityEvent,
  KnowledgePageLinkCounts,
  KnowledgeItemLinkWindowItem,
  KnowledgePageLinkEdge,
  KnowledgePageSearchHit,
  KnowledgePageStore,
  KnowledgePin,
  KnowledgeReadScope,
  KnowledgeSequenceOrderBy,
  KnowledgeSequencesStorage,
} from '../storage';
import {
  KnowledgeUnsupportedCapabilityError,
  knowledgeScopeReadable,
  MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
  parseKnowledgePageRef,
} from '../storage';
import { scopePublished } from '../storage/domains/knowledge/pages';
import { pageFunction } from './bindings';
import type { KnowledgePageFunction } from './bindings';
import type { KnowledgeRole } from './declarations';

/**
 * Read-only views over the schema-4 page store for browsing UIs (Mastra Studio, Factory).
 *
 * Every reader takes the caller's `read` scope and passes it to each store call, so a page or note the
 * caller can't read behaves like a missing id. `'all'` is for host surfaces behind their own auth.
 * Scope pages are structure the store lists without a read filter; these readers only return the
 * scope pages `read` allows, and hoist readable scopes found below an unreadable one so a bound
 * viewer still reaches them. These functions never write.
 *
 * @experimental Knowledge APIs are experimental and may change without notice.
 */

/** Most scope pages one tree or ancestor walk looks at before it stops and reports truncation. */
export const MAX_KNOWLEDGE_EXPLORER_SCOPE_SCAN = 1_000;

function scopeVisible(page: KnowledgePage, read: KnowledgeReadScope): boolean {
  return page.isScope && scopePublished(page, read) && knowledgeScopeReadable(page, read);
}

async function allChildScopes(
  store: KnowledgePageStore,
  parentId: string | null,
  budget: { remaining: number },
): Promise<{ scopes: KnowledgePage[]; truncated: boolean }> {
  const scopes: KnowledgePage[] = [];
  let cursor: string | undefined;
  do {
    if (budget.remaining <= 0) return { scopes, truncated: true };
    const limit = Math.min(MAX_KNOWLEDGE_PAGE_LIST_LIMIT, budget.remaining);
    const result = await store.listChildScopes({ parentId, cursor, limit });
    budget.remaining -= result.pages.length;
    scopes.push(...result.pages);
    cursor = result.nextCursor;
  } while (cursor);
  return { scopes, truncated: false };
}

/**
 * Child scopes of `parentId` that `read` allows. An unreadable child scope is not returned, but its
 * own readable descendant scopes are, in its place.
 */
async function visibleChildScopes(
  store: KnowledgePageStore,
  parentId: string | null,
  read: KnowledgeReadScope,
  budget: { remaining: number },
): Promise<{ scopes: KnowledgePage[]; truncated: boolean }> {
  const direct = await allChildScopes(store, parentId, budget);
  let truncated = direct.truncated;
  const scopes: KnowledgePage[] = [];
  for (const scope of direct.scopes) {
    if (scopeVisible(scope, read)) {
      scopes.push(scope);
      continue;
    }
    if (read === 'all') continue;
    const hoisted = await visibleChildScopes(store, scope.id, read, budget);
    scopes.push(...hoisted.scopes);
    truncated ||= hoisted.truncated;
  }
  return { scopes, truncated };
}

/**
 * A page store, optionally with sequences. Sequence pages in the tree and graph then carry
 * {@link KnowledgeExplorerSequence}; without them (or on an adapter older than
 * `listSequenceSummaries`) they show as plain pages.
 */
export type KnowledgeExplorerStore = KnowledgePageStore & {
  readonly sequences?: Partial<Pick<KnowledgeSequencesStorage, 'listSequenceSummaries'>>;
};

/** Set on a sequence page: its item order and count of non-deleted items readable by the caller. */
export interface KnowledgeExplorerSequence {
  orderBy: KnowledgeSequenceOrderBy;
  itemCount: number;
}

/** A tree or graph page; `sequence` is set when the page is a sequence, `function` when it is a function. */
export type KnowledgeExplorerPage = KnowledgePage & {
  sequence?: KnowledgeExplorerSequence;
  function?: KnowledgePageFunction;
};

/**
 * Adds `sequence` to the sequences among `pages`, one summary read per list-limit batch. Scope pages
 * are never sequences and aren't asked about. A store without summaries leaves every page plain.
 */
async function withSequences<T extends KnowledgePage>(
  store: KnowledgeExplorerStore,
  pages: T[],
  read: KnowledgeReadScope,
): Promise<Array<T & { sequence?: KnowledgeExplorerSequence }>> {
  const sequences = store.sequences;
  if (typeof sequences?.listSequenceSummaries !== 'function') return pages;
  const ids = pages.filter(page => !page.isScope).map(page => page.id);
  const found = new Map<string, KnowledgeExplorerSequence>();
  try {
    for (let start = 0; start < ids.length; start += MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
      const batch = ids.slice(start, start + MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
      for (const { pageId, orderBy, itemCount } of await sequences.listSequenceSummaries({ pageIds: batch, read })) {
        found.set(pageId, { orderBy, itemCount });
      }
    }
  } catch (error) {
    if (error instanceof KnowledgeUnsupportedCapabilityError) return pages;
    throw error;
  }
  if (found.size === 0) return pages;
  return pages.map(page => {
    const sequence = found.get(page.id);
    return sequence ? { ...page, sequence } : page;
  });
}

/** A page in one tree level, with how many readable children sit directly under it. */
export type KnowledgeTreePage = KnowledgeExplorerPage & {
  /**
   * Readable child pages, plus readable child scopes for a scope. Left out when the store can't count
   * (an adapter older than `countChildPages`), so a UI can tell "none" from "unknown".
   */
  childCount?: number;
  /**
   * Set when the child-scope walk for this page hit {@link MAX_KNOWLEDGE_EXPLORER_SCOPE_SCAN}, so
   * `childCount` is a lower bound: show it as "at least" (e.g. `1000+`), not as the exact number.
   */
  childCountCapped?: true;
};

export interface KnowledgeTreeChildren {
  /** Readable child scopes (all of them, on the first page only), then readable child pages in order. */
  pages: KnowledgeTreePage[];
  /** Cursor for more child pages; child scopes are never paged. */
  nextCursor?: string;
  /** True when the scope walk hit {@link MAX_KNOWLEDGE_EXPLORER_SCOPE_SCAN}. */
  truncated: boolean;
}

/**
 * One level of the page tree. `parentId: null` lists the root scopes `read` reaches. Child scopes come
 * first (they're structure), then the parent's ordinary child pages, paged with `cursor`/`limit`.
 */
export async function listKnowledgeTreeChildren(
  store: KnowledgeExplorerStore,
  input: { parentId: string | null; read: KnowledgeReadScope; cursor?: string; limit?: number },
): Promise<KnowledgeTreeChildren> {
  const { parentId, read, cursor, limit } = input;
  if (parentId !== null && !(await livePage(store, parentId, read))) {
    return { pages: [], truncated: false };
  }
  const scopes =
    cursor === undefined
      ? await visibleChildScopes(store, parentId, read, { remaining: MAX_KNOWLEDGE_EXPLORER_SCOPE_SCAN })
      : { scopes: [], truncated: false };
  if (parentId === null) {
    const counted = await withChildCounts(store, scopes.scopes, read);
    return { pages: counted.pages.map(row => scopedPage(row, read)), truncated: scopes.truncated || counted.truncated };
  }
  const children = await store.listChildPages({ parentId, read, cursor, limit });
  const counted = await withChildCounts(store, [...scopes.scopes, ...children.pages], read);
  return {
    pages: await withSequences(
      store,
      counted.pages.map(row => scopedPage(row, read)),
      read,
    ),
    ...(children.nextCursor ? { nextCursor: children.nextCursor } : {}),
    truncated: scopes.truncated || counted.truncated,
  };
}

/** Child counts for one level: one `countChildPages` call, plus a child-scope walk per scope page. */
async function withChildCounts(
  store: KnowledgePageStore,
  pages: KnowledgePage[],
  read: KnowledgeReadScope,
): Promise<{ pages: KnowledgeTreePage[]; truncated: boolean }> {
  if (pages.length === 0 || typeof store.countChildPages !== 'function') return { pages, truncated: false };
  let counts: Record<string, number>;
  try {
    counts = await store.countChildPages({ parentIds: pages.map(page => page.id), read });
  } catch (error) {
    if (error instanceof KnowledgeUnsupportedCapabilityError) return { pages, truncated: false };
    throw error;
  }
  const budget = { remaining: MAX_KNOWLEDGE_EXPLORER_SCOPE_SCAN };
  let truncated = false;
  const counted: KnowledgeTreePage[] = [];
  for (const page of pages) {
    let childCount = Object.hasOwn(counts, page.id) ? (counts[page.id] ?? 0) : 0;
    let capped = false;
    if (page.isScope) {
      const childScopes = await visibleChildScopes(store, page.id, read, budget);
      childCount += childScopes.scopes.length;
      capped = childScopes.truncated;
      truncated ||= capped;
    }
    counted.push(capped ? { ...page, childCount, childCountCapped: true } : { ...page, childCount });
  }
  return { pages: counted, truncated };
}

export function scopedPage<T extends KnowledgePage>(
  page: T,
  read: KnowledgeReadScope,
): T & { function?: KnowledgePageFunction } {
  const fn = pageFunction(page);
  if (fn) page = { ...page, function: fn };
  if (read === 'all') return page;
  if (page.actionBindings) {
    page = { ...page };
    delete page.actionBindings;
  }
  if (page.isScope || (page.parentId && read.scopeDiscovery && !read.visiblePageIds?.includes(page.parentId))) {
    return { ...page, parentId: null };
  }
  return page;
}

/** Scoped breadcrumbs start at the home scope; administrators can see the whole tree. */
async function readableAncestors(
  store: KnowledgePageStore,
  page: KnowledgePage,
  read: KnowledgeReadScope,
): Promise<KnowledgePage[]> {
  const path: KnowledgePage[] = [];
  const seen = new Set([page.id]);
  let parentId = scopedPage(page, read).parentId;
  while (parentId && !seen.has(parentId) && seen.size <= MAX_KNOWLEDGE_EXPLORER_SCOPE_SCAN) {
    seen.add(parentId);
    // Structure lookup only: the page is returned only when `read` allows it.
    const parent = await store.getPage({ id: parentId, read: 'all' });
    if (!parent) break;
    const visible = parent.isScope ? scopeVisible(parent, read) : !!(await store.getPage({ id: parent.id, read }));
    if (read !== 'all' && (!visible || parent.scopeId !== page.scopeId)) break;
    const projected = scopedPage(parent, read);
    if (visible) path.unshift(projected);
    parentId = projected.parentId;
  }
  return path;
}

export const DEFAULT_KNOWLEDGE_PAGE_NOTE_LIMIT = 50;

export interface KnowledgePageView {
  page: KnowledgePage;
  /** Readable ancestors, root first. */
  ancestors: KnowledgePage[];
  notes: KnowledgeNote[];
  notesNextCursor?: string;
  pin: KnowledgePin | null;
  /** Readable pages the notes mention or are stamped to, for names and links. Unreadable ids are left out. */
  related: KnowledgePage[];
  /** Readable notes on other pages that mention this page (first page). */
  mentionedBy: KnowledgeNote[];
}

/**
 * The page with this id when `read` can see it and it is live. The store's id lookup also returns deleted
 * and merged-away pages, for structure walks; explorer reads treat those as not found.
 */
async function livePage(store: Pick<KnowledgePageStore, 'getPage'>, id: string, read: KnowledgeReadScope) {
  const page = await store.getPage({ id, read });
  return page && !page.deletedAt && !page.mergedInto ? page : null;
}

/**
 * A page by id, or by the reference a tool result names it with: a scope address (`site:mastra`) or
 * `<scope>#<key>[/<key>…]`. Read-gated like the id lookup: an unreadable scope or page is not found.
 * Scope addresses and refs always hold a `:`, which page ids never do, so an id never takes the ref path.
 */
async function pageByIdOrRef(store: KnowledgePageStore, ref: string, read: KnowledgeReadScope) {
  // A known, authorized ID grants no extra visibility to related pages or notes.
  const direct =
    read !== 'all' && read.scopeDiscovery?.direct.includes(ref) ? { ...read, visiblePageIds: [ref] } : read;
  const byId = await livePage(store, ref, direct);
  if (byId || !ref.includes(':')) return byId;
  const parsed = ref.includes('#') ? parseKnowledgePageRef(ref) : { scope: ref, path: [] };
  if (!parsed) return null;
  const [scope] = await store.getScopesByAddress([parsed.scope]);
  if (!scope || !knowledgeScopeReadable(scope, read)) return null;
  if (parsed.path.length === 0) return scopeVisible(scope, read) ? store.getPage({ id: scope.id, read }) : null;
  return store.getPageByPath({ scopeId: scope.id, path: parsed.path, read });
}

/** One page with its notes, pin and the pages they reference. Null when `read` can't see the page. */
export async function readKnowledgePage(
  store: KnowledgePageStore,
  input: { pageId: string; read: KnowledgeReadScope; noteCursor?: string; noteLimit?: number },
): Promise<KnowledgePageView | null> {
  const { read } = input;
  const page = await pageByIdOrRef(store, input.pageId, read);
  if (!page) return null;
  const pageId = page.id;
  const [notes, pins, mentionedBy, ancestors] = await Promise.all([
    store.listNotes({
      pageId,
      read,
      cursor: input.noteCursor,
      limit: input.noteLimit ?? DEFAULT_KNOWLEDGE_PAGE_NOTE_LIMIT,
    }),
    store.listPins({ audience: 'all', read, kind: 'page', pageIds: [pageId], limit: 1 }),
    store.listNotesMentioning({ pageId, read, limit: DEFAULT_KNOWLEDGE_PAGE_NOTE_LIMIT }),
    readableAncestors(store, page, read),
  ]);
  const known = new Set([page.id, ...ancestors.map(ancestor => ancestor.id)]);
  const wanted = new Set<string>();
  for (const note of [...notes.notes, ...mentionedBy.notes]) {
    for (const id of [...note.mentions, ...note.stampScopeIds, note.pageId]) if (!known.has(id)) wanted.add(id);
  }
  if (!known.has(page.scopeId)) wanted.add(page.scopeId);
  const related = (await Promise.all([...wanted].map(id => livePage(store, id, read)))).filter(
    (candidate): candidate is KnowledgePage =>
      candidate !== null && (!candidate.isScope || scopeVisible(candidate, read)),
  );
  return {
    page: scopedPage(page, read),
    ancestors,
    notes: notes.notes,
    ...(notes.nextCursor ? { notesNextCursor: notes.nextCursor } : {}),
    pin: pins.pins[0] ?? null,
    related: related.map(row => scopedPage(row, read)),
    mentionedBy: mentionedBy.notes.filter(note => note.pageId !== pageId),
  };
}

export interface KnowledgePageGraphLimits {
  /** Most pages walked from the root. */
  maxPages: number;
  /** Most notes read across the graph when collecting mentions; each page's notes are read in full until then. */
  maxNotes: number;
  /** Most mentioned pages outside the walk added as endpoints. */
  maxOutsidePages: number;
}

const NOTE_BATCH = 100;

export const DEFAULT_KNOWLEDGE_PAGE_GRAPH_LIMITS: KnowledgePageGraphLimits = {
  maxPages: 200,
  maxNotes: 5000,
  maxOutsidePages: 50,
};

export interface KnowledgePageGraphEdge {
  source: string;
  target: string;
  kind: 'parent' | 'mention';
  /** Mention edges: how many readable notes on `source` mention `target`. */
  count?: number;
}

export interface KnowledgePageGraph {
  /** Pages in the walk, then readable mentioned pages outside it. */
  pages: KnowledgeExplorerPage[];
  /** Ids of `pages` that are outside the walk (mention endpoints only). */
  outsideIds: string[];
  edges: KnowledgePageGraphEdge[];
  /** Page ids that have pins. */
  pinnedIds: string[];
  /** True when a limit stopped the walk or the endpoint list. */
  truncated: boolean;
}

/** Runs a per-id count over `pages` in list-limit batches; null when the store can't count. */
async function countInBatches(
  pages: KnowledgePage[],
  count: (ids: string[]) => Promise<Record<string, number>>,
): Promise<Record<string, number> | null> {
  const counts: Record<string, number> = {};
  try {
    for (let start = 0; start < pages.length; start += MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
      Object.assign(
        counts,
        await count(pages.slice(start, start + MAX_KNOWLEDGE_PAGE_LIST_LIMIT).map(page => page.id)),
      );
    }
  } catch (error) {
    if (error instanceof KnowledgeUnsupportedCapabilityError) return null;
    throw error;
  }
  return counts;
}

/**
 * Children of every parent in one graph level, in the tree's order: readable child scopes of scope
 * parents (scope pages only sit under scopes), then child pages, listed only for parents the level's
 * one count says have some. `null` lists the root scopes.
 */
async function graphLevelChildren(
  store: KnowledgePageStore,
  level: Array<string | null>,
  read: KnowledgeReadScope,
  byId: Map<string, KnowledgePage>,
): Promise<{ byParent: KnowledgePage[][]; truncated: boolean }> {
  let truncated = false;
  const parents = level.flatMap(id => (id === null ? [] : [byId.get(id)!]));
  const pageCounts = await countInBatches(parents, ids => store.countChildPages({ parentIds: ids, read }));
  const byParent: KnowledgePage[][] = [];
  for (const parentId of level) {
    const parent = parentId === null ? null : byId.get(parentId)!;
    const children: KnowledgePage[] = [];
    if (!parent || parent.isScope) {
      const scopes = await visibleChildScopes(store, parentId, read, { remaining: MAX_KNOWLEDGE_EXPLORER_SCOPE_SCAN });
      truncated ||= scopes.truncated;
      children.push(...scopes.scopes);
    }
    if (parent && (!pageCounts || pageCounts[parent.id])) {
      let cursor: string | undefined;
      do {
        const result = await store.listChildPages({ parentId: parent.id, read, cursor });
        children.push(...result.pages);
        cursor = result.nextCursor;
      } while (cursor);
    }
    byParent.push(children);
  }
  return { byParent, truncated };
}

/**
 * A bounded graph: pages breadth-first under `rootId` (or every root scope `read` reaches), parent
 * edges between them, and mention edges from their readable notes. A hidden note never contributes
 * an edge, so the graph shows only links the caller could read.
 */
export async function readKnowledgePageGraph(
  store: KnowledgeExplorerStore,
  input: { read: KnowledgeReadScope; rootId?: string | null; limits?: Partial<KnowledgePageGraphLimits> },
): Promise<KnowledgePageGraph | null> {
  const { read } = input;
  const limits = { ...DEFAULT_KNOWLEDGE_PAGE_GRAPH_LIMITS, ...input.limits };
  const rootId = input.rootId ?? null;
  const pages: KnowledgePage[] = [];
  const byId = new Map<string, KnowledgePage>();
  const add = (page: KnowledgePage) => {
    if (byId.has(page.id)) return;
    byId.set(page.id, page);
    pages.push(page);
  };
  let truncated = false;
  let queue: Array<string | null>;
  if (rootId === null) {
    queue = [null];
  } else {
    const root = await livePage(store, rootId, read);
    if (!root) return null;
    add(root);
    queue = [root.id];
  }
  // Tree parent of each walked page as the tree shows it (hoisted scopes attach to their visible parent).
  // The walk goes a level at a time: one child-page count for the whole level, then a listing only for
  // the parents that have children, so a tree of mostly leaf pages costs a few calls per level.
  const treeParent = new Map<string, string>();
  walk: while (queue.length) {
    const level = queue;
    queue = [];
    const children = await graphLevelChildren(store, level, read, byId);
    truncated ||= children.truncated;
    for (const [i, parentId] of level.entries()) {
      for (const child of children.byParent[i]!) {
        if (byId.has(child.id)) continue;
        if (pages.length >= limits.maxPages) {
          truncated = true;
          break walk;
        }
        add(child);
        if (parentId !== null) treeParent.set(child.id, parentId);
        queue.push(child.id);
      }
    }
  }

  const edges: KnowledgePageGraphEdge[] = [];
  for (const [child, parent] of treeParent) edges.push({ source: parent, target: child, kind: 'parent' });

  const walked = [...pages];
  const noteCounts = await countInBatches(walked, ids => store.countNotes({ pageIds: ids, read }));
  const mentionCounts = new Map<string, Map<string, number>>();
  const outsideWanted = new Set<string>();
  let notesLeft = limits.maxNotes;
  notes: for (const page of walked) {
    if (noteCounts && !noteCounts[page.id]) continue;
    let cursor: string | undefined;
    do {
      if (notesLeft <= 0) {
        truncated = true;
        break notes;
      }
      const batch = await store.listNotes({ pageId: page.id, read, cursor, limit: Math.min(NOTE_BATCH, notesLeft) });
      notesLeft -= batch.notes.length;
      for (const note of batch.notes) {
        for (const target of new Set(note.mentions)) {
          if (target === page.id) continue;
          let counts = mentionCounts.get(page.id);
          if (!counts) mentionCounts.set(page.id, (counts = new Map()));
          counts.set(target, (counts.get(target) ?? 0) + 1);
          if (!byId.has(target)) outsideWanted.add(target);
        }
      }
      cursor = batch.nextCursor;
    } while (cursor);
  }

  const outsideIds: string[] = [];
  const wanted = [...outsideWanted];
  outside: for (let start = 0; start < wanted.length; start += MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
    const ids = wanted.slice(start, start + MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const found = new Map((await store.getPages({ ids, read })).map(page => [page.id, page]));
    for (const id of ids) {
      const page = found.get(id);
      if (!page || page.deletedAt || page.mergedInto) continue;
      if (outsideIds.length >= limits.maxOutsidePages) {
        truncated = true;
        break outside;
      }
      add(page);
      outsideIds.push(page.id);
    }
  }

  for (const [source, counts] of mentionCounts) {
    for (const [target, count] of counts) {
      if (byId.has(target)) edges.push({ source, target, kind: 'mention', count });
    }
  }

  const pinnedIds: string[] = [];
  const ids = pages.map(page => page.id);
  for (let start = 0; start < ids.length; start += MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
    let cursor: string | undefined;
    do {
      const result = await store.listPins({
        audience: 'all',
        read,
        kind: 'page',
        pageIds: ids.slice(start, start + MAX_KNOWLEDGE_PAGE_LIST_LIMIT),
        cursor,
      });
      pinnedIds.push(...result.pins.map(pin => pin.pageId));
      cursor = result.nextCursor;
    } while (cursor);
  }

  return {
    pages: await withSequences(
      store,
      pages.map(row => scopedPage(row, read)),
      read,
    ),
    outsideIds,
    edges,
    pinnedIds,
    truncated,
  };
}

export const DEFAULT_KNOWLEDGE_PAGE_SEARCH_LIMIT = 20;

/** Pages (name, synopsis, body) and notes matching `query` that `read` allows, optionally within scopes. */
export async function searchKnowledgeExplorerPages(
  store: KnowledgePageStore,
  input: { query: string; read: KnowledgeReadScope; scopeIds?: string[]; limit?: number },
): Promise<KnowledgePageSearchHit[]> {
  const hits = await store.searchPages({ ...input, limit: input.limit ?? DEFAULT_KNOWLEDGE_PAGE_SEARCH_LIMIT });
  return hits.map(hit => ({ ...hit, page: scopedPage(hit.page, input.read) }));
}

export const DEFAULT_KNOWLEDGE_PAGE_ACTIVITY_LIMIT = 25;

/** Activity newest first, filtered by what `read` can see now. */
export function readKnowledgePageActivity(
  store: KnowledgePageStore,
  input: { read: KnowledgeReadScope; scopeId?: string; pageId?: string; cursor?: string; limit?: number },
): Promise<{ events: KnowledgePageActivityEvent[]; nextCursor?: string }> {
  return store.listPageActivity({ ...input, limit: input.limit ?? DEFAULT_KNOWLEDGE_PAGE_ACTIVITY_LIMIT });
}

/** An access grant drawn between scopes in a browsing graph. @experimental */
export interface KnowledgeGraphScopeGrant {
  /** The principal scope address, e.g. `role:acme:support`. */
  principal: string;
  /** Its scope page id, when it has one; absent for a declared principal nothing was written to yet. */
  principalId?: string;
  /** The granted scope's page id. */
  target: string;
  role: KnowledgeRole;
}

// Scoped graph rows omit parent IDs. Resolve rules against the original readable scopes in this graph.
async function graphScopes(store: KnowledgePageStore, pages: readonly KnowledgePage[], read: KnowledgeReadScope) {
  const scopes = pages.filter(page => page.isScope);
  if (read === 'all') return new Map(scopes.map(page => [page.id, page]));
  const result = new Map<string, KnowledgePage>();
  for (let start = 0; start < scopes.length; start += MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
    const ids = scopes.slice(start, start + MAX_KNOWLEDGE_PAGE_LIST_LIMIT).map(page => page.id);
    for (const row of await store.getPages({ ids, read }))
      if (row.isScope && !row.deletedAt && !row.mergedInto) result.set(row.id, row);
  }
  return result;
}

function scopeParentAddress(page: KnowledgePage, byId: ReadonlyMap<string, KnowledgePage>): string | null | undefined {
  if (page.address?.includes('/')) {
    const owner = page.parentId ? byId.get(page.parentId) : undefined;
    if (!owner?.address || page.address.slice(0, page.address.lastIndexOf('/')) !== owner.address) return undefined;
    page = owner;
  }
  return page.parentId ? (byId.get(page.parentId)?.address ?? undefined) : null;
}

/**
 * The declared grants onto the scope pages in `pages`, for drawing who can reach what. `grantsFor` is
 * `knowledge.scopeGrants`. A principal is kept only when `read` can read its scope page; with `'all'`,
 * a declared principal with no scope page yet comes back without `principalId`.
 */
export async function readKnowledgeScopeGrants(
  store: KnowledgePageStore,
  input: {
    pages: readonly KnowledgePage[];
    read: KnowledgeReadScope;
    grantsFor: (scope: { address: string; parentAddress?: string | null }) => Array<{
      principal: string;
      role: KnowledgeRole;
    }>;
  },
): Promise<KnowledgeGraphScopeGrant[]> {
  const { pages, read } = input;
  const byId = await graphScopes(store, pages, read);
  const wanted: Array<{ principal: string; target: string; role: KnowledgeRole }> = [];
  for (const page of pages) {
    if (!page.isScope || !page.address || page.deletedAt || page.mergedInto) continue;
    const scope = byId.get(page.id);
    if (!scope || scope.address !== page.address) continue;
    const parentAddress = scopeParentAddress(scope, byId);
    for (const grant of input.grantsFor({ address: page.address, parentAddress })) {
      if (grant.principal !== page.address) wanted.push({ ...grant, target: page.id });
    }
  }
  if (!wanted.length) return [];

  const principals = [...new Set(wanted.map(grant => grant.principal))];
  const scopes = new Map<string, KnowledgePage>();
  for (let start = 0; start < principals.length; start += MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
    for (const scope of await store.getScopesByAddress(
      principals.slice(start, start + MAX_KNOWLEDGE_PAGE_LIST_LIMIT),
    )) {
      if (scope.address) scopes.set(scope.address, scope);
    }
  }
  const grants: KnowledgeGraphScopeGrant[] = [];
  for (const grant of wanted) {
    const scope = scopes.get(grant.principal);
    if (scope) {
      if (knowledgeScopeReadable(scope, read)) grants.push({ ...grant, principalId: scope.id });
    } else if (read === 'all') {
      grants.push(grant);
    }
  }
  return grants;
}

/** A `none` rule drawn between scopes in a browsing graph: `principal` gets no access to `target`. @experimental */
export interface KnowledgeGraphScopeDenial {
  /** The denied principal, bound for the target's params; a wildcard param stays as `$name`. */
  principal: string;
  /** Its scope page id, when it has one. */
  principalId?: string;
  /** The denied scope's page id. */
  target: string;
  /** The declaration key or concrete address the rule sits on. */
  declaredOn: string;
}

/**
 * The declared `none` rules onto the scope pages in `pages`, for drawing who is kept out of what.
 * `denialsFor` is `knowledge.scopeDenials`. Same visibility as {@link readKnowledgeScopeGrants}: a
 * principal is kept only when `read` can read its scope page; with `'all'`, a principal with no scope
 * page (including a wildcard like `agent:$agentId`) comes back without `principalId`.
 */
export async function readKnowledgeScopeDenials(
  store: KnowledgePageStore,
  input: {
    pages: readonly KnowledgePage[];
    read: KnowledgeReadScope;
    denialsFor: (scope: {
      address: string;
      parentAddress?: string | null;
    }) => Array<{ principal: string; declaredOn: string }>;
  },
): Promise<KnowledgeGraphScopeDenial[]> {
  const { pages, read } = input;
  const byId = await graphScopes(store, pages, read);
  const wanted: KnowledgeGraphScopeDenial[] = [];
  for (const page of pages) {
    if (!page.isScope || !page.address || page.deletedAt || page.mergedInto) continue;
    const scope = byId.get(page.id);
    if (!scope || scope.address !== page.address) continue;
    const parentAddress = scopeParentAddress(scope, byId);
    for (const denial of input.denialsFor({ address: page.address, parentAddress })) {
      wanted.push({ ...denial, target: page.id });
    }
  }
  if (!wanted.length) return [];

  const principals = [...new Set(wanted.map(denial => denial.principal))];
  const scopes = new Map<string, KnowledgePage>();
  for (let start = 0; start < principals.length; start += MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
    for (const scope of await store.getScopesByAddress(
      principals.slice(start, start + MAX_KNOWLEDGE_PAGE_LIST_LIMIT),
    )) {
      if (scope.address) scopes.set(scope.address, scope);
    }
  }
  const denials: KnowledgeGraphScopeDenial[] = [];
  for (const denial of wanted) {
    const scope = scopes.get(denial.principal);
    if (scope) {
      if (knowledgeScopeReadable(scope, read)) denials.push({ ...denial, principalId: scope.id });
    } else if (read === 'all') {
      denials.push(denial);
    }
  }
  return denials;
}

/** Most pages one {@link readKnowledgePageLinkCounts} call counts. */
export const MAX_KNOWLEDGE_LINK_COUNT_PAGES = 200;
/** Most links one {@link readKnowledgePageLinks} call returns. */
export const MAX_KNOWLEDGE_EXPLORER_PAGE_LINKS = 200;

/**
 * How many distinct other pages link to each page (`in`) and are linked from it (`out`), by body `[[ref]]`
 * or note mention, counted by the store over every page it holds rather than only the ones a UI has
 * loaded. Pages `read` can't reach count as zero, the same as pages that don't exist. Returns `null`
 * when the store has no link index.
 */
export async function readKnowledgePageLinkCounts(
  store: KnowledgePageStore,
  input: { pageIds: string[]; read: KnowledgeReadScope },
): Promise<Record<string, KnowledgePageLinkCounts> | null> {
  const pageIds = [...new Set(input.pageIds)].slice(0, MAX_KNOWLEDGE_LINK_COUNT_PAGES);
  if (pageIds.length === 0) return {};
  try {
    return await store.countPageLinks({ pageIds, read: input.read });
  } catch (error) {
    if (error instanceof KnowledgeUnsupportedCapabilityError) return null;
    throw error;
  }
}

/** One page's links, with the pages at their other ends so a UI can name and place them. */
export interface KnowledgePageLinks {
  edges: KnowledgePageLinkEdge[];
  /** The pages at the other end of `edges` that `read` can reach. */
  pages: KnowledgePage[];
  /** True when the page has more links than {@link MAX_KNOWLEDGE_EXPLORER_PAGE_LINKS}. */
  truncated: boolean;
}

/**
 * The links into and out of one readable page, by body `[[ref]]` or note mention. A page `read` can't
 * reach has none. Returns `null` when the store has no link index.
 */
export async function readKnowledgePageLinks(
  store: KnowledgePageStore,
  input: { pageId: string; read: KnowledgeReadScope; direction?: 'in' | 'out' | 'both' },
): Promise<KnowledgePageLinks | null> {
  if (!(await livePage(store, input.pageId, input.read))) return { edges: [], pages: [], truncated: false };
  let listed: KnowledgePageLinkEdge[];
  try {
    listed = await store.listPageLinks({
      pageIds: [input.pageId],
      read: input.read,
      direction: input.direction ?? 'both',
      limit: MAX_KNOWLEDGE_EXPLORER_PAGE_LINKS + 1,
    });
  } catch (error) {
    if (error instanceof KnowledgeUnsupportedCapabilityError) return null;
    throw error;
  }
  const truncated = listed.length > MAX_KNOWLEDGE_EXPLORER_PAGE_LINKS;
  const edges = listed.slice(0, MAX_KNOWLEDGE_EXPLORER_PAGE_LINKS);
  const others = [
    ...new Set(edges.flatMap(edge => [edge.fromPageId, edge.toPageId]).filter(id => id !== input.pageId)),
  ];
  const pages: KnowledgePage[] = [];
  for (let start = 0; start < others.length; start += MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
    pages.push(
      ...(await store.getPages({ ids: others.slice(start, start + MAX_KNOWLEDGE_PAGE_LIST_LIMIT), read: input.read })),
    );
  }
  return { edges, pages: pages.map(page => scopedPage(page, input.read)), truncated };
}

/** Links in and out of some items on one timeline, with the pages at their other ends so a UI can name and place them. */
export interface KnowledgeItemLinks {
  items: KnowledgeItemLinkWindowItem[];
  /** The pages at the other ends of the items' links, other than the timeline itself, that `read` can reach. */
  pages: KnowledgePage[];
}

/**
 * The links in and out of up to 20 items on one readable timeline, by `[[page@item]]` in page or item
 * bodies, each item's share bounded as {@link KnowledgePageStore.listItemLinkWindow} describes. A link
 * counts only while `read` can reach both ends; an item a reader can't see is left out. Pass an item's
 * last ends as `after` to read on. Returns `null` when the store has no link index.
 */
export async function readKnowledgeItemLinks(
  store: KnowledgePageStore,
  input: Parameters<KnowledgePageStore['listItemLinkWindow']>[0],
): Promise<KnowledgeItemLinks | null> {
  let items: KnowledgeItemLinkWindowItem[];
  try {
    items = await store.listItemLinkWindow(input);
  } catch (error) {
    if (error instanceof KnowledgeUnsupportedCapabilityError) return null;
    throw error;
  }
  const others = [
    ...new Set(
      items
        .flatMap(item => [
          ...item.in.edges.map(edge => edge.from.pageId),
          ...item.out.edges.map(edge => edge.to.pageId),
        ])
        .filter(id => id !== input.pageId),
    ),
  ];
  const pages: KnowledgePage[] = [];
  for (let start = 0; start < others.length; start += MAX_KNOWLEDGE_PAGE_LIST_LIMIT) {
    pages.push(
      ...(await store.getPages({ ids: others.slice(start, start + MAX_KNOWLEDGE_PAGE_LIST_LIMIT), read: input.read })),
    );
  }
  return { items, pages: pages.map(page => scopedPage(page, input.read)) };
}
