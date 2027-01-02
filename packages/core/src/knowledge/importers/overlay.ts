import { randomUUID } from 'node:crypto';

import { checkPageRecordPlacement, knowledgePageKeyProblem } from '@internal/core/knowledge-compat';

import type { KnowledgeStorage } from '../../storage/domains/knowledge/base';
import { KnowledgeConflictError, KnowledgeNotFoundError } from '../../storage/domains/knowledge/base';
import type {
  KnowledgeImporterBindingRecord,
  KnowledgeImporterNodeRecord,
  KnowledgeImportersStorage,
} from '../../storage/domains/knowledge/importers';
import {
  KnowledgeMoveTooLargeError,
  KnowledgePageDepthError,
  KnowledgePageHasChildrenError,
  KnowledgePageKeyConflictError,
  MAX_KNOWLEDGE_MOVE_PAGES,
  knowledgeLimits,
  MAX_KNOWLEDGE_PAGE_DEPTH,
  assertKnowledgeNoteTextWithinBound,
  assertKnowledgePageDescriptionWithinBound,
  knowledgePositionBetween,
} from '../../storage/domains/knowledge/pages';
import type { KnowledgeNote, KnowledgePage, KnowledgePageWrite } from '../../storage/domains/knowledge/pages';
import { canRepairKnowledgeLinksInBatch } from '../links';
import { hasPageFacts } from '../page-record';
import { KnowledgeToolInputError } from '../tool-input-error';

/**
 * The working copy a batched importer flush decides over (batched-flush plan v3.1 §1). The sink's
 * rule code runs unchanged against {@link ImportOverlay.storage} and {@link ImportOverlay.importers}:
 * reads come from rows gathered in a few set-based queries and locked, writes are applied to the
 * working copy and kept, in call order, for one batched write after every op is decided.
 *
 * A read of something not gathered throws {@link KnowledgeImportNotGatheredError} and names it, so
 * the caller gathers it and decides again. A call the working copy can't model throws
 * {@link KnowledgeImportBatchUnsupportedError}, and the flush takes the per-op path instead.
 *
 * @internal
 */

/** The overlay was asked for a row it wasn't given. The caller gathers it and decides again. */
export class KnowledgeImportNotGatheredError extends Error {
  constructor(what: string) {
    super(`Not gathered for the batched import flush: ${what}`);
    this.name = 'KnowledgeImportNotGatheredError';
  }
}

/** The flush needs a call the overlay doesn't model: it falls back to the per-op path. */
/**
 * The gather read the rows once, its plan writing pages only in place, and the decide pass went to
 * create, move or delete a page anyway: one more pass reads them again under the lock.
 */
export class KnowledgeImportRereadRequiredError extends Error {
  constructor(what: string) {
    super(`The batched import flush needs its rows read again under the lock: ${what}`);
    this.name = 'KnowledgeImportRereadRequiredError';
  }
}

export class KnowledgeImportBatchUnsupportedError extends Error {
  constructor(readonly call: string) {
    super(`Not supported by the batched import flush: ${call}`);
    this.name = 'KnowledgeImportBatchUnsupportedError';
  }
}

const nodeKey = (bindingId: string, sourceId: string) => `${bindingId}\u0000${sourceId}`;
/** The key {@link ImportOverlayRows.paths} holds a scope path under. */
export const importPathKey = (scopeId: string, path: string[]) => JSON.stringify([scopeId, ...path]);
const pathKey = importPathKey;

/**
 * The key path of each live page whose whole chain to its scope is among `pages`, to that page: a
 * path a read chain already answers, with no `getPagesByPaths`. One key path has one live page.
 */
export function importChainPaths(
  pages: Map<string, KnowledgePage | null>,
  limit: number = MAX_KNOWLEDGE_PAGE_DEPTH,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const page of pages.values()) {
    if (!page || page.isScope) continue;
    const path: string[] = [];
    let at: KnowledgePage | null | undefined = page;
    while (at && !at.isScope) {
      if (at.key === undefined || at.deletedAt || at.mergedInto || path.length >= limit) {
        at = undefined;
        break;
      }
      path.unshift(at.key);
      at = at.parentId ? pages.get(at.parentId) : null;
    }
    if (at) out.set(pathKey(at.id, path), page.id);
  }
  return out;
}
const childKey = (parentId: string, key: string) => `${parentId}\u0000${key}`;
const byPosition = (a: KnowledgePage, b: KnowledgePage) =>
  a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
/** UTF-8 byte order, as the stores sort source IDs. */
const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** What a decide pass asked for and wasn't given. */
export interface ImportOverlayMissing {
  pages: Set<string>;
  nodes: Set<string>;
  nodesByPage: Set<string>;
  paths: Map<string, { scopeId: string; path: string[] }>;
  notes: Set<string>;
  positions: Set<string>;
  locks: Set<string>;
  /** Pages whose live children were asked for. */
  subtrees: Set<string>;
  /** Node keys (binding, target source ID) whose linking nodes were asked for. */
  linkTargets: Set<string>;
  /** Holds `bindings` once the binding list was asked for. */
  bindings: Set<string>;
}

export const emptyImportOverlayMissing = (): ImportOverlayMissing => ({
  pages: new Set(),
  nodes: new Set(),
  nodesByPage: new Set(),
  paths: new Map(),
  notes: new Set(),
  positions: new Set(),
  locks: new Set(),
  subtrees: new Set(),
  linkTargets: new Set(),
  bindings: new Set(),
});

/** Gathered rows. `null` means read and absent; a key not present was never read. */
export interface ImportOverlayRows {
  pages: Map<string, KnowledgePage | null>;
  nodes: Map<string, KnowledgeImporterNodeRecord | null>;
  /** Page id to node key, or null: read and no node maps the page. */
  nodesByPage: Map<string, string | null>;
  paths: Map<string, string | null>;
  notes: Map<string, KnowledgeNote[]>;
  /** Pages found at a path with no node: whether only this binding wrote what they hold now. */
  written: Map<string, boolean>;
  positions: Map<string, string | null>;
  locked: Set<string>;
  /** Pages whose live ordinary children are all among `pages`. */
  complete: Set<string>;
  /** Pages with more live descendants than a move may carry. */
  tooLarge: Set<string>;
  /** Node keys (binding, target source ID) whose linking nodes are all among `nodes`. */
  linkTargets: Set<string>;
  /** Node keys with more linking nodes than a gather reads. */
  tooManyLinkers: Set<string>;
  /** The binding list, once read. */
  bindings?: KnowledgeImporterBindingRecord[];
  /** The last plan wrote pages only in place. */
  inPlace?: boolean;
  /**
   * Read once: locking changed none of the pages, so the rows stand for pages written in place.
   * A create, move or delete needs them read again.
   */
  readOnce?: boolean;
}

