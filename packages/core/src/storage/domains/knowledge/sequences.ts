import { createKnowledgeUlid } from './base';
import { isJsonValue, parseKnowledgeSequenceTime, withoutUndefinedProperties } from './json';
import { knowledgePositionBetween } from './pages';
import type { KnowledgePageBodyLink, KnowledgeProvenance, KnowledgeReadScope } from './pages';
import {
  checkKnowledgeProperties,
  checkKnowledgeSchemaRef,
  KNOWLEDGE_SEQUENCE_ITEM_TYPE,
  KnowledgeSchemaRequiredError,
  KnowledgeSequenceItemInvalidError,
} from './schemas';
import type { KnowledgePropertySchema } from './schemas';

export { parseKnowledgeSequenceTime };

/**
 * Sequences: a page whose ordered items (chat messages, deploys, milestones) live in their own table, keyed by
 * the source's ID, instead of one page per item. Reached through {@link KnowledgeStorage.sequences},
 * so on a transaction view it writes in the same transaction as the page writes.
 *
 * Items are read through their sequence page, so moving or deleting the page moves or hides every
 * item at once, with no item rewritten. An item may also carry stamps (`stampScopeIds`), like a
 * note: it is then visible only to readers of at least one stamp scope as well. Stamps only narrow.
 *
 * @experimental
 */

/** At most this many items come back from one read; more continue by cursor. */
export const MAX_KNOWLEDGE_SEQUENCE_READ_LIMIT = 100;

/** At most this many links on one item. */
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS = 10;
/** At most this many stamp scopes on one item. */
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_STAMPS = 8;
/** At most this many characters in an item's one-line title (and a link's title). */
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE = 300;
/**
 * Whether a title (an item's or a link's) is within {@link MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE}, counted in UTF-16 code
 * units: an astral character such as an emoji counts as two.
 */
export function knowledgeSequenceTitleFits(title: string): boolean {
  return title.length <= MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE;
}
/** At most this many bytes of an item's properties, serialized as JSON. */
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES = 16 * 1024;
const MAX_KNOWLEDGE_SEQUENCE_PROPERTIES_DEPTH = 2500;
/** At most this many types in one `types` read filter. */
export const MAX_KNOWLEDGE_SEQUENCE_TYPE_FILTER = 20;

/**
 * How a sequence orders its items, fixed when the page is marked: `timeline` by `occurredAt`, or
 * `position` by a fractional key set where the item goes.
 */
export type KnowledgeSequenceOrderBy = 'timeline' | 'position';

/** A position key: `[0-9a-z]`, never ending in `0`, as `knowledgePositionBetween` makes. */
export const KNOWLEDGE_SEQUENCE_POSITION = /^[0-9a-z]*[1-9a-z]$/;

/** What a sequence was marked with. */
export interface KnowledgeSequenceRecord {
  pageId: string;
  orderBy: KnowledgeSequenceOrderBy;
  /**
   * The name of the property schema its items' properties meet, from Knowledge config
   * `propertySchemas`; null for free-form items.
   */
  itemSchema: string | null;
}

/** One sequence in {@link KnowledgeSequencesStorage.listSequenceSummaries}. */
export interface KnowledgeSequenceSummary {
  pageId: string;
  orderBy: KnowledgeSequenceOrderBy;
  /** Non-deleted items readable by the caller, page items included. */
  itemCount: number;
}

/** The input to {@link KnowledgeSequencesStorage.markSequence}. */
export interface MarkKnowledgeSequenceInput {
  pageId: string;
  /** Default `timeline`. Fixed once marked. */
  orderBy?: KnowledgeSequenceOrderBy;
  /**
   * A property schema name, or `<importer id>/<name>` (`KNOWLEDGE_SCHEMA_REF`). Storage checks the name, not that config
   * declares it. Left out means none.
   */
  itemSchema?: string | null;
}

export interface KnowledgeSequenceItemLink {
  /** An http(s) URL. */
  url: string;
  title?: string;
}

export interface KnowledgeSequenceItemRecord {
  /** Store ID, stable for the item's life: edits keep it. */
  id: string;
  /** The sequence page's ID. */
  sequenceId: string;
  /** The source's own ID for the item, unique within its sequence. Compared byte for byte. */
  externalId: string;
  /**
   * When it happened at the source. A `timeline` sequence orders by this, then by `id`; a `position`
   * one may leave it null.
   */
  occurredAt: Date | null;
  /** Its order key on a `position` sequence (then by `id`); null on a `timeline` one. */
  position: string | null;
  /** When Knowledge first stored it. */
  writtenAt: Date;
  /** When the source last edited it, or null. */
  editedAt: Date | null;
  /**
   * Set when the source deleted it. Its title, body, links and properties are cleared and the row
   * kept, so a replay can't bring it back.
   */
  deletedAt: Date | null;
  /** The item's kind, e.g. `deploy`; null when untyped. A delete keeps it. */
  type: string | null;
  /** One line. */
  title: string | null;
  /** Markdown. */
  body: string | null;
  links: KnowledgeSequenceItemLink[];
  /** A JSON object. */
  properties: Record<string, unknown> | null;
  /** Starts at 1 and goes up by one with each change. */
  version: number;
  /** The Knowledge writer of the last change, e.g. `importer:slack`. */
  writtenBy: string;
  /**
   * Set on a page item: the child page this item places in the sequence. Its `externalId` is
   * `page:<pageId>`, its `title` follows the page's name, and on a `position` sequence its
   * `position` is the page's. Null on a light item.
   */
  pageId: string | null;
  /**
   * Storage metadata: the last explicit placement request (`position`, `after` or `before`) as a
   * JSON `[kind, value]` tuple, so a retry of it keeps the item's key and a new one moves it. Null
   * when none was given since the item was created or restored, and on page items.
   */
  placementIdentity: string | null;
  /**
   * The scope page ids that may see the item (any of them), sorted; null when unstamped, readable to
   * every reader of the sequence page. A stamp never widens past the page. A delete keeps them.
   */
  stampScopeIds: string[] | null;
}

/**
 * The whole item: an upsert replaces every field, so one left out is cleared. It needs some content:
 * a title, body, link or property.
 */
export interface UpsertKnowledgeSequenceItemInput {
  sequenceId: string;
  externalId: string;
  /** Required on a `timeline` sequence. */
  occurredAt?: Date | null;
  editedAt?: Date | null;
  type?: string | null;
  /** One line, at most {@link MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} characters. */
  title?: string | null;
  body?: string | null;
  /** At most {@link MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS}. */
  links?: KnowledgeSequenceItemLink[] | null;
  /**
   * The `[[ref]]`s in `body` as core resolved them, rows as {@link KnowledgePageBodyLink} (one per ref
   * key, refs at most `MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH` long). Not the item's own `links`. Written in
   * the item's transaction when the upsert creates or updates the item; an unchanged, ignored or refused
   * item writes none. Left out, the item's rows stay as they are; `[]` clears them. Rewriting a stored
   * item's rows bumps its link revision, as {@link KnowledgeSequencesStorage.replaceItemLinks} does.
   */
  bodyLinks?: KnowledgePageBodyLink[];
  /** A JSON object of at most {@link MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES} bytes. */
  properties?: Record<string, unknown> | null;
  /**
   * Where it goes on a `position` sequence, at most one of: an explicit `position` key, or `after` /
   * `before` another item's `externalId`. Left out, a new item goes last and an existing one stays
   * put. Refused on a `timeline` sequence.
   */
  position?: string;
  after?: string;
  before?: string;
  writtenBy: string;
  /** Bring back an item the source deleted. Without it, a deleted item stays deleted. */
  restore?: boolean;
  /**
   * Write only if the stored item is at this version; otherwise the call fails with
   * {@link KnowledgeSequenceItemVersionError} and writes nothing. A missing item has no version, so it fails too.
   * A matched version is authoritative: the edit is not ignored as stale by its `editedAt`.
   */
  expectedVersion?: number;
  /**
   * Scope page ids that may see the item (any of them), at most
   * {@link MAX_KNOWLEDGE_SEQUENCE_ITEM_STAMPS}, each a live scope page. Unlike the other fields,
   * left out keeps the stored stamps, so a replay that doesn't know them can't widen the item; `null`
   * clears them. `[]` is refused.
   */
  stampScopeIds?: string[] | null;
  /**
   * The property schema the item's properties meet: the one the sequence's `itemSchema` names,
   * resolved from config by the caller, or `null` for free-form. Required: left out, the write is
   * refused with {@link KnowledgeSchemaRequiredError}.
   */
  resolvedSchema: KnowledgePropertySchema | null;
}

