import { createKnowledgeUlid } from './base';
import { knowledgePositionBetween } from './pages';
import type { KnowledgeReadScope } from './pages';

/**
 * Sequences: a page whose ordered items (chat messages, deploys, milestones) live in their own table, keyed by
 * the source's ID, instead of one page per item. Reached through {@link KnowledgeStorage.sequences},
 * so on a transaction view it writes in the same transaction as the page writes.
 *
 * Items carry no scope: they are read through their sequence page, so moving or deleting the page
 * moves or hides every item at once, with no item rewritten.
 *
 * @experimental
 */

/** At most this many items come back from one read; more continue by cursor. */
export const MAX_KNOWLEDGE_SEQUENCE_READ_LIMIT = 100;

export interface KnowledgeSequenceItemAuthor {
  /** The person's ID at the source. */
  sourceId: string;
  name?: string;
}

/** At most this many links on one item. */
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS = 10;
/** At most this many characters in an item's one-line title (and a link's title). */
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE = 300;
/** At most this many bytes of an item's properties, serialized as JSON. */
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES = 16 * 1024;
/** At most this many types in one `types` read filter. */
export const MAX_KNOWLEDGE_SEQUENCE_TYPE_FILTER = 20;
/** An item type key: lowercase letters, digits, `_` and `-`, starting with a letter or digit, at most 64 characters. */
export const KNOWLEDGE_SEQUENCE_ITEM_TYPE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * How a sequence orders its items, fixed when the page is marked: `timeline` by `occurredAt`, or
 * `position` by a fractional key set where the item goes.
 */
export type KnowledgeSequenceOrderBy = 'timeline' | 'position';

/** A position key: `[0-9a-z]`, never ending in `0`, as `knowledgePositionBetween` makes. */
export const KNOWLEDGE_SEQUENCE_POSITION = /^[0-9a-z]*[1-9a-z]$/;

/** At most this many properties in one properties schema. */
export const MAX_KNOWLEDGE_SEQUENCE_SCHEMA_PROPERTIES = 50;
/** At most this many entries in a scalar array property, and the largest `maxItems`. */
export const MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS = 1000;
/** At most this many declared item types on one sequence. */
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPES = 50;
/** At most this many bytes for a sequence's `itemTypes`, and for its `propertiesSchema`, as JSON. */
export const MAX_KNOWLEDGE_SEQUENCE_DECLARATION_BYTES = 64 * 1024;
/** At most this many levels of objects and arrays in a declaration, the outer object counting as one. */
export const MAX_KNOWLEDGE_SEQUENCE_JSON_DEPTH = 64;
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_LABEL = 80;
export const MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_DESCRIPTION = 500;

/** One property of a properties schema: a scalar, an ISO 8601 `date` string, or an array of scalars. */
export type KnowledgeSequencePropertySchema =
  | { type: 'string'; enum?: string[]; description?: string }
  | { type: 'number'; enum?: number[]; description?: string }
  | { type: 'boolean'; description?: string }
  | { type: 'date'; description?: string }
  | {
      type: 'array';
      items: { type: 'string' | 'number' };
      /** At most {@link MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS}, which is also the default. */
      maxItems?: number;
      description?: string;
    };

/**
 * A small JSON Schema subset for item properties, the same one page properties will use. Keys it
 * doesn't name are allowed and unchecked (`additionalProperties` is always true).
 */
export interface KnowledgeSequencePropertiesSchema {
  type: 'object';
  /** At most {@link MAX_KNOWLEDGE_SEQUENCE_SCHEMA_PROPERTIES}. */
  properties: Record<string, KnowledgeSequencePropertySchema>;
  /** Keys of `properties` an item must have. */
  required?: string[];
}

/** A declared item type: how to show it, and the schema its items' properties must meet, if any. */
export interface KnowledgeSequenceItemType {
  label?: string;
  description?: string;
  propertiesSchema?: KnowledgeSequencePropertiesSchema;
}

/** Declared item types by type key. Items may also use types that aren't declared; those are free-form. */
export type KnowledgeSequenceItemTypes = Record<string, KnowledgeSequenceItemType>;

/** What a sequence was marked with. */
export interface KnowledgeSequenceRecord {
  pageId: string;
  orderBy: KnowledgeSequenceOrderBy;
  /** The schema for untyped items; null for none. */
  propertiesSchema: KnowledgeSequencePropertiesSchema | null;
  itemTypes: KnowledgeSequenceItemTypes | null;
}

/** The input to {@link KnowledgeSequencesStorage.markSequence}. */
export interface MarkKnowledgeSequenceInput {
  pageId: string;
  /** Default `timeline`. Fixed once marked. */
  orderBy?: KnowledgeSequenceOrderBy;
  /** The schema for untyped items. Left out means none. */
  propertiesSchema?: KnowledgeSequencePropertiesSchema | null;
  /** Left out means none. */
  itemTypes?: KnowledgeSequenceItemTypes | null;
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
  author: KnowledgeSequenceItemAuthor | null;
  /**
   * The `externalId` of the item this one sits under, on the same sequence. One level: a parent has
   * no parent of its own.
   */
  externalParentId: string | null;
  /**
   * Set while the item waits for a parent that hasn't arrived: an importer upsert with
   * `parents: 'hold'` names a parent the sequence doesn't have yet, so the item sits at root with
   * that parent's `externalId` here. When the parent is written it moves under it and this clears.
   * Null on every other item.
   */
  pendingParentId: string | null;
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
  author?: KnowledgeSequenceItemAuthor | null;
  /** Refused with {@link KnowledgeSequenceParentNotFoundError} unless it names an item of this sequence. */
  externalParentId?: string | null;
  type?: string | null;
  /** One line, at most {@link MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} characters. */
  title?: string | null;
  body?: string | null;
  /** At most {@link MAX_KNOWLEDGE_SEQUENCE_ITEM_LINKS}. */
  links?: KnowledgeSequenceItemLink[] | null;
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
}

