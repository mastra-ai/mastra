import {
  matchesKnowledgeProperties,
  assertKnowledgePageWritesBatchable,
  checkPageRecordMerge,
  checkPageRecordPlacement,
  compareKnowledgeSearchHits,
  KNOWLEDGE_SEARCH_WEIGHTS,
  knowledgePageKeyProblem,
  knowledgeSearchTermWeights,
  knowledgeSearchWords,
} from '@internal/core/knowledge-compat';
import type { KnowledgeSearchRank } from '@internal/core/knowledge-compat';
import { KnowledgeToolInputError } from '../../../knowledge/tool-input-error';
import { KnowledgeConflictError, KnowledgeNotFoundError } from './base';
import {
  assertKnowledgeNoteTextWithinBound,
  assertKnowledgePageDescriptionWithinBound,
  canonicalKnowledgeName,
  KnowledgeInvalidCursorError,
  KnowledgeMoveTooLargeError,
  KnowledgePageDepthError,
  KnowledgePageHasChildrenError,
  KnowledgePageKeyConflictError,
  knowledgePinDepth,
  knowledgePositionBetween,
  knowledgeScopeReadable,
  scopePublished,
  MAX_KNOWLEDGE_MOVE_PAGES,
  EXTENDED_KNOWLEDGE_LIMITS,
  MAX_KNOWLEDGE_PAGE_LINKS,
  MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
  compareKnowledgeItemLinkEnds,
  knowledgeItemLinkLimit,
  knowledgeItemLinkWindowShare,
} from './pages';
import type {
  KnowledgeItemLinkEdge,
  KnowledgeItemLinkEnd,
  KnowledgeListedPin,
  KnowledgeNote,
  KnowledgePage,
  KnowledgePageActivityAction,
  KnowledgePageActivityEvent,
  KnowledgePageBodyLink,
  KnowledgePageLinkCounts,
  KnowledgePageLinkEdge,
  KnowledgePageLinkKind,
  KnowledgePageSearchHit,
  KnowledgePageStore,
  KnowledgePageRoute,
  KnowledgePageWrite,
  KnowledgePin,
  KnowledgePinKind,
  KnowledgeProvenance,
  KnowledgeReadScope,
} from './pages';
import { stillPublished } from './publication';
import type { KnowledgePropertySchema } from './schemas';
import { checkKnowledgeSearchProperties } from './sequences';

type Store = KnowledgePageStore;
type Subtree = Array<{ page: KnowledgePage; relativeDepth: number }>;

const DEFAULT_SEARCH_LIMIT = 20;

function pageSize(limit: number | undefined): number {
  if (limit === undefined) return MAX_KNOWLEDGE_PAGE_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`Knowledge list limit must be a positive integer`);
  return Math.min(limit, MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
}

function paginate<T>(items: T[], cursor: string | undefined, limit: number | undefined) {
  // The store issues plain decimal offsets; reject anything else (`0x10`, `1e3`, ` 5`) rather than coerce it.
  if (cursor !== undefined && !/^(0|[1-9]\d*)$/.test(cursor)) throw new KnowledgeInvalidCursorError(cursor);
  const start = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isSafeInteger(start)) throw new KnowledgeInvalidCursorError(String(cursor));
  const size = pageSize(limit);
  const slice = items.slice(start, start + size);
  return { items: slice, nextCursor: start + size < items.length ? String(start + size) : undefined };
}

const compareCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const byPosition = (a: KnowledgePage, b: KnowledgePage) =>
  a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const byName = (a: KnowledgePage, b: KnowledgePage) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const newestFirst = <T extends { createdAt: Date; id: string }>(a: T, b: T) =>
  b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
/** An oldest-first position: the event's insertion counter as plain decimal text. */
function activityPosition(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = /^(0|[1-9]\d*)$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n))
    throw new RangeError(`Knowledge activity position is not one this store issued: ${value}`);
  return n;
}

const oldestFirst = <T extends { createdAt: Date; id: string }>(a: T, b: T) => newestFirst(b, a);

const clone = <T>(value: T): T => structuredClone(value);

const PIN_KINDS: KnowledgePinKind[] = ['page', 'list'];
const pinKey = (pageId: string, kind: KnowledgePinKind) => `${kind}:${pageId}`;

/**
 * In-memory schema-4 page store: the reference implementation of {@link KnowledgePageStore} that the
 * shared contract suite checks every adapter against.
 *
 * @experimental
 */
export interface InMemoryKnowledgePageSnapshot {
  pages: Map<string, KnowledgePage>;
  notes: Map<string, KnowledgeNote>;
  pins: Map<string, KnowledgePin>;
  activity: KnowledgePageActivityEvent[];
  routes: Map<string, KnowledgePageRoute>;
  bodyLinks: Map<string, KnowledgePageBodyLink[]>;
  definitions: Map<string, KnowledgePropertySchema>;
}

/** How the page store tells the sequences a child page arrived, moved, was renamed, merged or deleted. */
export interface InMemoryKnowledgePagePlacement {
  /** Runs page changes under the same per-sequence lock as item writes. */
  serialize<T>(sequenceIds: (string | null)[], write: () => T | Promise<T>): Promise<T>;
  /** Before the page changes: the position a page takes under `parentId`, or undefined to choose as usual. May refuse. */
  pagePosition(parentId: string, pageId: string, requested: string | undefined): string | undefined;
  /** After the page changed; `from` is its parent before. Never refuses. */
  /** `actor` records who moved `page` when that is not its last editor, e.g. a merge of its parent. */
  pagePlaced(page: KnowledgePage, from: string | null, actor?: string): void;
  /** Body links of live sequence items `read` may see, from their sequence page; ends unchecked. */
  itemLinkEdges(read: KnowledgeReadScope): Array<{ fromPageId: string; toPageId: string; count: number }>;
  /** Whether a link's target is still there for `read`: a link to an item needs the item live and readable. */
  targetVisible(read: KnowledgeReadScope): (link: KnowledgePageBodyLink) => boolean;
  /** Live sequence items `read` may see that have body links, with those links; ends unchecked. */
  itemLinks(read: KnowledgeReadScope): Array<{ sequenceId: string; itemId: string; links: KnowledgePageBodyLink[] }>;
}