/**
 * Who a sequence write is logged as. Left out, the write logs no page activity (the importer host
 * leaves it out; its run is the record).
 */
export interface KnowledgeSequenceWriteActivity {
  activity?: KnowledgeProvenance;
}

export type KnowledgeSequenceItemUpsertResult =
  | { status: 'created' | 'updated' | 'unchanged'; item: KnowledgeSequenceItemRecord }
  /**
   * Nothing changed: the item is deleted (and `restore` wasn't set), or the stored edit is newer
   * than this one, so an out-of-order replay can't roll an edit back.
   */
  | { status: 'ignored'; reason: 'deleted' | 'stale'; item: KnowledgeSequenceItemRecord };

/**
 * One slot of {@link KnowledgeSequencesStorage.upsertItems}: an upsert result, or, with
 * `refusals: 'report'`, the refusal of that item. A refused item writes nothing and the rest of the
 * call sees the store as if it had never been sent.
 */
export type KnowledgeSequenceItemBatchResult =
  | KnowledgeSequenceItemUpsertResult
  | { status: 'refused'; error: KnowledgeSequenceItemRefusal };

/** An item whose body links a page, as {@link KnowledgeSequencesStorage.listItemLinkSources} lists it. */
export interface KnowledgeSequenceItemLinkSource {
  sequenceId: string;
  /** The item's store `id`. */
  itemId: string;
}

/** The errors that refuse one item for what it says, not for the call as a whole. */
export type KnowledgeSequenceItemRefusal = TypeError | KnowledgeSequencePageItemError;

export type KnowledgeSequenceItemRemoveResult =
  | { status: 'removed' | 'unchanged'; item: KnowledgeSequenceItemRecord }
  /** No item with that `externalId`; nothing was stored. */
  | { status: 'missing' };

export interface KnowledgeSequenceItemRemoveInput {
  externalId: string;
  writtenBy: string;
  deletedAt?: Date;
  /** Remove only if the stored item is at this version, as on {@link UpsertKnowledgeSequenceItemInput.expectedVersion}. */
  expectedVersion?: number;
}

export interface ListKnowledgeSequenceItemsInput {
  sequenceId: string;
  /** The sequence page must be live and readable under this scope, or the read finds nothing. */
  read: KnowledgeReadScope;
  /** `occurredAt >= since`. */
  since?: Date;
  /** `occurredAt < until`. */
  until?: Date;
  /**
   * Along the sequence's order, descending or ascending. Defaults to `desc` (newest first) on a
   * `timeline` sequence and `asc` (first position first) on a `position` one.
   */
  order?: 'asc' | 'desc';
  /** At most {@link MAX_KNOWLEDGE_SEQUENCE_READ_LIMIT}. */
  limit: number;
  /** The `nextCursor` of the previous read, with the same other arguments. */
  cursor?: string;
  /** Include deleted items (content cleared). Off by default. */
  includeDeleted?: boolean;
  /** See {@link knowledgeSequenceTypeFilter}. */
  types?: string[];
  untyped?: boolean;
}

export interface KnowledgeSequenceItemsPage {
  items: KnowledgeSequenceItemRecord[];
  nextCursor: string | null;
}

export interface SearchKnowledgeSequenceItemsInput {
  /**
   * Matched by word, as page search does (`knowledgeSearchWords`): an item matches any word in its
   * title, body, link titles or string property values ({@link knowledgeSequenceItemSearchText}).
   */
  query: string;
  /** Require every named top-level property to equal its JSON scalar, without coercion. */
  properties?: Record<string, string | number | boolean | null>;
  /** Last hit's item id from the same search. No results if that hit no longer matches or is unreadable. */
  cursor?: string;
  /** Only items of live sequence pages readable under this scope. */
  read: KnowledgeReadScope;
  /** Only these sequences. */
  sequenceIds?: string[];
  /** Only sequences whose page is in one of these scopes. */
  scopeIds?: string[];
  /** `occurredAt >= since`. */
  since?: Date;
  /** `occurredAt < until`. */
  until?: Date;
  /** At most {@link MAX_KNOWLEDGE_SEQUENCE_READ_LIMIT}. */
  limit: number;
  /** See {@link knowledgeSequenceTypeFilter}. */
  types?: string[];
  untyped?: boolean;
}

/** Validate the same bounded, scalar-only predicate before any adapter ranks items. */
export function checkKnowledgeSearchProperties(properties: SearchKnowledgeSequenceItemsInput['properties']): void {
  if (properties === undefined) return;
  if (
    !properties ||
    typeof properties !== 'object' ||
    Array.isArray(properties) ||
    isJsonValue(properties) !== true ||
    Object.values(properties).some(value => value !== null && typeof value === 'object') ||
    new TextEncoder().encode(JSON.stringify(properties)).length > MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES
  ) {
    throw new RangeError(
      `properties must be a JSON object of scalar values up to ${MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES} bytes.`,
    );
  }
}

export type KnowledgeSequencePurgeResult = { purgedIds: string[]; done: boolean };

/** The most live child pages a page may have when it is marked a sequence; each gets a page item in one write. */
export const MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN = 1000;

/**
 * The page has more than {@link MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN} live child pages, so marking it
 * would write too many page items at once. Nothing was written: mark it first and add pages after.
 */
export class KnowledgeSequenceTooManyChildrenError extends Error {
  constructor(
    readonly pageId: string,
    readonly children: number,
  ) {
    super(
      `Knowledge page ${pageId} has ${children} child pages, more than the ${MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN} a sequence can be marked with.`,
    );
    this.name = 'KnowledgeSequenceTooManyChildrenError';
  }
}

/** The prefix of a page item's `externalId`; light items can't use it. */
export const KNOWLEDGE_SEQUENCE_PAGE_ITEM_PREFIX = 'page:';

/** The `externalId` of the page item that places child page `pageId` in its sequence. */
export function knowledgeSequencePageItemId(pageId: string): string {
  return `${KNOWLEDGE_SEQUENCE_PAGE_ITEM_PREFIX}${pageId}`;
}

/**
 * The item write names a page item (an `externalId` starting `page:`). Page items follow their page:
 * create, move, reorder or delete the page instead. Nothing was written.
 */
export class KnowledgeSequencePageItemError extends Error {
  constructor(
    readonly sequenceId: string,
    readonly externalId: string,
  ) {
    super(
      `Knowledge sequence item ${JSON.stringify(externalId)} on ${sequenceId} is a page item; change its page instead.`,
    );
    this.name = 'KnowledgeSequencePageItemError';
  }
}

/**
 * The keys child pages take as page items when a `position` sequence is marked: their own positions in
 * order, with a key that is missing, is not a sequence position key, or repeats an earlier sibling's
 * replaced by one between its neighbours, so every kept key round-trips through a cursor. Returns `[pageId, position]` in order; the caller writes changed keys back to the pages.
 */
