import type {
  KnowledgeIndexCommit,
  KnowledgeIndexList,
  KnowledgeIndexRead,
  KnowledgeIndexRecord,
} from '@internal/core/knowledge-compat';
import type { KnowledgeRole, KnowledgeScopeDeclarations } from '../../../knowledge/declarations';
import { StorageDomain } from '../base';
import type { KnowledgeImportersStorage } from './importers';
import { knowledgePageRefs } from './page-refs';
import {
  KnowledgeMoveTooLargeError,
  KnowledgeScopeDeleteTooLargeError,
  MAX_KNOWLEDGE_DELETE_PAGES,
  MAX_KNOWLEDGE_MOVE_PAGES,
  knowledgeLimits,
} from './pages';
import type {
  KnowledgeLimits,
  CreateKnowledgePageInput,
  KnowledgeListedPin,
  KnowledgeNote,
  KnowledgePage,
  KnowledgePageStore,
  KnowledgePageWrite,
  KnowledgeProvenance,
  KnowledgeReadScope,
} from './pages';
import { stillPublished } from './publication';
import {
  checkKnowledgeSchemas,
  KnowledgeSequenceSchemaInvalidError,
  knowledgeSchemaFingerprint,
  planKnowledgeImporterSchemas,
} from './schemas';
import type { KnowledgePropertySchema } from './schemas';
import type {
  KnowledgeSequenceItemRemoveInput,
  KnowledgeSequenceItemRemoveResult,
  KnowledgeSequenceItemUpsertResult,
  KnowledgeSequencesStorage,
  MarkKnowledgeSequenceInput,
  UpsertKnowledgeSequenceItemInput,
} from './sequences';

/** @experimental Knowledge APIs are experimental and may change without notice. */
export const KNOWLEDGE_STORAGE_CONTRACT_VERSION = 5 as const;
/** @experimental Knowledge APIs are experimental and may change without notice. */
export const KNOWLEDGE_STORAGE_SCHEMA_VERSION = 4 as const;

/** @experimental Scoped limits can narrow, never extend, the service's own grants. */
export interface KnowledgePagePolicyInput {
  principals: readonly string[];
  read: Exclude<KnowledgeReadScope, 'all'>;
  schemaFingerprints?: Record<string, string>;
}

/** @experimental Only visible typed pages have roles. */
export interface KnowledgePagePolicy {
  visiblePageIds: string[];
  projectionEdges: NonNullable<KnowledgePagePolicyInput['read']['projectionEdges']>;
  typedPageRoles: Record<string, KnowledgeRole>;
}

/** @experimental Knowledge APIs are experimental and may change without notice. */
export interface KnowledgeStorageCapabilities {
  /** Persists validated page records and enforces collection requirements at placement. */
  pageRecordsV1?: boolean;
  /**
   * `applyPageWrites` saves the page record a write carries. Adapters from before it don't report it,
   * and would drop the record, so core saves typed pages one at a time on them.
   */
  supportsBatchedPageRecords?: boolean;
  pageProjectionsV1?: boolean;
  /** Resolve page policy on the service instead of enumerating pages locally. */
  remotePagePolicy?: boolean;
  /** Checks structural write preconditions at placement. */
  pagePlacementGuard?: boolean;
  contractVersion: typeof KNOWLEDGE_STORAGE_CONTRACT_VERSION;
  schemaVersion: 1 | typeof KNOWLEDGE_STORAGE_SCHEMA_VERSION;
  /** @experimental Atomic revision manifests for semantic indexing. Check `supportsIndexRecords === true` before use. */
  supportsIndexRecords?: boolean;
  supportsSchemaInspection: boolean;
  supportsExplicitReset: boolean;
  /**
   * The adapter stores a pin `kind` (`page` or `list`) with a list pin's `depth`. Adapters from before
   * pin kinds don't report it, and core refuses listing pins on them rather than store a page pin.
   */
  supportsPinKinds?: boolean;
  /**
   * Text columns refuse a NUL character (PostgreSQL) or lose what follows it (SQLite), so importers
   * refuse an item with one. JSON saved as text holds it.
   */
  cannotSaveNulText?: boolean;
  /** The adapter implements {@link KnowledgeStorage.transaction}. */
  supportsTransactions?: boolean;
  /** Atomically checks materializeScope.expectedParentId before expanding children or templates. */
  supportsExpectedParent?: boolean;
  /**
   * The adapter enforces {@link KnowledgeTransactionOptions.deadlineAt}. Without it, the option is
   * ignored and nothing bounds how long a transaction runs.
   */
  enforcesTransactionDeadline?: boolean;
  /**
   * `listPageActivity` accepts `since`, `until` and `before` (dated mode). Adapters without it don't
   * report it, and core refuses dated activity reads on them rather than return unbounded history.
   */
  supportsActivityDateRange?: boolean;
  /** Item searches honor properties and cursor, or explicitly refuse them on older servers. */
  supportsItemSearchOptions?: boolean;
  /**
   * `listPageActivity` accepts `order: 'asc'` and `after` (oldest first). Adapters without it don't
   * report it, and core refuses oldest-first activity reads on them.
   */
  supportsActivityAscending?: boolean;
  /** Oldest-first activity can filter by folderId and report the last position scanned. */
  supportsActivityFolder?: boolean;
  /**
   * `movePage` and batched `move` writes accept a new `key`. Importer items placed by `path` need
   * it, since a path change renames the page's key; adapters without it refuse those items.
   */
  supportsPageRekey?: boolean;
  /**
   * A write transaction excludes every other write transaction from its start (one at a time in
   * process, or the database's write lock held from BEGIN, as SQLite's write transactions do), and
   * `lockPages` holds nothing. Importer flushes then read their rows once instead of again after
   * locking. Where a write made outside any transaction can land at once (the in-memory store), the
   * flag still applies: `lockPages` holds nothing there, so a second read adds reads and no isolation.
   */
  serializedWriteTransactions?: boolean;
  /**
   * {@link KnowledgeStorage.createSequencePage} and {@link KnowledgeStorage.writeSequenceItems} are
   * atomic without {@link KnowledgeStorage.transaction} on the caller's side, as a hosted store's are
   * when its service runs them. Without it they need `supportsTransactions`.
   */
  supportsSequenceWrites?: boolean;
}