export type KnowledgeSequenceItemUpsertResult =
  | {
      status: 'created' | 'updated' | 'unchanged';
      item: KnowledgeSequenceItemRecord;
      /** With `parents: 'hold'`: the item was written at root to wait for its missing parent. */
      held?: true;
      /** How many waiting items this one's write moved under it. */
      reparented?: number;
    }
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

/** The errors that refuse one item for what it says, not for the call as a whole. */
export type KnowledgeSequenceItemRefusal =
  | TypeError
  | KnowledgeSequencePageItemError
  | KnowledgeSequenceParentNotFoundError
  | KnowledgeSequenceParentNestedError;

export type KnowledgeSequenceItemRemoveResult =
  | { status: 'removed' | 'unchanged'; item: KnowledgeSequenceItemRecord }
  /** No item with that `externalId`; nothing was stored. */
  | { status: 'missing' };

export interface KnowledgeSequenceItemRemoveInput {
  externalId: string;
  writtenBy: string;
  deletedAt?: Date;
}

export interface ListKnowledgeSequenceItemsInput {
  sequenceId: string;
  /** The sequence page must be live and readable under this scope, or the read finds nothing. */
  read: KnowledgeReadScope;
  /** `occurredAt >= since`. */
  since?: Date;
  /** `occurredAt < until`. */
  until?: Date;
  /** Only the item with this `externalId` and the items under it. */
  externalParentId?: string;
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
 * order, with a key that is missing or repeats an earlier sibling's replaced by one between its
 * neighbours. Returns `[pageId, position]` in order; the caller writes changed keys back to the pages.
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
    if (child.position && (previous === undefined || child.position > previous)) {
      placed.push([child.id, child.position]);
      continue;
    }
    const next = sorted.slice(index + 1).find(c => c.position && (previous === undefined || c.position > previous));
    placed.push([child.id, knowledgePositionBetween(previous, next?.position ?? undefined)]);
  }
  return placed;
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

/** An item field breaks the item rules (no content, a field over its limit, a bad type key). Nothing was written. */
export class KnowledgeSequenceItemInvalidError extends TypeError {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeSequenceItemInvalidError';
  }
}

/**
 * The item's properties don't meet the schema that applies to it: its type's, or the sequence's for
 * an untyped item. Names the type (null when untyped) and the first failing key. Nothing was written.
 */
export class KnowledgeSequenceItemPropertiesError extends KnowledgeSequenceItemInvalidError {
  constructor(
    readonly itemType: string | null,
    readonly key: string,
    problem: string,
  ) {
    super(
      'properties',
      `A sequence item's ${JSON.stringify(key)} property ${problem} (${itemType ? `type ${JSON.stringify(itemType)}` : 'untyped item'}).`,
    );
    this.name = 'KnowledgeSequenceItemPropertiesError';
  }
}

/** A sequence's `propertiesSchema` or `itemTypes` breaks the schema rules or a limit. Nothing was written. */
export class KnowledgeSequenceSchemaInvalidError extends TypeError {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`A sequence's ${path} ${message}`);
    this.name = 'KnowledgeSequenceSchemaInvalidError';
  }
}

/** `externalParentId` names no item of the item's own sequence. Nothing was written. */
export class KnowledgeSequenceParentNotFoundError extends Error {
  constructor(
    readonly sequenceId: string,
    readonly externalParentId: string,
  ) {
    super(`Knowledge sequence ${sequenceId} has no item ${JSON.stringify(externalParentId)} to put an item under.`);
    this.name = 'KnowledgeSequenceParentNotFoundError';
  }
}