export const emptyImportOverlayRows = (): ImportOverlayRows => ({
  pages: new Map(),
  nodes: new Map(),
  nodesByPage: new Map(),
  paths: new Map(),
  notes: new Map(),
  written: new Map(),
  positions: new Map(),
  locked: new Set(),
  complete: new Set(),
  tooLarge: new Set(),
  linkTargets: new Set(),
  tooManyLinkers: new Set(),
});

/** Store work run after the batched write, in call order, on the real transaction. */
export type ImportDeferredWork = (storage: KnowledgeStorage, importers: KnowledgeImportersStorage) => Promise<void>;
/** A link-index call the sink would make now: a page's body links, or the links to a page. */
export type ImportLinkWork =
  | { sync: KnowledgePage }
  | { refresh: KnowledgePage; withDescendants: boolean; formerNames?: string[] };

/** The binding and targets of a deferred mark, so back-to-back marks for one binding run as one. */
const markTargets = new WeakMap<ImportDeferredWork, { bindingId: string; targets: string[] }>();

interface WorkingState {
  rows: ImportOverlayRows;
  writes: KnowledgePageWrite[];
  /** Node keys saved or deleted by a decided op. */
  touched: Set<string>;
  /** Node marks and other bindings' state, before the node writes. */
  marks: ImportDeferredWork[];
  /** Link-index work, after every write. */
  links: ImportLinkWork[];
  /** Pages moved: a batch moves each page at most once. */
  moved: Set<string>;
  /** (parent, key) pairs a move left: a batch create can't take one. */
  freed: Set<string>;
  /** Parents whose last child a move or delete took away: their next position isn't known. */
  stalePositions: Set<string>;
}

const copyRows = (rows: ImportOverlayRows): ImportOverlayRows => ({
  pages: new Map(rows.pages),
  nodes: new Map(rows.nodes),
  nodesByPage: new Map(rows.nodesByPage),
  paths: new Map(rows.paths),
  notes: new Map(rows.notes),
  written: new Map(rows.written),
  positions: new Map(rows.positions),
  locked: new Set(rows.locked),
  complete: new Set(rows.complete),
  tooLarge: new Set(rows.tooLarge),
  linkTargets: new Set(rows.linkTargets),
  tooManyLinkers: new Set(rows.tooManyLinkers),
  ...(rows.bindings ? { bindings: rows.bindings } : {}),
  ...(rows.inPlace ? { inPlace: true } : {}),
  ...(rows.readOnce ? { readOnce: true } : {}),
});
const copyState = (state: WorkingState): WorkingState => ({
  rows: copyRows(state.rows),
  writes: [...state.writes],
  touched: new Set(state.touched),
  marks: [...state.marks],
  links: [...state.links],
  moved: new Set(state.moved),
  freed: new Set(state.freed),
  stalePositions: new Set(state.stalePositions),
});

/** Every method the given implementation lacks throws {@link KnowledgeImportBatchUnsupportedError}. */
function only<T extends object>(impl: Partial<T>, name: string): T {
  return new Proxy(impl as T, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      return () => {
        throw new KnowledgeImportBatchUnsupportedError(`${name}.${prop}`);
      };
    },
  });
}

export class ImportOverlay {
  readonly missing: ImportOverlayMissing = emptyImportOverlayMissing();
  #state: WorkingState;
  readonly storage: KnowledgeStorage;
  readonly importers: KnowledgeImportersStorage;