/**
 * The input to {@link KnowledgeStorage.writeSequenceItems}. `read` and `expect` are what the caller
 * asserts it checked access against: a store rechecks them, it doesn't authorize them. A hosted
 * service serving this to untrusted callers derives the read scope and writer from its own auth.
 *
 * @experimental
 */
export interface WriteKnowledgeSequenceItemsInput<Op extends 'upsert' | 'remove' = 'upsert' | 'remove'> {
  /** The sequence page. */
  pageId: string;
  /** The read scope the caller checked access under; the page must still be readable under it. */
  read: KnowledgeReadScope;
  /** What the caller checked access against. */
  expect: {
    /** The page's scope: a page moved elsewhere refuses. */
    scopeId: string;
    /** The sequence's item schema; left out, it isn't rechecked. */
    itemSchema?: string | null;
    /**
     * The item an edit or removal targets: live, of `type`, and written by `writtenBy`, or by anyone
     * with `anyWriter: true` (a scope owner removing another's item).
     */
    item?: { externalId: string; type: string | null } & ({ writtenBy: string } | { anyWriter: true });
  };
  write: Op extends 'upsert'
    ? { op: Op; items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[]; activity?: KnowledgeProvenance }
    : { op: Op; items: KnowledgeSequenceItemRemoveInput[]; activity?: KnowledgeProvenance };
}

/** @experimental What {@link KnowledgeStorage.writeSequenceItems} returns for a write of `Op`. */
export interface WriteKnowledgeSequenceItemsResult<Op extends 'upsert' | 'remove' = 'upsert' | 'remove'> {
  results: Op extends 'upsert' ? KnowledgeSequenceItemUpsertResult[] : KnowledgeSequenceItemRemoveResult[];
  /** The page's ref, read in the same transaction as the write. */
  ref: string;
}

function requireSequences(storage: KnowledgeStorage): KnowledgeSequencesStorage {
  const sequences = storage.sequences;
  if (!sequences) throw new KnowledgeUnsupportedCapabilityError('sequences');
  return sequences;
}

/** @experimental */
export interface KnowledgeTransactionOptions {
  /**
   * Absolute time (epoch ms) by which the transaction's work must be done, on adapters with
   * `enforcesTransactionDeadline`: waiting for a connection, every statement and every lock wait
   * share it, and no new work starts once it has passed. Past it the transaction rolls back and
   * fails with {@link KnowledgeTransactionDeadlineError}. It bounds when work starts and how long
   * statements run, not every round trip: BEGIN, ROLLBACK and a COMMIT already sent can overrun
   * it, so leave a margin. Ignored by a view's nested `transaction`, which shares the outer
   * deadline.
   */
  deadlineAt?: number;
}

/** @experimental Knowledge APIs are experimental and may change without notice. */
export type KnowledgeSchemaInspection =
  | { status: 'compatible'; schemaVersion: typeof KNOWLEDGE_STORAGE_SCHEMA_VERSION }
  | { status: 'uninitialized'; schemaVersion: null }
  | { status: 'incompatible-reset-required'; schemaVersion: number | null; reason: string }
  | { status: 'unavailable'; schemaVersion: null; reason: string };

/** @experimental Knowledge APIs are experimental and may change without notice. */
export interface KnowledgeSchemaSnapshot {
  available: boolean;
  tableNames: readonly string[];
  schemaVersion?: number;
  reason?: string;
}

/**
 * Classifies an adapter-provided, read-only schema snapshot. Adapters own the physical probe; this
 * helper owns version negotiation and never mutates the snapshot or backing store.
 *
 * @experimental Knowledge APIs are experimental and may change without notice.
 */
export function inspectKnowledgeSchema(snapshot: KnowledgeSchemaSnapshot): KnowledgeSchemaInspection {
  if (!snapshot.available) {
    return {
      status: 'unavailable',
      schemaVersion: null,
      reason: snapshot.reason ?? 'The Knowledge storage adapter is unavailable.',
    };
  }
  if (snapshot.tableNames.length === 0) return { status: 'uninitialized', schemaVersion: null };
  if (snapshot.schemaVersion === KNOWLEDGE_STORAGE_SCHEMA_VERSION) {
    return { status: 'compatible', schemaVersion: KNOWLEDGE_STORAGE_SCHEMA_VERSION };
  }
  return {
    status: 'incompatible-reset-required',
    schemaVersion: snapshot.schemaVersion ?? null,
    reason:
      snapshot.reason ??
      `Existing experimental Knowledge tables are not compatible with schema version ${KNOWLEDGE_STORAGE_SCHEMA_VERSION}.`,
  };
}

/** @experimental The input to {@link KnowledgeStorage.deleteScopeChunk}. */
export interface DeleteKnowledgeScopeChunkInput {
  /** The scope being deleted. */
  address: string;
  scopeId: string;
  /**
   * Every page still to delete, children before parents, as the caller confirmed them. The caller
   * sends the whole confirmed set on each call, up to {@link MAX_KNOWLEDGE_DELETE_PAGES} entries, so a
   * store that receives it over a network sizes its request limit for that.
   */
  remaining: Pick<KnowledgePage, 'id' | 'version' | 'parentId' | 'scopeId' | 'isScope'>[];
  /** Ids the caller has already seen outside `remaining` (kept or found); a child outside both is new. */
  known: string[];
  /** How many new pages the walk may find before the scope is over the deletion page limit. */
  maxNew: number;
  deletedBy: string;
  /** Pages to delete in this chunk. Default 500. */
  limit?: number;
}

/** @experimental What {@link KnowledgeStorage.deleteScopeChunk} did. */
export interface DeleteKnowledgeScopeChunkResult {
  /** Ids of the pages deleted or retired, from `remaining`. */
  deleted: string[];
  /** Ids from `remaining` now kept because a writer added children under them. */
  kept: string[];
  /** Ids of the pages found since the caller's count. */
  found: string[];
  /** Notes removed with the deleted pages. */
  notes: { id: string; pageId: string }[];
  /** `<pageId>/<itemId>` of the sequence items on the deleted pages. */
  itemRefs: string[];
}

/** @experimental Knowledge APIs are experimental and may change without notice. */
export class KnowledgeConflictError extends Error {
  constructor(id: string, message = `Knowledge record version conflict: ${id}`) {
    super(message);
    this.name = 'KnowledgeConflictError';
  }
}