/** Items nest one level: the parent is itself under another item, or the item has items under it. Nothing was written. */
export class KnowledgeSequenceParentNestedError extends Error {
  constructor(
    readonly sequenceId: string,
    readonly externalId: string,
  ) {
    super(`Knowledge sequence items nest one level only; ${JSON.stringify(externalId)} can't go there.`);
    this.name = 'KnowledgeSequenceParentNestedError';
  }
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
   * sequence at the child's `createdAt`, on a `position` one at the child's position (a child whose
   * key is missing or held by an earlier sibling gets a new key, written to the page too). Refuses with
   * {@link KnowledgeSequenceTooManyChildrenError} above {@link MAX_KNOWLEDGE_SEQUENCE_MARK_CHILDREN}
   * children, `KnowledgeNotFoundError` when it isn't live, and
   * {@link KnowledgeSequenceSchemaInvalidError} for a bad schema. Marking it again is a whole
   * re-declaration: the same `orderBy` and schemas (key order aside) are `unchanged` and write
   * nothing; changed schemas replace the stored ones in place (`updated`), checking no existing item;
   * another `orderBy` (default `timeline`) is {@link KnowledgeSequenceOrderByChangeError}.
   */
  abstract markSequence(input: MarkKnowledgeSequenceInput): Promise<{ status: 'created' | 'unchanged' | 'updated' }>;
  /** What the page was marked with, live or deleted, or null when it isn't a sequence. For the host; no read scope. */
  abstract getSequence(input: { pageId: string }): Promise<KnowledgeSequenceRecord | null>;
  /** The sequences among `pageIds`, live or deleted. */
  abstract listSequenceIds(input: { pageIds: string[] }): Promise<string[]>;
  /**
   * Upserts by `(sequenceId, externalId)`. Unchanged fields are `unchanged` and write nothing. The
   * sequence must be live; refuses with {@link KnowledgeSequenceItemInvalidError},
   * {@link KnowledgeSequenceParentNotFoundError}, {@link KnowledgeSequenceParentNestedError}, or
   * {@link KnowledgeSequencePageItemError} for a page item's `externalId`.
   *
   * Page items aren't written here: the page store writes them as child pages are created, moved in,
   * out or within the sequence, merged or deleted, in the same transaction as the page.
   */
  async upsertItem(input: UpsertKnowledgeSequenceItemInput): Promise<KnowledgeSequenceItemUpsertResult> {
    const { sequenceId, ...item } = input;
    return (await this.upsertItems({ sequenceId, items: [item] }))[0]!;
  }
  /**
   * Upserts `items` in order, in one transaction, each as {@link upsertItem} would after the ones
   * before it: an item may name a parent or anchor written earlier in the call, and an `externalId`
   * may repeat. Results come in input order. Any refusal refuses the whole call and writes nothing,
   * unless `refusals` is `'report'`: then a refused item gets `{ status: 'refused', error }` in its
   * slot, writes nothing, and the items after it are planned as if it was never sent.
   * Stores read and write in chunks ({@link planKnowledgeSequenceItemUpserts}), so the statements a
   * call costs grow with its chunks, not its items; an `after` / `before` placement reads its
   * neighbour on its own. An empty call writes and checks nothing.
   *
   * With `parents: 'hold'` (for importers, whose replies can arrive before their parent), an item
   * whose parent is missing is written at root with `pendingParentId` set instead of being refused.
   * Each call also moves waiting items under the root items it writes, unless that would nest
   * (the waiting item has items under it) or the new parent is itself waiting. A parent that never
   * arrives leaves the item at root.
   */
  abstract upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals: 'report';
    parents?: 'hold';
  }): Promise<KnowledgeSequenceItemBatchResult[]>;
  abstract upsertItems(input: {
    sequenceId: string;
    items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[];
    refusals?: 'throw';
    parents?: 'hold';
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
  }): Promise<KnowledgeSequenceItemRemoveResult> {
    const { sequenceId, ...item } = input;
    return (await this.removeItems({ sequenceId, items: [item] }))[0]!;
  }
  /** {@link removeItem} for each of `items` in order, in one transaction; a refusal writes nothing. */
  abstract removeItems(input: {
    sequenceId: string;
    items: KnowledgeSequenceItemRemoveInput[];
  }): Promise<KnowledgeSequenceItemRemoveResult[]>;
  /**
   * The stored items of the sequence among `externalIds`, deleted ones included, keyed by
   * `externalId`; unknown ids are left out. For the host: no read scope, so it is never reached
   * from agent tools, routes or `knowledge_read`.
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
   * Keyword search over item text ({@link knowledgeSequenceItemSearchText}). Ranked by how many query words match, then newest
   * `occurredAt` (undated last), then `id`. A page item matches on its page's name. Deleted items never match. The visibility filter applies before the
   * limit, so a hidden sequence can't take a slot.
   */
  abstract searchItems(input: SearchKnowledgeSequenceItemsInput): Promise<KnowledgeSequenceItemRecord[]>;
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
    stored.author?.sourceId === input.author?.sourceId &&
    (stored.author?.name ?? null) === (input.author?.name ?? null) &&
    stored.externalParentId === next.externalParentId &&
    stored.type === next.type &&
    stored.title === next.title &&
    stored.body === next.body &&
    canonicalJson(stored.links) === canonicalJson(next.links) &&
    canonicalJson(stored.properties) === canonicalJson(next.properties)
  );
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
): Pick<KnowledgeSequenceItemRecord, 'externalParentId' | 'type' | 'title' | 'body' | 'links' | 'properties'> {
  return {
    externalParentId: input.externalParentId || null,
    type: input.type ?? null,
    title: input.title || null,
    body: input.body || null,
    links: (input.links ?? []).map(link => (link.title ? { url: link.url, title: link.title } : { url: link.url })),
    properties: input.properties && Object.keys(input.properties).length > 0 ? { ...input.properties } : null,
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

function schemaInvalid(path: string, message: string): never {
  throw new KnowledgeSequenceSchemaInvalidError(path, message);
}

function checkKeys(value: object, allowed: string[], path: string): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) schemaInvalid(path, `takes no ${JSON.stringify(key)}.`);
}

function checkDescription(value: unknown, path: string): void {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_DESCRIPTION) {
    schemaInvalid(path, `must be a string of at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_DESCRIPTION} characters.`);
  }
}