export function knowledgeSequenceMarkPositions(
  children: { id: string; position?: string | null }[],
): [string, string][] {
  const sorted = [...children].sort((a, b) =>
    (a.position ?? '\uffff') < (b.position ?? '\uffff')
      ? -1
      : (a.position ?? '\uffff') > (b.position ?? '\uffff')
        ? 1
        : a.id < b.id
          ? -1
          : 1,
  );
  const placed: [string, string][] = [];
  for (const [index, child] of sorted.entries()) {
    const previous = placed.at(-1)?.[1];
    const fits = (c: { position?: string | null }) =>
      !!c.position && KNOWLEDGE_SEQUENCE_POSITION.test(c.position) && (previous === undefined || c.position > previous);
    if (fits(child)) {
      placed.push([child.id, child.position!]);
      continue;
    }
    const next = sorted.slice(index + 1).find(fits);
    placed.push([child.id, knowledgePositionBetween(previous, next?.position ?? undefined)]);
  }
  return placed;
}

/**
 * Refuses a child page's explicit position that is not a sequence position key (`[0-9a-z]`, not ending
 * in `0`), so its item's cursor can decode it.
 */
export function checkKnowledgeSequencePagePosition(position: string): void {
  if (!KNOWLEDGE_SEQUENCE_POSITION.test(position)) {
    invalid('position', `${JSON.stringify(position)} is not a sequence position key.`);
  }
}

/** Refuses a child page's position that another item of its `position` sequence holds. */
export function refuseKnowledgeSequencePagePosition(position: string): never {
  invalid('position', `${JSON.stringify(position)} is held by another item.`);
}

/** Refuses an item write to a page item's `externalId`. */
export function checkKnowledgeSequenceLightItem(sequenceId: string, externalId: string): void {
  if (externalId.startsWith(KNOWLEDGE_SEQUENCE_PAGE_ITEM_PREFIX)) {
    throw new KnowledgeSequencePageItemError(sequenceId, externalId);
  }
}

/** The page is already a sequence with the other `orderBy`, which can't change. Nothing was written. */
export class KnowledgeSequenceOrderByChangeError extends Error {
  constructor(
    readonly pageId: string,
    readonly orderBy: KnowledgeSequenceOrderBy,
  ) {
    super(`Knowledge sequence ${pageId} is ordered by ${orderBy}, which can't change.`);
    this.name = 'KnowledgeSequenceOrderByChangeError';
  }
}

/** The page isn't a live sequence. */
export class KnowledgeSequenceNotFoundError extends Error {
  constructor(readonly pageId: string) {
    super(`Knowledge page ${pageId} is not a live sequence.`);
    this.name = 'KnowledgeSequenceNotFoundError';
  }
}

/**
 * The item isn't at the version the call expected: someone wrote it since, or it doesn't exist
 * (`currentVersion` null). The whole call failed and wrote nothing.
 */
export class KnowledgeSequenceItemVersionError extends Error {
  constructor(
    readonly sequenceId: string,
    readonly externalId: string,
    readonly expectedVersion: number,
    readonly currentVersion: number | null,
  ) {
    super(
      `Knowledge sequence item ${JSON.stringify(externalId)} on ${sequenceId} is at version ${currentVersion ?? 'none'}, not ${expectedVersion}.`,
    );
    this.name = 'KnowledgeSequenceItemVersionError';
  }
}

function checkKnowledgeSequenceItemVersion(
  sequenceId: string,
  input: { externalId: string; expectedVersion?: number },
  stored: KnowledgeSequenceItemRecord | undefined,
): void {
  if (input.expectedVersion === undefined || stored?.version === input.expectedVersion) return;
  throw new KnowledgeSequenceItemVersionError(
    sequenceId,
    input.externalId,
    input.expectedVersion,
    stored?.version ?? null,
  );
}

/** Items of a sequence are only purged once its page has been deleted longer than the caller's cutoff. */
export class KnowledgeSequencePurgeRefusedError extends Error {
  constructor(readonly pageId: string) {
    super(`Knowledge sequence ${pageId} is live or was deleted after the purge cutoff; nothing was purged.`);
    this.name = 'KnowledgeSequencePurgeRefusedError';
  }
}