export class KnowledgeNotFoundError extends Error {
  /** What was missing (`page`, `note`, ...) and the id or ref it was looked up by. */
  readonly type: string;
  readonly id: string;
  constructor(type: string, id: string) {
    super(`Knowledge ${type} not found: ${id}`);
    this.name = 'KnowledgeNotFoundError';
    this.type = type;
    this.id = id;
  }
}

export class KnowledgeSchemaResetRequiredError extends Error {
  readonly inspection: Extract<KnowledgeSchemaInspection, { status: 'incompatible-reset-required' }>;

  constructor(inspection: Extract<KnowledgeSchemaInspection, { status: 'incompatible-reset-required' }>) {
    super(
      `Knowledge schema reset required: ${inspection.reason}. Existing Knowledge data is not migrated. To replace it, call \`await storage.stores?.knowledge?.dangerouslyReset()\`, which deletes every Knowledge row and nothing else.`,
    );
    this.name = 'KnowledgeSchemaResetRequiredError';
    this.inspection = inspection;
  }
}

/** @experimental Why the deleted page cannot safely return to its original location. */
export class KnowledgePageRestoreError extends Error {
  constructor(
    readonly reason:
      | 'changed'
      | 'merged'
      | 'parent_missing'
      | 'parent_changed'
      | 'key_reused'
      | 'replaced'
      | 'schema_invalid'
      | 'access_denied',
  ) {
    super(`Cannot restore Knowledge page: ${reason}.`);
    this.name = 'KnowledgePageRestoreError';
  }
}

export class KnowledgeUnsupportedCapabilityError extends Error {
  constructor(capability: string, message?: string) {
    super(message ?? `This Knowledge storage adapter does not expose ${capability}.`);
    this.name = 'KnowledgeUnsupportedCapabilityError';
  }
}

/** A transaction ran past its `deadlineAt` and was rolled back; nothing in it was applied. Retrying is safe. */
export class KnowledgeTransactionDeadlineError extends Error {
  readonly retryable = true;
  constructor(options?: { cause?: unknown }) {
    super('The Knowledge transaction ran past its deadline and was rolled back.', options);
    this.name = 'KnowledgeTransactionDeadlineError';
  }
}