function checkPropertySchema(value: unknown, path: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) schemaInvalid(path, 'must be an object.');
  const property = value as Record<string, unknown>;
  checkDescription(property.description, `${path}.description`);
  switch (property.type) {
    case 'string':
    case 'number': {
      checkKeys(property, ['type', 'enum', 'description'], path);
      if (property.enum === undefined) return;
      if (
        !Array.isArray(property.enum) ||
        property.enum.length === 0 ||
        !property.enum.every(entry =>
          property.type === 'string' ? typeof entry === 'string' : typeof entry === 'number' && Number.isFinite(entry),
        )
      ) {
        schemaInvalid(`${path}.enum`, `must be a non-empty list of ${property.type}s.`);
      }
      return;
    }
    case 'boolean':
    case 'date':
      checkKeys(property, ['type', 'description'], path);
      return;
    case 'array': {
      checkKeys(property, ['type', 'items', 'maxItems', 'description'], path);
      const items = property.items as Record<string, unknown> | undefined;
      if (!items || typeof items !== 'object' || (items.type !== 'string' && items.type !== 'number')) {
        schemaInvalid(`${path}.items`, "must be { type: 'string' } or { type: 'number' }.");
      }
      checkKeys(items, ['type'], `${path}.items`);
      const { maxItems } = property;
      if (
        maxItems !== undefined &&
        (!Number.isInteger(maxItems) ||
          (maxItems as number) < 0 ||
          (maxItems as number) > MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS)
      ) {
        schemaInvalid(
          `${path}.maxItems`,
          `must be a whole number from 0 to ${MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS}.`,
        );
      }
      return;
    }
    default:
      schemaInvalid(`${path}.type`, "must be 'string', 'number', 'boolean', 'date' or 'array'.");
  }
}

function checkPropertiesSchema(value: unknown, path: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) schemaInvalid(path, 'must be an object.');
  const schema = value as Record<string, unknown>;
  checkKeys(schema, ['type', 'properties', 'required'], path);
  if (schema.type !== 'object') schemaInvalid(`${path}.type`, "must be 'object'.");
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    schemaInvalid(`${path}.properties`, 'must be an object.');
  }
  const keys = Object.keys(properties);
  if (keys.length > MAX_KNOWLEDGE_SEQUENCE_SCHEMA_PROPERTIES) {
    schemaInvalid(`${path}.properties`, `are at most ${MAX_KNOWLEDGE_SEQUENCE_SCHEMA_PROPERTIES}.`);
  }
  for (const key of keys)
    checkPropertySchema((properties as Record<string, unknown>)[key], `${path}.properties.${key}`);
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      !schema.required.every(key => typeof key === 'string' && keys.includes(key))
    ) {
      schemaInvalid(`${path}.required`, 'must list keys of properties.');
    }
  }
}

function checkDeclarationSize(value: unknown, path: string): void {
  if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_KNOWLEDGE_SEQUENCE_DECLARATION_BYTES) {
    schemaInvalid(path, `is at most ${MAX_KNOWLEDGE_SEQUENCE_DECLARATION_BYTES} bytes as JSON.`);
  }
}

/**
 * Checks a sequence declaration's `propertiesSchema` and `itemTypes` (plain JSON, the schema subset,
 * the limits) and returns them in stored form: absent and null both become null.
 * Refuses with {@link KnowledgeSequenceSchemaInvalidError}.
 */
export function checkKnowledgeSequenceDeclaration(
  input: Pick<MarkKnowledgeSequenceInput, 'propertiesSchema' | 'itemTypes'>,
): Pick<KnowledgeSequenceRecord, 'propertiesSchema' | 'itemTypes'> {
  const propertiesSchema = input.propertiesSchema ?? null;
  const itemTypes = input.itemTypes ?? null;
  if (propertiesSchema !== null) {
    checkDeclarationJson(propertiesSchema, 'propertiesSchema', 'must be plain JSON.');
    checkDeclarationSize(propertiesSchema, 'propertiesSchema');
    checkPropertiesSchema(propertiesSchema, 'propertiesSchema');
  }
  if (itemTypes !== null) {
    if (!itemTypes || typeof itemTypes !== 'object' || Array.isArray(itemTypes)) {
      schemaInvalid('itemTypes', 'must be a plain JSON object.');
    }
    checkDeclarationJson(itemTypes, 'itemTypes', 'must be a plain JSON object.');
    checkDeclarationSize(itemTypes, 'itemTypes');
    const keys = Object.keys(itemTypes);
    if (keys.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPES) {
      schemaInvalid('itemTypes', `are at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPES}.`);
    }
    for (const key of keys) {
      const path = `itemTypes.${key}`;
      if (!KNOWLEDGE_SEQUENCE_ITEM_TYPE.test(key)) schemaInvalid(path, 'must be keyed by an item type key.');
      const entry = itemTypes[key] as unknown;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) schemaInvalid(path, 'must be an object.');
      const declared = entry as Record<string, unknown>;
      checkKeys(declared, ['label', 'description', 'propertiesSchema'], path);
      if (
        declared.label !== undefined &&
        (typeof declared.label !== 'string' || declared.label.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_LABEL)
      ) {
        schemaInvalid(
          `${path}.label`,
          `must be a string of at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TYPE_LABEL} characters.`,
        );
      }
      checkDescription(declared.description, `${path}.description`);
      if (declared.propertiesSchema !== undefined)
        checkPropertiesSchema(declared.propertiesSchema, `${path}.propertiesSchema`);
    }
  }
  return { propertiesSchema, itemTypes };
}

/** Whether two stored declarations are the same, key order aside. */
export function sameKnowledgeSequenceDeclaration(
  a: Pick<KnowledgeSequenceRecord, 'propertiesSchema' | 'itemTypes'>,
  b: Pick<KnowledgeSequenceRecord, 'propertiesSchema' | 'itemTypes'>,
): boolean {
  return (
    canonicalJson(a.propertiesSchema) === canonicalJson(b.propertiesSchema) &&
    canonicalJson(a.itemTypes) === canonicalJson(b.itemTypes)
  );
}