export abstract class KnowledgeSequencesStorage {
  /**
   * Makes a live page a sequence, writing a page item for each live child page: on a `timeline`
   * sequence at the child's `occurredAt` (else its `createdAt`), on a `position` one at the child's position (a child whose
   * key is missing or held by an earlier sibling gets a new key, written to the page too). Refuses with
   * {@link KnowledgeSequenceTooManyChildrenError} above {@link MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN}
   * children, `KnowledgeNotFoundError` when it isn't live, and
   * `KnowledgeSequenceSchemaInvalidError` for a malformed `itemSchema` name. It checks the name only,
   * not that config declares it: a sequence naming an unknown schema reads as `schemaMissing` and
   * Knowledge refuses its item upserts. Marking it again is a whole re-declaration: the same `orderBy`
   * and `itemSchema` are `unchanged` and write nothing; another `itemSchema` replaces the stored one in
   * place (`updated`), checking no existing item; another `orderBy` (default `timeline`) is
   * {@link KnowledgeSequenceOrderByChangeError}.
   */
  abstract markSequence(input: MarkKnowledgeSequenceInput): Promise<{ status: 'created' | 'unchanged' | 'updated' }>;
  /** What the page was marked with, live or deleted, or null when it isn't a sequence. For the host; no read scope. */
  abstract getSequence(input: { pageId: string }): Promise<KnowledgeSequenceRecord | null>;
  /**
   * Inside a write transaction (`storage.transaction`): holds off item writes on the sequence in every
   * other transaction until this one ends, and returns what the sequence is marked with, read under
   * the lock. Null, locking nothing, when it isn't a live sequence. Take it after any lock on the
   * sequence page (`lockPages`), never before, and before reading the items a write depends on.
   */
  abstract lockSequence(input: { sequenceId: string }): Promise<KnowledgeSequenceRecord | null>;
  /**
   * Readable sequences among `pageIds`, in input order, with the number of readable non-deleted
   * items (page items count). Other pages are left out. `read: 'all'` also includes deleted sequences.
   * One read per call; callers batch large lists.
   */
  abstract listSequenceSummaries(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
  }): Promise<KnowledgeSequenceSummary[]>;
  /**
   * Upserts by `(sequenceId, externalId)`. Unchanged fields are `unchanged` and write nothing. The
   * sequence must be live; properties are checked against the input's `resolvedSchema` (required;
   * `KnowledgeSchemaRequiredError` when left out). Refuses with {@link KnowledgeSequenceItemInvalidError},
   * or {@link KnowledgeSequencePageItemError} for a page item's `externalId`.
   *
   * Page items aren't written here: the page store writes them as child pages are created, moved in,
   * out or within the sequence, merged or deleted, in the same transaction as the page.
   */
  async upsertItem(
    input: UpsertKnowledgeSequenceItemInput & KnowledgeSequenceWriteActivity,
  ): Promise<KnowledgeSequenceItemUpsertResult> {
    const { sequenceId, activity, ...item } = input;
    return (await this.upsertItems({ sequenceId, items: [item], activity }))[0]!;
  }
  /**
   * Upserts `items` in order, in one transaction, each as {@link upsertItem} would after the ones
   * before it: an item may name an `after` / `before` anchor written earlier in the call, and an
   * `externalId` may repeat. Results come in input order. Any refusal refuses the whole call and
   * writes nothing, unless `refusals` is `'report'`: then a refused item gets
   * `{ status: 'refused', error }` in its slot, writes nothing, and the items after it are planned
   * as if it was never sent.
   * Stores read and write in chunks ({@link planKnowledgeSequenceItemUpserts}), so the statements a
   * call costs grow with its chunks, not its items; an `after` / `before` placement reads its
   * neighbour on its own. An empty call writes and checks nothing. With `activity`, a call that
   * changed at least one item logs one `sequence-updated` event on the sequence page, in the same
   * transaction.
   */
  abstract upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals: 'report';
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemBatchResult[]>;
  abstract upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals?: 'throw';
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemUpsertResult[]>;
  /**
   * Marks the item deleted and clears its content, keeping its type. Only on a positive signal from the
   * source. Refuses a page item with {@link KnowledgeSequencePageItemError}.
   */
  async removeItem(input: {
    sequenceId: string;
    externalId: string;
    writtenBy: string;
    deletedAt?: Date;
    expectedVersion?: number;
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemRemoveResult> {
    const { sequenceId, activity, ...item } = input;
    return (await this.removeItems({ sequenceId, items: [item], activity }))[0]!;
  }
  /**
   * {@link removeItem} for each of `items` in order, in one transaction; a refusal writes nothing.
   * `activity` logs as on {@link upsertItems}.
   */
  abstract removeItems(input: {
    sequenceId: string;
    items: KnowledgeSequenceItemRemoveInput[];
    activity?: KnowledgeProvenance;
  }): Promise<KnowledgeSequenceItemRemoveResult[]>;
  /**
   * The stored items of the sequence among `externalIds`, deleted ones included, keyed by
   * `externalId`; unknown ids are left out. No read scope: the host calls it, and a tool calls it
   * only for a sequence it already read under the run's scope.
   */
  abstract getItemsByExternalId(input: {
    sequenceId: string;
    externalIds: string[];
  }): Promise<Map<string, KnowledgeSequenceItemRecord>>;
  /**
   * One item by its store `id`, deleted ones included (content cleared), or null when the sequence
   * isn't a live sequence page readable under `read` or has no such item.
   */
  abstract getItem(input: {
    sequenceId: string;
    id: string;
    read: KnowledgeReadScope;
  }): Promise<KnowledgeSequenceItemRecord | null>;
  abstract listItems(input: ListKnowledgeSequenceItemsInput): Promise<KnowledgeSequenceItemsPage>;
  /**
   * Keyword search over item text ({@link knowledgeSequenceItemSearchText}). Ranked by how many query words match, then the
   * sequence's own order: newest `occurredAt` first (undated last) on a `timeline` sequence, `position` ascending on a
   * `position` sequence whatever its items are dated; then `id`. A page item matches on its page's name. Deleted items never match. The visibility filter applies before the
   * limit, so a hidden sequence can't take a slot.
   */
  abstract searchItems(input: SearchKnowledgeSequenceItemsInput): Promise<KnowledgeSequenceItemRecord[]>;
  /**
   * Replaces the body-link rows of one item (an empty list clears them), as core re-resolves them
   * after pages are created, moved, renamed or deleted. Rows are keyed by (`sequenceId`, `itemId`,
   * `ref`), as {@link UpsertKnowledgeSequenceItemInput.bodyLinks}. Bumps no version and logs nothing,
   * but bumps the item's link revision ({@link getItemLinkRevisions}). When `expectedVersion` is
   * supplied, a missing or changed item leaves its links untouched; when `expectedLinkRevision` is,
   * so does a link revision that moved on. Returns whether it wrote.
   */
  abstract replaceItemLinks(input: {
    sequenceId: string;
    itemId: string;
    expectedVersion?: number;
    expectedLinkRevision?: number;
    bodyLinks: KnowledgePageBodyLink[];
  }): Promise<boolean>;
  /**
   * The link revision of each stored item in `itemIds` (missing ones are left out): a counter that
   * every rewrite of a stored item's body-link rows bumps. Core reads it before it re-resolves an
   * item's links and passes it back as `expectedLinkRevision`, so a re-resolution that read the store
   * before a newer one wrote can't overwrite it.
   */
  abstract getItemLinkRevisions(input: { sequenceId: string; itemIds: string[] }): Promise<Map<string, number>>;
  /**
   * Items (distinct, unfiltered: core-internal) with a body link whose `ref` is in `refs`
   * (resolved or not), starts with a ref followed by `@`, resolved to a page in `toPageIds`, or that has any
   * body link and sits on a sequence in `sequenceIds`: ordered by `sequenceId` then `itemId`, after `after`
   * when given, at most `limit` when given.
   */
  abstract listItemLinkSources(input: {
    refs?: string[];
    toPageIds?: string[];
    sequenceIds?: string[];
    after?: KnowledgeSequenceItemLinkSource;
    limit?: number;
  }): Promise<KnowledgeSequenceItemLinkSource[]>;
  /**
   * Deletes up to `limit` items of a sequence whose page was deleted before `deletedBefore`, and
   * the sequence mark with the last batch (`done`). Refuses a live page, or one deleted since.
   * `purgedIds` come in no particular order. Until the purge, deleting the page only hides its
   * items: the mark and every item stay stored.
   */
  abstract purgeItems(input: {
    sequenceId: string;
    deletedBefore: Date;
    limit: number;
  }): Promise<KnowledgeSequencePurgeResult>;
  /**
   * The property schemas importers saved ({@link saveImporterSchemas}), keyed `<importer id>/<name>`,
   * as stored: Knowledge checks each before use. Empty before the first save.
   */
  abstract listImporterSchemas(): Promise<Record<string, unknown>>;
  /**
   * Saves property schemas for `importer`, in one transaction that holds off every other save of its
   * schemas. `plan` gets the schemas saved for it before, by local name, and returns the ones to
   * write; throwing from it writes nothing. Saved schemas it leaves out stay as they are.
   */
  abstract saveImporterSchemas(input: {
    importer: string;
    /** Full names whose definition histories must be read under the same lock as the write. */
    historyFor?: string[];
    plan: (
      stored: Record<string, unknown>,
      history?: ReadonlyMap<string, KnowledgePropertySchema[]>,
    ) => Record<string, KnowledgePropertySchema>;
  }): Promise<void>;
}

/**
 * Checks a mark's `itemSchema` name (the name only: storage can't see config) and returns it in
 * stored form, absent and null both null. Refuses with `KnowledgeSequenceSchemaInvalidError`.
 */
export function checkKnowledgeSequenceMark(input: Pick<MarkKnowledgeSequenceInput, 'itemSchema'>): {
  itemSchema: string | null;
} {
  const itemSchema = input.itemSchema ?? null;
  if (itemSchema !== null) checkKnowledgeSchemaRef(itemSchema);
  return { itemSchema };
}

/** The fields an upsert compares to decide `unchanged`; `position` is the key the upsert resolved. */
export function sameKnowledgeSequenceItem(
  stored: KnowledgeSequenceItemRecord,
  input: UpsertKnowledgeSequenceItemInput,
  position: string | null,
): boolean {
  const next = knowledgeSequenceItemContent(input);
  return (
    (stored.occurredAt?.getTime() ?? null) === (input.occurredAt?.getTime() ?? null) &&
    stored.position === position &&
    (stored.editedAt?.getTime() ?? null) === (input.editedAt?.getTime() ?? null) &&
    stored.type === next.type &&
    stored.title === next.title &&
    stored.body === next.body &&
    canonicalJson(stored.links) === canonicalJson(next.links) &&
    canonicalJson(stored.properties) === canonicalJson(next.properties) &&
    canonicalJson(stored.stampScopeIds) === canonicalJson(knowledgeSequenceItemStamps(input, stored)) &&
    stored.placementIdentity === knowledgeSequencePlacementIdentity(input, stored)
  );
}

/** The stamps an upsert stores: the input's, sorted and de-duplicated, or the stored ones when left out. */
export function knowledgeSequenceItemStamps(
  input: Pick<UpsertKnowledgeSequenceItemInput, 'stampScopeIds'>,
  stored: Pick<KnowledgeSequenceItemRecord, 'stampScopeIds'> | undefined,
): string[] | null {
  if (input.stampScopeIds === undefined) return stored?.stampScopeIds ?? null;
  if (input.stampScopeIds === null) return null;
  return [...new Set(input.stampScopeIds)].sort();
}

/**
 * The placement request an upsert records: its explicit `position`, `after` or `before`, else the
 * live stored one, so a content-only edit keeps it.
 */
export function knowledgeSequencePlacementIdentity(
  input: Pick<UpsertKnowledgeSequenceItemInput, 'position' | 'after' | 'before'>,
  stored: Pick<KnowledgeSequenceItemRecord, 'placementIdentity' | 'deletedAt'> | undefined,
): string | null {
  if (input.position !== undefined) return JSON.stringify(['position', input.position]);
  if (input.after !== undefined) return JSON.stringify(['after', input.after]);
  if (input.before !== undefined) return JSON.stringify(['before', input.before]);
  return stored && !stored.deletedAt ? stored.placementIdentity : null;
}

/** Older than what's stored: an edit time before the stored one, or none when one is stored. */
export function isStaleKnowledgeSequenceEdit(
  stored: KnowledgeSequenceItemRecord,
  input: UpsertKnowledgeSequenceItemInput,
): boolean {
  if (!stored.editedAt) return false;
  return !input.editedAt || input.editedAt.getTime() < stored.editedAt.getTime();
}

/**
 * JSON with object keys sorted, so two values compare equal whatever their key order. Built with
 * an explicit stack, so item properties nested as deep as their byte limit allows compare without
 * exhausting the call stack.
 */
function canonicalJson(root: unknown): string {
  const out: string[] = [];
  // A string is emitted as is; a value is serialized (objects and arrays push their parts).
  const work: Array<{ text: string } | { value: unknown }> = [{ value: root }];
  while (work.length > 0) {
    const next = work.pop()!;
    if ('text' in next) {
      out.push(next.text);
      continue;
    }
    const value = next.value;
    if (value === undefined) {
      // Only at the root (validated values hold no undefined): kept apart from null.
      out.push('undefined');
    } else if (value === null || typeof value !== 'object') {
      out.push(JSON.stringify(value));
    } else {
      const array = Array.isArray(value);
      const entries: Array<[string | null, unknown]> = array
        ? (value as unknown[]).map(inner => [null, inner])
        : Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const parts: Array<{ text: string } | { value: unknown }> = [{ text: array ? '[' : '{' }];
      entries.forEach(([key, inner], index) => {
        if (index > 0) parts.push({ text: ',' });
        if (key !== null) parts.push({ text: `${JSON.stringify(key)}:` });
        parts.push({ value: inner });
      });
      parts.push({ text: array ? ']' : '}' });
      for (let i = parts.length - 1; i >= 0; i--) work.push(parts[i]!);
    }
  }
  return out.join('');
}

/** The stored form of an item's optional fields: absent and empty both become null (or no links). */
export function knowledgeSequenceItemContent(
  input: UpsertKnowledgeSequenceItemInput,
): Pick<KnowledgeSequenceItemRecord, 'type' | 'title' | 'body' | 'links' | 'properties'> {
  const properties = withoutUndefinedProperties(input.properties);
  return {
    type: input.type ?? null,
    title: input.title || null,
    body: input.body || null,
    links: (input.links ?? []).map(link => (link.title ? { url: link.url, title: link.title } : { url: link.url })),
    properties: properties && Object.keys(properties).length > 0 ? { ...properties } : null,
  };
}

/**
 * The lowercased text search matches: title, body, link titles and string property values (also
 * strings inside arrays), one per line. Property keys, numbers and booleans aren't matched.
 */
export function knowledgeSequenceItemSearchText(
  item: Pick<KnowledgeSequenceItemRecord, 'title' | 'body' | 'links' | 'properties'>,
): string {
  const parts: string[] = [];
  if (item.title) parts.push(item.title);
  if (item.body) parts.push(item.body);
  for (const link of item.links) if (link.title) parts.push(link.title);
  for (const value of Object.values(item.properties ?? {})) {
    for (const inner of Array.isArray(value) ? value : [value]) if (typeof inner === 'string') parts.push(inner);
  }
  return parts.join('\n').toLowerCase();
}

function invalid(field: string, message: string): never {
  throw new KnowledgeSequenceItemInvalidError(field, `A sequence item's ${field} ${message}`);
}

/**
 * Checks an item against the item rules and the schema that applies to it
 * (`resolvedSchema`, see `checkKnowledgeProperties`). Refuses with {@link KnowledgeSequenceItemInvalidError}, or
 * {@link KnowledgeSequenceItemPropertiesError} for the schema.
 */
export function checkKnowledgeSequenceItemInput(
  input: UpsertKnowledgeSequenceItemInput,
  sequence: Pick<KnowledgeSequenceRecord, 'orderBy'>,
): void {
  const { orderBy } = sequence;
  if (input.resolvedSchema === undefined) throw new KnowledgeSchemaRequiredError();
  if (!input.externalId) throw new TypeError('A sequence item needs an externalId.');
  const placements = [input.position, input.after, input.before].filter(value => value !== undefined);
  if (orderBy === 'timeline') {
    if (!input.occurredAt) invalid('occurredAt', 'is required on a timeline sequence.');
    if (placements.length) invalid('position', 'is set only on a position sequence.');
  } else {
    if (placements.length > 1) invalid('position', 'takes one of position, after or before.');
    if (input.position !== undefined && !KNOWLEDGE_SEQUENCE_POSITION.test(input.position)) {
      invalid('position', 'must be [0-9a-z] and not end in 0.');
    }
    if (input.after === input.externalId || input.before === input.externalId) {
      invalid('position', "can't be placed next to itself.");
    }
  }
  for (const [name, value] of [
    ['occurredAt', input.occurredAt],
    ['editedAt', input.editedAt],
  ] as const) {
    if (value != null && (!(value instanceof Date) || Number.isNaN(value.getTime()))) {
      throw new TypeError(`A sequence item's ${name} must be a valid Date.`);
    }
  }
  const { title, links, type, stampScopeIds } = input;
  const properties = withoutUndefinedProperties(input.properties);
  if (stampScopeIds != null) {
    if (!Array.isArray(stampScopeIds) || stampScopeIds.length === 0) {
      invalid('stampScopeIds', 'must be a non-empty list, or null for none.');
    }
    if (stampScopeIds.some(id => typeof id !== 'string' || !id)) invalid('stampScopeIds', 'must be scope page ids.');
    if (new Set(stampScopeIds).size > MAX_KNOWLEDGE_SEQUENCE_ITEM_STAMPS) {
      invalid('stampScopeIds', `are at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_STAMPS}.`);
    }
  }
  if (title && (!knowledgeSequenceTitleFits(title) || /[\r\n]/.test(title))) {
    invalid('title', `must be one line of at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} characters.`);
  }
  if (links) {
    if (links.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS) {
      invalid('links', `are at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS}.`);
    }
    for (const link of links) {
      let protocol: string | undefined;
      try {
        protocol = new URL(link.url).protocol;
      } catch {
        protocol = undefined;
      }
      if (protocol !== 'http:' && protocol !== 'https:') invalid('links', 'must be http(s) URLs.');
      if (link.title && !knowledgeSequenceTitleFits(link.title)) {
        invalid('links', `titles are at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} characters.`);
      }
    }
  }
  if (properties != null) {
    if (typeof properties !== 'object' || Array.isArray(properties)) invalid('properties', 'must be a JSON object.');
    const plain = isJsonValue(properties, MAX_KNOWLEDGE_SEQUENCE_PROPERTIES_DEPTH);
    if (plain === 'too-deep') {
      invalid('properties', `nest at most ${MAX_KNOWLEDGE_SEQUENCE_PROPERTIES_DEPTH} levels.`);
    }
    if (!plain) {
      invalid(
        'properties',
        'must be plain JSON: no undefined, holes, cycles, getters, hidden or symbol keys, functions, non-finite numbers or class instances.',
      );
    }
    const json = JSON.stringify(properties);
    if (new TextEncoder().encode(json).length > MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES) {
      invalid('properties', `are at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES} bytes as JSON.`);
    }
  }
  if (type != null && !KNOWLEDGE_SEQUENCE_ITEM_TYPE.test(type)) {
    invalid('type', 'must be lowercase letters, digits, "_" or "-", starting with a letter or digit, at most 64.');
  }
  const content = knowledgeSequenceItemContent(input);
  if (!content.title && !content.body && content.links.length === 0 && !content.properties) {
    invalid('content', 'needs a title, body, link or property.');
  }
  checkKnowledgeProperties({
    resolvedSchema: input.resolvedSchema,
    type: content.type,
    properties: content.properties,
  });
}

/**
 * The `types`/`untyped` read filter: `types` alone keeps those types; `untyped` alone keeps untyped
 * items; both keep either; neither keeps everything. Applied before the limit. Refuses (RangeError)
 * an empty `types`, more than {@link MAX_KNOWLEDGE_SEQUENCE_TYPE_FILTER}, or a malformed key.
 * Returns null when nothing is filtered.
 */
export function knowledgeSequenceTypeFilter(input: {
  types?: string[];
  untyped?: boolean;
}): { types: string[]; untyped: boolean } | null {
  const { types, untyped = false } = input;
  if (types !== undefined) {
    if (types.length === 0 || types.length > MAX_KNOWLEDGE_SEQUENCE_TYPE_FILTER) {
      throw new RangeError(`A sequence type filter takes 1 to ${MAX_KNOWLEDGE_SEQUENCE_TYPE_FILTER} types.`);
    }
    if (!types.every(type => KNOWLEDGE_SEQUENCE_ITEM_TYPE.test(type))) {
      throw new RangeError('A sequence type filter takes item type keys only.');
    }
  }
  if (!types && !untyped) return null;
  return { types: types ?? [], untyped };
}

/** Whether an item passes {@link knowledgeSequenceTypeFilter}'s result. */
export function knowledgeSequenceTypeMatches(
  filter: { types: string[]; untyped: boolean } | null,
  type: string | null,
): boolean {
  if (!filter) return true;
  return type === null ? filter.untyped : filter.types.includes(type);
}

export function checkKnowledgeSequenceReadLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_KNOWLEDGE_SEQUENCE_READ_LIMIT) {
    throw new RangeError(`A sequence read takes a limit from 1 to ${MAX_KNOWLEDGE_SEQUENCE_READ_LIMIT}.`);
  }
}

