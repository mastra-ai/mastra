import { randomUUID } from 'node:crypto';

import { knowledgePageKeyProblem } from '@internal/core/knowledge-compat';

import type { KnowledgeStorage } from '../../storage/domains/knowledge/base';
import { KnowledgeConflictError, KnowledgeNotFoundError } from '../../storage/domains/knowledge/base';
import type { KnowledgeImporterNodeRecord, KnowledgeImportersStorage } from '../../storage/domains/knowledge/importers';
import {
  KnowledgePageDepthError,
  KnowledgePageKeyConflictError,
  MAX_KNOWLEDGE_PAGE_DEPTH,
  assertKnowledgeNoteTextWithinBound,
  assertKnowledgePageDescriptionWithinBound,
  knowledgePositionBetween,
} from '../../storage/domains/knowledge/pages';
import type { KnowledgeNote, KnowledgePage, KnowledgePageWrite } from '../../storage/domains/knowledge/pages';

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
export class KnowledgeImportBatchUnsupportedError extends Error {
  constructor(readonly call: string) {
    super(`Not supported by the batched import flush: ${call}`);
    this.name = 'KnowledgeImportBatchUnsupportedError';
  }
}

const nodeKey = (bindingId: string, sourceId: string) => `${bindingId}\u0000${sourceId}`;
const pathKey = (scopeId: string, path: string[]) => JSON.stringify([scopeId, ...path]);

/** What a decide pass asked for and wasn't given. */
export interface ImportOverlayMissing {
  pages: Set<string>;
  nodes: Set<string>;
  nodesByPage: Set<string>;
  paths: Map<string, { scopeId: string; path: string[] }>;
  notes: Set<string>;
  positions: Set<string>;
  locks: Set<string>;
}

/** Gathered rows. `null` means read and absent; a key not present was never read. */
export interface ImportOverlayRows {
  pages: Map<string, KnowledgePage | null>;
  nodes: Map<string, KnowledgeImporterNodeRecord | null>;
  /** Page id to node key, or null: read and no node maps the page. */
  nodesByPage: Map<string, string | null>;
  paths: Map<string, string | null>;
  notes: Map<string, KnowledgeNote[]>;
  positions: Map<string, string | null>;
  locked: Set<string>;
}

export const emptyImportOverlayRows = (): ImportOverlayRows => ({
  pages: new Map(),
  nodes: new Map(),
  nodesByPage: new Map(),
  paths: new Map(),
  notes: new Map(),
  positions: new Map(),
  locked: new Set(),
});

/** Store work run after the batched write, in call order, on the real transaction. */
export type ImportDeferredWork = (storage: KnowledgeStorage, importers: KnowledgeImportersStorage) => Promise<void>;

interface WorkingState {
  rows: ImportOverlayRows;
  writes: KnowledgePageWrite[];
  /** Node keys saved or deleted by a decided op. */
  touched: Set<string>;
  /** Node marks and other bindings' state, before the node writes. */
  marks: ImportDeferredWork[];
  /** Link-index work, after every write. */
  links: ImportDeferredWork[];
}