/**
 * The one schema an item's properties must meet: its type's when that type is declared with one;
 * the sequence's for an untyped item; otherwise none (free-form).
 */
export function knowledgeSequenceItemSchema(
  sequence: Pick<KnowledgeSequenceRecord, 'propertiesSchema' | 'itemTypes'>,
  type: string | null,
): KnowledgeSequencePropertiesSchema | null {
  if (type === null) return sequence.propertiesSchema;
  return sequence.itemTypes?.[type]?.propertiesSchema ?? null;
}

function checkItemProperties(
  schema: KnowledgeSequencePropertiesSchema,
  type: string | null,
  properties: Record<string, unknown> | null,
): void {
  const required = new Set(schema.required ?? []);
  for (const [key, property] of Object.entries(schema.properties)) {
    const fail = (problem: string): never => {
      throw new KnowledgeSequenceItemPropertiesError(type, key, problem);
    };
    if (!properties || !Object.hasOwn(properties, key)) {
      if (required.has(key)) fail('is required');
      continue;
    }
    const value = properties[key];
    switch (property.type) {
      case 'string':
      case 'number':
        if (property.type === 'string' ? typeof value !== 'string' : typeof value !== 'number') {
          fail(`must be a ${property.type}`);
        }
        if (property.enum && !(property.enum as unknown[]).includes(value)) fail('is not one of its allowed values');
        break;
      case 'boolean':
        if (typeof value !== 'boolean') fail('must be a boolean');
        break;
      case 'date':
        if (typeof value !== 'string' || !parseKnowledgeSequenceTime(value)) fail('must be an ISO 8601 date');
        break;
      case 'array': {
        const max = property.maxItems ?? MAX_KNOWLEDGE_SEQUENCE_SCHEMA_ARRAY_ITEMS;
        if (!Array.isArray(value)) fail(`must be a list of ${property.items.type}s`);
        if ((value as unknown[]).length > max) fail(`takes at most ${max} entries`);
        if (!(value as unknown[]).every(entry => typeof entry === property.items.type)) {
          fail(`must be a list of ${property.items.type}s`);
        }
        break;
      }
    }
  }
}

/**
 * Whether `value` survives JSON unchanged, so what's validated, measured, compared and stored is
 * the same value: plain objects and arrays of own, enumerable data properties (no getters, symbol
 * keys, hidden `toJSON` hooks or holes), no cycles, finite numbers, strings, booleans and null.
 */
function isJsonValue(root: unknown, maxDepth = Infinity): boolean | 'too-deep' {
  // An explicit stack, not recursion: a deeply nested value within the size limits is checked
  // without exhausting the call stack.
  const ancestors = new Set<object>();
  const stack: { value: object; children: unknown[]; next: number }[] = [];
  const enter = (value: unknown): boolean => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value !== 'object' || ancestors.has(value)) return false;
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
    const keys = Reflect.ownKeys(value).filter(key => !(array && key === 'length'));
    if (array && !keys.every((key, index) => key === String(index))) return false;
    if (array && keys.length !== (value as unknown[]).length) return false;
    const children: unknown[] = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (typeof key !== 'string' || !descriptor.enumerable || !('value' in descriptor)) return false;
      children.push(descriptor.value);
    }
    ancestors.add(value);
    stack.push({ value, children, next: 0 });
    return true;
  };
  if (!enter(root)) return false;
  while (stack.length > 0) {
    if (stack.length > maxDepth) return 'too-deep';
    const top = stack.at(-1)!;
    if (top.next === top.children.length) {
      ancestors.delete(top.value);
      stack.pop();
    } else if (!enter(top.children[top.next++])) {
      return false;
    }
  }
  return true;
}

/** Refuses a declaration part that isn't plain JSON or nests too deep. */
function checkDeclarationJson(value: unknown, path: string, message: string): void {
  const json = isJsonValue(value, MAX_KNOWLEDGE_SEQUENCE_JSON_DEPTH);
  if (json === 'too-deep') schemaInvalid(path, `nests at most ${MAX_KNOWLEDGE_SEQUENCE_JSON_DEPTH} levels.`);
  if (!json) schemaInvalid(path, message);
}

function invalid(field: string, message: string): never {
  throw new KnowledgeSequenceItemInvalidError(field, `A sequence item's ${field} ${message}`);
}

/**
 * Checks an item against the item rules and the schema that applies to it
 * ({@link knowledgeSequenceItemSchema}). Refuses with {@link KnowledgeSequenceItemInvalidError}, or
 * {@link KnowledgeSequenceItemPropertiesError} for the schema.
 */
