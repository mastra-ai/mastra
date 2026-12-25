import { knowledgeSearchWords, matchesKnowledgeProperties } from '@internal/core/knowledge-compat';
import { createKnowledgeUlid, KnowledgeNotFoundError } from './base';
import { knowledgeItemTypeHidden, knowledgePositionBetween } from './pages';
import type { KnowledgePage, KnowledgePageBodyLink, KnowledgeProvenance, KnowledgeReadScope } from './pages';
import type { KnowledgePropertySchema } from './schemas';
import {
  checkKnowledgeSearchProperties,
  checkKnowledgeSequenceLightItem,
  checkKnowledgeSequenceMark,
  checkKnowledgeSequencePurge,
  checkKnowledgeSequenceReadLimit,
  decodeKnowledgeSequenceCursor,
  encodeKnowledgeSequenceCursor,
  knowledgeSequenceItemSearchText,
  knowledgeSequenceTypeFilter,
  knowledgeSequenceWriteChanged,
  planKnowledgeSequenceItemRemoves,
  planKnowledgeSequenceItemUpserts,
  knowledgeSequenceTypeMatches,
  knowledgeSequenceMarkPositions,
  KnowledgeSequenceNotFoundError,
  knowledgeSequencePageItemId,
  KnowledgeSequenceTooManyChildrenError,
  MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN,
  checkKnowledgeSequencePagePosition,
  refuseKnowledgeSequencePagePosition,
  KnowledgeSequenceOrderByChangeError,
  KnowledgeSequencePurgeRefusedError,
  KnowledgeSequencesStorage,
} from './sequences';
import type {
  KnowledgeSequenceRecord,
  MarkKnowledgeSequenceInput,
  KnowledgeSequenceItemsPage,
  KnowledgeSequenceItemRecord,
  KnowledgeSequenceItemRemoveInput,
  KnowledgeSequenceItemRemoveResult,
  KnowledgeSequenceItemBatchResult,
  KnowledgeSequenceItemLinkSource,
  KnowledgeSequenceItemUpsertResult,
  KnowledgeSequencePurgeResult,
  KnowledgeSequenceSummary,
  ListKnowledgeSequenceItemsInput,
  SearchKnowledgeSequenceItemsInput,
  UpsertKnowledgeSequenceItemInput,
} from './sequences';

interface State {
  sequences: Map<string, KnowledgeSequenceRecord & { createdAt: Date }>;
  /** By `JSON.stringify([sequenceId, externalId])`. */
  items: Map<string, KnowledgeSequenceItemRecord>;
  /** Item body links by `JSON.stringify([sequenceId, itemId])`. */
  itemLinks: Map<string, KnowledgePageBodyLink[]>;
  /** Item link revisions by the same key; a stored item without one is at 0. */
  linkRevisions: Map<string, number>;
  /** Importer-saved property schemas by `<importer id>/<name>`. */
  schemas: Map<string, { importer: string; name: string; schema: KnowledgePropertySchema }>;
}

type PageLookup = (id: string, read?: KnowledgeReadScope) => { page: KnowledgePage; readable: boolean } | undefined;

/** What the sequences need from the page store beside {@link PageLookup}. */
export interface InMemoryKnowledgeSequencePages {
  definitions(name: string): KnowledgePropertySchema[];
  /** The live child pages of `parentId`, scope pages left out. */
  children(parentId: string): KnowledgePage[];
  /** Gives a page a new position, as marking a `position` sequence does for a missing or repeated key. */
  reposition(pageId: string, position: string): void;
  /** Logs a `sequence-updated` event on the sequence page. */
  logSequenceUpdated(pageId: string, provenance: KnowledgeProvenance): void;
}

const keyOf = (sequenceId: string, externalId: string) => JSON.stringify([sequenceId, externalId]);
/**
 * A deep copy. Properties go through JSON, not `structuredClone`, which runs out of call stack
 * about 2,000 levels down; they are validated as plain JSON as deep as JSON.stringify handles.
 */
