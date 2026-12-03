import { isJsonValue, parseKnowledgeSequenceTime } from './json';
import { knowledgePositionBetween } from './pages';
import type { KnowledgeReadScope } from './pages';
import {
  checkKnowledgeProperties,
  checkKnowledgeSchemaName,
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

/** The input to {@link KnowledgeSequencesStorage.markSequence}. */
export interface MarkKnowledgeSequenceInput {
  pageId: string;
  /** Default `timeline`. Fixed once marked. */
  orderBy?: KnowledgeSequenceOrderBy;
  /**
   * A property schema name (`KNOWLEDGE_SCHEMA_NAME`). Storage checks the name, not that config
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
  author: KnowledgeSequenceItemAuthor | null;
  /**
   * The `externalId` of the item this one sits under, on the same sequence. One level: a parent has
   * no parent of its own.
   */
  externalParentId: string | null;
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
  /**
   * The property schema the item's properties meet: the one the sequence's `itemSchema` names,
   * resolved from config by the caller, or `null` for free-form. Required: left out, the write is
   * refused with {@link KnowledgeSchemaRequiredError}.
   */
  resolvedSchema: KnowledgePropertySchema | null;
}

export type KnowledgeSequenceItemUpsertResult =
  | { status: 'created' | 'updated' | 'unchanged'; item: KnowledgeSequenceItemRecord }
  /**
   * Nothing changed: the item is deleted (and `restore` wasn't set), or the stored edit is newer
   * than this one, so an out-of-order replay can't roll an edit back.
   */
  | { status: 'ignored'; reason: 'deleted' | 'stale'; item: KnowledgeSequenceItemRecord };

export type KnowledgeSequenceItemRemoveResult =
  | { status: 'removed' | 'unchanged'; item: KnowledgeSequenceItemRecord }
  /** No item with that `externalId`; nothing was stored. */
  | { status: 'missing' };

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
  /** The sequences among `pageIds`, live or deleted. */
  abstract listSequenceIds(input: { pageIds: string[] }): Promise<string[]>;
  /**
   * Upserts by `(sequenceId, externalId)`. Unchanged fields are `unchanged` and write nothing. The
   * sequence must be live; properties are checked against the input's `resolvedSchema` (required;
   * `KnowledgeSchemaRequiredError` when left out). Refuses with {@link KnowledgeSequenceItemInvalidError},
   * {@link KnowledgeSequenceParentNotFoundError}, {@link KnowledgeSequenceParentNestedError}, or
   * {@link KnowledgeSequencePageItemError} for a page item's `externalId`.
   *
   * Page items aren't written here: the page store writes them as child pages are created, moved in,
   * out or within the sequence, merged or deleted, in the same transaction as the page.
   */
  abstract upsertItem(input: UpsertKnowledgeSequenceItemInput): Promise<KnowledgeSequenceItemUpsertResult>;
  /**
   * Marks the item deleted and clears its content, keeping its type. Only on a positive signal from the
   * source. Refuses a page item with {@link KnowledgeSequencePageItemError}.
   */
  abstract removeItem(input: {
    sequenceId: string;
    externalId: string;
    writtenBy: string;
    deletedAt?: Date;
  }): Promise<KnowledgeSequenceItemRemoveResult>;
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

/**
 * Checks a mark's `itemSchema` name (the name only: storage can't see config) and returns it in
 * stored form, absent and null both null. Refuses with `KnowledgeSequenceSchemaInvalidError`.
 */
export function checkKnowledgeSequenceMark(input: Pick<MarkKnowledgeSequenceInput, 'itemSchema'>): {
  itemSchema: string | null;
} {
  const itemSchema = input.itemSchema ?? null;
  if (itemSchema !== null) checkKnowledgeSchemaName(itemSchema);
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
    stored.author?.sourceId === input.author?.sourceId &&
    (stored.author?.name ?? null) === (input.author?.name ?? null) &&
    stored.externalParentId === next.externalParentId &&
    stored.type === next.type &&
    stored.title === next.title &&
    stored.body === next.body &&
    canonicalJson(stored.links) === canonicalJson(next.links) &&
    canonicalJson(stored.properties) === canonicalJson(next.properties) &&
    stored.placementIdentity === knowledgeSequencePlacementIdentity(input, stored)
  );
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
  if (externalParentId && externalParentId === input.externalId)
    invalid('externalParentId', "can't be the item itself.");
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
  // A replay of a relative placement (same edit time, same item, same anchor) keeps its key, even if items arrived
  // around it since. A different anchor at the same edit time is a move.
  if (
    (input.after !== undefined || input.before !== undefined) &&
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