export function checkKnowledgeSequenceItemInput(
  input: UpsertKnowledgeSequenceItemInput,
  sequence: Pick<KnowledgeSequenceRecord, 'orderBy' | 'propertiesSchema' | 'itemTypes'>,
): void {
  const { orderBy } = sequence;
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
  const { title, links, properties, type, externalParentId } = input;
  if (title && (title.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE || /[\r\n]/.test(title))) {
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
      if (link.title && link.title.length > MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE) {
        invalid('links', `titles are at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_TITLE} characters.`);
      }
    }
  }
  if (properties != null) {
    if (typeof properties !== 'object' || Array.isArray(properties)) invalid('properties', 'must be a JSON object.');
    if (!isJsonValue(properties)) {
      invalid(
        'properties',
        'must be plain JSON: no undefined, holes, cycles, getters, hidden or symbol keys, functions, non-finite numbers or class instances.',
      );
    }
    let json: string;
    try {
      json = JSON.stringify(properties);
    } catch {
      // Only nesting so deep that JSON.stringify runs out of call stack gets here: such a value
      // couldn't be stored either.
      invalid('properties', 'nest too deeply to store as JSON.');
    }
    if (new TextEncoder().encode(json).length > MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES) {
      invalid('properties', `are at most ${MAX_KNOWLEDGE_SEQUENCE_ITEM_PROPERTIES_BYTES} bytes as JSON.`);
    }
  }
  if (type != null && !KNOWLEDGE_SEQUENCE_ITEM_TYPE.test(type)) {
    invalid('type', 'must be lowercase letters, digits, "_" or "-", starting with a letter or digit, at most 64.');
  }
  if (externalParentId && externalParentId === input.externalId)
    invalid('externalParentId', "can't be the item itself.");
  const content = knowledgeSequenceItemContent(input);
  if (!content.title && !content.body && content.links.length === 0 && !content.properties) {
    invalid('content', 'needs a title, body, link or property.');
  }
  const schema = knowledgeSequenceItemSchema(sequence, content.type);
  if (schema) checkItemProperties(schema, content.type, content.properties);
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
  for (const side of ['after', 'before'] as const) {
    const anchor = input[side];
    if (anchor === undefined) continue;
    const found = await find.neighbour(anchor, side);
    if (!found) invalid('position', `names no item ${JSON.stringify(anchor)} to go ${side}.`);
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

const ISO_PARTS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * Reads an ISO 8601 date-time with a zone into a Date, refusing a calendar-impossible one
 * (`2026-02-30`, `25:00`) that `Date.parse` would roll over into another day.
 */
export function parseKnowledgeSequenceTime(value: string): Date | undefined {
  const parts = ISO_PARTS.exec(value);
  if (!parts) return undefined;
  const [y, mo, d, h, mi, s, oh, om] = parts.slice(1).map(part => Number(part ?? 0));
  const day = new Date(Date.UTC(y!, mo! - 1, d!));
  if (day.getUTCMonth() !== mo! - 1 || day.getUTCDate() !== d!) return undefined;
  if (h! > 23 || mi! > 59 || s! > 59 || oh! > 23 || om! > 59) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time);
}

/** What a store reads for {@link planKnowledgeSequenceItemUpserts}, under its sequence row lock. Each call is one read per chunk. */
export interface KnowledgeSequenceItemReads {
  /** Stored items among `externalIds`, deleted ones included. */
  items(externalIds: string[]): Promise<KnowledgeSequenceItemRecord[]>;
  /** Live stored items waiting for any of `externalIds` as their parent (`pendingParentId`). */
  pending(externalIds: string[]): Promise<KnowledgeSequenceItemRecord[]>;
  /** Stored items under any of `externalIds`: their `externalId` and `externalParentId`. */
  children(externalIds: string[]): Promise<Array<Pick<KnowledgeSequenceItemRecord, 'externalId' | 'externalParentId'>>>;
  /** Stored items holding any of `positions`. */
  holders(positions: string[]): Promise<Array<{ position: string; externalId: string }>>;
  /** The highest stored position, or null. */
  last(): Promise<string | null>;
  /**
   * For each request, the two nearest stored positions past `position` on `side` (`after`: greater,
   * ascending; `before`: less, descending), with their holders; fewer when there are fewer. In request order.
   */
  nearest(requests: KnowledgeSequenceNearestRequest[]): Promise<KnowledgeSequenceHolder[][]>;
}

/** A position to look past, for {@link KnowledgeSequenceItemReads.nearest}. */
export interface KnowledgeSequenceNearestRequest {
  position: string;
  side: 'after' | 'before';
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
}

/** A deep copy that goes through JSON for properties, which may nest deeper than `structuredClone` reaches. */
export function copyKnowledgeSequenceItem(item: KnowledgeSequenceItemRecord): KnowledgeSequenceItemRecord {
  return {
    ...item,
    occurredAt: item.occurredAt && new Date(item.occurredAt),
    writtenAt: new Date(item.writtenAt),
    editedAt: item.editedAt && new Date(item.editedAt),
    deletedAt: item.deletedAt && new Date(item.deletedAt),
    author: item.author && { ...item.author },
    links: item.links.map(link => ({ ...link })),
    properties: item.properties === null ? null : JSON.parse(JSON.stringify(item.properties)),
  };
}