function copy<T extends Pick<KnowledgeSequenceItemRecord, 'properties'>>(item: T): T {
  const { properties, ...rest } = item;
  return {
    ...structuredClone(rest),
    properties: properties === null ? null : JSON.parse(JSON.stringify(properties)),
  } as T;
}

type OrderKey = Pick<KnowledgeSequenceItemRecord, 'occurredAt' | 'position' | 'id'>;

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Position keys ascending, items without one last. */
const byPosition = (a: string | null, b: string | null) =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : byCode(a, b);

/** Along the sequence's order: `(position, id)` when positioned, else `(occurredAt, id)`. */
function compare(a: OrderKey, b: OrderKey): number {
  const key =
    a.position !== null && b.position !== null
      ? byCode(a.position, b.position)
      : (a.occurredAt?.getTime() ?? 0) - (b.occurredAt?.getTime() ?? 0);
  return key !== 0 ? key : byCode(a.id, b.id);
}

function emptyState(): State {
  return { sequences: new Map(), items: new Map(), itemLinks: new Map(), linkRevisions: new Map(), schemas: new Map() };
}

/**
 * In-memory sequences. One process, no locks: the owning store runs transactions one at a time and
 * rolls them back by restoring {@link snapshot}.
 */
export class InMemoryKnowledgeSequencesStorage extends KnowledgeSequencesStorage {
  #s: State = emptyState();
  /** Page placement and item writes share the same per-sequence queue. */
  #writes = new Map<string, Promise<void>>();

  serialize<R>(sequenceIds: (string | null)[], write: () => R | Promise<R>): Promise<R> {
    const ids = [...new Set(sequenceIds.filter((id): id is string => id !== null))];
    const run = Promise.all(ids.map(id => this.#writes.get(id))).then(write);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    for (const id of ids) this.#writes.set(id, tail);
    void tail.then(() => {
      for (const id of ids) if (this.#writes.get(id) === tail) this.#writes.delete(id);
    });
    return run;
  }

  constructor(
    private readonly lookup: PageLookup,
    private readonly pages: InMemoryKnowledgeSequencePages,
  ) {
    super();
  }

  /**
   * The position a child page takes on arriving at, or moving within, `parentId`, before the page
   * changes. Undefined when `parentId` isn't a `position` sequence, so the page store picks as usual.
   * Refuses a key another item holds; writes nothing.
   */
  pagePosition(parentId: string, pageId: string, requested: string | undefined): string | undefined {
    const sequence = this.#s.sequences.get(parentId);
    if (!sequence || sequence.orderBy !== 'position') return undefined;
    const items = this.#positioned(parentId, knowledgeSequencePageItemId(pageId));
    if (requested === undefined) return knowledgePositionBetween(items.at(-1)?.position ?? undefined);
    checkKnowledgeSequencePagePosition(requested);
    if (items.some(item => item.position === requested)) refuseKnowledgeSequencePagePosition(requested);
    return requested;
  }

  /**
   * Brings page items in line with `page` after the page store changed it: created, renamed, moved
   * from `from`, merged away or deleted. Tombstones the item in a sequence the page left and writes
   * (or revives) the one in the sequence it is now a live child of.
   */
  pagePlaced(page: KnowledgePage, from: string | null, actor?: string): void {
    const externalId = knowledgeSequencePageItemId(page.id);
    const live = !page.deletedAt && !page.isScope;
    for (const sequenceId of new Set([from, page.parentId])) {
      if (sequenceId === null) continue;
      const sequence = this.#s.sequences.get(sequenceId);
      if (!sequence) continue;
      const key = keyOf(sequenceId, externalId);
      const stored = this.#s.items.get(key);
      if (live && sequenceId === page.parentId) {
        this.#s.items.set(key, this.#pageItem(sequence, page, stored, actor));
      } else if (stored && !stored.deletedAt) {
        this.#s.items.set(key, {
          ...stored,
          title: null,
          deletedAt: page.deletedAt ?? new Date(),
          // A deleted page keeps its last editor in `updatedBy` here; the tombstone is the deleter's.
          writtenBy: actor ?? ((page.deletedAt && page.deletedBy) || page.updatedBy.author),
          version: stored.version + 1,
        });
      }
    }
  }

  #pageItem(
    sequence: KnowledgeSequenceRecord,
    page: KnowledgePage,
    stored: KnowledgeSequenceItemRecord | undefined,
    actor?: string,
  ): KnowledgeSequenceItemRecord {
    const fields = {
      occurredAt: sequence.orderBy === 'timeline' ? new Date(page.occurredAt ?? page.createdAt) : null,
      position: sequence.orderBy === 'position' ? page.position! : null,
      title: page.name,
    };
    if (
      stored &&
      !stored.deletedAt &&
      stored.title === fields.title &&
      stored.position === fields.position &&
      stored.occurredAt?.getTime() === fields.occurredAt?.getTime()
    ) {
      return stored;
    }
    return {
      id: stored?.id ?? createKnowledgeUlid(),
      sequenceId: sequence.pageId,
      externalId: knowledgeSequencePageItemId(page.id),
      writtenAt: stored?.writtenAt ?? new Date(),
      editedAt: null,
      body: null,
      links: [],
      properties: null,
      type: null,
      ...fields,
      pageId: page.id,
      placementIdentity: null,
      stampScopeIds: null,
      deletedAt: null,
      writtenBy: actor ?? page.updatedBy.author,
      version: (stored?.version ?? 0) + 1,
    };
  }