const copyRows = (rows: ImportOverlayRows): ImportOverlayRows => ({
  pages: new Map(rows.pages),
  nodes: new Map(rows.nodes),
  nodesByPage: new Map(rows.nodesByPage),
  paths: new Map(rows.paths),
  notes: new Map(rows.notes),
  positions: new Map(rows.positions),
  locked: new Set(rows.locked),
});
const copyState = (state: WorkingState): WorkingState => ({
  rows: copyRows(state.rows),
  writes: [...state.writes],
  touched: new Set(state.touched),
  marks: [...state.marks],
  links: [...state.links],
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
  readonly missing: ImportOverlayMissing = {
    pages: new Set(),
    nodes: new Set(),
    nodesByPage: new Set(),
    paths: new Map(),
    notes: new Set(),
    positions: new Set(),
    locks: new Set(),
  };
  #state: WorkingState;
  readonly storage: KnowledgeStorage;
  readonly importers: KnowledgeImportersStorage;

  constructor(base: ImportOverlayRows, now: () => Date = () => new Date()) {
    this.#state = { rows: copyRows(base), writes: [], touched: new Set(), marks: [], links: [] };
    this.storage = this.#storage(now);
    this.importers = this.#importers();
  }

  get writes(): KnowledgePageWrite[] {
    return this.#state.writes;
  }
  get marks(): ImportDeferredWork[] {
    return this.#state.marks;
  }
  get links(): ImportDeferredWork[] {
    return this.#state.links;
  }

  /** Link-index work the sink would run now; it runs after the batched write instead. */
  deferLinks(work: ImportDeferredWork): void {
    this.#state.links.push(work);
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
        while (id && parents.length <= MAX_KNOWLEDGE_PAGE_DEPTH) {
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
        if (input.id !== undefined || input.position !== undefined) {
          throw new KnowledgeImportBatchUnsupportedError('createPage with id or position');
        }
        if (!input.name.trim()) throw new Error('Knowledge page name must not be empty');
        assertKnowledgePageDescriptionWithinBound(input.description || undefined);
        const parent = this.#livePage(input.parentId);
        const scopeId = parent.isScope ? parent.id : parent.scopeId;
        const id = randomUUID();
        const depth = this.#depth(parent) + 1;
        if (depth > MAX_KNOWLEDGE_PAGE_DEPTH) throw new KnowledgePageDepthError(id);
        let path: string[] | null = null;
        if (input.key !== undefined) {
          const problem = knowledgePageKeyProblem(input.key);
          if (problem) throw new Error(problem);
          const parentKeys = parent.isScope ? { scopeId: parent.id, path: [] } : this.#keys(parent);
          if (!parentKeys) throw new KnowledgeImportBatchUnsupportedError('createPage under a broken chain');
          path = [...parentKeys.path, input.key];
          const taken = await impl.getPageByPath!({ scopeId, path, read: 'all' });
          if (taken) throw new KnowledgePageKeyConflictError(input.key, parent.id);
        }
        if (!rows().positions.has(parent.id)) {
          this.missing.positions.add(parent.id);
          throw new KnowledgeImportNotGatheredError(`last child position of ${parent.id}`);
        }
        const position = knowledgePositionBetween(rows().positions.get(parent.id) ?? undefined);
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
        };
        const state = rows();
        state.pages.set(id, page);
        state.positions.set(parent.id, position);
        state.positions.set(id, null);
        state.notes.set(id, []);
        state.nodesByPage.set(id, null);
        state.locked.add(id);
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
          provenance: input.provenance,
        });
        return structuredClone(page);
      },
      updatePage: async input => {
        const page = this.#livePage(input.id);
        if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(page.id);
        if (input.name !== undefined && !input.name.trim()) throw new Error('Knowledge page name must not be empty');
        assertKnowledgePageDescriptionWithinBound(input.description || undefined);
        const next: KnowledgePage = {
          ...page,
          version: page.version + 1,
          updatedBy: structuredClone(input.provenance),
        };
        next.updatedAt = now();
        if (input.name !== undefined) next.name = input.name;
        if (input.description !== undefined) {
          if (input.description) next.description = input.description;
          else delete next.description;
        }
        if (input.body !== undefined) next.body = input.body;
        rows().pages.set(page.id, next);
        this.#state.writes.push({
          op: 'update',
          id: page.id,
          scopeId: page.scopeId,
          expectedVersion: input.expectedVersion,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          provenance: input.provenance,
        });
        return structuredClone(next);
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
        this.#state.marks.push((_, importers) => importers.markLinkingNodesUnsettled(bindingId, targetSourceIds));
      },
      setState: async (bindingId, state) => {
        this.#state.marks.push((_, importers) => importers.setState(bindingId, state));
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
    storage.applyPageWrites &&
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
      if (last?.parentId && chain.length <= MAX_KNOWLEDGE_PAGE_DEPTH && !rows.pages.has(last.parentId)) {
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

  const plan = input.plan(rows);
  const paths = new Map(plan.paths.map(each => [pathKey(each.scopeId, each.path), each]));
  for (const [key, each] of missing?.paths ?? []) paths.set(key, each);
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
  const held = [...rows.paths.values()].filter((id): id is string => !!id);
  await addChains(new Set(held.map(id => rows.pages.get(id)?.parentId).filter((id): id is string => !!id)));

  const byPage = [...new Set([...held, ...(missing?.nodesByPage ?? [])].filter(id => !rows.nodesByPage.has(id)))];
  if (byPage.length) {
    for (const id of byPage) rows.nodesByPage.set(id, null);
    for (const node of await importers.getNodesByPages!(byPage)) {
      const key = nodeKey(node.bindingId, node.sourceId);
      rows.nodes.set(key, node);
      rows.nodesByPage.set(node.pageId, key);
    }
  }

  const notes = [...new Set([...plan.notes, ...held, ...(missing?.notes ?? [])])];
  if (notes.length) {
    const listed = await storage.listNotesByPages!({ pageIds: notes, read: 'all' });
    for (const id of notes) rows.notes.set(id, listed[id] ?? []);
  }

  const positions = [...new Set([...plan.positions, ...(missing?.positions ?? [])])];
  if (positions.length) {
    const last = await storage.getLastChildPositions!({ parentIds: positions });
    for (const id of positions) rows.positions.set(id, last[id] ?? null);
  }
  return rows;
}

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
  input: ImportGatherInput & { locked?: Set<string>; rounds?: number },
): Promise<ImportOverlayRows | null> {
  const locked = new Set(input.locked ?? []);
  let rows = await readImportRows(input);
  for (let round = 0; round < (input.rounds ?? 3); round++) {
    const unlocked = lockable(rows).filter(id => !locked.has(id));
    if (!unlocked.length) {
      rows.locked = locked;
      return rows;
    }
    await input.storage.lockPages(unlocked.sort());
    for (const id of unlocked) locked.add(id);
    rows = await readImportRows(input);
  }
  return null;
}