/** Refuses (RangeError) a purge whose cutoff is not a valid date or whose batch is not a positive whole number. */
export function checkKnowledgeSequencePurge(input: { deletedBefore: Date; limit: number }): void {
  if (!(input.deletedBefore instanceof Date) || Number.isNaN(input.deletedBefore.getTime())) {
    throw new RangeError('A sequence purge takes a valid deletedBefore date.');
  }
  if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
    throw new RangeError('A sequence purge takes a limit of 1 or more.');
  }
}

/**
 * The key a new or moved item takes on a `position` sequence. `neighbour(externalId, side)` returns
 * that item's position and the position next to it on `side`, skipping the item being written, or
 * null when there's no such item; `last()` the highest position, or null when empty.
 */
export async function knowledgeSequenceItemPosition(
  input: UpsertKnowledgeSequenceItemInput,
  stored: KnowledgeSequenceItemRecord | undefined,
  find: {
    neighbour(externalId: string, side: 'after' | 'before'): Promise<{ position: string; next: string | null } | null>;
    last(): Promise<string | null>;
    /** Whether another item of the sequence holds `position`. */
    taken(position: string): Promise<boolean>;
  },
): Promise<string> {
  if (input.position !== undefined) {
    // Keys stay unique, so an anchor's neighbour never shares its key and there's always room beside it.
    if (input.position !== stored?.position && (await find.taken(input.position))) {
      invalid('position', `${JSON.stringify(input.position)} is held by another item.`);
    }
    return input.position;
  }
  // An unversioned replay of a relative placement (same edit time, same item, same anchor) keeps its key, even if
  // items arrived around it since. A different anchor at the same edit time is a move. A version-checked edit was
  // made against what the writer read, so it is always placed against where its anchor is now.
  if (
    (input.after !== undefined || input.before !== undefined) &&
    input.expectedVersion === undefined &&
    stored?.position &&
    !stored.deletedAt &&
    input.editedAt &&
    sameKnowledgeSequenceItem(stored, input, stored.position)
  ) {
    return stored.position;
  }
  for (const side of ['after', 'before'] as const) {
    const anchor = input[side];
    if (anchor === undefined) continue;
    const found = await find.neighbour(anchor, side);
    if (!found) invalid('position', `names no item ${JSON.stringify(anchor)} to go ${side}.`);
    // Already right beside the anchor on that side: keep the key.
    const kept = stored && !stored.deletedAt ? stored.position : null;
    if (kept !== null && input.expectedVersion !== undefined) {
      const [low, high] = side === 'after' ? [found.position, found.next] : [found.next, found.position];
      if ((low === null || kept > low) && (high === null || kept < high)) return kept;
    }
    return side === 'after'
      ? knowledgePositionBetween(found.position, found.next ?? undefined)
      : knowledgePositionBetween(found.next ?? undefined, found.position);
  }
  if (stored?.position) return stored.position;
  return knowledgePositionBetween((await find.last()) ?? undefined);
}