  snapshot(): State {
    return {
      sequences: structuredClone(this.#s.sequences),
      items: new Map([...this.#s.items].map(([key, item]) => [key, copy(item)])),
      itemLinks: structuredClone(this.#s.itemLinks),
      linkRevisions: new Map(this.#s.linkRevisions),
      schemas: structuredClone(this.#s.schemas),
    };
  }
  restore(state: State): void {
    this.#s = state;
  }
  clear(): void {
    this.#s = emptyState();
  }

  async listImporterSchemas(): Promise<Record<string, unknown>> {
    return Object.fromEntries([...this.#s.schemas].map(([key, { schema }]) => [key, structuredClone(schema)]));
  }

  /** One process: a save runs in one turn, so no other save interleaves. */
  async saveImporterSchemas(input: Parameters<KnowledgeSequencesStorage['saveImporterSchemas']>[0]): Promise<void> {
    const stored = Object.fromEntries(
      [...this.#s.schemas.values()]
        .filter(entry => entry.importer === input.importer)
        .map(entry => [entry.name, structuredClone(entry.schema)]),
    );
    const history = new Map<string, KnowledgePropertySchema[]>();
    for (const name of input.historyFor ?? []) history.set(name, this.pages.definitions(name));
    for (const [name, schema] of Object.entries(input.plan(stored, history))) {
      this.#s.schemas.set(`${input.importer}/${name}`, {
        importer: input.importer,
        name,
        schema: structuredClone(schema),
      });
    }
  }

  #liveSequence(sequenceId: string): KnowledgeSequenceRecord {
    const found = this.lookup(sequenceId);
    const sequence = this.#s.sequences.get(sequenceId);
    if (!sequence || !found || found.page.deletedAt) throw new KnowledgeSequenceNotFoundError(sequenceId);
    return sequence;
  }

  async markSequence(input: MarkKnowledgeSequenceInput): Promise<{ status: 'created' | 'unchanged' | 'updated' }> {
    return this.serialize([input.pageId], () => this.#markSequence(input));
  }

  #markSequence({ pageId, orderBy = 'timeline', ...rest }: MarkKnowledgeSequenceInput): {
    status: 'created' | 'unchanged' | 'updated';
  } {
    const declaration = checkKnowledgeSequenceMark(rest);
    const found = this.lookup(pageId);
    if (!found || found.page.deletedAt) throw new KnowledgeNotFoundError('page', pageId);
    const marked = this.#s.sequences.get(pageId);
    if (marked) {
      if (marked.orderBy !== orderBy) throw new KnowledgeSequenceOrderByChangeError(pageId, marked.orderBy);
      if (marked.itemSchema === declaration.itemSchema) return { status: 'unchanged' };
      this.#s.sequences.set(pageId, { ...marked, ...declaration });
      return { status: 'updated' };
    }
    const children = this.pages.children(pageId);
    if (children.length > MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN) {
      throw new KnowledgeSequenceTooManyChildrenError(pageId, children.length);
    }
    const sequence = { pageId, createdAt: new Date(), orderBy, ...declaration };
    this.#s.sequences.set(pageId, sequence);
    if (orderBy === 'position') {
      for (const [id, position] of knowledgeSequenceMarkPositions(children)) {
        if (children.find(child => child.id === id)!.position !== position) this.pages.reposition(id, position);
      }
    }
    for (const child of this.pages.children(pageId)) {
      this.#s.items.set(
        keyOf(pageId, knowledgeSequencePageItemId(child.id)),
        this.#pageItem(sequence, child, undefined),
      );
    }
    return { status: 'created' };
  }

  async getSequence({ pageId }: { pageId: string }): Promise<KnowledgeSequenceRecord | null> {
    const marked = this.#s.sequences.get(pageId);
    if (!marked) return null;
    const { createdAt: _createdAt, ...record } = structuredClone(marked);
    return record;
  }

  /** The owning store runs write transactions one at a time, so a transaction already holds off the others. */
  async lockSequence({ sequenceId }: { sequenceId: string }): Promise<KnowledgeSequenceRecord | null> {
    const found = this.lookup(sequenceId);
    if (!found || found.page.deletedAt) return null;
    return this.getSequence({ pageId: sequenceId });
  }

  /**
   * Its type isn't hidden in its sequence's home scope, and it is unstamped or a stamp scope is live
   * and readable under `read`.
   */
  #stampVisible(item: KnowledgeSequenceItemRecord, read: KnowledgeReadScope): boolean {
    if (read === 'all') return true;
    if (item.pageId && !this.lookup(item.pageId, read)?.readable) return false;
    if (item.type && read.hiddenItemTypes?.length) {
      const home = this.lookup(this.lookup(item.sequenceId)?.page.scopeId ?? '')?.page;
      if (!home || knowledgeItemTypeHidden(home, item.type, read)) return false;
    }
    if (item.stampScopeIds === null) return true;
    return item.stampScopeIds.some(id => {
      const found = this.lookup(id, read);
      return !!found?.readable && found.page.isScope && !found.page.deletedAt;
    });
  }

  #positioned(sequenceId: string, skip: string): KnowledgeSequenceItemRecord[] {
    return [...this.#s.items.values()]
      .filter(item => item.sequenceId === sequenceId && item.externalId !== skip && item.position !== null)
      .sort(compare);
  }

  async listSequenceSummaries({
    pageIds,
    read,
  }: {
    pageIds: string[];
    read: KnowledgeReadScope;
  }): Promise<KnowledgeSequenceSummary[]> {
    const counts = new Map(
      pageIds
        .filter(id => this.#s.sequences.has(id) && (read === 'all' || this.lookup(id, read)?.readable))
        .map(id => [id, 0]),
    );
    if (counts.size === 0) return [];
    for (const item of this.#s.items.values()) {
      const count = counts.get(item.sequenceId);
      if (count !== undefined && !item.deletedAt && this.#stampVisible(item, read))
        counts.set(item.sequenceId, count + 1);
    }
    return pageIds.flatMap(pageId => {
      const sequence = this.#s.sequences.get(pageId);
      return sequence && counts.has(pageId)
        ? [{ pageId, orderBy: sequence.orderBy, itemCount: counts.get(pageId)! }]
        : [];
    });
  }

  upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals: 'report';
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemBatchResult[]>;
  upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals?: 'throw';
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemUpsertResult[]>;
  upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals?: 'throw' | 'report';
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemBatchResult[]> {
    if (input.items.length === 0) return Promise.resolve([]);
    return this.serialize([input.sequenceId], async () => {
      const sequence = this.#liveSequence(input.sequenceId);
      const { sequenceId } = input;
      const all = () => [...this.#s.items.values()].filter(item => item.sequenceId === sequenceId);
      const positioned = (skip: string) => this.#positioned(sequenceId, skip);
      const { results, writes } = await planKnowledgeSequenceItemUpserts(
        sequence,
        input.items,
        {
          items: async ids => ids.flatMap(id => this.#s.items.get(keyOf(sequenceId, id)) ?? []).map(copy),
          holders: async positions =>
            all().flatMap(item =>
              item.position !== null && positions.includes(item.position)
                ? [{ position: item.position, externalId: item.externalId }]
                : [],
            ),
          last: async () => positioned('').at(-1)?.position ?? null,
          scopes: async ids =>
            ids.filter(id => {
              const page = this.lookup(id)?.page;
              return !!page && page.isScope && !page.deletedAt;
            }),
          nearest: async requests => {
            const held = positioned('').map(item => ({ position: item.position!, externalId: item.externalId }));
            return requests.map(({ position, side, exclude = [] }) => {
              const rows = held.filter(row => !exclude.includes(row.position));
              return side === 'after'
                ? rows.filter(row => row.position > position).slice(0, 2)
                : rows
                    .filter(row => row.position < position)
                    .slice(-2)
                    .reverse();
            });
          },
        },
        { refusals: input.refusals },
      );
      for (const { item, bodyLinks, stored } of writes) {
        this.#s.items.set(keyOf(sequenceId, item.externalId), copy(item));
        if (bodyLinks) this.#setItemLinks(sequenceId, item.id, bodyLinks, stored);
      }
      if (input.activity && knowledgeSequenceWriteChanged(results))
        this.pages.logSequenceUpdated(sequenceId, input.activity);
      return results;
    });
  }

  removeItems(input: {
    sequenceId: string;
    items: KnowledgeSequenceItemRemoveInput[];
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemRemoveResult[]> {
    if (input.items.length === 0) return Promise.resolve([]);
    return this.serialize([input.sequenceId], async () => {
      this.#liveSequence(input.sequenceId);
      const stored = input.items.flatMap(
        ({ externalId }) => this.#s.items.get(keyOf(input.sequenceId, externalId)) ?? [],
      );
      const { results, writes } = planKnowledgeSequenceItemRemoves(input.sequenceId, input.items, stored.map(copy));
      for (const item of writes) this.#s.items.set(keyOf(input.sequenceId, item.externalId), item);
      if (input.activity && knowledgeSequenceWriteChanged(results))
        this.pages.logSequenceUpdated(input.sequenceId, input.activity);
      return results;
    });
  }

  async getItemsByExternalId(input: {
    sequenceId: string;
    externalIds: string[];
  }): Promise<Map<string, KnowledgeSequenceItemRecord>> {
    const found = new Map<string, KnowledgeSequenceItemRecord>();
    for (const externalId of input.externalIds) {
      const item = this.#s.items.get(keyOf(input.sequenceId, externalId));
      if (item) found.set(externalId, copy(item));
    }
    return found;
  }

  async getItem(input: {
    sequenceId: string;
    id: string;
    read: KnowledgeReadScope;
  }): Promise<KnowledgeSequenceItemRecord | null> {
    if (!this.#s.sequences.has(input.sequenceId) || !this.lookup(input.sequenceId, input.read)?.readable) return null;
    const item = [...this.#s.items.values()].find(e => e.id === input.id && e.sequenceId === input.sequenceId);
    return item && this.#stampVisible(item, input.read) ? copy(item) : null;
  }

  async listItems(input: ListKnowledgeSequenceItemsInput): Promise<KnowledgeSequenceItemsPage> {
    checkKnowledgeSequenceReadLimit(input.limit);
    const typeFilter = knowledgeSequenceTypeFilter(input);
    const sequence = this.#s.sequences.get(input.sequenceId);
    if (!sequence || !this.lookup(input.sequenceId, input.read)?.readable) {
      return { items: [], nextCursor: null };
    }
    const cursor = input.cursor ? decodeKnowledgeSequenceCursor(input.cursor, sequence.orderBy) : undefined;
    const after: OrderKey | undefined = cursor && {
      id: cursor.id,
      occurredAt: cursor.orderBy === 'timeline' ? new Date(cursor.occurredAt) : null,
      position: cursor.orderBy === 'position' ? cursor.position : null,
    };
    const desc = (input.order ?? (sequence.orderBy === 'position' ? 'asc' : 'desc')) === 'desc';
    const since = input.since?.getTime();
    const until = input.until?.getTime();
    const matching = [...this.#s.items.values()]
      .filter(item => {
        if (item.sequenceId !== input.sequenceId) return false;
        if (item.deletedAt && !input.includeDeleted) return false;
        if (!this.#stampVisible(item, input.read)) return false;
        const time = item.occurredAt?.getTime();
        if (since !== undefined && (time === undefined || time < since)) return false;
        if (until !== undefined && (time === undefined || time >= until)) return false;
        if (!knowledgeSequenceTypeMatches(typeFilter, item.type)) return false;
        if (after) {
          const side = compare(item, after);
          if (desc ? side >= 0 : side <= 0) return false;
        }
        return true;
      })
      .sort((a, b) => (desc ? compare(b, a) : compare(a, b)));
    const items = matching.slice(0, input.limit).map(copy);
    const last = items.at(-1);
    return { items, nextCursor: matching.length > input.limit && last ? encodeKnowledgeSequenceCursor(last) : null };
  }

  async searchItems(input: SearchKnowledgeSequenceItemsInput): Promise<KnowledgeSequenceItemRecord[]> {
    checkKnowledgeSequenceReadLimit(input.limit);
    checkKnowledgeSearchProperties(input.properties);
    const typeFilter = knowledgeSequenceTypeFilter(input);
    const words = knowledgeSearchWords(input.query);
    // Dates order a timeline sequence only; on a position sequence they're shown, and position decides.
    const rankTime = (item: KnowledgeSequenceItemRecord) =>
      this.#s.sequences.get(item.sequenceId)?.orderBy === 'timeline'
        ? (item.occurredAt?.getTime() ?? -Infinity)
        : -Infinity;
    if (!words.length) return [];
    const visible = new Set<string>();
    for (const id of input.sequenceIds ?? this.#s.sequences.keys()) {
      if (!this.#s.sequences.has(id)) continue;
      const found = this.lookup(id, input.read);
      if (!found?.readable || found.page.deletedAt) continue;
      if (input.scopeIds && !input.scopeIds.includes(found.page.scopeId)) continue;
      visible.add(id);
    }
    const since = input.since?.getTime();
    const until = input.until?.getTime();
    const ranked = [...this.#s.items.values()]
      .filter(item => {
        if (!visible.has(item.sequenceId) || item.deletedAt) return false;
        if (!this.#stampVisible(item, input.read)) return false;
        if (!knowledgeSequenceTypeMatches(typeFilter, item.type)) return false;
        if (!matchesKnowledgeProperties(item.properties, input.properties)) return false;
        const time = item.occurredAt?.getTime();
        if (time === undefined) return since === undefined && until === undefined;
        return (since === undefined || time >= since) && (until === undefined || time < until);
      })
      .map(item => {
        const text = knowledgeSequenceItemSearchText(item);
        return { item, matched: words.filter(word => text.includes(word)).length };
      })
      .filter(hit => hit.matched > 0)
      .sort(
        (a, b) =>
          b.matched - a.matched ||
          rankTime(b.item) - rankTime(a.item) ||
          byPosition(a.item.position, b.item.position) ||
          (a.item.id < b.item.id ? -1 : 1),
      );
    const after = input.cursor === undefined ? -1 : ranked.findIndex(hit => hit.item.id === input.cursor);
    if (input.cursor !== undefined && after === -1) return [];
    return ranked.slice(after + 1, after + 1 + input.limit).map(hit => copy(hit.item));
  }

  async purgeItems(input: {
    sequenceId: string;
    deletedBefore: Date;
    limit: number;
  }): Promise<KnowledgeSequencePurgeResult> {
    checkKnowledgeSequencePurge(input);
    const found = this.lookup(input.sequenceId);
    const deletedAt = found?.page.deletedAt;
    if (found && (!deletedAt || deletedAt.getTime() >= input.deletedBefore.getTime())) {
      throw new KnowledgeSequencePurgeRefusedError(input.sequenceId);
    }
    const batch = [...this.#s.items.entries()].filter(([, item]) => item.sequenceId === input.sequenceId);
    const purged = batch.slice(0, input.limit);
    for (const [key, item] of purged) {
      this.#s.items.delete(key);
      this.#s.itemLinks.delete(keyOf(input.sequenceId, item.id));
      this.#s.linkRevisions.delete(keyOf(input.sequenceId, item.id));
    }
    const done = purged.length === batch.length;
    if (done) this.#s.sequences.delete(input.sequenceId);
    return { purgedIds: purged.map(([, item]) => item.id), done };
  }

  /** `stored: false` marks an item this write created: it has no revision to bump. */
  #setItemLinks(sequenceId: string, itemId: string, bodyLinks: KnowledgePageBodyLink[], stored = true): void {
    const key = keyOf(sequenceId, itemId);
    if (stored) this.#s.linkRevisions.set(key, (this.#s.linkRevisions.get(key) ?? 0) + 1);
    if (bodyLinks.length === 0) this.#s.itemLinks.delete(key);
    else
      this.#s.itemLinks.set(
        key,
        bodyLinks.map(link => ({ ...link })),
      );
  }

  async replaceItemLinks(input: {
    sequenceId: string;
    itemId: string;
    expectedVersion?: number;
    expectedLinkRevision?: number;
    bodyLinks: KnowledgePageBodyLink[];
  }): Promise<boolean> {
    if (input.expectedVersion !== undefined) {
      const item = this.#itemById(input.sequenceId, input.itemId);
      if (!item || item.version !== input.expectedVersion) return false;
    }
    if (
      input.expectedLinkRevision !== undefined &&
      (this.#s.linkRevisions.get(keyOf(input.sequenceId, input.itemId)) ?? 0) !== input.expectedLinkRevision
    ) {
      return false;
    }
    this.#setItemLinks(input.sequenceId, input.itemId, input.bodyLinks);
    return true;
  }

  async getItemLinkRevisions(input: { sequenceId: string; itemIds: string[] }): Promise<Map<string, number>> {
    const revisions = new Map<string, number>();
    for (const itemId of input.itemIds) {
      if (!this.#itemById(input.sequenceId, itemId)) continue;
      revisions.set(itemId, this.#s.linkRevisions.get(keyOf(input.sequenceId, itemId)) ?? 0);
    }
    return revisions;
  }

  #itemById(sequenceId: string, itemId: string): KnowledgeSequenceItemRecord | undefined {
    for (const item of this.#s.items.values()) if (item.sequenceId === sequenceId && item.id === itemId) return item;
    return undefined;
  }

  async listItemLinkSources(input: {
    refs?: string[];
    toPageIds?: string[];
    sequenceIds?: string[];
    after?: KnowledgeSequenceItemLinkSource;
    limit?: number;
  }): Promise<KnowledgeSequenceItemLinkSource[]> {
    const refs = new Set(input.refs ?? []);
    const targets = new Set(input.toPageIds ?? []);
    const sequenceIds = new Set(input.sequenceIds ?? []);
    const after = input.after;
    const sources: KnowledgeSequenceItemLinkSource[] = [];
    // A removed item keeps its link rows but is never re-resolved, so it must not take a repair slot.
    const live = new Set<string>();
    for (const item of this.#s.items.values()) if (!item.deletedAt) live.add(keyOf(item.sequenceId, item.id));
    for (const [key, links] of this.#s.itemLinks) {
      if (!live.has(key)) continue;
      if (
        (links.length > 0 && sequenceIds.has((JSON.parse(key) as [string, string])[0])) ||
        links.some(
          link =>
            [...refs].some(ref => link.ref === ref || link.ref.startsWith(`${ref}@`)) ||
            (link.toPageId !== null && targets.has(link.toPageId)),
        )
      ) {
        const [sequenceId, itemId] = JSON.parse(key) as [string, string];
        if (after && (sequenceId < after.sequenceId || (sequenceId === after.sequenceId && itemId <= after.itemId)))
          continue;
        sources.push({ sequenceId, itemId });
      }
    }
    sources.sort((a, b) =>
      a.sequenceId === b.sequenceId ? (a.itemId < b.itemId ? -1 : 1) : a.sequenceId < b.sequenceId ? -1 : 1,
    );
    return input.limit === undefined ? sources : sources.slice(0, input.limit);
  }

  /** Live items `read` may see, with their resolved body links. */
  #linkingItems(
    read: KnowledgeReadScope,
  ): Array<{ item: KnowledgeSequenceItemRecord; links: KnowledgePageBodyLink[] }> {
    const byId = new Map<string, KnowledgeSequenceItemRecord>();
    for (const item of this.#s.items.values()) byId.set(keyOf(item.sequenceId, item.id), item);
    const found: Array<{ item: KnowledgeSequenceItemRecord; links: KnowledgePageBodyLink[] }> = [];
    for (const [key, links] of this.#s.itemLinks) {
      const item = byId.get(key);
      if (item && !item.deletedAt && this.#s.sequences.has(item.sequenceId) && this.#stampVisible(item, read)) {
        found.push({ item, links });
      }
    }
    return found;
  }

  itemLinks(read: KnowledgeReadScope): Array<{ sequenceId: string; itemId: string; links: KnowledgePageBodyLink[] }> {
    return this.#linkingItems(read).map(({ item, links }) => ({ sequenceId: item.sequenceId, itemId: item.id, links }));
  }

  /** Whether a link's target is still there for `read`: a link to an item needs the item live and readable. */
  targetVisible(read: KnowledgeReadScope): (link: KnowledgePageBodyLink) => boolean {
    const visible = new Set<string>();
    for (const item of this.#s.items.values()) {
      if (!item.deletedAt && this.#s.sequences.has(item.sequenceId) && this.#stampVisible(item, read)) {
        visible.add(keyOf(item.sequenceId, item.id));
      }
    }
    return link => !link.toItemId || (link.toPageId !== null && visible.has(keyOf(link.toPageId, link.toItemId)));
  }

  itemLinkEdges(read: KnowledgeReadScope): Array<{ fromPageId: string; toPageId: string; count: number }> {
    const targetVisible = this.targetVisible(read);
    // One edge per linking item and target, whatever the ref's count: an item links a page or doesn't.
    return this.#linkingItems(read).flatMap(({ item, links }) =>
      [...new Set(links.flatMap(link => (link.toPageId === null || !targetVisible(link) ? [] : [link.toPageId])))].map(
        toPageId => ({
          fromPageId: item.sequenceId,
          toPageId,
          count: 1,
        }),
      ),
    );
  }
}