export class InMemoryKnowledgePageStore implements KnowledgePageStore {
  #pages = new Map<string, KnowledgePage>();
  #notes = new Map<string, KnowledgeNote>();
  #pins = new Map<string, KnowledgePin>();
  #activity: KnowledgePageActivityEvent[] = [];
  #routes = new Map<string, KnowledgePageRoute>();
  readonly routes: NonNullable<KnowledgePageStore['routes']> = {
    publish: async edge => {
      if (this.#routes.has(edge.id)) throw new Error('Duplicate discovery route');
      this.#routes.set(edge.id, { ...edge });
    },
    remove: async id => {
      this.#routes.delete(id);
    },
    list: async () => [...this.#routes.values()].map(edge => ({ ...edge })),
  };
  #bodyLinks = new Map<string, KnowledgePageBodyLink[]>();
  /** By JSON of [name, fingerprint]. */
  #definitions = new Map<string, KnowledgePropertySchema>();
  #clock = 0;
  /** Insertion counter behind each event's `position`; never reset, so a held position can't be reused. */
  #activitySeq = 0;

  /** A deep copy of every page, note, pin, body link and event, for {@link restore}. */
  snapshot(): InMemoryKnowledgePageSnapshot {
    return structuredClone({
      pages: this.#pages,
      notes: this.#notes,
      pins: this.#pins,
      activity: this.#activity,
      routes: this.#routes,
      bodyLinks: this.#bodyLinks,
      definitions: this.#definitions,
    });
  }

  /** Puts back what {@link snapshot} copied. */
  restore(snapshot: InMemoryKnowledgePageSnapshot): void {
    const copy = structuredClone(snapshot);
    this.#pages = copy.pages;
    this.#containsTypedPages = [...this.#pages.values()].some(page => !!page.type);
    this.#notes = copy.notes;
    this.#pins = copy.pins;
    this.#activity = copy.activity;
    this.#routes = copy.routes;
    this.#bodyLinks = copy.bodyLinks;
    this.#definitions = copy.definitions;
    // A snapshot where any event lacks a position (taken before positions existed) gets every event
    // renumbered in stored order, past every position issued so far: a held position then rereads
    // events instead of skipping them, and the feed's order matches the stored order.
    const positioned = (event: KnowledgePageActivityEvent) =>
      Number.isSafeInteger(event.position === undefined ? NaN : Number(event.position));
    for (const event of this.#activity) {
      if (positioned(event)) this.#activitySeq = Math.max(this.#activitySeq, Number(event.position));
    }
    if (!this.#activity.every(positioned)) {
      for (const event of this.#activity) event.position = String(++this.#activitySeq);
    }
  }

  /** Drops every page, note, pin, body link and event. */
  clear(): void {
    this.#pages.clear();
    this.#notes.clear();
    this.#pins.clear();
    this.#routes.clear();
    this.#bodyLinks.clear();
    this.#definitions.clear();
    this.#activity = [];
  }

  async saveSchemaDefinition(input: {
    name: string;
    fingerprint: string;
    definition: KnowledgePropertySchema;
  }): Promise<void> {
    const key = JSON.stringify([input.name, input.fingerprint]);
    if (!this.#definitions.has(key)) this.#definitions.set(key, structuredClone(input.definition));
  }

  async getSchemaDefinition(input: { name: string; fingerprint: string }): Promise<KnowledgePropertySchema | null> {
    return structuredClone(this.#definitions.get(JSON.stringify([input.name, input.fingerprint])) ?? null);
  }

  listSchemaDefinitions(input: { name: string }) {
    return [...this.#definitions].flatMap(([key, definition]) => {
      const [name, fingerprint] = JSON.parse(key) as [string, string];
      return name === input.name ? [{ fingerprint, definition: structuredClone(definition) }] : [];
    });
  }

  /** Strictly increasing timestamps keep newest-first orderings deterministic within one millisecond. */
  #now(): Date {
    this.#clock = Math.max(Date.now(), this.#clock + 1);
    return new Date(this.#clock);
  }

  #log(
    action: KnowledgePageActivityAction,
    page: KnowledgePage,
    provenance: KnowledgeProvenance,
    noteId?: string,
  ): void {
    this.#activity.push({
      id: crypto.randomUUID(),
      action,
      scopeId: page.scopeId,
      pageId: page.id,
      ...(noteId ? { noteId } : {}),
      provenance: clone(provenance),
      createdAt: this.#now(),
      position: String(++this.#activitySeq),
    });
  }

  #page(id: string): KnowledgePage {
    const page = this.#pages.get(id);
    if (!page) throw new KnowledgeNotFoundError('page', id);
    return page;
  }

  #livePage(id: string): KnowledgePage {
    const page = this.#page(id);
    if (page.deletedAt) throw new KnowledgeNotFoundError('page', id);
    return page;
  }

  #containsTypedPages = false;

  usePlainPageFilter(read: Exclude<KnowledgeReadScope, 'all'>): boolean {
    if (this.#containsTypedPages) return false;
    read.plainPagesOnly = true;
    return true;
  }

  #scopeReadable(scopeId: string, read: KnowledgeReadScope): boolean {
    if (read === 'all') return true;

    const scope = this.#pages.get(scopeId);
    return !!scope && knowledgeScopeReadable(scope, read);
  }