/** Opaque position after the last item returned: `(occurredAt, id)` or `(position, id)`. */
export function encodeKnowledgeSequenceCursor(item: {
  occurredAt: Date | null;
  position: string | null;
  id: string;
}): string {
  return item.position !== null ? `p${item.position}_${item.id}` : `t${item.occurredAt!.getTime()}_${item.id}`;
}

export type KnowledgeSequenceCursor =
  | { orderBy: 'timeline'; occurredAt: number; id: string }
  | { orderBy: 'position'; position: string; id: string };

/** Refuses (TypeError) a malformed cursor or one of the other order mode. */
export function decodeKnowledgeSequenceCursor(
  cursor: string,
  orderBy: KnowledgeSequenceOrderBy,
): KnowledgeSequenceCursor {
  if (orderBy === 'position') {
    const match = /^p([0-9a-z]+)_(.+)$/.exec(cursor);
    if (!match) throw new TypeError('Not a position sequence cursor.');
    return { orderBy, position: match[1]!, id: match[2]! };
  }
  const match = /^t(-?\d+)_(.+)$/.exec(cursor);
  const occurredAt = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(occurredAt)) throw new TypeError('Not a timeline sequence cursor.');
  return { orderBy, occurredAt, id: match[2]! };
}

/** What a store reads for {@link planKnowledgeSequenceItemUpserts}, under its sequence row lock. Each call is one read per chunk. */
export interface KnowledgeSequenceItemReads {
  /** Stored items among `externalIds`, deleted ones included. */
  items(externalIds: string[]): Promise<KnowledgeSequenceItemRecord[]>;
  /** Stored items holding any of `positions`. */
  holders(positions: string[]): Promise<Array<{ position: string; externalId: string }>>;
  /** The highest stored position, or null. */
  last(): Promise<string | null>;
  /**
   * For each request, the two nearest stored positions past `position` on `side` (`after`: greater,
   * ascending; `before`: less, descending), not among its `exclude`, with their holders; fewer when
   * there are fewer. In request order.
   */
  nearest(requests: KnowledgeSequenceNearestRequest[]): Promise<KnowledgeSequenceHolder[][]>;
  /** The live scope pages among `ids`; called once per call, only when an item sets stamps. */
  scopes(ids: string[]): Promise<string[]>;
}

/** A position to look past, for {@link KnowledgeSequenceItemReads.nearest}. */
export interface KnowledgeSequenceNearestRequest {
  position: string;
  side: 'after' | 'before';
  /** Stored positions to skip: keys the call already moved their items away from. */
  exclude?: string[];
}

/** A stored position and the item holding it. */
export interface KnowledgeSequenceHolder {
  position: string;
  externalId: string;
}

/** An item a call writes: its final record (`searchText` aside), and whether it was stored before the call. */
export interface KnowledgeSequenceItemWrite {
  item: KnowledgeSequenceItemRecord;
  stored: boolean;
  /** The item's body-link rows to write in its transaction, replacing its old ones; left out, they stay. */
  bodyLinks?: KnowledgePageBodyLink[];
}