  constructor(
    base: ImportOverlayRows,
    now: () => Date = () => new Date(),
    readonly limits = knowledgeLimits({}),
    /** The real store's, when it saves the page records a batch carries; otherwise a typed page isn't batched. */
    private readonly typed?: ReturnType<KnowledgeStorage['getCapabilities']>,
  ) {
    this.#state = {
      rows: copyRows(base),
      writes: [],
      touched: new Set(),
      marks: [],
      links: [],
      moved: new Set(),
      freed: new Set(),
      stalePositions: new Set(),
    };
    this.storage = this.#storage(now);
    this.importers = this.#importers();
  }

  /** Whether only this binding wrote what the page holds; undefined when it wasn't read. */
  writtenOnly(pageId: string): boolean | undefined {
    return this.#state.rows.written.get(pageId);
  }

  get writes(): KnowledgePageWrite[] {
    return this.#state.writes;
  }
  get marks(): ImportDeferredWork[] {
    return this.#state.marks;
  }
  get links(): ImportLinkWork[] {
    return this.#state.links;
  }

  /** Link-index work the sink would run now; it runs, in one batch, after the batched write instead. */
  deferLinks(...work: ImportLinkWork[]): void {
    this.#state.links.push(...work);
  }

  /** The node writes decided: each touched node's last record, or a delete when it ends up gone. */
  nodeWrites(base: ImportOverlayRows): {
    deletes: { bindingId: string; sourceId: string }[];
    saves: Omit<KnowledgeImporterNodeRecord, 'updatedAt'>[];
  } {
    const deletes: { bindingId: string; sourceId: string }[] = [];
    const saves: Omit<KnowledgeImporterNodeRecord, 'updatedAt'>[] = [];
    for (const key of this.#state.touched) {
      const node = this.#state.rows.nodes.get(key);
      if (node) {
        const { updatedAt: _updatedAt, ...record } = node;
        saves.push(record);
      } else if (base.nodes.get(key)) {
        const [bindingId, sourceId] = key.split('\u0000') as [string, string];
        deletes.push({ bindingId, sourceId });
      }
    }
    return { deletes, saves };
  }

  #page(id: string): KnowledgePage | null {
    const { pages } = this.#state.rows;
    if (!pages.has(id)) {
      this.missing.pages.add(id);
      throw new KnowledgeImportNotGatheredError(`page ${id}`);
    }
    return pages.get(id)!;
  }
  #livePage(id: string): KnowledgePage {
    const page = this.#page(id);
    if (!page || page.deletedAt || page.mergedInto) throw new KnowledgeNotFoundError('page', id);
    return page;
  }
  /** Levels below the home scope, from the working copy's chain. */
  #depth(page: KnowledgePage): number {
    let depth = 0;
    let at: KnowledgePage | null = page;
    while (at && !at.isScope) {
      depth++;
      at = at.parentId ? this.#page(at.parentId) : null;
    }
    return depth;
  }
  /** The page's key path from its scope, or null when the chain doesn't reach one. */
  #keys(page: KnowledgePage): { scopeId: string; path: string[] } | null {
    const path: string[] = [];
    let at: KnowledgePage | null = page;
    while (at && !at.isScope) {
      if (at.key === undefined || at.deletedAt || at.mergedInto) return null;
      path.unshift(at.key);
      at = at.parentId ? this.#page(at.parentId) : null;
    }
    return at ? { scopeId: at.id, path } : null;
  }
  /**
   * Live ordinary children by parent, sorted by position: built on first use, dropped on each page
   * write, and keyed by the pages map, which a rolled-back transaction replaces.
   */
  #childIndex: { pages: Map<string, KnowledgePage | null>; byParent: Map<string, KnowledgePage[]> } | undefined;
  #setPage(id: string, page: KnowledgePage): void {
    this.#state.rows.pages.set(id, page);
    this.#childIndex = undefined;
    this.#chainPaths = undefined;
  }
  /** {@link importChainPaths} of the working copy, kept like the child index. */
  #chainPaths: { pages: Map<string, KnowledgePage | null>; byPath: Map<string, string> } | undefined;
  #pathFromChains(key: string): string | undefined {
    const { pages } = this.#state.rows;
    if (this.#chainPaths?.pages !== pages)
      this.#chainPaths = { pages, byPath: importChainPaths(pages, this.limits.pageDepth) };
    return this.#chainPaths.byPath.get(key);
  }
  /** Live ordinary children by position, once gathered. */
  #children(parentId: string): KnowledgePage[] {
    const { pages, complete } = this.#state.rows;
    if (!complete.has(parentId)) {
      this.missing.subtrees.add(parentId);
      throw new KnowledgeImportNotGatheredError(`children of ${parentId}`);
    }
    if (this.#childIndex?.pages !== pages) {
      const byParent = new Map<string, KnowledgePage[]>();
      for (const page of pages.values()) {
        if (!page || !page.parentId || page.isScope || page.deletedAt) continue;
        const siblings = byParent.get(page.parentId);
        if (siblings) siblings.push(page);
        else byParent.set(page.parentId, [page]);
      }
      for (const siblings of byParent.values()) siblings.sort(byPosition);
      this.#childIndex = { pages, byParent };
    }
    return [...(this.#childIndex.byParent.get(parentId) ?? [])];
  }
  /** The next position under a parent, as `createPage` and `movePage` would place a page. */
  #nextPosition(parentId: string): string {
    const { positions, complete } = this.#state.rows;
    if (this.#state.stalePositions.has(parentId)) {
      // Its last child left: the one before it is last now, known only when all its children are held.
      if (!complete.has(parentId)) {
        throw new KnowledgeImportBatchUnsupportedError('a position under a parent its last child left');
      }
      return knowledgePositionBetween(this.#children(parentId).at(-1)?.position);
    }
    if (!positions.has(parentId)) {
      this.missing.positions.add(parentId);
      throw new KnowledgeImportNotGatheredError(`last child position of ${parentId}`);
    }
    return knowledgePositionBetween(positions.get(parentId) ?? undefined);
  }
  /** A page left `parentId`: its next position is still the gathered one unless it was the last child. */
  #left(parentId: string | null, position: string) {
    if (!parentId) return;
    const last = this.#state.rows.positions.get(parentId);
    if (last === undefined || last === position) this.#state.stalePositions.add(parentId);
  }
  /** Points the path map at where `pages` are now; `before` holds their old paths. */
  #repath(pages: KnowledgePage[], before: ({ scopeId: string; path: string[] } | null)[]) {
    const { paths } = this.#state.rows;
    const ids = new Set(pages.map(page => page.id));
    for (const [key, id] of paths) if (id && ids.has(id)) paths.set(key, null);
    for (const old of before) if (old) paths.set(pathKey(old.scopeId, old.path), null);
    for (const page of pages) {
      const keys = this.#rowKeys(page);
      if (keys) paths.set(pathKey(keys.scopeId, keys.path), page.id);
    }
  }
  /** {@link #keys} on the working copy's current row. */
  #rowKeys(page: KnowledgePage) {
    return this.#keys(this.#state.rows.pages.get(page.id) ?? page);
  }

  #node(key: string): KnowledgeImporterNodeRecord | null {
    const { nodes } = this.#state.rows;
    if (!nodes.has(key)) {
      this.missing.nodes.add(key);
      throw new KnowledgeImportNotGatheredError(`node ${key}`);
    }
    return nodes.get(key)!;
  }
  #setNode(key: string, node: KnowledgeImporterNodeRecord | null) {
    const { nodes, nodesByPage } = this.#state.rows;
    const before = nodes.get(key);
    if (before && nodesByPage.get(before.pageId) === key) nodesByPage.set(before.pageId, null);
    nodes.set(key, node);
    if (node) nodesByPage.set(node.pageId, key);
    this.#state.touched.add(key);
  }

  #storage(now: () => Date): KnowledgeStorage {
    const rows = () => this.#state.rows;
    const impl: Partial<KnowledgeStorage> = {
      knowledgeLimits: this.limits,
      ...(this.typed ? { getCapabilities: () => this.typed! } : {}),
      lockStructure: async () => {},
      transaction: async <T>(fn: (tx: KnowledgeStorage) => Promise<T>): Promise<T> => {
        const saved = copyState(this.#state);
        try {
          return await fn(this.storage);
        } catch (error) {
          this.#state = saved;
          throw error;
        }
      },
      getPage: async ({ id }) => this.#page(id),
      getPageParents: async ({ parentId }) => {
        const parents: KnowledgePage[] = [];
        let id: string | null = parentId;
        while (id && parents.length <= this.limits.pageDepth) {
          const page = this.#page(id);
          if (!page) break;
          parents.push(page);
          id = page.parentId;
        }
        return parents;
      },
      getPageByPath: async ({ scopeId, path }) => {
        if (path.length === 0) return null;
        const key = pathKey(scopeId, path);
        if (!rows().paths.has(key)) {
          // A page whose chain was read is at its key path; the pages are locked, so it stays there.
          const id = this.#pathFromChains(key);
          if (id) return this.#page(id);
          this.missing.paths.set(key, { scopeId, path });
          throw new KnowledgeImportNotGatheredError(`path ${key}`);
        }
        const id = rows().paths.get(key);
        return id ? this.#page(id) : null;
      },
      lockPages: async ids => {
        const unlocked = ids.filter(id => !rows().locked.has(id));
        if (unlocked.length) {
          for (const id of unlocked) this.missing.locks.add(id);
          throw new KnowledgeImportNotGatheredError(`locks ${unlocked.join(', ')}`);
        }
        return [];
      },
      listNotes: async ({ pageId }) => {
        if (!rows().notes.has(pageId)) {
          this.missing.notes.add(pageId);
          throw new KnowledgeImportNotGatheredError(`notes of ${pageId}`);
        }
        return {
          notes: rows()
            .notes.get(pageId)!
            .filter(note => !note.deletedAt),
        };
      },
      createPage: async input => {
        if (rows().readOnce) throw new KnowledgeImportRereadRequiredError('createPage');
        if (input.id !== undefined || input.position !== undefined) {
          throw new KnowledgeImportBatchUnsupportedError('createPage with id or position');
        }
        if (!input.name.trim())
          throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_NAME_REQUIRED', 'Knowledge page name must not be empty');
        assertKnowledgePageDescriptionWithinBound(input.description || undefined);
        const parent = this.#livePage(input.parentId);
        if (!this.typed && (input.record || parent.requireStrictPages))
          throw new KnowledgeImportBatchUnsupportedError('structured create');
        checkPageRecordPlacement(input.record, parent);
        const scopeId = parent.isScope ? parent.id : parent.scopeId;
        const id = randomUUID();
        const depth = this.#depth(parent) + 1;
        if (depth > this.limits.pageDepth) throw new KnowledgePageDepthError(id, this.limits.pageDepth);
        let path: string[] | null = null;
        if (input.key !== undefined) {
          const problem = knowledgePageKeyProblem(input.key);
          if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
          const parentKeys = parent.isScope ? { scopeId: parent.id, path: [] } : this.#keys(parent);
          if (!parentKeys) throw new KnowledgeImportBatchUnsupportedError('createPage under a broken chain');
          path = [...parentKeys.path, input.key];
          const taken = await impl.getPageByPath!({ scopeId, path, read: 'all' });
          if (taken) throw new KnowledgePageKeyConflictError(input.key, parent.id);
        }
        if (input.key !== undefined && this.#state.freed.has(childKey(parent.id, input.key))) {
          throw new KnowledgeImportBatchUnsupportedError('createPage at a key a move left');
        }
        const position = this.#nextPosition(parent.id);
        const at = now();
        const page: KnowledgePage = {
          id,
          scopeId,
          parentId: parent.id,
          isScope: false,
          ...(input.key !== undefined ? { key: input.key } : {}),
          position,
          name: input.name,
          ...(input.description ? { description: input.description } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          version: 1,
          createdBy: structuredClone(input.provenance),
          updatedBy: structuredClone(input.provenance),
          createdAt: at,
          updatedAt: at,
          ...(input.occurredAt ? { occurredAt: new Date(input.occurredAt) } : {}),
          ...structuredClone(input.record),
        };
        const state = rows();
        this.#setPage(id, page);
        state.positions.set(parent.id, position);
        state.positions.set(id, null);
        state.notes.set(id, []);
        state.nodesByPage.set(id, null);
        state.locked.add(id);
        state.complete.add(id);
        if (path) state.paths.set(pathKey(scopeId, path), id);
        this.#state.writes.push({
          op: 'create',
          id,
          scopeId,
          parentId: parent.id,
          ...(input.key !== undefined ? { key: input.key } : {}),
          name: input.name,
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          position,
          depth,
          ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
          provenance: input.provenance,
          ...(input.record ? { record: input.record } : {}),
        });
        return structuredClone(page);
      },
      updatePage: async input => {
        const page = this.#livePage(input.id);
        if (!this.typed && (input.record || hasPageFacts(page)))
          throw new KnowledgeImportBatchUnsupportedError('structured update');
        if (input.record || hasPageFacts(page))
          checkPageRecordPlacement(
            input.record,
            page.parentId ? this.#livePage(page.parentId) : undefined,
            page,
            input.rewrite,
          );
        if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(page.id);
        if (input.name !== undefined && !input.name.trim())
          throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_NAME_REQUIRED', 'Knowledge page name must not be empty');
        assertKnowledgePageDescriptionWithinBound(input.description || undefined);
        const next: KnowledgePage = {
          ...page,
          ...structuredClone(input.record),
          version: page.version + 1,
          updatedBy: structuredClone(input.provenance),
        };
        if (input.rewrite && input.record?.type === undefined) delete next.type;
        next.updatedAt = now();
        if (input.name !== undefined) next.name = input.name;
        if (input.description !== undefined) {
          if (input.description) next.description = input.description;
          else delete next.description;
        }
        if (input.body !== undefined) next.body = input.body;
        if (input.occurredAt) next.occurredAt = new Date(input.occurredAt);
        else if (input.occurredAt === null) delete next.occurredAt;
        this.#setPage(page.id, next);
        this.#state.writes.push({
          op: 'update',
          ...(input.rewrite && { rewrite: true }),
          id: page.id,
          scopeId: page.scopeId,
          expectedVersion: input.expectedVersion,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.occurredAt !== undefined ? { occurredAt: input.occurredAt } : {}),
          provenance: input.provenance,
          ...(input.record ? { record: input.record } : {}),
        });
        return structuredClone(next);
      },
      listChildPages: async ({ parentId, read, cursor, limit }) => {
        if (read !== 'all') throw new KnowledgeImportBatchUnsupportedError('listChildPages with a read scope');
        const children = this.#children(parentId);
        const start = cursor ? Number(cursor) : 0;
        const end = limit === undefined ? children.length : start + limit;
        return {
          pages: children.slice(start, end).map(page => structuredClone(page)),
          ...(end < children.length ? { nextCursor: String(end) } : {}),
        };
      },
      countChildPages: async ({ parentIds, read }) => {
        if (read !== 'all') throw new KnowledgeImportBatchUnsupportedError('countChildPages with a read scope');
        return Object.fromEntries(parentIds.map(id => [id, this.#children(id).length]));
      },
      lockSubtree: async rootId => {
        if (rows().tooLarge.has(rootId)) throw new KnowledgeMoveTooLargeError(rootId, MAX_KNOWLEDGE_MOVE_PAGES + 1);
        const ids: string[] = [];
        const parents = [rootId];
        while (parents.length) {
          for (const child of this.#children(parents.shift()!)) {
            ids.push(child.id);
            parents.push(child.id);
          }
          if (ids.length >= MAX_KNOWLEDGE_MOVE_PAGES) throw new KnowledgeMoveTooLargeError(rootId, ids.length + 1);
        }
        const unlocked = ids.filter(id => !rows().locked.has(id));
        if (unlocked.length) {
          for (const id of unlocked) this.missing.locks.add(id);
          throw new KnowledgeImportNotGatheredError(`locks ${unlocked.join(', ')}`);
        }
        return ids;
      },
      movePage: async input => {
        if (rows().readOnce) throw new KnowledgeImportRereadRequiredError('movePage');
        if (input.position !== undefined) throw new KnowledgeImportBatchUnsupportedError('movePage with a position');
        const page = this.#livePage(input.id);
        if (page.isScope)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_SCOPE_PAGE_FIXED',
            `Knowledge scope page ${page.id} can't be moved`,
          );
        if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(page.id);
        const parent = this.#livePage(input.parentId);
        if (!this.typed && (input.record || parent.requireStrictPages || hasPageFacts(page)))
          throw new KnowledgeImportBatchUnsupportedError('structured move');
        checkPageRecordPlacement(input.record, parent, page);
        // As the stores check it: the live subtree (relative depths), its size and depth, the key.
        const subtree: { page: KnowledgePage; depth: number }[] = [];
        const visit = (at: KnowledgePage, depth: number) => {
          subtree.push({ page: at, depth });
          for (const child of this.#children(at.id)) visit(child, depth + 1);
        };
        visit(page, 0);
        if (subtree.some(entry => entry.page.id === parent.id)) {
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_PAGE_MOVE_CYCLE',
            `Knowledge page ${page.id} can't move under itself or its own subtree`,
          );
        }
        if (subtree.length > MAX_KNOWLEDGE_MOVE_PAGES) throw new KnowledgeMoveTooLargeError(page.id, subtree.length);
        const parentDepth = parent.isScope ? 0 : this.#depth(parent);
        if (parentDepth + 1 + Math.max(...subtree.map(entry => entry.depth)) > this.limits.pageDepth) {
          throw new KnowledgePageDepthError(page.id, this.limits.pageDepth);
        }
        // An importer moves its pages within its target's scope; across scopes the subtree's rows change too.
        const scopeId = parent.isScope ? parent.id : parent.scopeId;
        if (scopeId !== page.scopeId) throw new KnowledgeImportBatchUnsupportedError('movePage across scopes');
        // A re-keying move (path placement) takes the new key; as the stores do, the subtree's own
        // keys stay and their paths follow.
        const key = input.key ?? page.key;
        if (input.key !== undefined) {
          const problem = knowledgePageKeyProblem(input.key);
          // Not a batch fallback on purpose: path keys arrive escaped and P1's host validation refuses a
          // bad one before the save, so a bad key here is a bug, and the store would throw the same.
          if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
        }
        if (key !== undefined) {
          const parentKeys = parent.isScope ? { scopeId: parent.id, path: [] } : this.#keys(parent);
          if (!parentKeys) throw new KnowledgeImportBatchUnsupportedError('movePage under a broken chain');
          const clash = await impl.getPageByPath!({ scopeId, path: [...parentKeys.path, key], read: 'all' });
          if (clash && clash.id !== page.id) throw new KnowledgePageKeyConflictError(key, parent.id);
        }
        if (this.#state.moved.has(page.id)) throw new KnowledgeImportBatchUnsupportedError('a second move of a page');
        const position = this.#nextPosition(parent.id);
        const before = subtree.map(entry => this.#keys(entry.page));
        const at = now();
        const moved: KnowledgePage = {
          ...page,
          ...(key !== undefined ? { key } : {}),
          parentId: parent.id,
          position,
          version: page.version + 1,
          updatedBy: structuredClone(input.provenance),
          updatedAt: at,
        };
        const state = rows();
        this.#setPage(page.id, moved);
        state.positions.set(parent.id, position);
        this.#left(page.parentId, page.position);
        if (page.parentId && page.key !== undefined) this.#state.freed.add(childKey(page.parentId, page.key));
        this.#state.moved.add(page.id);
        this.#repath(
          subtree.map(entry => state.pages.get(entry.page.id)!),
          before,
        );
        this.#state.writes.push({
          op: 'move',
          id: page.id,
          fromScopeId: page.scopeId,
          expectedVersion: input.expectedVersion,
          parentId: parent.id,
          ...(input.key !== undefined ? { key: input.key } : {}),
          scopeId,
          depth: parentDepth + 1,
          position,
          provenance: input.provenance,
          ...(input.record ? { record: input.record } : {}),
        });
        return structuredClone(moved);
      },
      deletePage: async input => {
        if (rows().readOnce) throw new KnowledgeImportRereadRequiredError('deletePage');
        const page = this.#livePage(input.id);
        if (page.isScope)
          throw new KnowledgeToolInputError(
            'KNOWLEDGE_SCOPE_PAGE_FIXED',
            `Knowledge scope page ${page.id} can't be deleted`,
          );
        if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(page.id);
        if (this.#children(page.id).length) throw new KnowledgePageHasChildrenError(page.id);
        const at = now();
        // Moving a target can rewrite links on a page removed later in this flush.
        if (
          this.#state.writes.some(
            write => (write.op === 'update' || write.op === 'move' || write.op === 'create') && write.id === page.id,
          )
        )
          throw new KnowledgeImportBatchUnsupportedError(DELETE_AFTER_WRITE);
        const deleted: KnowledgePage = {
          ...page,
          deletedAt: at,
          deletedBy: input.deletedBy,
          version: page.version + 1,
          updatedAt: at,
        };
        this.#setPage(page.id, deleted);
        this.#left(page.parentId, page.position);
        for (const [key, id] of rows().paths) if (id === page.id) rows().paths.set(key, null);
        this.#state.writes.push({
          op: 'delete',
          id: page.id,
          scopeId: page.scopeId,
          expectedVersion: input.expectedVersion,
          deletedBy: input.deletedBy,
        });
        return structuredClone(deleted);
      },
      addNote: async input => {
        const page = this.#livePage(input.pageId);
        assertKnowledgeNoteTextWithinBound(input.text);
        if (input.mentions.length) throw new KnowledgeImportBatchUnsupportedError('addNote with mentions');
        const notes = this.#notesOf(page.id);
        const id = input.id ?? randomUUID();
        if (notes.some(note => note.id === id)) throw new KnowledgeConflictError(id);
        const at = now();
        const note: KnowledgeNote = {
          id,
          pageId: page.id,
          text: input.text,
          ...(input.when ? { when: new Date(input.when) } : {}),
          stampScopeIds: [...new Set(input.stampScopeIds)],
          mentions: [],
          provenance: structuredClone(input.provenance),
          version: 1,
          createdAt: at,
          updatedAt: at,
        };
        rows().notes.set(page.id, [...notes, note]);
        this.#state.writes.push({
          op: 'add-note',
          id,
          pageId: page.id,
          scopeId: page.scopeId,
          text: input.text,
          ...(input.when ? { when: input.when } : {}),
          stampScopeIds: input.stampScopeIds,
          mentions: [],
          provenance: input.provenance,
        });
        return structuredClone(note);
      },
      removeNote: async input => {
        for (const [pageId, notes] of rows().notes) {
          const note = notes.find(each => each.id === input.id);
          if (!note) continue;
          if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
          // A batch holds one write per note (`applyPageWrites`).
          if (this.#state.writes.some(write => write.op === 'add-note' && write.id === input.id)) {
            throw new KnowledgeImportBatchUnsupportedError('removeNote of a note this flush added');
          }
          const page = this.#livePage(pageId);
          const at = now();
          const removed: KnowledgeNote = {
            ...note,
            deletedAt: at,
            deletedBy: input.deletedBy,
            version: note.version + 1,
            updatedAt: at,
          };
          rows().notes.set(
            pageId,
            notes.map(each => (each.id === input.id ? removed : each)),
          );
          this.#state.writes.push({
            op: 'remove-note',
            id: input.id,
            pageId,
            scopeId: page.scopeId,
            deletedBy: input.deletedBy,
            provenance: input.provenance,
          });
          return structuredClone(removed);
        }
        throw new KnowledgeImportBatchUnsupportedError('removeNote of a note not gathered');
      },
    };
    return only<KnowledgeStorage>(impl, 'storage');
  }

  #notesOf(pageId: string): KnowledgeNote[] {
    const { notes } = this.#state.rows;
    if (!notes.has(pageId)) {
      this.missing.notes.add(pageId);
      throw new KnowledgeImportNotGatheredError(`notes of ${pageId}`);
    }
    return notes.get(pageId)!;
  }

  #importers(): KnowledgeImportersStorage {
    const rows = () => this.#state.rows;
    const impl: Partial<KnowledgeImportersStorage> = {
      getNode: async (bindingId, sourceId) => structuredClone(this.#node(nodeKey(bindingId, sourceId))),
      getNodes: async (bindingId, sourceIds) => {
        const nodes: KnowledgeImporterNodeRecord[] = [];
        const unread = [...new Set(sourceIds)].filter(sourceId => !rows().nodes.has(nodeKey(bindingId, sourceId)));
        if (unread.length) {
          for (const sourceId of unread) this.missing.nodes.add(nodeKey(bindingId, sourceId));
          throw new KnowledgeImportNotGatheredError(`nodes ${unread.join(', ')}`);
        }
        for (const sourceId of new Set(sourceIds)) {
          const node = rows().nodes.get(nodeKey(bindingId, sourceId));
          if (node) nodes.push(structuredClone(node));
        }
        return nodes;
      },
      getNodeByPage: async pageId => {
        if (!rows().nodesByPage.has(pageId)) {
          this.missing.nodesByPage.add(pageId);
          throw new KnowledgeImportNotGatheredError(`node of page ${pageId}`);
        }
        const key = rows().nodesByPage.get(pageId);
        return key ? structuredClone(this.#node(key)) : null;
      },
      getNodesByPages: async pageIds => {
        const unread = [...new Set(pageIds)].filter(pageId => !rows().nodesByPage.has(pageId));
        if (unread.length) {
          for (const pageId of unread) this.missing.nodesByPage.add(pageId);
          throw new KnowledgeImportNotGatheredError(`nodes of pages ${unread.join(', ')}`);
        }
        return [...new Set(pageIds)].flatMap(pageId => {
          const node = rows().nodesByPage.get(pageId) ? this.#node(rows().nodesByPage.get(pageId)!) : null;
          return node ? [structuredClone(node)] : [];
        });
      },
      saveNode: async node => {
        const key = nodeKey(node.bindingId, node.sourceId);
        const mapped = rows().nodesByPage.get(node.pageId);
        if (mapped === undefined) {
          this.missing.nodesByPage.add(node.pageId);
          throw new KnowledgeImportNotGatheredError(`node of page ${node.pageId}`);
        }
        // As the stores: a page already mapped to another node throws.
        if (mapped && mapped !== key) throw new KnowledgeImportBatchUnsupportedError('saveNode onto a mapped page');
        this.#setNode(key, { ...structuredClone(node), updatedAt: new Date() } as KnowledgeImporterNodeRecord);
      },
      deleteNode: async (bindingId, sourceId) => {
        const key = nodeKey(bindingId, sourceId);
        this.#node(key);
        this.#setNode(key, null);
      },
      markLinkingNodesUnsettled: async (bindingId, targetSourceIds) => {
        const targets = new Set(targetSourceIds);
        // The stores mark every linking row, gathered or not; the working copy mirrors it on the
        // rows it holds so a later op that saves one of them keeps the mark.
        for (const [key, node] of rows().nodes) {
          if (node && node.bindingId === bindingId && node.links.some(link => targets.has(link.sourceId))) {
            rows().nodes.set(key, { ...node, unsettled: true });
          }
        }
        // Marks are idempotent: one straight after another for the same binding marks their union.
        const marks = this.#state.marks;
        const last = marks.at(-1);
        const prior = last && markTargets.get(last);
        const all =
          prior?.bindingId === bindingId ? [...new Set([...prior.targets, ...targetSourceIds])] : [...targetSourceIds];
        if (prior?.bindingId === bindingId) marks.pop();
        const mark: ImportDeferredWork = (_, importers) => importers.markLinkingNodesUnsettled(bindingId, all);
        markTargets.set(mark, { bindingId, targets: all });
        marks.push(mark);
      },
      setState: async (bindingId, state) => {
        this.#state.marks.push((_, importers) => importers.setState(bindingId, state));
      },
      listLinkingNodes: async (bindingId, targetSourceIds, options = {}) => {
        const keys = [...new Set(targetSourceIds)].map(sourceId => nodeKey(bindingId, sourceId));
        if (keys.some(key => rows().tooManyLinkers.has(key))) {
          throw new KnowledgeImportBatchUnsupportedError(LINKING_NODES_OVERFLOW);
        }
        const unread = keys.filter(key => !rows().linkTargets.has(key));
        if (unread.length) {
          for (const key of unread) this.missing.linkTargets.add(key);
          throw new KnowledgeImportNotGatheredError(`linking nodes of ${unread.join(', ')}`);
        }
        // Every node that links to them is held, so the working copy's nodes answer as the store would.
        const targets = new Set(targetSourceIds);
        const ids = [...rows().nodes.values()]
          .filter(
            (node): node is KnowledgeImporterNodeRecord =>
              !!node && node.bindingId === bindingId && node.links.some(link => targets.has(link.sourceId)),
          )
          .map(node => node.sourceId)
          .filter(id => options.after === undefined || byteOrder(id, options.after) > 0)
          .sort(byteOrder);
        const limit = options.limit ?? 500;
        const items = ids.slice(0, limit);
        return { items, next: ids.length > limit ? items[items.length - 1]! : null };
      },
      listBindings: async () => {
        const { bindings } = rows();
        if (!bindings) {
          this.missing.bindings.add('bindings');
          throw new KnowledgeImportNotGatheredError('bindings');
        }
        return structuredClone(bindings);
      },
    };
    return only<KnowledgeImportersStorage>(impl, 'importers');
  }
}