function isKnowledgeSequenceItemRefusal(error: unknown): error is KnowledgeSequenceItemRefusal {
  return (
    error instanceof TypeError ||
    error instanceof KnowledgeSequencePageItemError ||
    error instanceof KnowledgeSequenceParentNotFoundError ||
    error instanceof KnowledgeSequenceParentNestedError
  );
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
  options: { refusals?: 'throw' | 'report'; parents?: 'hold' } = {},
): Promise<{ results: KnowledgeSequenceItemBatchResult[]; writes: KnowledgeSequenceItemWrite[] }> {
  const sequenceId = sequence.pageId;
  // With `refusals: 'report'`, an item refused for what it says takes its error into its slot.
  const refused = new Map<number, KnowledgeSequenceItemRefusal>();
  const refuse = (index: number, error: unknown) => {
    if (options.refusals !== 'report' || !isKnowledgeSequenceItemRefusal(error)) throw error;
    refused.set(index, error);
  };
  const all = inputs.map(input => ({ ...input, sequenceId }));
  all.forEach((input, index) => {
    try {
      checkKnowledgeSequenceLightItem(sequenceId, input.externalId);
      checkKnowledgeSequenceItemInput(input, sequence);
    } catch (error) {
      refuse(index, error);
    }
  });
  const items = all.filter((_, index) => !refused.has(index));
  const wanted = new Set<string>();
  for (const input of items) {
    wanted.add(input.externalId);
    if (input.externalParentId) wanted.add(input.externalParentId);
    if (input.after !== undefined) wanted.add(input.after);
    if (input.before !== undefined) wanted.add(input.before);
  }
  // What each item looks like now: stored, then as the call has written it so far.
  const now = new Map((await reads.items([...wanted])).map(item => [item.externalId, item]));
  const before = new Set(now.keys());
  const gaining = [
    ...new Set(
      items.filter(input => input.externalParentId && now.has(input.externalId)).map(input => input.externalId),
    ),
  ];
  const storedChildren = gaining.length > 0 ? await reads.children(gaining) : [];
  const positioned = sequence.orderBy === 'position';
  const explicit = positioned
    ? [...new Set(items.flatMap(input => (input.position === undefined ? [] : [input.position])))]
    : [];
  const holders = new Map<string, string[]>();
  for (const { position, externalId } of explicit.length > 0 ? await reads.holders(explicit) : []) {
    holders.set(position, [...(holders.get(position) ?? []), externalId]);
  }
  let storedLast: Promise<string | null> | undefined;

  // Stored neighbours past anchor keys. One grouped read covers every anchor stored before the call;
  // an anchor the call itself placed lands inside a gap already read, so it needs no read of its own.
  const gaps: Array<KnowledgeSequenceNearestRequest & { rows: KnowledgeSequenceHolder[] }> = [];
  const readGaps = async (requests: KnowledgeSequenceNearestRequest[]) => {
    const rows = requests.length > 0 ? await reads.nearest(requests) : [];
    requests.forEach((request, i) => gaps.push({ ...request, rows: rows[i] ?? [] }));
  };
  if (positioned) {
    const anchored = new Map<string, KnowledgeSequenceNearestRequest>();
    for (const input of items) {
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
    gaps.find(gap => {
      if (gap.side !== side) return false;
      const first = gap.rows[0]?.position;
      return side === 'after'
        ? gap.position <= at && (first === undefined || at < first)
        : gap.position >= at && (first === undefined || at > first);
    });
  const storedNext = async (at: string, side: 'after' | 'before', skip: string) => {
    let gap = covering(at, side);
    if (!gap) {
      await readGaps([{ position: at, side }]);
      gap = gaps[gaps.length - 1]!;
    }
    // Two rows answer any one skipped holder; positions are unique within a sequence.
    return gap.rows.find(row => row.externalId !== skip)?.position ?? null;
  };

  const holds = (externalId: string, position: string) => now.get(externalId)?.position === position;
  const taken = (position: string, self: string) => {
    for (const [externalId, item] of now) if (externalId !== self && item.position === position) return true;
    // A stored holder the call has read since governs by what it looks like now.
    return (holders.get(position) ?? []).some(
      holder => holder !== self && (!now.has(holder) || holds(holder, position)),
    );
  };
  const written = (skip: string) =>
    [...now.values()].flatMap(item => (item.position === null || item.externalId === skip ? [] : [item.position]));
  const place = async (input: UpsertKnowledgeSequenceItemInput, stored: KnowledgeSequenceItemRecord | undefined) =>
    knowledgeSequenceItemPosition(input, stored, {
      neighbour: async (externalId, side) => {
        const anchor = externalId === input.externalId ? undefined : now.get(externalId);
        if (!anchor?.position) return null;
        const at = anchor.position;
        // The nearest key past the anchor, stored or written by the call; a stored key the call moved
        // away from only narrows the gap, so the new key still lands next to the anchor.
        const keys = [await storedNext(at, side, input.externalId), ...written(input.externalId)].filter(
          (key): key is string => key !== null && (side === 'after' ? key > at : key < at),
        );
        const next = keys.length === 0 ? null : keys.reduce((a, b) => ((side === 'after' ? b < a : b > a) ? b : a));
        return { position: at, next };
      },
      last: async () => {
        const keys = [await (storedLast ??= reads.last()), ...written(input.externalId)].filter(
          (key): key is string => key !== null,
        );
        return keys.length === 0 ? null : keys.reduce((a, b) => (b > a ? b : a));
      },
      taken: async position => taken(position, input.externalId),
    });
  const checkParent = (externalId: string, externalParentId: string | null) => {
    if (!externalParentId) return;
    const parent = now.get(externalParentId);
    if (!parent) throw new KnowledgeSequenceParentNotFoundError(sequenceId, externalParentId);
    if (parent.externalParentId) throw new KnowledgeSequenceParentNestedError(sequenceId, externalId);
    for (const [child, item] of now) if (child !== externalId && item.externalParentId === externalId) return nested();
    // A stored child the call hasn't touched is still under it.
    for (const child of storedChildren) {
      if (child.externalParentId === externalId && !now.has(child.externalId)) return nested();
    }
    function nested(): never {
      throw new KnowledgeSequenceParentNestedError(sequenceId, externalId);
    }
  };

  const results: KnowledgeSequenceItemBatchResult[] = [];
  const changed = new Set<string>();
  for (const [index, sent] of all.entries()) {
    let input = sent;
    const early = refused.get(index);
    if (early) {
      results.push({ status: 'refused', error: early });
      continue;
    }
    const stored = now.get(input.externalId);
    // A reply whose parent the call can't see waits at root when the caller holds missing parents.
    const named = input.externalParentId || null;
    const pendingParentId = options.parents === 'hold' && named && !now.has(named) ? named : null;
    if (pendingParentId) input = { ...input, externalParentId: undefined };
    let position: string | null;
    try {
      position = positioned ? await place(input, stored) : null;
    } catch (error) {
      refuse(index, error);
      results.push({ status: 'refused', error: refused.get(index)! });
      continue;
    }
    const fields = {
      occurredAt: input.occurredAt ? new Date(input.occurredAt) : null,
      position,
      editedAt: input.editedAt ? new Date(input.editedAt) : null,
      author: input.author ? { ...input.author } : null,
      ...knowledgeSequenceItemContent(input),
      pendingParentId,
      writtenBy: input.writtenBy,
      pageId: null,
    };
    let item: KnowledgeSequenceItemRecord;
    let status: 'created' | 'updated';
    const parentOk = () => {
      try {
        checkParent(input.externalId, fields.externalParentId);
        return true;
      } catch (error) {
        refuse(index, error);
        results.push({ status: 'refused', error: refused.get(index)! });
        return false;
      }
    };
    if (!stored) {
      if (!parentOk()) continue;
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
      if (stored.deletedAt && !input.restore) {
        results.push({ status: 'ignored', reason: 'deleted', item: copyKnowledgeSequenceItem(stored) });
        continue;
      }
      if (!stored.deletedAt) {
        if (sameKnowledgeSequenceItem(stored, input, position) && stored.pendingParentId === pendingParentId) {
          results.push({ status: 'unchanged', item: copyKnowledgeSequenceItem(stored) });
          continue;
        }
        if (isStaleKnowledgeSequenceEdit(stored, input)) {
          results.push({ status: 'ignored', reason: 'stale', item: copyKnowledgeSequenceItem(stored) });
          continue;
        }
      }
      if (!parentOk()) continue;
      item = { ...stored, ...fields, deletedAt: null, version: stored.version + 1 };
      // An item the call created stays `created` in the store's eyes; only its result says `updated`.
      status = 'updated';
    }
    now.set(input.externalId, item);
    changed.add(input.externalId);
    results.push({
      status,
      item: copyKnowledgeSequenceItem(item),
      ...(pendingParentId ? { held: true as const } : {}),
    });
  }

  // Waiting items move under the live root items the call wrote. One read, and only for a call that
  // wrote roots; the children read runs only when something is waiting.
  const roots = [...changed].filter(id => {
    const item = now.get(id)!;
    return !item.deletedAt && !item.externalParentId && !item.pendingParentId;
  });
  if (options.parents === 'hold' && roots.length > 0) {
    const rootSet = new Set(roots);
    const waiting = new Map<string, KnowledgeSequenceItemRecord>();
    for (const item of await reads.pending(roots)) if (!now.has(item.externalId)) waiting.set(item.externalId, item);
    for (const item of now.values()) {
      if (item.pendingParentId && rootSet.has(item.pendingParentId) && !item.deletedAt)
        waiting.set(item.externalId, item);
    }
    if (waiting.size > 0) {
      const under = new Set(
        (await reads.children([...waiting.keys()])).flatMap(child => {
          const current = now.get(child.externalId);
          return (current ?? child).externalParentId ? [(current ?? child).externalParentId!] : [];
        }),
      );
      for (const item of now.values()) if (item.externalParentId) under.add(item.externalParentId);
      const moved = new Map<string, number>();
      for (const [externalId, item] of waiting) {
        if (under.has(externalId)) continue;
        const parentId = item.pendingParentId!;
        const next = { ...item, externalParentId: parentId, pendingParentId: null, version: item.version + 1 };
        if (!changed.has(externalId)) before.add(externalId);
        now.set(externalId, next);
        changed.add(externalId);
        moved.set(parentId, (moved.get(parentId) ?? 0) + 1);
      }
      // The parent's result reports its moves (its last slot, when it repeats in the call).
      for (let i = results.length - 1; i >= 0 && moved.size > 0; i--) {
        const result = results[i]!;
        if (result.status !== 'created' && result.status !== 'updated') continue;
        const count = moved.get(result.item.externalId);
        if (count === undefined) continue;
        results[i] = { ...result, reparented: count };
        moved.delete(result.item.externalId);
      }
      // A held item the call wrote and then moved returns its final form, no longer held.
      results.forEach((result, i) => {
        if ((result.status !== 'created' && result.status !== 'updated') || !result.held) return;
        const final = now.get(result.item.externalId)!;
        if (final.pendingParentId) return;
        const { held: _held, ...rest } = result;
        results[i] = { ...rest, item: copyKnowledgeSequenceItem(final) };
      });
    }
  }
  return {
    results,
    writes: [...changed].map(externalId => ({ item: now.get(externalId)!, stored: before.has(externalId) })),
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
    if (!item) return { status: 'missing' };
    if (item.deletedAt) return { status: 'unchanged', item: copyKnowledgeSequenceItem(item) };
    const removed = {
      ...item,
      title: null,
      body: null,
      links: [],
      properties: null,
      deletedAt: input.deletedAt ?? new Date(),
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