/** A deep copy that goes through JSON for properties, which may nest deeper than `structuredClone` reaches. */
export function copyKnowledgeSequenceItem(item: KnowledgeSequenceItemRecord): KnowledgeSequenceItemRecord {
  return {
    ...item,
    occurredAt: item.occurredAt && new Date(item.occurredAt),
    writtenAt: new Date(item.writtenAt),
    editedAt: item.editedAt && new Date(item.editedAt),
    deletedAt: item.deletedAt && new Date(item.deletedAt),
    links: item.links.map(link => ({ ...link })),
    stampScopeIds: item.stampScopeIds && [...item.stampScopeIds],
    properties: item.properties === null ? null : JSON.parse(JSON.stringify(item.properties)),
  };
}

function isKnowledgeSequenceItemRefusal(error: unknown): error is KnowledgeSequenceItemRefusal {
  return error instanceof TypeError || error instanceof KnowledgeSequencePageItemError;
}

/**
 * Plans {@link KnowledgeSequencesStorage.upsertItems} for a store: checks every item, reads what the
 * call needs in a fixed number of batched reads (anchors on stored items in one grouped read), applies
 * the items in order over what it read, and returns each result and the rows to write. The store
 * writes the rows, one per `externalId`, in chunks. Throws on the first refusal, before anything is
 * written, unless `options.refusals` is `'report'` (see {@link KnowledgeSequencesStorage.upsertItems}).
 * Every store runs this, so the item rules live in one place.
 */
export async function planKnowledgeSequenceItemUpserts(
  sequence: KnowledgeSequenceRecord,
  inputs: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[],
  reads: KnowledgeSequenceItemReads,
  options: {
    refusals?: 'throw' | 'report';
    /** Takes each result at its turn, so a store still sees the ones before a refusal the plan throws. */
    onResult?: (result: KnowledgeSequenceItemBatchResult) => void;
  } = {},
): Promise<{ results: KnowledgeSequenceItemBatchResult[]; writes: KnowledgeSequenceItemWrite[] }> {
  const sequenceId = sequence.pageId;
  // A refused input is refused at its turn, so an earlier refusal still wins; a malformed one reads
  // nothing. With `refusals: 'report'`, an item refused for what it says takes its error into its slot.
  const early = new Map<number, unknown>();
  const refuse = (error: unknown): KnowledgeSequenceItemRefusal => {
    if (options.refusals !== 'report' || !isKnowledgeSequenceItemRefusal(error)) throw error;
    return error;
  };
  const items = inputs.map(input => ({ ...input, sequenceId }));
  items.forEach((input, index) => {
    try {
      checkKnowledgeSequenceLightItem(sequenceId, input.externalId);
      checkKnowledgeSequenceItemInput(input, sequence);
    } catch (error) {
      early.set(index, error);
    }
  });
  const valid = items.filter((_, index) => !early.has(index));
  const wanted = new Set<string>();
  for (const input of valid) {
    wanted.add(input.externalId);
    if (input.after !== undefined) wanted.add(input.after);
    if (input.before !== undefined) wanted.add(input.before);
  }
  // What each item looks like now: stored, then as the call has written it so far.
  const now = new Map<string, KnowledgeSequenceItemRecord>();
  // The keys the items in `now` hold, sorted, and which items hold each: placement looks up
  // neighbours, the tail and holders here instead of scanning every item the call has written.
  const keys: string[] = [];
  const keyHolders = new Map<string, Set<string>>();
  const firstAtOrPast = (key: string) => {
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid]! < key) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const setNow = (item: KnowledgeSequenceItemRecord) => {
    const old = now.get(item.externalId)?.position;
    if (old) {
      const held = keyHolders.get(old)!;
      held.delete(item.externalId);
      if (held.size === 0) {
        keyHolders.delete(old);
        keys.splice(firstAtOrPast(old), 1);
      }
    }
    now.set(item.externalId, item);
    if (item.position) {
      const held = keyHolders.get(item.position);
      if (held) held.add(item.externalId);
      else {
        keyHolders.set(item.position, new Set([item.externalId]));
        keys.splice(firstAtOrPast(item.position), 0, item.position);
      }
    }
  };
  const heldByOther = (key: string, self: string) => {
    const held = keyHolders.get(key);
    return held !== undefined && (held.size > 1 || !held.has(self));
  };
  for (const item of await reads.items([...wanted])) setNow(item);
  const before = new Set(now.keys());
  // Which item held each stored key before the call, among those it read.
  const storedAt = new Map(
    [...now.values()].flatMap(item => (item.position ? [[item.position, item.externalId]] : [])),
  );
  const positioned = sequence.orderBy === 'position';
  const explicit = positioned
    ? [...new Set(valid.flatMap(input => (input.position === undefined ? [] : [input.position])))]
    : [];
  const holders = new Map<string, string[]>();
  for (const { position, externalId } of explicit.length > 0 ? await reads.holders(explicit) : []) {
    holders.set(position, [...(holders.get(position) ?? []), externalId]);
  }
  let storedLast: Promise<string | null> | undefined;
  const stampIds = [...new Set(valid.flatMap(input => input.stampScopeIds ?? []))];
  const liveScopes = new Set(stampIds.length > 0 ? await reads.scopes(stampIds) : []);

  // Stored neighbours past anchor keys. One grouped read covers every anchor stored before the call;
  // an anchor the call itself placed lands inside a gap already read, so it needs no read of its own.
  const gaps: Array<KnowledgeSequenceNearestRequest & { rows: KnowledgeSequenceHolder[] }> = [];
  const exactGaps = new Map<string, (typeof gaps)[number]>();
  const readGaps = async (requests: KnowledgeSequenceNearestRequest[]) => {
    const rows = requests.length > 0 ? await reads.nearest(requests) : [];
    requests.forEach((request, i) => {
      const gap = { ...request, rows: rows[i] ?? [] };
      gaps.push(gap);
      const key = `${request.side}:${request.position}`;
      if (!exactGaps.has(key)) exactGaps.set(key, gap);
    });
  };
  if (positioned) {
    const anchored = new Map<string, KnowledgeSequenceNearestRequest>();
    for (const input of valid) {
      for (const [side, anchor] of [
        ['after', input.after],
        ['before', input.before],
      ] as const) {
        const position = anchor === undefined ? null : (now.get(anchor)?.position ?? null);
        if (position !== null) anchored.set(`${side}:${position}`, { position, side });
      }
    }
    await readGaps([...anchored.values()]);
  }
  // The rows past `at` are the rows past a read key `k` when no stored key lies between them.
  const covering = (at: string, side: 'after' | 'before') =>
    exactGaps.get(`${side}:${at}`) ??
    gaps.find(gap => {
      if (gap.side !== side) return false;
      const first = gap.rows[0]?.position;
      return side === 'after'
        ? gap.position <= at && (first === undefined || at < first)
        : gap.position >= at && (first === undefined || at > first);
    });
  const holds = (externalId: string, position: string) => now.get(externalId)?.position === position;
  // The nearest stored key past `at` still held by its stored item: a key the call moved away from
  // is free now, so placement reads past it, as a call per item would. A read past `from` skips the
  // keys the call vacated there, so a run of moved neighbours costs one read, not one per pair.
  const storedNext = async (at: string, side: 'after' | 'before', skip: string) => {
    for (let from = at; ;) {
      let gap = covering(from, side);
      if (!gap) {
        const exclude = [...storedAt.keys()].filter(
          position => (side === 'after' ? position > from : position < from) && vacated(position),
        );
        await readGaps([exclude.length > 0 ? { position: from, side, exclude } : { position: from, side }]);
        gap = gaps[gaps.length - 1]!;
      }
      const live = gap.rows.find(
        row => row.externalId !== skip && (!now.has(row.externalId) || holds(row.externalId, row.position)),
      );
      if (live) return live.position;
      // Fewer than two rows means nothing lies further out.
      if (gap.rows.length < 2) return null;
      from = gap.rows[gap.rows.length - 1]!.position;
    }
  };
  const vacated = (position: string) => {
    const holder = storedAt.get(position);
    return holder !== undefined && !holds(holder, position);
  };
  const taken = (position: string, self: string) => {
    if (heldByOther(position, self)) return true;
    // A stored holder the call has read since governs by what it looks like now.
    return (holders.get(position) ?? []).some(
      holder => holder !== self && (!now.has(holder) || holds(holder, position)),
    );
  };
  /** The nearest key past `at` held by an item the call knows, other than `skip`. */
  const writtenNext = (at: string, side: 'after' | 'before', skip: string) => {
    if (side === 'after') {
      for (let i = firstAtOrPast(at); i < keys.length; i++) {
        if (keys[i]! > at && heldByOther(keys[i]!, skip)) return keys[i]!;
      }
    } else {
      for (let i = firstAtOrPast(at) - 1; i >= 0; i--) if (heldByOther(keys[i]!, skip)) return keys[i]!;
    }
    return null;
  };
  const place = async (input: UpsertKnowledgeSequenceItemInput, stored: KnowledgeSequenceItemRecord | undefined) =>
    knowledgeSequenceItemPosition(input, stored, {
      neighbour: async (externalId, side) => {
        const anchor = externalId === input.externalId ? undefined : now.get(externalId);
        if (!anchor?.position) return null;
        const at = anchor.position;
        // The nearest key past the anchor, stored and still held, or written by the call.
        const found = [await storedNext(at, side, input.externalId), writtenNext(at, side, input.externalId)].filter(
          (key): key is string => key !== null && (side === 'after' ? key > at : key < at),
        );
        const next = found.length === 0 ? null : found.reduce((a, b) => ((side === 'after' ? b < a : b > a) ? b : a));
        return { position: at, next };
      },
      last: async () => {
        let tail = await (storedLast ??= reads.last());
        // The stored tail moved earlier in the call: the last key still held is further in.
        if (tail !== null && vacated(tail)) tail = await storedNext(tail, 'before', '');
        let i = keys.length - 1;
        while (i >= 0 && !heldByOther(keys[i]!, input.externalId)) i--;
        const found = [tail, i >= 0 ? keys[i]! : null].filter((key): key is string => key !== null);
        return found.length === 0 ? null : found.reduce((a, b) => (b > a ? b : a));
      },
      taken: async position => taken(position, input.externalId),
    });

  const planned: KnowledgeSequenceItemBatchResult[] = [];
  const results = {
    push(result: KnowledgeSequenceItemBatchResult) {
      planned.push(result);
      options.onResult?.(result);
    },
  };
  const changed = new Set<string>();
  // The last body links given by an input that wrote its item, per externalId.
  const bodyLinks = new Map<string, KnowledgePageBodyLink[]>();
  for (const [index, input] of items.entries()) {
    if (early.has(index)) {
      results.push({ status: 'refused', error: refuse(early.get(index)) });
      continue;
    }
    const stored = now.get(input.externalId);
    checkKnowledgeSequenceItemVersion(sequenceId, input, stored);
    // Settled before placement, so an older edit is ignored rather than refused over a key it no longer holds.
    if (stored?.deletedAt && !input.restore) {
      results.push({ status: 'ignored', reason: 'deleted', item: copyKnowledgeSequenceItem(stored) });
      continue;
    }
    // A matched expectedVersion is authoritative: the writer read this version, so a skewed clock can't make it stale.
    if (
      stored &&
      !stored.deletedAt &&
      input.expectedVersion === undefined &&
      isStaleKnowledgeSequenceEdit(stored, input)
    ) {
      results.push({ status: 'ignored', reason: 'stale', item: copyKnowledgeSequenceItem(stored) });
      continue;
    }
    const stampScopeIds = knowledgeSequenceItemStamps(input, stored);
    const deadStamp = input.stampScopeIds?.find(id => !liveScopes.has(id));
    if (deadStamp !== undefined) {
      results.push({
        status: 'refused',
        error: refuse(
          new KnowledgeSequenceItemInvalidError(
            'stampScopeIds',
            `A sequence item's stamp ${deadStamp} is not a live scope.`,
          ),
        ),
      });
      continue;
    }
    let position: string | null;
    try {
      position = positioned ? await place(input, stored) : null;
    } catch (error) {
      results.push({ status: 'refused', error: refuse(error) });
      continue;
    }
    const fields = {
      occurredAt: input.occurredAt ? new Date(input.occurredAt) : null,
      position,
      editedAt: input.editedAt ? new Date(input.editedAt) : null,
      ...knowledgeSequenceItemContent(input),
      writtenBy: input.writtenBy,
      pageId: null,
      placementIdentity: knowledgeSequencePlacementIdentity(input, stored),
      stampScopeIds,
    };
    let item: KnowledgeSequenceItemRecord;
    let status: 'created' | 'updated';
    if (!stored) {
      item = {
        id: createKnowledgeUlid(),
        sequenceId,
        externalId: input.externalId,
        writtenAt: new Date(),
        deletedAt: null,
        version: 1,
        ...fields,
      };
      status = 'created';
    } else {
      if (!stored.deletedAt && sameKnowledgeSequenceItem(stored, input, position)) {
        results.push({ status: 'unchanged', item: copyKnowledgeSequenceItem(stored) });
        continue;
      }
      item = { ...stored, ...fields, deletedAt: null, version: stored.version + 1 };
      // An item the call created stays `created` in the store's eyes; only its result says `updated`.
      status = 'updated';
    }
    setNow(item);
    changed.add(input.externalId);
    if (input.bodyLinks)
      bodyLinks.set(
        input.externalId,
        input.bodyLinks.map(link => ({ ...link })),
      );
    results.push({ status, item: copyKnowledgeSequenceItem(item) });
  }
  return {
    results: planned,
    writes: [...changed].map(externalId => {
      const links = bodyLinks.get(externalId);
      return { item: now.get(externalId)!, stored: before.has(externalId), ...(links ? { bodyLinks: links } : {}) };
    }),
  };
}