export function assertKnowledgeSchemaCompatible(inspection: KnowledgeSchemaInspection): void {
  if (inspection.status === 'compatible' || inspection.status === 'uninitialized') return;
  if (inspection.status === 'incompatible-reset-required') {
    throw new KnowledgeSchemaResetRequiredError(inspection);
  }
  throw new Error(`Knowledge schema inspection unavailable: ${inspection.reason}`);
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastUlidTime = -1;
let lastUlidRandom = 0n;

export function parseKnowledgeWikilinks(text: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  let contentStart = -1;

  for (let index = 0; index < text.length - 1; index++) {
    const pair = text.slice(index, index + 2);
    if (pair === '[[') {
      contentStart = index + 2;
      index++;
      continue;
    }
    if (pair !== ']]' || contentStart < 0) continue;

    const name = text.slice(contentStart, index).trim();
    const key = name.toLocaleLowerCase();
    if (name && !seen.has(key)) {
      seen.add(key);
      names.push(name);
    }
    contentStart = -1;
    index++;
  }

  return names;
}

function encodeCrockford(value: bigint, length: number): string {
  let encoded = '';
  for (let index = 0; index < length; index++) {
    encoded = CROCKFORD[Number(value & 31n)] + encoded;
    value >>= 5n;
  }
  return encoded;
}

export function createKnowledgeUlid(now = Date.now()): string {
  if (now <= lastUlidTime) {
    now = lastUlidTime;
    lastUlidRandom = (lastUlidRandom + 1n) & ((1n << 80n) - 1n);
  } else {
    lastUlidTime = now;
    lastUlidRandom = globalThis.crypto
      .getRandomValues(new Uint8Array(10))
      .reduce((value, byte) => (value << 8n) | BigInt(byte), 0n);
  }
  return `${encodeCrockford(BigInt(now), 10)}${encodeCrockford(lastUlidRandom, 16)}`;
}

export abstract class KnowledgeStorage extends StorageDomain implements KnowledgePageStore {
  verifyKnowledgeLimits?(): Promise<void>;
  get knowledgeLimits(): KnowledgeLimits | undefined {
    return undefined;
  }
  /** @experimental Reads share the surrounding transaction view. Results follow input order; missing keys are omitted. */
  readIndexRecords(_input: KnowledgeIndexRead): Promise<KnowledgeIndexRecord[]> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('index records'));
  }
  /** @experimental Lists share the surrounding transaction view. Returns at most limit records by ascending key after the exclusive cursor. */
  listIndexRecords(_input: KnowledgeIndexList): Promise<KnowledgeIndexRecord[]> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('index records'));
  }
  /**
   * Commits up to 1,000 changes atomically (64 KiB UTF-8 per value, no U+0000). A conflict returns false without changing records.
   * On a transaction view, changes roll back with the surrounding transaction. Indexing must use the root store
   * outside page transactions: commit the pending record before upserting vectors, which cannot roll back with pages.
   * @experimental
   */
  commitIndexRecords(_input: KnowledgeIndexCommit): Promise<boolean> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('index records'));
  }
  get routes(): KnowledgePageStore['routes'] {
    return undefined;
  }
  readonly #storageIsolationKey: unknown;

  constructor(config: { storageIsolationKey?: unknown } = {}) {
    super({ component: 'STORAGE', name: 'KNOWLEDGE' });
    this.#storageIsolationKey = config.storageIsolationKey ?? this;
  }

  /** @internal Transaction-bound lock for semantic tombstone checks. */
  lockEmbeddingSource?(pageId: string, noteId?: string, itemId?: string): Promise<void>;

  /** Identifies the physical Knowledge backend and namespace used by this domain. */
  getStorageIsolationKey(): unknown {
    return this.#storageIsolationKey;
  }

  /** Check placement after the read so a narrowing move during the query also invalidates its result. */
  protected async checkedProjection<T>(read: KnowledgeReadScope | undefined, result: Promise<T>): Promise<T> {
    const value = await result;
    if (!read || read === 'all' || !read.projectionEdges) return value;
    const ids = Object.keys(read.projectionEdges);
    const pages = ids.length ? await this.getPages({ ids, read: 'all' }) : [];
    if (
      pages.length !== ids.length ||
      pages.some(page => {
        const edge = read.projectionEdges?.[page.id];
        return !edge || page.deletedAt || page.parentId !== edge.parentId || page.scopeId !== edge.scopeId;
      })
    )
      throw new KnowledgeConflictError('page placement');
    const publications = read.scopeDiscovery?.publications;
    if (publications?.length) {
      const live = await this.routes?.list();
      if (!live || !stillPublished(publications, new Map(live.map(edge => [edge.id, edge]))))
        throw new KnowledgeConflictError('route publication');
    }
    return value;
  }

  /** @experimental Recheck policyVersion on every read and placement on projected reads. Only explicit restricted: false permits scope-only access. */
  resolvePagePolicy?(
    input: KnowledgePagePolicyInput,
  ): Promise<KnowledgePagePolicy & { policyVersion: string; restricted?: boolean }>;

  /** @internal Install the live plain-tree fast path when no typed page exists. */
  usePlainPageFilter?(read: Exclude<KnowledgeReadScope, 'all'>): boolean | Promise<boolean>;

  getCapabilities(): KnowledgeStorageCapabilities {
    return {
      contractVersion: KNOWLEDGE_STORAGE_CONTRACT_VERSION,
      schemaVersion: 1,
      supportsSchemaInspection: false,
      supportsExplicitReset: false,
    };
  }

  /** @internal Local counter only. No query, even after this transaction rolled back. */
  getTransactionStatementCount?(): number | undefined;

  /**
   * Runs `operation` against a view of this store whose reads and writes all belong to one
   * transaction: it commits when `operation` resolves and rolls back when it throws, and no other
   * connection sees its writes until it commits. A store method that fails inside the view undoes
   * only its own writes, so the caller can catch it and go on. `transaction` on the view joins the
   * same transaction the same way. Adapters in the same package can write their own tables through
   * the view, so they commit with the page writes.
   *
   * Calls on this store (not the view) while `operation` runs are outside the transaction. Await
   * calls on the view one at a time, as on a single connection.
   *
   * @experimental
   */
  transaction<T>(_operation: (tx: KnowledgeStorage) => Promise<T>, _options?: KnowledgeTransactionOptions): Promise<T> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('transactions'));
  }

  /**
   * On a {@link transaction} view: locks the pages' rows against other writers until commit, and
   * returns the id and version of each row it locked (a page that is gone has none). A no-op that
   * returns nothing on stores whose transactions already exclude every other writer (one write
   * transaction at a time). A store may also return nothing (`undefined`, its contract before
   * versions were returned): callers then have no versions to check and read the rows again.
   *
   * @experimental
   */
  lockPages(_ids: string[]): Promise<{ id: string; version: number }[] | void> {
    return Promise.resolve([]);
  }

  /**
   * On a {@link transaction} view: the ids of the live pages under `rootId` (not the root itself),
   * locked so no page can be added under, moved out of or removed from that subtree until commit.
   * A later {@link movePage} of `rootId` in the same transaction moves exactly these pages. Throws
   * {@link KnowledgeMoveTooLargeError} past {@link MAX_KNOWLEDGE_MOVE_PAGES}. The default walks the
   * children without locking, which holds on stores whose transactions exclude every other writer.
   *
   * @experimental
   */
  async lockSubtree(rootId: string): Promise<string[]> {
    const ids: string[] = [];
    const parents = [rootId];
    while (parents.length) {
      const parentId = parents.shift()!;
      let cursor: string | undefined;
      do {
        const page = await this.listChildPages({ parentId, read: 'all', ...(cursor ? { cursor } : {}) });
        for (const child of page.pages) {
          ids.push(child.id);
          parents.push(child.id);
        }
        // With the root, MAX_KNOWLEDGE_MOVE_PAGES descendants are already one page too many.
        if (ids.length >= MAX_KNOWLEDGE_MOVE_PAGES) throw new KnowledgeMoveTooLargeError(rootId, ids.length + 1);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }
    return ids;
  }

  /**
   * Importer bookkeeping on the same database and namespace as the pages, or undefined when the
   * adapter has none. On a {@link transaction} view it belongs to that transaction.
   *
   * @experimental
   */
  get importers(): KnowledgeImportersStorage | undefined {
    return undefined;
  }

  /**
   * Sequence items on the same database and namespace as the pages, or undefined when the adapter
   * has none. On a {@link transaction} view it belongs to that transaction.
   *
   * @experimental
   */
  get sequences(): KnowledgeSequencesStorage | undefined {
    return undefined;
  }

  /**
   * Creates a page and marks it a sequence, together: both commit or neither does. The default runs
   * {@link createPage} and `sequences.markSequence` in one {@link transaction}.
   *
   * @experimental
   */
  createSequencePage(input: {
    page: CreateKnowledgePageInput;
    sequence: Omit<MarkKnowledgeSequenceInput, 'pageId'>;
  }): Promise<KnowledgePage> {
    return this.transaction(async tx => {
      const page = await tx.createPage(input.page);
      await requireSequences(tx).markSequence({ ...input.sequence, pageId: page.id });
      return page;
    });
  }

  /**
   * Writes items to the sequence `pageId`, rechecking under its locks what the caller checked access
   * against: the page is live, readable under `read` and still in `expect.scopeId`; the sequence
   * still names `expect.itemSchema` (when given); and `expect.item` (when given) is live, has the same
   * type and, unless it says `anyWriter`, the same writer. An upsert of `expect.item` keeps that item's
   * stored `occurredAt`: an edit never re-dates it. A failed recheck writes nothing. Returns
   * the write's results and the page's ref, read in the same transaction. The default runs it in one
   * {@link transaction}, taking the page lock, then the sequence lock.
   *
   * @experimental
   */
  writeSequenceItems<Op extends 'upsert' | 'remove'>(
    input: WriteKnowledgeSequenceItemsInput<Op>,
  ): Promise<WriteKnowledgeSequenceItemsResult<Op>> {
    const { pageId, read, expect, write } = input;
    return this.transaction(async tx => {
      const sequences = requireSequences(tx);
      await tx.lockPages([pageId]);
      const now = await tx.getPage({ id: pageId, read });
      const locked = await sequences.lockSequence({ sequenceId: pageId });
      if (!now || now.deletedAt || now.scopeId !== expect.scopeId || !locked) {
        throw new KnowledgeConflictError(
          pageId,
          `Knowledge page "${pageId}" moved or was removed while writing to it; read it again.`,
        );
      }
      let target: { externalId: string; occurredAt: Date | null } | undefined;
      if (expect.item) {
        const { externalId, type } = expect.item;
        const stored = (await sequences.getItemsByExternalId({ sequenceId: pageId, externalIds: [externalId] })).get(
          externalId,
        );
        if (
          !stored ||
          stored.deletedAt ||
          ('writtenBy' in expect.item && stored.writtenBy !== expect.item.writtenBy) ||
          stored.type !== type
        ) {
          throw new KnowledgeNotFoundError('sequence item', externalId);
        }
        target = stored;
      }
      if (expect.itemSchema !== undefined && locked.itemSchema !== expect.itemSchema) {
        throw new KnowledgeConflictError(
          pageId,
          "This sequence's item schema changed while writing to it; read it again.",
        );
      }
      // `write.items` is typed by `Op`, which `write.op` doesn't narrow; the op decides which it is.
      const { items, activity } = write;
      const results =
        write.op === 'upsert'
          ? await sequences.upsertItems({
              sequenceId: pageId,
              // An edit of the checked item keeps the date it has now, not one read before the lock.
              items: (items as Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[]).map(item =>
                target && item.externalId === target.externalId ? { ...item, occurredAt: target.occurredAt } : item,
              ),
              activity,
            })
          : await sequences.removeItems({
              sequenceId: pageId,
              items: items as KnowledgeSequenceItemRemoveInput[],
              activity,
            });
      const { refs } = await knowledgePageRefs(tx, read, [now]);
      return { results, ref: refs.get(now.id) ?? now.id } as WriteKnowledgeSequenceItemsResult<Op>;
    });
  }

  async inspectSchema(): Promise<KnowledgeSchemaInspection> {
    return {
      status: 'unavailable',
      schemaVersion: null,
      reason: 'This Knowledge storage adapter does not support schema inspection.',
    };
  }

  async dangerouslyReset(): Promise<void> {
    throw new Error('This Knowledge storage adapter does not support an explicit Knowledge-only reset.');
  }

  /** Cached token budget from the last scope read, if the store supplies one. @internal */
  declare readonly pinnedMaxTokens?: number;

  /**
   * Scope declarations the store supplies itself, such as the scopes a hosted store's importers write
   * to, with their access rules. Knowledge merges them under its config's, reusing the answer for a
   * short window, so a declaration the store adds, removes or changes (revoking access included)
   * applies within it; a key the config declares keeps the config's declaration. None by default.
   *
   * @experimental
   */
  async getScopeDeclarations(): Promise<KnowledgeScopeDeclarations> {
    return {};
  }

  /**
   * Named property schemas the store supplies itself: by default the ones importers saved
   * ({@link saveImporterSchemas}) under `<importer id>/<name>`; a hosted store may supply its instance
   * config's instead. Knowledge checks each entry, skips an invalid one with a warning, and merges the
   * rest under its config's `propertySchemas` (a name the config declares keeps the config's schema),
   * reusing the answer for a short window. None on a store without sequences.
   *
   * @experimental
   */
  async getSchemas(): Promise<Record<string, unknown>> {
    const sequences = this.sequences;
    return typeof sequences?.listImporterSchemas === 'function' ? sequences.listImporterSchemas() : {};
  }

  /**
   * Saves the property schemas an importer declares, under `<importer id>/<name>`, so a Knowledge
   * without that importer still resolves them. A new name or a safe change (new types, labels,
   * descriptions, new optional properties) is saved without reading saved records. A new `revision`
   * can change anything: the definition it replaces is kept with {@link saveSchemaDefinition} first,
   * and the save is refused on a store without storage for it. Going back to a revision used before
   * keeps that revision's definitions, and refuses a shape they can't take. Any other change refuses the whole
   * save with `KnowledgeSequenceSchemaInvalidError`, leaving the saved schemas as they are. Saved
   * schemas, types and optional properties the importer no longer declares stay. Refuses with
   * {@link KnowledgeUnsupportedCapabilityError} on a store without sequences. Returns the names written.
   *
   * @experimental
   */
  async saveImporterSchemas(input: {
    importer: string;
    propertySchemas: Record<string, KnowledgePropertySchema>;
  }): Promise<{ saved: string[] }> {
    const sequences = this.sequences;
    if (typeof sequences?.saveImporterSchemas !== 'function') {
      throw new KnowledgeUnsupportedCapabilityError('saveImporterSchemas');
    }
    if (typeof input.importer !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(input.importer)) {
      throw new KnowledgeSequenceSchemaInvalidError('importer', 'must be an importer id.');
    }
    const declared = checkKnowledgeSchemas(input.propertySchemas);
    let saved: string[] = [];
    const kept = new Map<string, string>();
    for (;;) {
      const replaced = new Map<string, Parameters<NonNullable<KnowledgeStorage['saveSchemaDefinition']>>[0]>();
      await sequences.saveImporterSchemas({
        importer: input.importer,
        // A different writer can switch away and back to the same fingerprint between passes.
        // Remember what we saved, but read its history under the lock on every retry.
        historyFor: [...kept.keys()],
        plan: (stored, history) => {
          const write = planKnowledgeImporterSchemas({
            importer: input.importer,
            stored,
            declared,
            replaces: (local, definition) => {
              const name = `${input.importer}/${local}`;
              const fingerprint = knowledgeSchemaFingerprint(definition);
              if (kept.get(name) !== fingerprint) {
                replaced.set(name, { name, fingerprint, definition });
                return [];
              }
              const definitions = history?.get(name);
              if (!definitions) throw new KnowledgeUnsupportedCapabilityError('listSchemaDefinitions');
              return definitions;
            },
          });
          // Nothing is written until the definitions this replaces are kept.
          if (replaced.size) return {};
          saved = Object.keys(write).map(name => `${input.importer}/${name}`);
          return write;
        },
      });
      if (!replaced.size) return { saved };
      // Kept before the schemas change, then planned again: another run may have saved in between.
      for (const [key, definition] of replaced) {
        // A store that can't list definitions couldn't find the ones earlier pages follow.
        if (!this.listSchemaDefinitions || !this.saveSchemaDefinition) {
          throw new KnowledgeSequenceSchemaInvalidError(
            `propertySchemas.${definition.name}`,
            'can only change its revision in a database that stores schema definitions.',
          );
        }
        await this.saveSchemaDefinition(definition);
        kept.set(key, definition.fingerprint);
      }
    }
  }

  /**
   * Keeps a property schema's definition under its name and fingerprint, so a page's `schemaBinding`
   * still leads to the definition it was first saved with after the schema changes. Later edits under
   * the same revision are checked against the current definition. A definition already saved under the
   * same name and fingerprint stays as it is.
   *
   * @experimental
   */
  saveSchemaDefinition?(input: {
    name: string;
    fingerprint: string;
    definition: KnowledgePropertySchema;
  }): Promise<void>;

  /**
   * The definition saved under a name and fingerprint, or null when there is none.
   *
   * @experimental
   */
  getSchemaDefinition?(input: { name: string; fingerprint: string }): Promise<KnowledgePropertySchema | null>;

  /**
   * Every definition saved under a name, in no particular order: one revision can have several.
   *
   * @experimental
   */
  listSchemaDefinitions?(input: {
    name: string;
  }): Promise<{ fingerprint: string; definition: KnowledgePropertySchema }[]>;

  // Schema-4 page store (see ./pages.ts). Adapters override every method; the defaults refuse, so an
  // adapter that hasn't moved to schema 4 fails loudly instead of returning empty results.
  materializeScope(
    _input: Parameters<KnowledgePageStore['materializeScope']>[0],
  ): ReturnType<KnowledgePageStore['materializeScope']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('materializeScope'));
  }
  getScopesByAddress(
    _input: Parameters<KnowledgePageStore['getScopesByAddress']>[0],
  ): ReturnType<KnowledgePageStore['getScopesByAddress']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('getScopesByAddress'));
  }
  listScopeDeclarations(): ReturnType<KnowledgePageStore['listScopeDeclarations']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listScopeDeclarations'));
  }
  renameScopeDeclaration(
    _input: Parameters<KnowledgePageStore['renameScopeDeclaration']>[0],
  ): ReturnType<KnowledgePageStore['renameScopeDeclaration']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('renameScopeDeclaration'));
  }
  listChildScopes(
    _input: Parameters<KnowledgePageStore['listChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['listChildScopes']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listChildScopes'));
  }
  countChildScopes(
    _input: Parameters<KnowledgePageStore['countChildScopes']>[0],
  ): ReturnType<KnowledgePageStore['countChildScopes']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('countChildScopes'));
  }
  getPage(_input: Parameters<KnowledgePageStore['getPage']>[0]): ReturnType<KnowledgePageStore['getPage']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('getPage'));
  }
  getPages(_input: Parameters<KnowledgePageStore['getPages']>[0]): ReturnType<KnowledgePageStore['getPages']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('getPages'));
  }
  /**
   * The page `parentId` and its ancestors, nearest first: for each row what {@link getPage} would
   * return with the same `read`, deleted rows included. Stops after the first scope page, before
   * the first row `getPage` would return null for, or after {@link MAX_KNOWLEDGE_PAGE_DEPTH} + 1
   * rows. Lets a caller holding a page walk its parents in one call instead of one per level.
   *
   * The base class reads one {@link getPage} per level; adapters that can read the chain in one
   * query override it.
   *
   * @experimental
   */
  async getPageParents(input: { parentId: string; read: KnowledgeReadScope }): Promise<KnowledgePage[]> {
    const parents: KnowledgePage[] = [];
    let id: string | null = input.parentId;
    while (id && parents.length <= knowledgeLimits(this).pageDepth) {
      const page = await this.getPage({ id, read: input.read });
      if (!page) break;
      parents.push(page);
      id = page.isScope ? null : page.parentId;
    }
    return parents;
  }

  getPageByPath(
    _input: Parameters<KnowledgePageStore['getPageByPath']>[0],
  ): ReturnType<KnowledgePageStore['getPageByPath']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('getPageByPath'));
  }

  // Batch reads for importer flushes. Optional: an importer flush reads in batches only when the
  // store implements every one, and reads one row at a time otherwise. Each answer equals the
  // single-row read it names, so a caller can switch between the two without a behaviour change.

  /**
   * For each id, what {@link getPageParents} returns with `parentId: id`: that row and its
   * ancestors, nearest first, deleted rows included. Every requested id is a key; a missing or
   * unreadable one maps to `[]`.
   *
   * @experimental
   */
  getPageChains?(input: { ids: string[]; read: KnowledgeReadScope }): Promise<Record<string, KnowledgePage[]>>;
  /**
   * For each path, what {@link getPageByPath} returns for it under `scopeId`, in input order.
   *
   * @experimental
   */
  getPagesByPaths?(input: {
    scopeId: string;
    paths: string[][];
    read: KnowledgeReadScope;
  }): Promise<(KnowledgePage | null)[]>;
  /**
   * For each lookup, what {@link getPageByPath} returns for its `scopeId` and `path`, in input order.
   * Like {@link getPagesByPaths}, but the paths may be under different scopes.
   *
   * @experimental
   */
  getPagesAtPaths?(input: {
    lookups: { scopeId: string; path: string[] }[];
    read: KnowledgeReadScope;
  }): Promise<(KnowledgePage | null)[]>;
  /**
   * What {@link listPins} returns tier by tier, in one call: pins whose audience intersects a tier,
   * ranked by the first tier they match, newest first within it (`createdAt` desc, then `id` desc),
   * each pin once, at most `limit`. Takes the other {@link listPins} filters. `count` adds `total`,
   * the number of pins matching any tier.
   *
   * @experimental
   */
  listPinsByTier?(input: {
    tiers: string[][];
    read: KnowledgeReadScope;
    excludePageIds?: string[];
    withBody?: boolean;
    count?: boolean;
    limit?: number;
  }): Promise<{ pins: KnowledgeListedPin[]; total?: number }>;
  /**
   * For each parent, the position {@link createPage} places a new child after: the position of its
   * last live child, or `null` with none. Every requested id is a key. Takes no read scope, like
   * {@link createPage}: ask only for parents the caller may write under. A root (no parent) is not
   * expressible; importers never create one.
   *
   * @experimental
   */
  getLastChildPositions?(input: { parentIds: string[] }): Promise<Record<string, string | null>>;
  /**
   * For each page, every note {@link listNotes} returns for it, unpaginated, oldest first.
   * Every requested id is a key. Not bounded per page: ask only for pages whose notes you need.
   *
   * @experimental
   */
  listNotesByPages?(input: { pageIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, KnowledgeNote[]>>;
  /**
   * Of these pages, the ones nobody but `author` has written since `author` created them, or since
   * one of `noteIds` was added to them. Moves, merges and notes don't count as writing, with one
   * exception: someone else removing a note whose id starts with `knowledge-import-original:`. That
   * note said whose text the page holds. A page whose history doesn't show where that started is left
   * out. Order edits as they were saved, not by their timestamps: one that waited for the page's lock
   * can carry the earlier time.
   *
   * @experimental
   */
  getPagesWrittenOnlyBy?(input: { pageIds: string[]; noteIds: string[]; author: string }): Promise<string[]>;
  /**
   * For each root, the live ordinary pages under it, the ones {@link lockSubtree} would lock (not the
   * root, no scope pages, no deleted rows), unordered and not locked; `null` when it has more than
   * `limit`. Every requested id is a key; a missing root maps to `[]`. Takes no read scope, like
   * {@link lockSubtree}.
   *
   * @experimental
   */
  getPageSubtrees?(input: { rootIds: string[]; limit: number }): Promise<Record<string, KnowledgePage[] | null>>;
  /**
   * For each name, what {@link findPagesByName} returns for it with the same `read`, `scopeId` and
   * `limit` (the limit applies per name). Every requested name is a key, as given.
   *
   * @experimental
   */
  findPagesByNames?(input: {
    names: string[];
    read: KnowledgeReadScope;
    scopeId?: string;
    limit?: number;
  }): Promise<Record<string, KnowledgePage[]>>;
  /**
   * Source page ids (distinct, any order, unfiltered: core-internal) of body links with a `ref` in
   * `refs` that resolved to a page in `toPageIds`. Core uses it to find the pages that link to a
   * namesake by name, without reading the bodies of the pages that link to it by id or path.
   *
   * @experimental
   */
  listPageBodyLinkSourcesByRef?(input: { refs: string[]; toPageIds: string[] }): Promise<string[]>;

  /**
   * Applies `writes` in one transaction with the end state, activity rows and versions of making
   * the matching single writes one by one in input order. Activity rows are written in input order
   * (`replace-links` writes none). The store checks only versions (a write whose page is missing,
   * deleted or at another version throws) and key clashes, and the description and note token
   * bounds; the caller has already made every other check the single writes make (live parent, no
   * live children, depth and move limits, stamp scopes, mentions). A store may group the
   * statements, so a batch must also hold:
   * - at most one `create`, one `move` and one `delete` per page, and no `create`, `update` or `move` of a deleted one;
   * - a `create` doesn't take a key that a `move` in the batch frees.
   * - at most one `add-note` or `remove-note` per note.
   * A batch that breaks the first rule throws before writing; one that breaks the second may throw.
   * Any throw applies nothing, and the caller then rolls back and writes one by one.
   *
   * @experimental
   */
  applyPageWrites?(input: { writes: KnowledgePageWrite[] }): Promise<void>;

  findPagesByName(
    _input: Parameters<KnowledgePageStore['findPagesByName']>[0],
  ): ReturnType<KnowledgePageStore['findPagesByName']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('findPagesByName'));
  }
  listChildPages(
    _input: Parameters<KnowledgePageStore['listChildPages']>[0],
  ): ReturnType<KnowledgePageStore['listChildPages']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listChildPages'));
  }
  listPages(_input: Parameters<KnowledgePageStore['listPages']>[0]): ReturnType<KnowledgePageStore['listPages']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listPages'));
  }
  createPage(_input: Parameters<KnowledgePageStore['createPage']>[0]): ReturnType<KnowledgePageStore['createPage']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('createPage'));
  }
  updatePage(_input: Parameters<KnowledgePageStore['updatePage']>[0]): ReturnType<KnowledgePageStore['updatePage']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('updatePage'));
  }
  movePage(_input: Parameters<KnowledgePageStore['movePage']>[0]): ReturnType<KnowledgePageStore['movePage']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('movePage'));
  }
  mergePages(_input: Parameters<KnowledgePageStore['mergePages']>[0]): ReturnType<KnowledgePageStore['mergePages']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('mergePages'));
  }
  /** Transaction entry fence for writers that may lock multiple page rows. */
  async lockStructure(): Promise<void> {}

  /** Transaction-only fence for host scope deletion; unsupported stores refuse before mutation. */
  lockScopeDeletion(_input: { address: string; scopeId: string }): Promise<void> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('deleteScope'));
  }

  retireScope(_input: Parameters<KnowledgePageStore['deletePage']>[0]): Promise<KnowledgePage> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('deleteScope'));
  }

  /**
   * Deletes the next chunk of a confirmed scope deletion in one write: holds the scope's deletion
   * fence, rechecks every remaining page is as the caller confirmed it, keeps pages a writer has
   * since added children under (with those children's ancestors), removes the chunk's notes and
   * retires or deletes its pages. A store that can't hold a transaction for its caller runs this
   * itself. The default runs it in {@link transaction}.
   *
   * @experimental
   */
  deleteScopeChunk(input: DeleteKnowledgeScopeChunkInput): Promise<DeleteKnowledgeScopeChunkResult> {
    const { remaining, deletedBy } = input;
    const known = new Set(input.known);
    return this.transaction(async tx => {
      await tx.lockScopeDeletion({ address: input.address, scopeId: input.scopeId });
      await tx.lockPages(remaining.map(page => page.id));
      const current = new Map(
        (await tx.getPages({ ids: remaining.map(page => page.id), read: 'all' })).map(page => [page.id, page]),
      );
      for (const page of remaining) {
        const now = current.get(page.id);
        if (
          !now ||
          now.deletedAt ||
          now.version !== page.version ||
          now.parentId !== page.parentId ||
          now.scopeId !== page.scopeId ||
          !!now.isScope !== !!page.isScope
        ) {
          throw new KnowledgeConflictError(page.id);
        }
      }
      // Writers can add children after confirmation. Keep those children and their original
      // ancestors instead of aborting the whole delete or orphaning the new content.
      const parentOf = new Map(remaining.map(page => [page.id, page.parentId]));
      const kept = new Set<string>();
      const found: string[] = [];
      const candidates = remaining.slice(0, input.limit ?? 500);
      const live: { id: string }[] = [...candidates];
      for (let index = 0; index < live.length; index++) {
        for (const list of ['listChildPages', 'listChildScopes'] as const) {
          let cursor: string | undefined;
          do {
            const result = await tx[list]({ parentId: live[index]!.id, read: 'all', cursor, limit: 500 });
            for (const child of result.pages) {
              if (known.has(child.id) || parentOf.has(child.id)) continue;
              known.add(child.id);
              found.push(child.id);
              if (found.length > input.maxNew) throw new KnowledgeScopeDeleteTooLargeError(input.address);
              live.push(child);
              let ancestor: string | null | undefined = child.parentId;
              while (ancestor && parentOf.has(ancestor) && !kept.has(ancestor)) {
                kept.add(ancestor);
                ancestor = parentOf.get(ancestor);
              }
            }
            cursor = result.nextCursor;
          } while (cursor);
        }
      }
      const chunk = candidates.filter(page => !kept.has(page.id));
      const notes: { id: string; pageId: string }[] = [];
      const itemRefs: string[] = [];
      for (const page of chunk) {
        if (tx.sequences && (await tx.sequences.getSequence({ pageId: page.id }))) {
          let itemCursor: string | undefined;
          do {
            const batch = await tx.sequences.listItems({
              sequenceId: page.id,
              read: 'all',
              limit: 100,
              cursor: itemCursor,
            });
            itemRefs.push(...batch.items.map(item => `${page.id}/${item.id}`));
            itemCursor = batch.nextCursor ?? undefined;
          } while (itemCursor);
        }
        let cursor: string | undefined;
        const pageNotes: string[] = [];
        do {
          const batch = await tx.listNotes({ pageId: page.id, read: 'all', cursor, limit: 500 });
          pageNotes.push(...batch.notes.map(note => note.id));
          cursor = batch.nextCursor;
        } while (cursor);
        for (const id of pageNotes) {
          await tx.removeNote({ id, deletedBy, provenance: { author: deletedBy } });
        }
        notes.push(...pageNotes.map(id => ({ id, pageId: page.id })));
        const target = { id: page.id, expectedVersion: page.version, deletedBy };
        if (page.isScope) await tx.retireScope(target);
        else await tx.deletePage(target);
      }
      return { deleted: chunk.map(page => page.id), kept: [...kept], found, notes, itemRefs };
    });
  }

  /** @internal Restore a tombstone only after the host validates the locked rows. */
  restoreDeletedPage?(input: {
    id: string;
    expectedVersion: number;
    provenance: KnowledgeProvenance;
    validate(page: KnowledgePage, parent: KnowledgePage): Promise<void>;
  }): Promise<KnowledgePage>;

  deletePage(_input: Parameters<KnowledgePageStore['deletePage']>[0]): ReturnType<KnowledgePageStore['deletePage']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('deletePage'));
  }
  getNote(_input: Parameters<KnowledgePageStore['getNote']>[0]): ReturnType<KnowledgePageStore['getNote']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('getNote'));
  }
  countChildPages(
    _input: Parameters<KnowledgePageStore['countChildPages']>[0],
  ): ReturnType<KnowledgePageStore['countChildPages']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('countChildPages'));
  }
  replacePageBodyLinks(
    _input: Parameters<KnowledgePageStore['replacePageBodyLinks']>[0],
  ): ReturnType<KnowledgePageStore['replacePageBodyLinks']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('replacePageBodyLinks'));
  }
  listPageBodyLinkSources(
    _input: Parameters<KnowledgePageStore['listPageBodyLinkSources']>[0],
  ): ReturnType<KnowledgePageStore['listPageBodyLinkSources']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listPageBodyLinkSources'));
  }
  countPageLinks(
    _input: Parameters<KnowledgePageStore['countPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['countPageLinks']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('countPageLinks'));
  }
  listPageLinks(
    _input: Parameters<KnowledgePageStore['listPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['listPageLinks']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listPageLinks'));
  }
  listItemLinkWindow(
    _input: Parameters<KnowledgePageStore['listItemLinkWindow']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinkWindow']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listItemLinkWindow'));
  }
  listItemLinksTo(
    _input: Parameters<KnowledgePageStore['listItemLinksTo']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinksTo']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listItemLinksTo'));
  }
  countNotes(_input: Parameters<KnowledgePageStore['countNotes']>[0]): ReturnType<KnowledgePageStore['countNotes']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('countNotes'));
  }
  listNotes(_input: Parameters<KnowledgePageStore['listNotes']>[0]): ReturnType<KnowledgePageStore['listNotes']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listNotes'));
  }
  listNotesMentioning(
    _input: Parameters<KnowledgePageStore['listNotesMentioning']>[0],
  ): ReturnType<KnowledgePageStore['listNotesMentioning']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listNotesMentioning'));
  }
  addNote(_input: Parameters<KnowledgePageStore['addNote']>[0]): ReturnType<KnowledgePageStore['addNote']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('addNote'));
  }
  restampNote(_input: Parameters<KnowledgePageStore['restampNote']>[0]): ReturnType<KnowledgePageStore['restampNote']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('restampNote'));
  }
  removeNote(_input: Parameters<KnowledgePageStore['removeNote']>[0]): ReturnType<KnowledgePageStore['removeNote']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('removeNote'));
  }
  restoreNote(_input: Parameters<KnowledgePageStore['restoreNote']>[0]): ReturnType<KnowledgePageStore['restoreNote']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('restoreNote'));
  }
  searchPages(_input: Parameters<KnowledgePageStore['searchPages']>[0]): ReturnType<KnowledgePageStore['searchPages']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('searchPages'));
  }
  listPageActivity(
    _input: Parameters<KnowledgePageStore['listPageActivity']>[0],
  ): ReturnType<KnowledgePageStore['listPageActivity']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listPageActivity'));
  }
  /**
   * @experimental Last visible position of `listPageActivity({ read, order: 'asc' })`, or
   * `undefined` for an empty feed. Pass the opaque position as `after` on the same feed.
   * When absent, walk the ascending feed to its last event instead.
   */
  getPageActivityBoundary?(input: { read: KnowledgeReadScope }): Promise<string | undefined>;

  addPinAudience(
    _input: Parameters<KnowledgePageStore['addPinAudience']>[0],
  ): ReturnType<KnowledgePageStore['addPinAudience']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('addPinAudience'));
  }
  removePinAudience(
    _input: Parameters<KnowledgePageStore['removePinAudience']>[0],
  ): ReturnType<KnowledgePageStore['removePinAudience']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('removePinAudience'));
  }
  listPins(_input: Parameters<KnowledgePageStore['listPins']>[0]): ReturnType<KnowledgePageStore['listPins']> {
    return Promise.reject(new KnowledgeUnsupportedCapabilityError('listPins'));
  }
}