/** What a gather reads beyond the nodes and pages it is seeded with. */
export interface ImportGatherPlan {
  paths: { scopeId: string; path: string[] }[];
  /** Pages a new child may be created under. */
  positions: string[];
  /** Pages whose kept-body notes may be read. */
  notes: string[];
  /**
   * Pages whose node is read and nothing else: the folder whose holder an in-place path item's
   * parent source is. Unlike a page found at a path, its notes and children aren't read.
   */
  holders?: string[];
  /** Pages that may move or be removed: their subtrees are read. */
  subtrees: string[];
  /**
   * Every op writes a live page already where it goes, nothing is created, moved, taken over or
   * removed: a lock that finds the same pages at the same versions needs no second read.
   */
  inPlace?: boolean;
  /** This binding's source IDs whose linking nodes may be listed. */
  linkTargets: string[];
  /** The binding list may be read. */
  bindings: boolean;
}

export interface ImportGatherInput {
  storage: KnowledgeStorage;
  importers: KnowledgeImportersStorage;
  bindingId: string;
  /** This binding's items to read nodes for. */
  sourceIds: Iterable<string>;
  /** Pages to read with their ancestors. */
  pageIds: Iterable<string>;
  /** Called once nodes and page chains are read: the paths, parents and notes the ops will need. */
  plan: (rows: ImportOverlayRows) => ImportGatherPlan;
  /** Which of these pages, given with their live notes, only this binding has written. Left out where the store has no set-based read for it. */
  writtenOnly?: (notes: Map<string, KnowledgeNote[]>) => Promise<Set<string>>;
  /** Asked for and not given in an earlier decide pass. */
  missing?: ImportOverlayMissing;
}