/** Plans {@link KnowledgeSequencesStorage.removeItems} over the stored items the call names, as {@link planKnowledgeSequenceItemUpserts} does. */
export function planKnowledgeSequenceItemRemoves(
  sequenceId: string,
  inputs: KnowledgeSequenceItemRemoveInput[],
  stored: KnowledgeSequenceItemRecord[],
): { results: KnowledgeSequenceItemRemoveResult[]; writes: KnowledgeSequenceItemRecord[] } {
  for (const input of inputs) checkKnowledgeSequenceLightItem(sequenceId, input.externalId);
  const now = new Map(stored.map(item => [item.externalId, item]));
  const changed = new Set<string>();
  const results: KnowledgeSequenceItemRemoveResult[] = inputs.map(input => {
    const item = now.get(input.externalId);
    checkKnowledgeSequenceItemVersion(sequenceId, input, item);
    if (!item) return { status: 'missing' };
    if (item.deletedAt) return { status: 'unchanged', item: copyKnowledgeSequenceItem(item) };
    const removed = {
      ...item,
      title: null,
      body: null,
      links: [],
      properties: null,
      placementIdentity: null,
      deletedAt: input.deletedAt ? new Date(input.deletedAt) : new Date(),
      writtenBy: input.writtenBy,
      version: item.version + 1,
    };
    now.set(input.externalId, removed);
    changed.add(input.externalId);
    return { status: 'removed', item: copyKnowledgeSequenceItem(removed) };
  });
  return { results, writes: [...changed].map(externalId => now.get(externalId)!) };
}

/** Splits `values` into runs of at most `size`, for stores that bind each value as a parameter. */
export function chunkKnowledgeSequenceValues<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += size) chunks.push(values.slice(i, i + size));
  return chunks;
}

/**
 * Whether a sequence write call changed an item, so a store logs its `sequence-updated` event:
 * a created, updated or removed slot. Unchanged, ignored, missing and refused slots wrote nothing.
 */
export function knowledgeSequenceWriteChanged(results: ReadonlyArray<{ status: string }>): boolean {
  return results.some(
    result => result.status === 'created' || result.status === 'updated' || result.status === 'removed',
  );
}