  #checkPublications(read: KnowledgeReadScope) {
    if (read !== 'all' && read.scopeDiscovery?.dependencies) {
      if (read.scopeDiscovery.publications && !stillPublished(read.scopeDiscovery.publications, this.#routes))
        throw new KnowledgeConflictError('route publication');
      for (const id of read.scopeDiscovery.dependencies) {
        const live = this.#pages.get(id);
        const edge = read.projectionEdges?.[id];
        if (!edge || !live || live.deletedAt || live.parentId !== edge.parentId || live.scopeId !== edge.scopeId)
          throw new KnowledgeConflictError('route placement');
      }
    }
  }

  #pageReadable(page: KnowledgePage, read: KnowledgeReadScope): boolean {
    this.#checkPublications(read);
    if (read !== 'all' && !page.isScope) {
      if (read.visiblePageIds && !read.visiblePageIds.includes(page.id)) return false;
      if (read.visiblePageIds || (read.plainPagesOnly && this.#containsTypedPages)) {
        let current: KnowledgePage | undefined = page;
        for (let depth = 0; current && !current.isScope; depth++) {
          if (
            depth > EXTENDED_KNOWLEDGE_LIMITS.pageDepth ||
            current.deletedAt ||
            !current.parentId ||
            (read.projectionEdges
              ? read.projectionEdges[current.id]?.parentId !== current.parentId ||
                read.projectionEdges[current.id]?.scopeId !== current.scopeId
              : read.plainPagesOnly && current.type)
          )
            return false;
          current = this.#pages.get(current.parentId);
        }
        if (current?.id !== page.scopeId) return false;
      }
    }
    return this.#scopeReadable(page.scopeId, read);
  }

  /** Visibility ignoring the note's own deleted state (activity keeps removed notes' history). */
  #noteVisible(note: KnowledgeNote, read: KnowledgeReadScope): boolean {
    const page = this.#pages.get(note.pageId);
    if (!page || !this.#pageReadable(page, read)) return false;
    if (!note.stampScopeIds.some(scopeId => this.#scopeReadable(scopeId, read))) return false;
    return note.mentions.every(pageId => {
      const mentioned = this.#pages.get(pageId);
      return !!mentioned && this.#pageReadable(mentioned, read);
    });
  }

  /** For the sequence store beside it: the page, deleted or not, whether it has live children, and whether `read` reaches it. */
  sequencePage(id: string, read: KnowledgeReadScope = 'all'): { page: KnowledgePage; readable: boolean } | undefined {
    const page = this.#pages.get(id);
    if (!page) return undefined;
    return { page, readable: !page.deletedAt && this.#pageReadable(page, read) };
  }

  /** Keeps sequence page items in step with child pages; set by the owning store. */
  placement?: InMemoryKnowledgePagePlacement;

  /** Ends a page's wait for its imported text; set by the owning store. */
  fills?: { textSaved(pageId: string): void; pageDeleted(pageId: string): void };

  /** The live non-scope child pages of `parentId`, for marking it a sequence. */
  sequenceChildren(parentId: string): KnowledgePage[] {
    return this.#children(parentId).filter(page => !page.isScope);
  }

  /** Gives a page a new position, without a version bump: marking a sequence settles a missing or repeated key. */
  repositionForSequence(pageId: string, position: string): void {
    this.#page(pageId).position = position;
  }

  /** Logs a `sequence-updated` event on the sequence page, as a sequence write asked to. */
  logSequenceUpdated(pageId: string, provenance: KnowledgeProvenance): void {
    this.#log('sequence-updated', this.#page(pageId), provenance);
  }

  #children(parentId: string | null): KnowledgePage[] {
    return [...this.#pages.values()].filter(page => page.parentId === parentId && !page.deletedAt);
  }

  #nextPosition(parentId: string | null): string {
    const last = this.#children(parentId).sort(byPosition).at(-1);
    return knowledgePositionBetween(last?.position);
  }

  /** Levels below the home scope: a scope page is 0, a page directly under its scope is 1. */
  #depth(page: KnowledgePage): number {
    let depth = 0;
    let current = page;
    while (!current.isScope) {
      depth++;
      current = this.#page(current.parentId!);
    }
    return depth;
  }

  /**
   * The page and every page under it, with each one's depth relative to it. Soft-deleted pages are
   * included (they move with their parent) but flagged, since size and depth count live pages only.
   */
  #subtree(root: KnowledgePage): Subtree {
    const out: Subtree = [];
    const visit = (page: KnowledgePage, relativeDepth: number) => {
      out.push({ page, relativeDepth });
      for (const child of this.#pages.values()) if (child.parentId === page.id) visit(child, relativeDepth + 1);
    };
    visit(root, 0);
    return out;
  }

  #checkVersion(id: string, actual: number, expected: number): void {
    if (actual !== expected) throw new KnowledgeConflictError(id);
  }

  #newPage(fields: {
    id?: string;
    scopeId?: string;
    parentId: string | null;
    isScope: boolean;
    address?: string;
    declaration?: string;
    key?: string;
    position?: string;
    name: string;
    description?: string;
    body?: string;
    occurredAt?: Date;
    provenance: KnowledgeProvenance;
  }): KnowledgePage {
    if (!fields.name.trim())
      throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_NAME_REQUIRED', 'Knowledge page name must not be empty');
    assertKnowledgePageDescriptionWithinBound(fields.description || undefined);
    const id = fields.id ?? crypto.randomUUID();
    if (this.#pages.has(id)) throw new KnowledgeConflictError(id);
    const now = this.#now();
    const page: KnowledgePage = {
      id,
      scopeId: fields.isScope ? id : fields.scopeId!,
      parentId: fields.parentId,
      isScope: fields.isScope,
      ...(fields.address !== undefined ? { address: fields.address } : {}),
      ...(fields.declaration !== undefined ? { declaration: fields.declaration } : {}),
      ...(fields.key !== undefined ? { key: fields.key } : {}),
      position: fields.position ?? this.#nextPosition(fields.parentId),
      name: fields.name,
      ...(fields.description ? { description: fields.description } : {}),
      ...(fields.body !== undefined ? { body: fields.body } : {}),
      version: 1,
      createdBy: clone(fields.provenance),
      updatedBy: clone(fields.provenance),
      createdAt: now,
      updatedAt: now,
      ...(fields.occurredAt ? { occurredAt: new Date(fields.occurredAt) } : {}),
    };
    this.#pages.set(id, page);
    return page;
  }

  #scopeByAddress(address: string): KnowledgePage | undefined {
    for (const page of this.#pages.values()) if (page.isScope && page.address === address) return page;
    return undefined;
  }

  #childByKey(parentId: string, key: string, except?: string): KnowledgePage | undefined {
    for (const page of this.#pages.values()) {
      if (page.parentId === parentId && !page.isScope && page.key === key && !page.deletedAt && page.id !== except) {
        return page;
      }
    }
    return undefined;
  }

  #materializeTemplates(
    scopeId: string,
    parentId: string,
    templates: NonNullable<Parameters<Store['materializeScope']>[0]['pages']>,
    provenance: KnowledgeProvenance,
  ): void {
    for (const template of templates) {
      const problem = knowledgePageKeyProblem(template.key);
      if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      let page = this.#childByKey(parentId, template.key);
      if (!page) {
        page = this.#newPage({
          scopeId,
          parentId,
          isScope: false,
          key: template.key,
          name: template.name,
          description: template.description,
          provenance,
        });
        this.#log('page-created', page, provenance);
      }
      if (template.pages?.length) this.#materializeTemplates(scopeId, page.id, template.pages, provenance);
    }
  }

  // Scopes

  async materializeScope(input: Parameters<Store['materializeScope']>[0]) {
    let scope = this.#scopeByAddress(input.address);
    const created = !scope;
    let parentConflict: { existingParentId: string | null; requestedParentId: string | null } | undefined;
    if (scope) {
      if (scope.parentId === null && input.parentId != null) {
        if (!this.#page(input.parentId).isScope) {
          throw new Error(`Knowledge scope ${input.address} must be placed under a scope page`);
        }
        if (input.parentId === scope.id || this.#subtree(scope).some(entry => entry.page.id === input.parentId)) {
          throw new Error(`Knowledge scope placement must not form a cycle`);
        }
        scope.parentId = input.parentId;
        scope.position = this.#nextPosition(input.parentId);
        scope.version++;
        scope.updatedAt = this.#now();
        scope.updatedBy = clone(input.provenance);
      } else if (input.parentId != null && input.parentId !== scope.parentId) {
        parentConflict = { existingParentId: scope.parentId, requestedParentId: input.parentId };
      }
    } else {
      const parentId = input.parentId ?? null;
      if (parentId !== null && !this.#page(parentId).isScope) {
        throw new Error(`Knowledge scope ${input.address} must be placed under a scope page`);
      }
      scope = this.#newPage({
        parentId,
        isScope: true,
        address: input.address,
        declaration: input.declaration,
        name: input.name,
        description: input.description,
        provenance: input.provenance,
      });
      this.#log('scope-created', scope, input.provenance);
    }
    if (input.expectedParentId !== undefined && input.expectedParentId !== scope.parentId) {
      return {
        scope: clone(scope),
        created,
        parentConflict: { existingParentId: scope.parentId, requestedParentId: input.expectedParentId },
      };
    }
    for (const child of input.children ?? []) {
      if (this.#scopeByAddress(child.address)) continue;
      const page = this.#newPage({
        parentId: scope.id,
        isScope: true,
        address: child.address,
        declaration: child.declaration,
        name: child.name,
        description: child.description,
        provenance: input.provenance,
      });
      this.#log('scope-created', page, input.provenance);
    }
    this.#materializeTemplates(scope.id, scope.id, input.pages ?? [], input.provenance);
    return { scope: clone(scope), created, ...(parentConflict ? { parentConflict } : {}) };
  }

  async getScopesByAddress(addresses: string[]) {
    const wanted = new Set(addresses);
    return [...this.#pages.values()]
      .filter(page => page.isScope && wanted.has(page.address!))
      .sort(byPosition)
      .map(clone);
  }

  async listScopeDeclarations() {
    const counts = new Map<string, number>();
    for (const page of this.#pages.values()) {
      if (page.isScope && !page.deletedAt && page.declaration)
        counts.set(page.declaration, (counts.get(page.declaration) ?? 0) + 1);
    }
    return [...counts]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([declaration, scopes]) => ({ declaration, scopes }));
  }

  async renameScopeDeclaration(input: Parameters<Store['renameScopeDeclaration']>[0]) {
    const renamed = [...this.#pages.values()]
      .filter(
        page =>
          page.isScope &&
          !page.deletedAt &&
          page.declaration &&
          (page.declaration === input.from || page.declaration.startsWith(`${input.from}/`)),
      )
      .map(page => ({
        page,
        rename: {
          address: page.address!,
          from: page.declaration!,
          to: input.to + page.declaration!.slice(input.from.length),
        },
      }));
    input.check(renamed.map(({ rename }) => rename));
    for (const { page, rename } of renamed) page.declaration = rename.to;
    return renamed.length;
  }

  async listChildScopes(input: Parameters<Store['listChildScopes']>[0]) {
    const scopes = [...this.#pages.values()]
      .filter(
        page =>
          page.isScope &&
          !page.deletedAt &&
          page.parentId === input.parentId &&
          (!input.read || this.#pageReadable(page, input.read)),
      )
      .sort(byPosition);
    const { items, nextCursor } = paginate(scopes, input.cursor, input.limit);
    return { pages: items.map(clone), ...(nextCursor ? { nextCursor } : {}) };
  }

  // Pages

  async getPage(input: Parameters<Store['getPage']>[0]) {
    const page = this.#pages.get(input.id);
    return page && this.#pageReadable(page, input.read) ? clone(page) : null;
  }

  async getPageParents(input: { parentId: string; read: KnowledgeReadScope }): Promise<KnowledgePage[]> {
    const parents: KnowledgePage[] = [];
    let page = this.#pages.get(input.parentId);
    while (page && this.#pageReadable(page, input.read) && parents.length <= EXTENDED_KNOWLEDGE_LIMITS.pageDepth) {
      parents.push(clone(page));
      page = page.isScope || !page.parentId ? undefined : this.#pages.get(page.parentId);
    }
    return parents;
  }

  async getPages(input: Parameters<Store['getPages']>[0]) {
    return [...new Set(input.ids)]
      .map(id => this.#pages.get(id))
      .filter((page): page is KnowledgePage => !!page && !page.deletedAt && this.#pageReadable(page, input.read))
      .map(clone);
  }

  async getPageByPath(input: Parameters<Store['getPageByPath']>[0]) {
    let page: KnowledgePage | undefined;
    let parentId = input.scopeId;
    for (const key of input.path) {
      page = this.#childByKey(parentId, key);
      if (!page || !this.#pageReadable(page, input.read)) return null;
      parentId = page.id;
    }
    return page && this.#pageReadable(page, input.read) ? clone(page) : null;
  }

  async getPageChains(input: { ids: string[]; read: KnowledgeReadScope }): Promise<Record<string, KnowledgePage[]>> {
    const ids = [...new Set(input.ids)];
    const chains = await Promise.all(ids.map(id => this.getPageParents({ parentId: id, read: input.read })));
    return Object.fromEntries(ids.map((id, i) => [id, chains[i]!]));
  }

  async getPagesByPaths(input: {
    scopeId: string;
    paths: string[][];
    read: KnowledgeReadScope;
  }): Promise<(KnowledgePage | null)[]> {
    return Promise.all(input.paths.map(path => this.getPageByPath({ scopeId: input.scopeId, path, read: input.read })));
  }

  async getPagesAtPaths(input: {
    lookups: { scopeId: string; path: string[] }[];
    read: KnowledgeReadScope;
  }): Promise<(KnowledgePage | null)[]> {
    return Promise.all(input.lookups.map(lookup => this.getPageByPath({ ...lookup, read: input.read })));
  }

  async getLastChildPositions(input: { parentIds: string[] }): Promise<Record<string, string | null>> {
    return Object.fromEntries(
      [...new Set(input.parentIds)].map(id => [id, this.#children(id).sort(byPosition).at(-1)?.position ?? null]),
    );
  }

  async getPageSubtrees(input: { rootIds: string[]; limit: number }): Promise<Record<string, KnowledgePage[] | null>> {
    const out: Record<string, KnowledgePage[] | null> = Object.fromEntries(input.rootIds.map(id => [id, null]));
    for (const rootId of new Set(input.rootIds)) {
      const pages: KnowledgePage[] = [];
      for (let i = -1; i < pages.length && pages.length <= input.limit; i++) {
        const parentId = i < 0 ? rootId : pages[i]!.id;
        pages.push(...this.#children(parentId).filter(page => !page.isScope));
      }
      out[rootId] = pages.length > input.limit ? null : pages.map(clone);
    }
    return out;
  }

  async listNotesByPages(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
  }): Promise<Record<string, KnowledgeNote[]>> {
    const notes: Record<string, KnowledgeNote[]> = Object.fromEntries([...new Set(input.pageIds)].map(id => [id, []]));
    for (const note of [...this.#notes.values()].sort(oldestFirst)) {
      if (Object.hasOwn(notes, note.pageId) && !note.deletedAt && this.#noteVisible(note, input.read)) {
        notes[note.pageId]!.push(clone(note));
      }
    }
    return notes;
  }

  async findPagesByName(input: Parameters<Store['findPagesByName']>[0]) {
    const name = canonicalKnowledgeName(input.name);
    return [...this.#pages.values()]
      .filter(
        page =>
          !page.deletedAt &&
          canonicalKnowledgeName(page.name) === name &&
          (!page.isScope || scopePublished(page, input.read)) &&
          (input.scopeId === undefined || page.scopeId === input.scopeId) &&
          this.#pageReadable(page, input.read),
      )
      .sort(newestFirst)
      .slice(0, pageSize(input.limit))
      .map(clone);
  }

  async findPagesByNames(input: {
    names: string[];
    read: Parameters<Store['findPagesByName']>[0]['read'];
    scopeId?: string;
    limit?: number;
  }): Promise<Record<string, KnowledgePage[]>> {
    const names = [...new Set(input.names)];
    const found = await Promise.all(names.map(name => this.findPagesByName({ ...input, name })));
    return Object.fromEntries(names.map((name, i) => [name, found[i]!]));
  }

  async listChildPages(input: Parameters<Store['listChildPages']>[0]) {
    const pages = this.#children(input.parentId)
      .filter(page => !page.isScope && this.#pageReadable(page, input.read))
      .sort(byPosition);
    const { items, nextCursor } = paginate(pages, input.cursor, input.limit);
    return { pages: items.map(clone), ...(nextCursor ? { nextCursor } : {}) };
  }

  async countChildScopes(input: Parameters<Store['countChildScopes']>[0]) {
    const counts = new Map(input.parentIds.map(id => [id, 0]));
    for (const page of this.#pages.values()) {
      if (!page.isScope || page.deletedAt || page.parentId === null || !counts.has(page.parentId)) continue;
      if (!this.#pageReadable(page, input.read)) continue;
      counts.set(page.parentId, counts.get(page.parentId)! + 1);
    }
    return Object.fromEntries(counts);
  }

  async countChildPages(input: Parameters<Store['countChildPages']>[0]) {
    // Explorer roots can be routed even when no ordinary child reaches the page predicate.
    this.#checkPublications(input.read);
    const counts: Record<string, number> = Object.fromEntries(input.parentIds.map(id => [id, 0]));
    for (const page of this.#pages.values()) {
      if (page.parentId === null || !(page.parentId in counts)) continue;
      if (page.isScope || page.deletedAt || !this.#pageReadable(page, input.read)) continue;
      counts[page.parentId]! += 1;
    }
    return counts;
  }

  async replacePageBodyLinks(input: Parameters<Store['replacePageBodyLinks']>[0]) {
    if (input.links.length === 0) this.#bodyLinks.delete(input.pageId);
    else
      this.#bodyLinks.set(
        input.pageId,
        input.links.map(link => ({ ...link })),
      );
  }

  async listPageBodyLinkSources(input: Parameters<Store['listPageBodyLinkSources']>[0]) {
    const refs = new Set(input.refs ?? []);
    const targets = new Set(input.toPageIds ?? []);
    const sources: string[] = [];
    for (const [pageId, links] of this.#bodyLinks) {
      const matches = links.some(link => (link.toPageId === null ? refs.has(link.ref) : targets.has(link.toPageId)));
      if (matches) sources.push(pageId);
    }
    return sources;
  }

  async listPageBodyLinkSourcesByRef(input: { refs: string[]; toPageIds: string[] }) {
    const refs = new Set(input.refs);
    const targets = new Set(input.toPageIds);
    const sources: string[] = [];
    for (const [pageId, links] of this.#bodyLinks) {
      if (links.some(link => link.toPageId !== null && targets.has(link.toPageId) && refs.has(link.ref))) {
        sources.push(pageId);
      }
    }
    return sources;
  }

  /** Every resolved link both of whose ends are live and readable, and not a self-link. */
  #visibleLinks(read: KnowledgeReadScope, kinds: KnowledgePageLinkKind[] | undefined): KnowledgePageLinkEdge[] {
    const wanted = new Set(kinds ?? ['body', 'note']);
    const live = (id: string) => {
      const page = this.#pages.get(id);
      return !!page && !page.deletedAt && this.#pageReadable(page, read);
    };
    const edges = new Map<string, KnowledgePageLinkEdge>();
    const add = (fromPageId: string, toPageId: string, kind: KnowledgePageLinkKind, count: number) => {
      if (fromPageId === toPageId || !live(fromPageId) || !live(toPageId)) return;
      const key = `${fromPageId}\u0000${toPageId}\u0000${kind}`;
      const edge = edges.get(key);
      if (edge) edge.count += count;
      else edges.set(key, { fromPageId, toPageId, kind, count });
    };
    if (wanted.has('body')) {
      const targetVisible = this.placement?.targetVisible(read) ?? ((link: KnowledgePageBodyLink) => !link.toItemId);
      for (const [pageId, links] of this.#bodyLinks) {
        for (const link of links) {
          if (link.toPageId !== null && targetVisible(link)) add(pageId, link.toPageId, 'body', link.count);
        }
      }
      for (const edge of this.placement?.itemLinkEdges(read) ?? [])
        add(edge.fromPageId, edge.toPageId, 'body', edge.count);
    }
    if (wanted.has('note')) {
      for (const note of this.#notes.values()) {
        if (note.deletedAt || !this.#noteVisible(note, read)) continue;
        for (const pageId of new Set(note.mentions)) add(note.pageId, pageId, 'note', 1);
      }
    }
    return [...edges.values()];
  }

  async countPageLinks(input: Parameters<Store['countPageLinks']>[0]) {
    const linked = new Map<string, { in: Set<string>; out: Set<string> }>(
      input.pageIds.map(id => [id, { in: new Set<string>(), out: new Set<string>() }]),
    );
    for (const edge of this.#visibleLinks(input.read, input.kinds)) {
      linked.get(edge.fromPageId)?.out.add(edge.toPageId);
      linked.get(edge.toPageId)?.in.add(edge.fromPageId);
    }
    return Object.fromEntries(
      [...linked].map(([id, sets]) => [id, { in: sets.in.size, out: sets.out.size }]),
    ) as Record<string, KnowledgePageLinkCounts>;
  }

  async listPageLinks(input: Parameters<Store['listPageLinks']>[0]) {
    const ids = new Set(input.pageIds);
    const direction = input.direction ?? 'both';
    const limit = input.limit ?? 1_000;
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Knowledge link limit must be a positive integer');
    const kindOrder = (kind: KnowledgePageLinkKind) => (kind === 'body' ? 0 : 1);
    return this.#visibleLinks(input.read, input.kinds)
      .filter(
        edge => (direction !== 'in' && ids.has(edge.fromPageId)) || (direction !== 'out' && ids.has(edge.toPageId)),
      )
      .sort(
        (a, b) =>
          compareCodeUnits(a.fromPageId, b.fromPageId) ||
          compareCodeUnits(a.toPageId, b.toPageId) ||
          kindOrder(a.kind) - kindOrder(b.kind),
      )
      .slice(0, Math.min(limit, MAX_KNOWLEDGE_PAGE_LINKS));
  }

  async listItemLinkWindow(input: Parameters<Store['listItemLinkWindow']>[0]) {
    const { itemIds, share } = knowledgeItemLinkWindowShare(input);
    const live = (id: string) => {
      const page = this.#pages.get(id);
      return !!page && !page.deletedAt && this.#pageReadable(page, input.read);
    };
    const placement = this.placement;
    if (!placement || !live(input.pageId)) return [];
    const targetVisible = placement.targetVisible(input.read);
    const wanted = itemIds.filter(itemId =>
      targetVisible({ ref: '', toPageId: input.pageId, toItemId: itemId, count: 1 }),
    );
    const edges = { in: new Map<string, KnowledgeItemLinkEdge[]>(), out: new Map<string, KnowledgeItemLinkEdge[]>() };
    for (const id of wanted) {
      edges.in.set(id, []);
      edges.out.set(id, []);
    }
    const add = (from: KnowledgeItemLinkEnd, links: KnowledgePageBodyLink[]) => {
      if (!live(from.pageId)) return;
      const outOf = from.pageId === input.pageId && from.itemId !== null ? edges.out.get(from.itemId) : undefined;
      for (const link of links) {
        if (link.toPageId === null || !live(link.toPageId) || !targetVisible(link)) continue;
        const to = { pageId: link.toPageId, itemId: link.toItemId ?? null };
        const into = to.pageId === input.pageId && to.itemId !== null ? edges.in.get(to.itemId) : undefined;
        for (const list of [outOf, into]) {
          if (!list) continue;
          const same = list.find(
            edge => !compareKnowledgeItemLinkEnds(edge.from, from) && !compareKnowledgeItemLinkEnds(edge.to, to),
          );
          if (same) same.count += link.count;
          else list.push({ from: { ...from }, to: { ...to }, count: link.count });
        }
      }
    };
    for (const [pageId, links] of this.#bodyLinks) add({ pageId, itemId: null }, links);
    for (const { sequenceId, itemId, links } of placement.itemLinks(input.read))
      add({ pageId: sequenceId, itemId }, links);
    const page = (list: KnowledgeItemLinkEdge[], side: 'from' | 'to', after: KnowledgeItemLinkEnd | undefined) => {
      const sorted = list
        .filter(edge => !after || compareKnowledgeItemLinkEnds(edge[side], after) > 0)
        .sort((a, b) => compareKnowledgeItemLinkEnds(a[side], b[side]));
      return { edges: sorted.slice(0, share), more: sorted.length > share };
    };
    return wanted.map(itemId => ({
      itemId,
      in: page(edges.in.get(itemId)!, 'from', input.after?.[itemId]?.in),
      out: page(edges.out.get(itemId)!, 'to', input.after?.[itemId]?.out),
    }));
  }

  async listItemLinksTo(input: Parameters<Store['listItemLinksTo']>[0]) {
    const limit = knowledgeItemLinkLimit(input.limit);
    const live = (id: string) => {
      const page = this.#pages.get(id);
      return !!page && !page.deletedAt && this.#pageReadable(page, input.read);
    };
    const placement = this.placement;
    if (!placement || !live(input.pageId)) return { edges: [], more: false };
    const to = { pageId: input.pageId, itemId: null };
    const edges: KnowledgeItemLinkEdge[] = [];
    for (const { sequenceId, itemId, links } of placement.itemLinks(input.read)) {
      const from = { pageId: sequenceId, itemId };
      if (!live(sequenceId) || (input.after && compareKnowledgeItemLinkEnds(from, input.after) <= 0)) continue;
      const count = links
        .filter(link => link.toPageId === input.pageId && !link.toItemId)
        .reduce((sum, link) => sum + link.count, 0);
      if (count > 0) edges.push({ from, to: { ...to }, count });
    }
    edges.sort((a, b) => compareKnowledgeItemLinkEnds(a.from, b.from));
    return { edges: edges.slice(0, limit), more: edges.length > limit };
  }

  async listPages(input: Parameters<Store['listPages']>[0]) {
    checkKnowledgeSearchProperties(input.properties);
    const prefix = input.namePrefix === undefined ? undefined : canonicalKnowledgeName(input.namePrefix);
    const pages = [...this.#pages.values()]
      .filter(
        page =>
          !page.isScope &&
          !page.deletedAt &&
          (input.scopeId === undefined || page.scopeId === input.scopeId) &&
          (prefix === undefined || canonicalKnowledgeName(page.name).startsWith(prefix)) &&
          this.#pageReadable(page, input.read) &&
          matchesKnowledgeProperties(page.properties, input.properties),
      )
      .sort(byName);
    const { items, nextCursor } = paginate(pages, input.cursor, input.limit);
    return { pages: items.map(clone), ...(nextCursor ? { nextCursor } : {}) };
  }

  /** The single writes, one by one in input order; all undone if one fails. */
  async applyPageWrites(input: { writes: KnowledgePageWrite[] }): Promise<void> {
    assertKnowledgePageWritesBatchable(input.writes);
    const before = this.snapshot();
    try {
      for (const write of input.writes) {
        switch (write.op) {
          case 'create': {
            const { op: _op, scopeId: _scope, depth: _depth, ...create } = write;
            await this.createPage(create);
            break;
          }
          case 'update': {
            const { op: _op, scopeId: _scope, ...update } = write;
            await this.updatePage(update);
            break;
          }
          case 'move': {
            const { op: _op, scopeId: _scope, fromScopeId: _from, depth: _depth, ...move } = write;
            await this.movePage(move);
            break;
          }
          case 'delete':
            await this.deletePage({ id: write.id, expectedVersion: write.expectedVersion, deletedBy: write.deletedBy });
            break;
          case 'add-note': {
            const { op: _op, scopeId: _scope, ...note } = write;
            await this.addNote(note);
            break;
          }
          case 'remove-note': {
            const note = await this.getNote({ id: write.id, read: 'all', includeDeleted: true });
            if (note && note.pageId !== write.pageId) throw new KnowledgeConflictError(write.id);
            await this.removeNote({ id: write.id, deletedBy: write.deletedBy, provenance: write.provenance });
            break;
          }
          case 'replace-links':
            await this.replacePageBodyLinks({ pageId: write.pageId, links: write.links });
            break;
        }
      }
    } catch (error) {
      this.restore(before);
      throw error;
    }
  }

  async createPage(input: Parameters<Store['createPage']>[0]) {
    return this.placement?.serialize([input.parentId], () => this.#createPage(input)) ?? this.#createPage(input);
  }

  // Check the actual destination under the placement lock, including batch and legacy writers.

  #createPage(input: Parameters<Store['createPage']>[0]) {
    const parent = this.#livePage(input.parentId);
    const scopeId = parent.isScope ? parent.id : parent.scopeId;
    const id = input.id ?? crypto.randomUUID();
    if (this.#depth(parent) + 1 > EXTENDED_KNOWLEDGE_LIMITS.pageDepth)
      throw new KnowledgePageDepthError(id, EXTENDED_KNOWLEDGE_LIMITS.pageDepth);
    if (input.key !== undefined) {
      const problem = knowledgePageKeyProblem(input.key);
      if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      if (this.#childByKey(parent.id, input.key)) throw new KnowledgePageKeyConflictError(input.key, parent.id);
    }
    checkPageRecordPlacement(input.record, parent);
    const position = this.placement?.pagePosition(parent.id, id, input.position) ?? input.position;
    const page = this.#newPage({ ...input, id, scopeId, isScope: false, position });
    if (input.record) Object.assign(page, clone(input.record));
    if (page.type) this.#containsTypedPages = true;
    this.placement?.pagePlaced(page, null);
    this.#log('page-created', page, input.provenance);
    return clone(page);
  }

  async updatePage(input: Parameters<Store['updatePage']>[0]) {
    const parentId = this.#livePage(input.id).parentId;
    return this.placement?.serialize([input.id, parentId], () => this.#updatePage(input)) ?? this.#updatePage(input);
  }

  #updatePage(input: Parameters<Store['updatePage']>[0]) {
    const page = this.#livePage(input.id);
    this.#checkVersion(page.id, page.version, input.expectedVersion);
    if (input.name !== undefined && !input.name.trim())
      throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_NAME_REQUIRED', 'Knowledge page name must not be empty');
    assertKnowledgePageDescriptionWithinBound(input.description || undefined);
    checkPageRecordPlacement(input.record, page.parentId ? this.#livePage(page.parentId) : undefined, page);
    if (input.record) Object.assign(page, clone(input.record));
    if (page.type) this.#containsTypedPages = true;
    if (input.name !== undefined) page.name = input.name;
    if (input.description !== undefined) {
      if (input.description) page.description = input.description;
      else delete page.description;
    }
    if (input.body !== undefined) {
      page.body = input.body;
      this.fills?.textSaved(page.id);
    }
    if (input.occurredAt) page.occurredAt = new Date(input.occurredAt);
    else if (input.occurredAt === null) delete page.occurredAt;
    page.version++;
    page.updatedBy = clone(input.provenance);
    page.updatedAt = this.#now();
    if (input.name !== undefined || input.occurredAt !== undefined) this.placement?.pagePlaced(page, page.parentId);
    this.#log('page-updated', page, input.provenance);
    return clone(page);
  }

  /**
   * Checks moving `subtree` under `parent`: cycles, depth, size and sibling-key clashes under `parent`
   * (the moved root for a move, the source's live children for a merge). Only live pages count;
   * `rootCounts` is false for a merge, whose root (the source) is deleted.
   */
  #checkCarry(pageId: string, subtree: Subtree, parent: KnowledgePage, rootCounts: boolean, rootKey?: string): void {
    if (subtree.some(entry => entry.page.id === parent.id)) {
      throw new KnowledgeToolInputError(
        rootCounts ? 'KNOWLEDGE_PAGE_MOVE_CYCLE' : 'KNOWLEDGE_PAGE_MERGE_CYCLE',
        `Knowledge page ${pageId} can't move under itself or its own subtree`,
      );
    }
    const live = subtree.filter(entry => !entry.page.deletedAt && (rootCounts || entry.relativeDepth > 0));
    if (live.length > MAX_KNOWLEDGE_MOVE_PAGES) throw new KnowledgeMoveTooLargeError(pageId, live.length);
    const height = Math.max(0, ...live.map(entry => entry.relativeDepth));
    const deepest = this.#depth(parent) + (rootCounts ? height + 1 : height);
    if (deepest > EXTENDED_KNOWLEDGE_LIMITS.pageDepth)
      throw new KnowledgePageDepthError(pageId, EXTENDED_KNOWLEDGE_LIMITS.pageDepth);
    const arriving = rootCounts ? [subtree[0]!.page] : live.filter(entry => entry.relativeDepth === 1).map(e => e.page);
    for (const page of arriving) {
      const key = rootCounts && rootKey !== undefined ? rootKey : page.key;
      if (key === undefined) continue;
      const clash = this.#childByKey(parent.id, key, page.id);
      // A merge deletes the source, so a source that is itself a child of the target frees its key.
      if (clash && (rootCounts || clash.id !== pageId)) {
        throw new KnowledgePageKeyConflictError(key, parent.id);
      }
    }
  }

  #guard(input: Parameters<Store['movePage']>[0]['guard'], subtree?: Subtree) {
    if (!input) return;
    for (const expected of input.rows) {
      const row = this.#livePage(expected.id);
      if (row.version !== expected.version || row.parentId !== expected.parentId || row.scopeId !== expected.scopeId)
        throw new KnowledgeConflictError(expected.id);
    }
    if (subtree && subtree.filter(({ page }) => !page.deletedAt && !page.isScope).length !== input.descendants + 1)
      throw new KnowledgeConflictError(subtree[0]!.page.id);
  }

  async movePage(input: Parameters<Store['movePage']>[0]) {
    const from = this.#livePage(input.id).parentId;
    return (
      this.placement?.serialize([input.id, from, input.parentId], () => this.#movePage(input)) ?? this.#movePage(input)
    );
  }

  #movePage(input: Parameters<Store['movePage']>[0]) {
    const page = this.#livePage(input.id);
    if (page.isScope)
      throw new KnowledgeToolInputError('KNOWLEDGE_SCOPE_PAGE_FIXED', `Knowledge scope page ${page.id} can't be moved`);
    this.#checkVersion(page.id, page.version, input.expectedVersion);
    if (input.key !== undefined) {
      const problem = knowledgePageKeyProblem(input.key);
      if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
    }
    const parent = this.#livePage(input.parentId);
    const subtree = this.#subtree(page);
    this.#guard(input.guard, subtree);
    this.#checkCarry(page.id, subtree, parent, true, input.key);
    checkPageRecordPlacement(input.record, parent, page);
    const placed = this.placement?.pagePosition(parent.id, page.id, input.position);
    const scopeId = parent.isScope ? parent.id : parent.scopeId;
    for (const { page: carried } of subtree) carried.scopeId = scopeId;
    const from = page.parentId;
    if (input.key !== undefined) page.key = input.key;
    page.position = placed ?? input.position ?? this.#nextPosition(parent.id);
    page.parentId = parent.id;
    page.version++;
    page.updatedBy = clone(input.provenance);
    page.updatedAt = this.#now();
    this.placement?.pagePlaced(page, from);
    this.#log('page-moved', page, input.provenance);
    return clone(page);
  }

  async mergePages(input: Parameters<Store['mergePages']>[0]) {
    const parentId = this.#livePage(input.sourceId).parentId;
    return (
      this.placement?.serialize([parentId, input.sourceId, input.targetId], () => this.#mergePages(input)) ??
      this.#mergePages(input)
    );
  }

  #mergePages(input: Parameters<Store['mergePages']>[0]) {
    const source = this.#livePage(input.sourceId);
    const target = this.#livePage(input.targetId);
    if (source.isScope || target.isScope)
      throw new KnowledgeToolInputError('KNOWLEDGE_SCOPE_PAGE_FIXED', "Knowledge scope pages can't be merged");
    this.#checkVersion(source.id, source.version, input.sourceVersion);
    const subtree = this.#subtree(source);
    this.#guard(input.guard, subtree);
    this.#checkCarry(source.id, subtree, target, false);
    checkPageRecordMerge(source, target);

    let position = this.#children(target.id).sort(byPosition).at(-1)?.position;
    for (const child of this.#children(source.id).sort(byPosition)) {
      position = knowledgePositionBetween(position);
      child.parentId = target.id;
      child.position = this.placement?.pagePosition(target.id, child.id, undefined) ?? position;
      position = child.position;
      this.placement?.pagePlaced(child, source.id, input.provenance.author);
    }
    for (const { page } of subtree) if (page.id !== source.id) page.scopeId = target.scopeId;
    for (const page of this.#pages.values()) {
      if (page.parentId === source.id && page.deletedAt) page.parentId = target.id;
    }
    for (const note of this.#notes.values()) {
      if (note.pageId === source.id) note.pageId = target.id;
      if (note.mentions.includes(source.id)) {
        note.mentions = [...new Set(note.mentions.map(id => (id === source.id ? target.id : id)))];
      }
    }
    for (const kind of PIN_KINDS) {
      const sourcePin = this.#pins.get(pinKey(source.id, kind));
      if (!sourcePin) continue;
      this.#pins.delete(pinKey(source.id, kind));
      const targetPin = this.#pins.get(pinKey(target.id, kind));
      if (targetPin) {
        targetPin.audience = [...new Set([...targetPin.audience, ...sourcePin.audience])];
        targetPin.updatedAt = this.#now();
      } else {
        this.#pins.set(pinKey(target.id, kind), { ...sourcePin, pageId: target.id, updatedAt: this.#now() });
      }
    }
    const now = this.#now();
    source.scopeId = target.scopeId;
    source.mergedInto = target.id;
    source.deletedAt = now;
    this.fills?.pageDeleted(source.id);
    source.deletedBy = input.provenance.author;
    source.version++;
    source.updatedBy = clone(input.provenance);
    source.updatedAt = now;
    this.placement?.pagePlaced(source, source.parentId);
    this.#log('page-merged', source, input.provenance);
    return clone(target);
  }

  async deletePage(input: Parameters<Store['deletePage']>[0]) {
    const parentId = this.#livePage(input.id).parentId;
    return this.placement?.serialize([input.id, parentId], () => this.#deletePage(input)) ?? this.#deletePage(input);
  }

  async retireScope(input: Parameters<Store['deletePage']>[0]) {
    return this.#deletePage(input, true);
  }

  #deletePage(input: Parameters<Store['deletePage']>[0], retire = false) {
    const page = this.#livePage(input.id);
    this.#guard(input.guard);
    if (page.isScope !== retire)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_SCOPE_PAGE_FIXED',
        `Knowledge scope page ${page.id} can't be deleted`,
      );
    this.#checkVersion(page.id, page.version, input.expectedVersion);
    if (this.#children(page.id).length) throw new KnowledgePageHasChildrenError(page.id);
    const now = this.#now();
    if (retire) {
      delete page.address;
      delete page.body;
    }
    page.deletedAt = now;
    this.fills?.pageDeleted(page.id);
    page.deletedBy = input.deletedBy;
    page.version++;
    page.updatedAt = now;
    this.placement?.pagePlaced(page, page.parentId);
    for (const kind of PIN_KINDS) this.#pins.delete(pinKey(page.id, kind));
    this.#log('page-deleted', page, { author: input.deletedBy });
    return clone(page);
  }

  // Notes

  async getNote(input: Parameters<Store['getNote']>[0]) {
    const note = this.#notes.get(input.id);
    if (!note || (note.deletedAt && !input.includeDeleted) || !this.#noteVisible(note, input.read)) return null;
    return clone(note);
  }

  async countNotes(input: Parameters<Store['countNotes']>[0]) {
    const counts: Record<string, number> = Object.fromEntries(input.pageIds.map(id => [id, 0]));
    for (const note of this.#notes.values()) {
      if (Object.hasOwn(counts, note.pageId) && !note.deletedAt && this.#noteVisible(note, input.read)) {
        counts[note.pageId]! += 1;
      }
    }
    return counts;
  }

  async listNotes(input: Parameters<Store['listNotes']>[0]) {
    const notes = [...this.#notes.values()]
      .filter(
        note =>
          note.pageId === input.pageId &&
          (!note.deletedAt || input.includeDeleted) &&
          this.#noteVisible(note, input.read),
      )
      .sort(oldestFirst);
    const { items, nextCursor } = paginate(notes, input.cursor, input.limit);
    return { notes: items.map(clone), ...(nextCursor ? { nextCursor } : {}) };
  }

  async listNotesMentioning(input: Parameters<Store['listNotesMentioning']>[0]) {
    const notes = [...this.#notes.values()]
      .filter(
        note =>
          note.pageId !== input.pageId &&
          note.mentions.includes(input.pageId) &&
          !note.deletedAt &&
          this.#noteVisible(note, input.read),
      )
      .sort(newestFirst);
    const { items, nextCursor } = paginate(notes, input.cursor, input.limit);
    return { notes: items.map(clone), ...(nextCursor ? { nextCursor } : {}) };
  }

  #checkStamps(stampScopeIds: string[]): void {
    if (!stampScopeIds.length)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_NOTE_STAMP_REQUIRED',
        'A Knowledge note needs at least one stamp scope',
      );
    for (const id of stampScopeIds) {
      if (!this.#page(id).isScope)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_NOTE_STAMP_INVALID',
          `Knowledge note stamp ${id} is not a scope page`,
        );
    }
  }

  async addNote(input: Parameters<Store['addNote']>[0]) {
    const page = this.#livePage(input.pageId);
    assertKnowledgeNoteTextWithinBound(input.text);
    this.#checkStamps(input.stampScopeIds);
    for (const id of input.mentions) this.#page(id);
    const id = input.id ?? crypto.randomUUID();
    if (this.#notes.has(id)) throw new KnowledgeConflictError(id);
    const now = this.#now();
    const note: KnowledgeNote = {
      id,
      pageId: page.id,
      text: input.text,
      ...(input.when ? { when: new Date(input.when) } : {}),
      stampScopeIds: [...new Set(input.stampScopeIds)],
      mentions: [...new Set(input.mentions)],
      provenance: clone(input.provenance),
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.#notes.set(id, note);
    this.#log('note-added', page, input.provenance, id);
    return clone(note);
  }

  #note(id: string): KnowledgeNote {
    const note = this.#notes.get(id);
    if (!note) throw new KnowledgeNotFoundError('note', id);
    return note;
  }

  async restampNote(input: Parameters<Store['restampNote']>[0]) {
    const note = this.#note(input.id);
    if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
    this.#checkVersion(note.id, note.version, input.expectedVersion);
    this.#checkStamps(input.stampScopeIds);
    note.stampScopeIds = [...new Set(input.stampScopeIds)];
    note.version++;
    note.updatedAt = this.#now();
    this.#log('note-restamped', this.#page(note.pageId), input.provenance, note.id);
    return clone(note);
  }

  async removeNote(input: Parameters<Store['removeNote']>[0]) {
    const note = this.#note(input.id);
    if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
    const now = this.#now();
    note.deletedAt = now;
    note.deletedBy = input.deletedBy;
    note.version++;
    note.updatedAt = now;
    this.#log('note-removed', this.#page(note.pageId), input.provenance, note.id);
    return clone(note);
  }

  async restoreNote(input: Parameters<Store['restoreNote']>[0]) {
    const note = this.#note(input.id);
    if (!note.deletedAt) throw new KnowledgeConflictError(input.id);
    delete note.deletedAt;
    delete note.deletedBy;
    note.version++;
    note.updatedAt = this.#now();
    this.#log('note-restored', this.#page(note.pageId), input.provenance, note.id);
    return clone(note);
  }

  // Search and activity

  async searchPages(input: Parameters<Store['searchPages']>[0]): Promise<KnowledgePageSearchHit[]> {
    checkKnowledgeSearchProperties(input.properties);
    const words = knowledgeSearchWords(input.query);
    if (!words.length && !input.properties) return [];
    const phrase = input.query.trim().toLowerCase().replace(/\s+/g, ' ');
    const limit = input.limit === undefined ? DEFAULT_SEARCH_LIMIT : pageSize(input.limit);
    const inScope = (page: KnowledgePage) => !input.scopeIds || input.scopeIds.includes(page.scopeId);
    const lower = (text: string | undefined) => (text ?? '').toLowerCase();
    const pages = [...this.#pages.values()].filter(
      page =>
        !page.isScope &&
        !page.deletedAt &&
        inScope(page) &&
        this.#pageReadable(page, input.read) &&
        matchesKnowledgeProperties(page.properties, input.properties),
    );
    if (!words.length)
      return pages
        .sort(byName)
        .slice(0, limit)
        .map(page => ({ type: 'page', page: clone(page) }));
    const notes = [...this.#notes.values()].filter(note => {
      const page = this.#pages.get(note.pageId)!;
      return (
        !note.deletedAt &&
        !page.deletedAt &&
        inScope(page) &&
        this.#noteVisible(note, input.read) &&
        matchesKnowledgeProperties(page.properties, input.properties)
      );
    });
    const pageFields = pages.map(page => [lower(page.name), lower(page.description), lower(page.body)] as const);
    const noteTexts = notes.map(note => lower(note.text));
    const df = words.map(
      word =>
        pageFields.filter(fields => fields.some(field => field.includes(word))).length +
        noteTexts.filter(text => text.includes(word)).length,
    );
    const weights = knowledgeSearchTermWeights(df, pages.length + notes.length);
    const ranked: (KnowledgeSearchRank & { hit: () => KnowledgePageSearchHit })[] = [];
    pages.forEach((page, i) => {
      const [name, description, body] = pageFields[i]!;
      let matched = 0;
      let score = 0;
      let points = 0;
      words.forEach((word, w) => {
        const field = name.includes(word)
          ? KNOWLEDGE_SEARCH_WEIGHTS.name
          : description.includes(word)
            ? KNOWLEDGE_SEARCH_WEIGHTS.description
            : body.includes(word)
              ? KNOWLEDGE_SEARCH_WEIGHTS.body
              : 0;
        if (!field) return;
        matched++;
        score += weights[w]!;
        points += field;
      });
      if (!matched) return;
      ranked.push({
        tier: canonicalKnowledgeName(page.name).includes(phrase) ? 0 : 1,
        score,
        matched,
        points,
        updatedAt: page.updatedAt,
        type: 'page',
        id: page.id,
        hit: () => ({ type: 'page', page: clone(page) }),
      });
    });
    notes.forEach((note, i) => {
      let matched = 0;
      let score = 0;
      words.forEach((word, w) => {
        if (!noteTexts[i]!.includes(word)) return;
        matched++;
        score += weights[w]!;
      });
      if (!matched) return;
      ranked.push({
        tier: 1,
        score,
        matched,
        points: matched * KNOWLEDGE_SEARCH_WEIGHTS.body,
        updatedAt: note.updatedAt,
        type: 'note',
        id: note.id,
        hit: () => ({ type: 'note', note: clone(note), page: clone(this.#pages.get(note.pageId)!) }),
      });
    });
    return ranked
      .sort(compareKnowledgeSearchHits)
      .slice(0, limit)
      .map(rank => rank.hit());
  }

  async listPageActivity(input: Parameters<Store['listPageActivity']>[0]) {
    if (input.before !== undefined && input.cursor !== undefined) {
      throw new RangeError('Knowledge activity takes either a cursor or a before position, not both');
    }
    if (input.after !== undefined && input.order !== 'asc') {
      throw new RangeError('Knowledge activity takes an after position only with order asc');
    }
    if (input.after !== undefined && input.cursor !== undefined) {
      throw new RangeError('Knowledge activity takes either a cursor or an after position, not both');
    }
    if (input.before !== undefined && input.order === 'asc') {
      throw new RangeError('Knowledge activity takes a before position only newest first; use after with order asc');
    }
    if (input.folderId !== undefined && input.order !== 'asc') {
      throw new RangeError('Knowledge activity takes a folderId only with order asc');
    }
    const ascending = input.order === 'asc';
    if (ascending) {
      // Writes here are synchronous, so insertion order is commit order.
      const after = activityPosition(input.after ?? input.cursor);
      if (after !== undefined && after > this.#activitySeq) {
        throw new RangeError(`Knowledge activity position is ahead of this feed: ${after}`);
      }
      const size = pageSize(input.limit);
      const matched = this.#activity.filter(
        event => this.#activityMatches(event, input) && (after === undefined || Number(event.position) > after),
      );
      const items = matched.slice(0, size);
      const last = items[items.length - 1];
      if (matched.length > size && last) return { events: items.map(clone), nextCursor: last.position! };
      const checked = this.#activity[this.#activity.length - 1];
      const scannedTo =
        input.until === undefined && checked && (after === undefined || Number(checked.position) > after)
          ? checked.position!
          : undefined;
      return { events: items.map(clone), ...(scannedTo ? { scannedTo } : {}) };
    }
    const events = this.#activity
      .filter(
        event =>
          this.#activityMatches(event, input) && (input.before === undefined || newestFirst(event, input.before) > 0),
      )
      .sort(newestFirst);
    const { items, nextCursor } = paginate(events, input.cursor, input.limit);
    return {
      events: items.map(({ position: _position, ...event }) => clone(event)),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  /** The page is `folderId` or under it, deleted pages included. */
  #isUnder(page: KnowledgePage, folderId: string): boolean {
    let at: KnowledgePage | undefined = page;
    for (let depth = 0; at && depth <= EXTENDED_KNOWLEDGE_LIMITS.pageDepth; depth++) {
      if (at.id === folderId) return true;
      if (at.isScope) break;
      at = at.parentId ? this.#pages.get(at.parentId) : undefined;
    }
    return false;
  }

  #activityMatches(event: KnowledgePageActivityEvent, input: Parameters<Store['listPageActivity']>[0]): boolean {
    const page = this.#pages.get(event.pageId);
    if (!page || !this.#pageReadable(page, input.read)) return false;
    if (input.pageId !== undefined && event.pageId !== input.pageId) return false;
    if (input.scopeId !== undefined && page.scopeId !== input.scopeId) return false;
    if (input.folderId !== undefined && !this.#isUnder(page, input.folderId)) return false;
    if (event.noteId !== undefined) {
      const note = this.#notes.get(event.noteId);
      if (!note || !this.#noteVisible(note, input.read)) return false;
    }
    if (input.since !== undefined && event.createdAt.getTime() < input.since.getTime()) return false;
    if (input.until !== undefined && event.createdAt.getTime() >= input.until.getTime()) return false;
    return true;
  }

  // Pins

  async addPinAudience(input: Parameters<Store['addPinAudience']>[0]) {
    const page = this.#livePage(input.pageId);
    if (!input.audience.length) throw new Error('A Knowledge pin needs at least one audience scope');
    const kind = input.kind ?? 'page';
    const depth = knowledgePinDepth(kind, input.depth);
    const now = this.#now();
    const existing = this.#pins.get(pinKey(page.id, kind));
    const pin: KnowledgePin = existing
      ? {
          ...existing,
          ...(depth === undefined ? {} : { depth }),
          audience: [...new Set([...existing.audience, ...input.audience])],
          updatedAt: now,
        }
      : {
          id: crypto.randomUUID(),
          pageId: page.id,
          kind,
          ...(depth === undefined ? {} : { depth }),
          audience: [...new Set(input.audience)],
          createdBy: input.createdBy,
          createdAt: now,
          updatedAt: now,
        };
    this.#pins.set(pinKey(page.id, kind), pin);
    this.#log('pin-added', page, { author: input.createdBy });
    return clone(pin);
  }

  async removePinAudience(input: Parameters<Store['removePinAudience']>[0]) {
    const page = this.#page(input.pageId);
    const key = pinKey(page.id, input.kind ?? 'page');
    const existing = this.#pins.get(key);
    if (!existing) return null;
    const removed = new Set(input.audience);
    const audience = existing.audience.filter(entry => !removed.has(entry));
    if (audience.length === existing.audience.length) return clone(existing);
    this.#log('pin-removed', page, { author: input.removedBy });
    if (!audience.length) {
      this.#pins.delete(key);
      return null;
    }
    const pin = { ...existing, audience, updatedAt: this.#now() };
    this.#pins.set(key, pin);
    return clone(pin);
  }

  async listPinsByTier(input: {
    tiers: string[][];
    read: KnowledgeReadScope;
    excludePageIds?: string[];
    withBody?: boolean;
    count?: boolean;
    limit?: number;
  }) {
    const { tiers, count, limit, ...filters } = input;
    const rank = (pin: KnowledgePin) => tiers.findIndex(tier => pin.audience.some(entry => tier.includes(entry)));
    // A stable sort keeps newest first within a tier.
    const pins = this.#matchingPins({ ...filters, audience: tiers.flat() }).sort((a, b) => rank(a) - rank(b));
    return {
      pins: pins.slice(0, pageSize(limit)).map(pin => this.#listed(pin)),
      ...(count ? { total: pins.length } : {}),
    };
  }

  async listPins(input: Parameters<Store['listPins']>[0]) {
    const pins = this.#matchingPins(input);
    const { items, nextCursor } = paginate(pins, input.cursor, input.limit);
    return {
      pins: items.map(pin => this.#listed(pin)),
      ...(nextCursor ? { nextCursor } : {}),
      ...(input.count ? { total: pins.length } : {}),
    };
  }

  #listed(pin: KnowledgePin): KnowledgeListedPin {
    return { ...clone(pin), pageName: this.#pages.get(pin.pageId)!.name };
  }

  /** The pins {@link listPins} lists, newest first, before paging. */
  #matchingPins(input: Omit<Parameters<Store['listPins']>[0], 'cursor' | 'limit' | 'count'>): KnowledgePin[] {
    const audience = input.audience === 'all' ? null : new Set(input.audience);
    return [...this.#pins.values()]
      .filter(pin => {
        const page = this.#pages.get(pin.pageId);
        if (!page || page.deletedAt || !this.#pageReadable(page, input.read)) return false;
        if (page.isScope && !scopePublished(page, input.read)) return false;
        if (input.kind && pin.kind !== input.kind) return false;
        if (input.pageIds && !input.pageIds.includes(pin.pageId)) return false;
        if (pin.kind === 'page' && input.excludePageIds?.includes(pin.pageId)) return false;
        if (pin.kind === 'page' && input.withBody && !/\S/.test(page.body ?? '')) return false;
        return !audience || pin.audience.some(entry => audience.has(entry));
      })
      .sort(newestFirst);
  }
}