/** True when the stores implement every set-based method the batched flush needs. */
export function canBatchImportFlush(storage: KnowledgeStorage, importers: KnowledgeImportersStorage): boolean {
  return !!(
    storage.getPageChains &&
    storage.getPagesByPaths &&
    storage.getLastChildPositions &&
    storage.listNotesByPages &&
    storage.getPageSubtrees &&
    storage.applyPageWrites &&
    canRepairKnowledgeLinksInBatch(storage) &&
    importers.getNodes &&
    importers.getNodesByPages &&
    importers.writeNodes
  );
}

async function readImportRows(input: ImportGatherInput): Promise<ImportOverlayRows> {
  const { storage, importers, bindingId, missing } = input;
  const rows = emptyImportOverlayRows();
  const sourceIds = new Set(input.sourceIds);
  for (const key of missing?.nodes ?? []) {
    const [binding, sourceId] = key.split('\u0000') as [string, string];
    if (binding === bindingId) sourceIds.add(sourceId);
  }
  const nodes = sourceIds.size ? await importers.getNodes!(bindingId, [...sourceIds]) : [];
  for (const sourceId of sourceIds) rows.nodes.set(nodeKey(bindingId, sourceId), null);
  for (const node of nodes) {
    rows.nodes.set(nodeKey(node.bindingId, node.sourceId), node);
    rows.nodesByPage.set(node.pageId, nodeKey(node.bindingId, node.sourceId));
  }

  const addChains = async (ids: Set<string>) => {
    const wanted = [...ids].filter(id => !rows.pages.has(id));
    if (!wanted.length) return;
    const chains = await storage.getPageChains!({ ids: wanted, read: 'all' });
    for (const id of wanted) {
      const chain = chains[id] ?? [];
      if (!chain.length) rows.pages.set(id, null);
      for (const page of chain) rows.pages.set(page.id, page);
      const last = chain.at(-1);
      // The chain stopped at a row that isn't there; one cut at the depth limit says nothing more.
      if (last?.parentId && chain.length <= knowledgeLimits(storage).pageDepth && !rows.pages.has(last.parentId)) {
        rows.pages.set(last.parentId, null);
      }
    }
  };
  await addChains(
    new Set([
      ...input.pageIds,
      ...nodes.map(node => node.pageId),
      ...(missing?.pages ?? []),
      ...(missing?.locks ?? []),
    ]),
  );

  // What the ops need, planned again from what each stage read: a path item's folders are found by
  // path, the page at its path has children, and those children's keys give more paths to read.
  let plan = input.plan(rows);
  const carried: string[] = [];
  let held: string[] = [];
  // The last plan saw every row the stages read: only then does its inPlace hold.
  let settled = false;
  for (let stage = 0; stage < GATHER_PLAN_STAGES; stage++) {
    if (stage) plan = input.plan(rows);
    const before = rows.pages.size + rows.paths.size + rows.complete.size;
    // Subtrees of pages that may move or be removed, with the nodes on them, and this binding's nodes
    // that link into them: what a move or removal reads, rewrites and marks.
    const roots = [...new Set([...plan.subtrees, ...(stage ? [] : (missing?.subtrees ?? []))])].filter(
      id => !rows.complete.has(id) && !rows.tooLarge.has(id),
    );
    if (roots.length) {
      const subtrees = await storage.getPageSubtrees!({ rootIds: roots, limit: MAX_KNOWLEDGE_MOVE_PAGES - 1 });
      for (const root of roots) {
        const pages = subtrees[root];
        if (!pages) {
          rows.tooLarge.add(root);
          continue;
        }
        rows.complete.add(root);
        for (const page of pages) {
          rows.pages.set(page.id, page);
          rows.complete.add(page.id);
          carried.push(page.id);
        }
      }
      const unmapped = carried.filter(id => !rows.nodesByPage.has(id));
      if (unmapped.length) {
        for (const id of unmapped) rows.nodesByPage.set(id, null);
        for (const node of await importers.getNodesByPages!(unmapped)) {
          const key = nodeKey(node.bindingId, node.sourceId);
          rows.nodes.set(key, node);
          rows.nodesByPage.set(node.pageId, key);
        }
      }
    }
    const paths = new Map(plan.paths.map(each => [pathKey(each.scopeId, each.path), each]));
    if (!stage) for (const [key, each] of missing?.paths ?? []) paths.set(key, each);
    for (const key of [...paths.keys()]) if (rows.paths.has(key)) paths.delete(key);
    const byScope = new Map<string, { key: string; path: string[] }[]>();
    for (const [key, { scopeId, path }] of paths) {
      if (path.length === 0) continue;
      byScope.set(scopeId, [...(byScope.get(scopeId) ?? []), { key, path }]);
    }
    for (const [scopeId, entries] of byScope) {
      const found = await storage.getPagesByPaths!({ scopeId, paths: entries.map(each => each.path), read: 'all' });
      entries.forEach((each, i) => {
        const page = found[i] ?? null;
        rows.paths.set(each.key, page?.id ?? null);
        if (page && !rows.pages.has(page.id)) rows.pages.set(page.id, page);
      });
    }
    // A page found at a path may have a parent not read yet; its chain is read for the key path.
    held = [...rows.paths.values()].filter((id): id is string => !!id);
    await addChains(new Set(held.map(id => rows.pages.get(id)?.parentId).filter((id): id is string => !!id)));

    const byPage = [
      ...new Set(
        [...held, ...(plan.holders ?? []), ...(stage ? [] : (missing?.nodesByPage ?? []))].filter(
          id => !rows.nodesByPage.has(id),
        ),
      ),
    ];
    if (byPage.length) {
      for (const id of byPage) rows.nodesByPage.set(id, null);
      for (const node of await importers.getNodesByPages!(byPage)) {
        const key = nodeKey(node.bindingId, node.sourceId);
        rows.nodes.set(key, node);
        rows.nodesByPage.set(node.pageId, key);
      }
    }

    if (rows.pages.size + rows.paths.size + rows.complete.size === before) {
      settled = true;
      break;
    }
  }
  const targets = new Set(plan.linkTargets);
  for (const id of carried) {
    const key = rows.nodesByPage.get(id);
    const node = key ? rows.nodes.get(key) : null;
    if (node?.bindingId === bindingId) targets.add(node.sourceId);
  }
  for (const key of missing?.linkTargets ?? []) {
    const [binding, sourceId] = key.split('\u0000') as [string, string];
    if (binding === bindingId) targets.add(sourceId);
  }
  const wanted = [...targets].filter(sourceId => !rows.linkTargets.has(nodeKey(bindingId, sourceId)));
  if (wanted.length) {
    const linking = await importers.listLinkingNodes(bindingId, wanted, { limit: LINKING_NODES_READ });
    for (const sourceId of wanted) {
      (linking.next ? rows.tooManyLinkers : rows.linkTargets).add(nodeKey(bindingId, sourceId));
    }
    // The linking nodes, then what rewriting one reads: its link targets and its source parent.
    const readNodes = async (sourceIds: Iterable<string>) => {
      const unread = [...new Set(sourceIds)].filter(sourceId => !rows.nodes.has(nodeKey(bindingId, sourceId)));
      if (!unread.length) return [];
      for (const sourceId of unread) rows.nodes.set(nodeKey(bindingId, sourceId), null);
      const read = await importers.getNodes!(bindingId, unread);
      for (const node of read) {
        rows.nodes.set(nodeKey(node.bindingId, node.sourceId), node);
        rows.nodesByPage.set(node.pageId, nodeKey(node.bindingId, node.sourceId));
      }
      return read;
    };
    const linkers = await readNodes(linking.items);
    const linkersOf = linking.items.map(sourceId => rows.nodes.get(nodeKey(bindingId, sourceId))).filter(n => !!n);
    const reached = await readNodes(
      linkersOf.flatMap(node => [
        ...node!.links.map(link => link.sourceId),
        ...(node!.parentSourceId ? [node!.parentSourceId] : []),
      ]),
    );
    await addChains(new Set([...linkers, ...reached].map(node => node.pageId)));
  }
  if (plan.bindings || missing?.bindings.size) rows.bindings ??= await importers.listBindings();

  const notes = [...new Set([...plan.notes, ...held, ...(missing?.notes ?? [])])];
  if (notes.length) {
    const listed = await storage.listNotesByPages!({ pageIds: notes, read: 'all' });
    for (const id of notes) rows.notes.set(id, listed[id] ?? []);
    const untracked = new Map(
      held.filter(id => rows.nodesByPage.get(id) === null).map(id => [id, rows.notes.get(id)!] as const),
    );
    if (input.writtenOnly && untracked.size) {
      const written = await input.writtenOnly(untracked);
      for (const id of untracked.keys()) rows.written.set(id, written.has(id));
    }
  }

  const positions = [...new Set([...plan.positions, ...(missing?.positions ?? [])])];
  if (positions.length) {
    const last = await storage.getLastChildPositions!({ parentIds: positions });
    for (const id of positions) rows.positions.set(id, last[id] ?? null);
  }
  rows.inPlace = settled && !!plan.inPlace;
  return rows;
}

/** Times one gather plans again from what it read (path folders, then the page at the path, then its children). */
const GATHER_PLAN_STAGES = 4;

/** Most linking nodes one gather reads; past it, a flush that lists them is saved op by op. */
const LINKING_NODES_READ = 500;
export const DELETE_AFTER_WRITE = 'delete of a page already written in this batch';
export const LINKING_NODES_OVERFLOW = 'listLinkingNodes past the gathered linking nodes';

/** Live, non-scope pages among the rows: the ones a decide pass may lock. */
const lockable = (rows: ImportOverlayRows) =>
  [...rows.pages.values()]
    .filter((page): page is KnowledgePage => !!page && !page.isScope && !page.deletedAt && !page.mergedInto)
    .map(page => page.id);

/**
 * Reads every row a decide pass needs in a few set-based queries, locks the live pages among them
 * in one sorted call, and reads again under the lock: what the second read returns can't change
 * until commit (a new page at an empty path is refused by the unique key when written). Pages the
 * second read finds that the first didn't are locked too, and read again, up to `rounds` times.
 */
export async function gatherImportRows(
  input: ImportGatherInput & { locked?: Set<string>; rounds?: number; reread?: boolean },
): Promise<ImportOverlayRows | null> {
  const locked = new Set(input.locked ?? []);
  let rows = await readImportRows(input);
  // Where no other writer runs beside the transaction, a second read finds what the first did. Notes
  // are read again all the same: a note's change isn't a page's (plan R4).
  if (input.storage.getCapabilities().serializedWriteTransactions && rows.notes.size === 0) {
    for (const id of lockable(rows)) locked.add(id);
    rows.locked = locked;
    return rows;
  }
  for (let round = 0; round < (input.rounds ?? 3); round++) {
    const unlocked = lockable(rows).filter(id => !locked.has(id));
    if (!unlocked.length) {
      rows.locked = locked;
      return rows;
    }
    // A store whose lock returns no versions (its older contract) gets the read again.
    const versions = await input.storage.lockPages(unlocked.sort());
    for (const id of unlocked) locked.add(id);
    // Writing only in place, and the lock found every page read, each at the version read: what a
    // second read could change is what a version can't show (new children, notes), and an in-place
    // write reads neither. A page gone since the read is missing from the lock, so the sets must match.
    if (
      round === 0 &&
      !input.reread &&
      rows.inPlace &&
      rows.notes.size === 0 &&
      Array.isArray(versions) &&
      versions.length === unlocked.length
    ) {
      const read = new Map(versions.map(row => [row.id, row.version]));
      if (unlocked.every(id => read.get(id) === rows.pages.get(id)?.version)) {
        rows.locked = locked;
        rows.readOnce = true;
        return rows;
      }
    }
    rows = await readImportRows(input);
  }
  return null;
}
