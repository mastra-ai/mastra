/**
 * Knowledge storage contract, schema 4: pages, notes, stamps, mentions, body links and pins.
 *
 * The store holds structure and filters by a read scope that core computes from the run's scopes and
 * the Knowledge declarations; it holds no access policy of its own (no grant rows, no roles). Core
 * checks roles before every write, and resolves every write target through the run's read scope first,
 * so a page or note the run can't read behaves exactly like a missing id.
 *
 * Every adapter must implement these semantics; the physical layout (tables, columns, denormalized
 * filter columns, how a large read scope is passed to the database) is the adapter's choice. Any
 * denormalized scope column (a note's page scope, its stamp scopes' addresses, its mentions' home
 * scopes) must be updated in the same transaction as the move or merge that changes it.
 *
 * The body-link table came after schema 4 shipped and is additive: adapters create it with idempotent
 * DDL in `init()` (as the pin-audience index was), without a schema version change, so existing
 * stores keep their data. Links for pages written before it fill in on `knowledge.reindexLinks()` or the
 * page's next write.
 *
 * @experimental Knowledge APIs are experimental and may change without notice.
 */

import {
  knowledgePageKeyProblem,
  MAX_KNOWLEDGE_ITEM_LINK_WINDOW_EDGES,
  MAX_KNOWLEDGE_ITEM_LINK_WINDOW_ITEMS,
} from '@internal/core/knowledge-compat';
import { estimateTokenCount } from 'tokenx';
import type { KnowledgeRecordBinding } from '../../../knowledge/schema-runtime';
import type { SearchKnowledgeSequenceItemsInput } from './sequences';

/**
 * Who changed something, recorded on every page and note change.
 *
 * @experimental
 */
export interface KnowledgeProvenance {
  /** The writer, e.g. `agent:alex` or `host`. */
  author: string;
  /** The thread the change was made from, when there was one. */
  sourceThreadId?: string;
}

/**
 * One prefix entry of a read scope. A scope page matches when it was created from `declaration` and
 * its address starts with `prefix`. Prefix entries let a rule such as "`role:acme:admin` is editor on
 * every `team:$orgId:$teamId`" reach every Acme team without listing them, while template children
 * (`account:acme:1/internal`, declaration `account:$orgId:$accountId/internal`) never match a prefix
 * entry for their parent's declaration.
 *
 * @experimental
 */
export interface KnowledgeScopePrefix {
  /** The declaration key the scope page was materialized from, e.g. `team:$orgId:$teamId`. */
  declaration: string;
  /**
   * Address prefix, e.g. `team:acme:`. Empty matches every scope of the declaration. Core only emits
   * prefixes that end at a segment boundary (empty, or ending in `:`), so `team:acme:` never matches
   * `team:acmecorp:x`.
   */
  prefix: string;
}

/**
 * One tree-parent entry of a read scope, for a rule bound through the target type's `belongsTo`
 * (e.g. `role:$orgId:admin` is viewer on every `resource:$resourceId` that belongs to `org:$orgId`).
 * A scope page matches when it was created from `declaration` and its tree parent is `parentId`.
 *
 * @experimental
 */
export interface KnowledgeScopeChildren {
  declaration: string;
  /** Page id of the scope the rule's params bound (`org:acme`'s page). */
  parentId: string;
}

/**
 * The scopes a read may see, at viewer or above. `'all'` reads without an access filter and is only
 * for host surfaces behind their own auth (Studio); agent runs always pass a computed read scope.
 *
 * A scope page is readable when its address is in `addresses`, or it matches a `prefixes` or
 * `children` entry.
 * Matching is exact and case-sensitive by UTF-16 code unit, as in {@link knowledgeScopeReadable}. SQL
 * adapters must not use `LIKE` for prefixes: `_` and `%` are legal in addresses, and SQLite/MySQL
 * `LIKE` folds ASCII case. Compare a substring (or a binary range) instead.
 *
 * @experimental
 */
export type KnowledgeReadScope =
  | 'all'
  | {
      addresses: string[];
      prefixes: KnowledgeScopePrefix[];
      children: KnowledgeScopeChildren[];
      /**
       * Sequence item types this read hides, by the home scope of the item's sequence page. Core
       * fills it from scope `itemTypeAccess` and `sensitive` item types; every store applies it in the
       * same query as the read, before any limit. Untyped items are never hidden by type.
       */
      hiddenItemTypes?: KnowledgeHiddenItemTypes[];
      /** @internal Request-local page ceiling. An empty set admits no ordinary pages. */
      visiblePageIds?: string[];
      /** @internal Placement edges used to authorize this projection. */
      projectionEdges?: Record<string, { parentId: string; scopeId: string }>;
      /** @internal Only affects discovery of the scope itself, never the grant on its pages. */
      scopeDiscovery?: {
        routed: string[];
        legacy: string[];
        published: string[];
        dependencies?: string[];
        publications?: KnowledgePageRoute[][];
        direct: string[];
      };
      /** @internal Plain-tree fast path; recheck on delivery. */
      plainPagesOnly?: boolean;
    };

export function scopePublished(scope: KnowledgePage, read: KnowledgeReadScope) {
  if (read === 'all' || !read.scopeDiscovery) return true;
  const { routed, legacy, published } = read.scopeDiscovery;
  return (
    published.includes(scope.id) ||
    legacy.includes(scope.address!) ||
    !(routed.includes(scope.address!) || routed.includes(scope.declaration!))
  );
}

/**
 * Item types hidden in home scopes of one declaration: in every scope of `declaration`, or only the
 * `only` addresses when set, except scopes whose address is in `except.addresses`, starts with one of
 * `except.prefixes`, or whose tree parent is in `except.parentIds`. Matching is exact and
 * case-sensitive, as for read prefixes.
 *
 * @experimental
 */
export interface KnowledgeHiddenItemTypes {
  declaration: string;
  types: string[];
  only?: string[];
  except?: { addresses: string[]; prefixes: string[]; parentIds: string[] };
}

export interface KnowledgeActionBinding {
  owner?: string;
  acceptsDelegation?: boolean;
  delegate?: { bindingId: string; expiresAt: number };
  execution?: { targetId: string; scopeId: string; sourceParent: string; targetParent: string };
  id: string;
  pageId: string;
  instanceId: string;
  definition: string;
  revision: string;
  action: string | null;
  minimumRole: 'viewer' | 'contributor' | 'editor' | 'owner';
  config: Record<string, unknown>;
}

export interface KnowledgePageFacts {
  /** @internal Host-managed metadata, never accepted from scoped page inputs. */
  actionBindings?: KnowledgeActionBinding[];
  schema?: string;
  type?: string;
  properties?: Record<string, unknown>;
  /** Host-only creation policy for direct children. */
  requireStrictPages?: boolean;
  /** @internal Reviewed definition used for this record. */
  schemaBinding?: KnowledgeRecordBinding & { strict: boolean };
}

/**
 * A topic or entity. A scope is a page marked as a boundary (`isScope`, with an `address`). Every
 * page belongs to exactly one home scope (`scopeId`, the nearest scope page at or above it); a scope
 * page's `scopeId` is its own id.
 *
 * @experimental
 */
export interface KnowledgePage extends KnowledgePageFacts {
  id: string;
  /** The home scope's page id. Equal to `id` for a scope page. */
  scopeId: string;
  /** Tree parent. `null` only for root scope pages. */
  parentId: string | null;
  isScope: boolean;
  /** Canonical `type:value` address; scope pages only. */
  address?: string;
  /** Declaration key the scope page was materialized from; scope pages only. */
  declaration?: string;
  /**
   * Stable key, unique among its live siblings (the pages sharing its parent); ordinary pages only,
   * optional. Addressed by key path within the home scope: `org:acme#policies/refund`.
   */
  key?: string;
  /** Fractional ordering key among siblings; compare as code-unit strings. */
  position: string;
  name: string;
  /** Bounded synopsis, at most {@link MAX_KNOWLEDGE_PAGE_DESCRIPTION_TOKENS}. */
  description?: string;
  /** Curated long-form body. Unbounded. */
  body?: string;
  version: number;
  /** Set when the page was merged into another page. */
  mergedInto?: string;
  createdBy: KnowledgeProvenance;
  updatedBy: KnowledgeProvenance;
  createdAt: Date;
  updatedAt: Date;
  /**
   * When what the page is about happened, e.g. the message a thread page hangs off. Any writer can
   * set it. A child of a `timeline` sequence sits on it at this time; without one, at `createdAt`.
   * Elsewhere it's kept and read back but doesn't affect ordering.
   */
  occurredAt?: Date;
  deletedAt?: Date;
  deletedBy?: string;
}

/**
 * A short, attributed piece of durable knowledge attached to one page. Visible when its page is
 * visible, at least one stamp scope is readable, and every resolved mention's page scope is readable.
 *
 * @experimental
 */
export interface KnowledgeNote {
  id: string;
  pageId: string;
  text: string;
  /** When the fact was true or observed, if the writer gave one. */
  when?: Date;
  /** Scope page ids that narrow who can see the note (OR). Never empty. */
  stampScopeIds: string[];
  /**
   * Page ids resolved from `[[mentions]]` in `text` at write time. A resolved mention hides its note
   * unless the run can read the mentioned page's scope; the mentioned page's deleted or live state
   * doesn't affect visibility. Unresolved mentions have no entry and never hide a note.
   */
  mentions: string[];
  provenance: KnowledgeProvenance;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date;
  deletedBy?: string;
}

/**
 * `page`: the page itself is delivered. `list`: a listing of the pages under it is delivered, like
 * `knowledge_list` from that page.
 *
 * @experimental
 */
export type KnowledgePinKind = 'page' | 'list';

/** Most levels a pinned listing walks below its page. @experimental */
export const MAX_KNOWLEDGE_PIN_LIST_DEPTH = 3;

/**
 * The depth a pin of `kind` stores: undefined for `page` pins, `depth` (default 1) for `list` pins.
 * Throws when a `list` depth isn't a whole number from 1 to {@link MAX_KNOWLEDGE_PIN_LIST_DEPTH}.
 *
 * @experimental
 */
export function knowledgePinDepth(kind: KnowledgePinKind, depth: number | undefined): number | undefined {
  if (kind === 'page') return undefined;
  const value = depth ?? 1;
  if (!Number.isInteger(value) || value < 1 || value > MAX_KNOWLEDGE_PIN_LIST_DEPTH) {
    throw new Error(`A Knowledge list pin's depth must be a whole number from 1 to ${MAX_KNOWLEDGE_PIN_LIST_DEPTH}`);
  }
  return value;
}

/**
 * A reference to a page plus the run scopes it's delivered to (OR). One pin per page and kind; pinning
 * again adds audience entries.
 *
 * @experimental
 */
export interface KnowledgePin {
  id: string;
  pageId: string;
  kind: KnowledgePinKind;
  /** Levels a `list` pin walks below its page (1 to {@link MAX_KNOWLEDGE_PIN_LIST_DEPTH}). Unset on `page` pins. */
  depth?: number;
  /** Scope addresses; a run holding any of them receives the pin if it can read the page. */
  audience: string[];
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One `[[ref]]` target in a page's body, as core resolved it when the body was written. The store
 * keeps one row per (source page, `ref`); body links are the only links it stores, since note links
 * are the existing note mentions.
 *
 * @experimental
 */
export interface KnowledgePageBodyLink {
  /**
   * The ref's match key from {@link knowledgeLinkRefKey}. When a page is created, moved or renamed,
   * core looks up unresolved links by the keys that page now answers to and re-resolves their sources.
   */
  ref: string;
  /** The page the ref resolved to, or `null` while it names no page. */
  toPageId: string | null;
  /**
   * The timeline item a `<page>@<item>` ref resolved to, on the timeline `toPageId`; `null` or left
   * out for every other ref. The id is kept as written: `ref` is a match key and may be lower-cased.
   */
  toItemId?: string | null;
  /** How many times the body links this ref (at least 1). */
  count: number;
}

/**
 * `body`: a `[[ref]]` in the source page's body. `note`: a `[[mention]]` in a note on the source page.
 *
 * @experimental
 */
export type KnowledgePageLinkKind = 'body' | 'note';

/**
 * One resolved link between two pages. A `note` edge's `count` is how many visible notes on the source
 * page mention the target.
 *
 * @experimental
 */
export interface KnowledgePageLinkEdge {
  fromPageId: string;
  toPageId: string;
  kind: KnowledgePageLinkKind;
  count: number;
}

/**
 * One end of a link: a page, or an item on the timeline `pageId` when `itemId` is set.
 *
 * @experimental
 */
export interface KnowledgeItemLinkEnd {
  pageId: string;
  itemId: string | null;
}

/**
 * One resolved link touching a timeline item: from a page body (`from.itemId` is `null`) or an item
 * body, to a page or an item.
 *
 * @experimental
 */
export interface KnowledgeItemLinkEdge {
  from: KnowledgeItemLinkEnd;
  to: KnowledgeItemLinkEnd;
  /** How many times the source body links the target (at least 1). */
  count: number;
}

/**
 * One direction of one item's links in a {@link KnowledgePageStore.listItemLinkWindow} read.
 *
 * @experimental
 */
export interface KnowledgeItemLinkPage {
  edges: KnowledgeItemLinkEdge[];
  /** More readable edges follow the last one; pass its other end as `after` to read them. */
  more: boolean;
}

/**
 * The links in and out of one item.
 *
 * @experimental
 */
export interface KnowledgeItemLinkWindowItem {
  itemId: string;
  /** Links to the item, by `from` (page bodies first within a page). */
  in: KnowledgeItemLinkPage;
  /** Links from the item's body, by `to` (page targets first within a page). */
  out: KnowledgeItemLinkPage;
}

/**
 * Per-page link totals: how many distinct other pages link to it (`in`) and it links to (`out`).
 *
 * @experimental
 */
export interface KnowledgePageLinkCounts {
  in: number;
  out: number;
}

/**
 * The key a `[[ref]]` is matched by when core looks for links a new or moved page now resolves:
 * `scope#key/key` refs as written with empty path segments dropped, every other ref (id, address, name) by
 * {@link canonicalKnowledgeName}. A `<page>@<item>` ref that resolved to an item keys by core's own
 * item key instead, so two spellings of a case-sensitive item id stay two links. Core computes both
 * sides with this function; a key collision only makes core re-resolve a source page, never links it wrongly.
 *
 * @experimental
 */
export function knowledgeLinkRefKey(ref: string): string {
  const trimmed = ref.trim();
  const hash = trimmed.indexOf('#');
  // A path keys by its clean form, as the resolver reads it: `#/a//b@I` and `#a/b@I` name the same target.
  if (hash >= 0) return `${trimmed.slice(0, hash)}#${knowledgePagePath(trimmed.slice(hash + 1)).join('/')}`;
  return canonicalKnowledgeName(trimmed);
}

/** A pin as listed, with its page's name. */
export interface KnowledgeListedPin extends KnowledgePin {
  pageName: string;
}

/**
 * Most levels an ordinary page may sit below its home scope page: a page directly under its scope
 * is depth 1. Scope pages (including scopes nested under scopes by `belongsTo` or as template
 * children) don't count and reset the count. Creates and moves past it are refused.
 *
 * @experimental
 */
export const MAX_KNOWLEDGE_PAGE_DEPTH = 10;

/**
 * Most pages one move may carry (the page and everything under it). Larger moves are refused with
 * {@link KnowledgeMoveTooLargeError} instead of running in the background.
 *
 * @experimental
 */
export const MAX_KNOWLEDGE_MOVE_PAGES = 10_000;

/**
 * Most pages one delete with children may remove (the page and everything under it). They go in
 * transactions of {@link MAX_KNOWLEDGE_DELETE_CHUNK_PAGES} pages, deepest first, where the store has them.
 *
 * @experimental
 */
export const MAX_KNOWLEDGE_DELETE_PAGES = 10_000;

/**
 * Most pages one transaction of a delete with children removes, which bounds how long it holds its
 * locks.
 *
 * @experimental
 */
export const MAX_KNOWLEDGE_DELETE_CHUNK_PAGES = 1_000;

/** @experimental */
export const MAX_KNOWLEDGE_PAGE_LIST_LIMIT = 100;

/** Most edges one {@link KnowledgePageStore.listPageLinks} call returns. @experimental */
export const MAX_KNOWLEDGE_PAGE_LINKS = 10_000;
export {
  compareKnowledgeItemLinkEnds,
  knowledgeItemLinkLimit,
  knowledgeItemLinkWindowShare,
  MAX_KNOWLEDGE_ITEM_LINK_WINDOW_EDGES,
  MAX_KNOWLEDGE_ITEM_LINK_WINDOW_ITEMS,
} from '@internal/core/knowledge-compat';

/** Distinct `[[refs]]` core indexes per page body; further refs stay plain text. @experimental */
export const MAX_KNOWLEDGE_PAGE_BODY_LINKS = 1_000;

/** Longest body-link ref key core stores; a longer `[[ref]]` stays plain text. Stores may size the column to it. @experimental */
export const MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH = 512;
export const MAX_KNOWLEDGE_PAGE_SEGMENT_LENGTH = 512;

/** @experimental Stores advertise these only after verifying their schema. */
export interface KnowledgeLimits {
  readonly pageDepth: number;
  readonly linkRefLength: number;
}
export const EXTENDED_KNOWLEDGE_LIMITS = Object.freeze({ pageDepth: 100, linkRefLength: 8192 });
const legacyLimits = Object.freeze({
  pageDepth: MAX_KNOWLEDGE_PAGE_DEPTH,
  linkRefLength: MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH,
});
export function knowledgeLimits(store: { readonly knowledgeLimits?: KnowledgeLimits }): KnowledgeLimits {
  const limits = store.knowledgeLimits;
  if (!limits) return legacyLimits;
  return {
    pageDepth: Math.min(limits.pageDepth, EXTENDED_KNOWLEDGE_LIMITS.pageDepth),
    linkRefLength: Math.min(limits.linkRefLength, EXTENDED_KNOWLEDGE_LIMITS.linkRefLength),
  };
}

/**
 * Maximum page description in estimated tokens (tokenx), enforced by every adapter on create and
 * update.
 *
 * @experimental
 */
export const MAX_KNOWLEDGE_PAGE_DESCRIPTION_TOKENS = 100;

/**
 * Maximum note text in estimated tokens (tokenx), enforced by every adapter on add. Long-form text
 * belongs in a page body.
 *
 * @experimental
 */
export const MAX_KNOWLEDGE_NOTE_TOKENS = 250;

/**
 * Rejects a page description over {@link MAX_KNOWLEDGE_PAGE_DESCRIPTION_TOKENS} before any write.
 * Every adapter calls this so all stores share one estimator and one error.
 *
 * @experimental
 */
export function assertKnowledgePageDescriptionWithinBound(description: string | undefined): void {
  if (description === undefined) return;
  if (estimateTokenCount(description) > MAX_KNOWLEDGE_PAGE_DESCRIPTION_TOKENS) {
    throw new KnowledgeTokenBoundError(
      `Knowledge page description exceeds the ${MAX_KNOWLEDGE_PAGE_DESCRIPTION_TOKENS} token limit; put long-form text in the page body`,
    );
  }
}

/**
 * Rejects note text over {@link MAX_KNOWLEDGE_NOTE_TOKENS} before any write.
 *
 * @experimental
 */
export function assertKnowledgeNoteTextWithinBound(text: string): void {
  if (estimateTokenCount(text) > MAX_KNOWLEDGE_NOTE_TOKENS) {
    throw new KnowledgeTokenBoundError(
      `Knowledge note text exceeds the ${MAX_KNOWLEDGE_NOTE_TOKENS} token limit; split it into separate notes or put long-form text in the page body`,
    );
  }
}

/**
 * Thrown when a page description or note text is over its token bound, so hosts can map it by name.
 *
 * @experimental
 */
export class KnowledgeTokenBoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeTokenBoundError';
  }
}

export { KnowledgeInvalidCursorError, KnowledgeInvalidSearchError } from '@internal/core/knowledge-compat';

/** @experimental A scope delete would remove more than {@link MAX_KNOWLEDGE_DELETE_PAGES} pages. */
export class KnowledgeScopeDeleteTooLargeError extends Error {
  constructor(readonly address: string) {
    super(`Scope ${address} exceeds the deletion page limit of ${MAX_KNOWLEDGE_DELETE_PAGES} pages.`);
    this.name = 'KnowledgeScopeDeleteTooLargeError';
  }
}

/** @experimental */
export class KnowledgeMoveTooLargeError extends Error {
  constructor(
    readonly pageId: string,
    readonly pages: number,
  ) {
    super(
      `Moving page ${pageId} would move ${pages} pages; at most ${MAX_KNOWLEDGE_MOVE_PAGES} move at once. Move smaller subtrees one at a time.`,
    );
    this.name = 'KnowledgeMoveTooLargeError';
  }
}

/** @experimental */
export class KnowledgePageDepthError extends Error {
  constructor(pageId: string, limit: number = MAX_KNOWLEDGE_PAGE_DEPTH) {
    super(`Page ${pageId} would sit more than ${limit} levels below its home scope.`);
    this.name = 'KnowledgePageDepthError';
  }
}

/**
 * Splits a page reference `<scope>#<key>[/<key>…]` into the scope address and the key path, or
 * returns null when it isn't one (no scope, an empty or invalid key segment, a second `#`).
 * @experimental
 */
export function parseKnowledgePageRef(ref: string): { scope: string; path: string[] } | null {
  const hash = ref.indexOf('#');
  if (hash <= 0) return null;
  const path = knowledgePagePath(ref.slice(hash + 1));
  if (path.length === 0 || path.some(key => knowledgePageKeyProblem(key))) return null;
  return { scope: ref.slice(0, hash), path };
}

/**
 * The keys of a key path. Empty segments are dropped, so a leading, trailing or doubled `/`
 * (`guides/`, `/guides`, `guides//cli`) names the same page as the clean path.
 * @experimental
 */
export function knowledgePagePath(path: string): string[] {
  return path.split('/').filter(key => key !== '');
}

/** @experimental */
export class KnowledgePageKeyConflictError extends Error {
  constructor(
    readonly key: string,
    /** The parent page (or scope page) that already has a live child with this key. */
    readonly parentId: string,
  ) {
    super(
      `Knowledge page key "${key}" already exists under page ${parentId}. Keys are unique among siblings; pick another key or move one of the pages.`,
    );
    this.name = 'KnowledgePageKeyConflictError';
  }
}

/** @experimental */
export class KnowledgePageHasChildrenError extends Error {
  constructor(pageId: string) {
    super(`Page ${pageId} has child pages. Move or delete them first.`);
    this.name = 'KnowledgePageHasChildrenError';
  }
}

/**
 * Canonical form used for exact-name lookup. Computed in JS so every adapter (and SQL collations)
 * agree on non-ASCII names; adapters store it rather than computing `lower()` in SQL.
 *
 * @experimental
 */
export function canonicalKnowledgeName(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Whether a scope page is readable under `read`. Adapters that filter in memory use this; SQL
 * adapters must match it exactly.
 *
 * @experimental
 */
export function knowledgeScopeReadable(
  scope: Pick<KnowledgePage, 'address' | 'declaration' | 'parentId'>,
  read: KnowledgeReadScope,
): boolean {
  if (read === 'all') return true;
  const { address, declaration, parentId } = scope;
  if (!address) return false;
  if (read.addresses.includes(address)) return true;
  if (read.prefixes.some(entry => entry.declaration === declaration && address.startsWith(entry.prefix))) return true;
  return read.children.some(entry => entry.declaration === declaration && entry.parentId === parentId);
}

/**
 * Whether `read` hides an item of `type` whose sequence page's home scope is `scope`. The reference
 * for what stores filter in SQL.
 *
 * @experimental
 */
export function knowledgeItemTypeHidden(
  scope: Pick<KnowledgePage, 'address' | 'declaration' | 'parentId'>,
  type: string | null | undefined,
  read: KnowledgeReadScope,
): boolean {
  if (read === 'all' || !type || !read.hiddenItemTypes?.length) return false;
  const { address, declaration, parentId } = scope;
  return read.hiddenItemTypes.some(
    entry =>
      entry.declaration === declaration &&
      entry.types.includes(type) &&
      (!entry.only || (address != null && entry.only.includes(address))) &&
      !(
        (address != null &&
          (entry.except?.addresses.includes(address) ||
            entry.except?.prefixes.some(prefix => address.startsWith(prefix)))) ||
        (parentId != null && entry.except?.parentIds.includes(parentId))
      ),
  );
}

const POSITION_DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz';
/** Digits of an appended key's integer part: base 35, no `0`, so the key never ends in `0`. */
const POSITION_INTEGER_DIGITS = POSITION_DIGITS.slice(1);

function positionMidpoint(low: string, high: string | null): string {
  let prefix = '';
  for (;;) {
    if (high !== null) {
      let common = 0;
      while ((low[common] ?? '0') === high[common]) common++;
      if (common > 0) {
        prefix += high.slice(0, common);
        low = low.slice(common);
        high = high.slice(common);
      }
    }
    const lowDigit = low ? POSITION_DIGITS.indexOf(low[0]!) : 0;
    const highDigit = high !== null ? POSITION_DIGITS.indexOf(high[0]!) : POSITION_DIGITS.length;
    if (highDigit - lowDigit > 1) return prefix + POSITION_DIGITS[Math.round((lowDigit + highDigit) / 2)]!;
    if (high !== null && high.length > 1) return prefix + high[0]!;
    prefix += POSITION_DIGITS[lowDigit]!;
    low = low.slice(1);
    high = null;
  }
}

function positionInteger(length: number): string {
  return POSITION_DIGITS[length]! + POSITION_INTEGER_DIGITS[0]!.repeat(length);
}

/**
 * A key after `before`. Appended keys are integers: a head digit giving the digit count, then that
 * many base-35 digits, so they grow logarithmically instead of by one character per few appends.
 * Any key (including one inserted between two integers) appends after the integer it starts with.
 */
function positionAfter(before: string): string {
  if (!before) return positionInteger(1);
  const length = POSITION_DIGITS.indexOf(before[0]!);
  const digits = before.slice(1, 1 + length);
  if (length < 1 || digits.length < length || [...digits].some(digit => !POSITION_INTEGER_DIGITS.includes(digit))) {
    // Not an integer key: jump to the smallest integer with a larger head, else halve toward the end.
    return length >= 0 && length + 1 < POSITION_DIGITS.length
      ? positionInteger(length + 1)
      : positionMidpoint(before, null);
  }
  const top = POSITION_INTEGER_DIGITS.length - 1;
  let at = length - 1;
  while (at >= 0 && digits[at] === POSITION_INTEGER_DIGITS[top]) at--;
  if (at < 0) return length + 1 < POSITION_DIGITS.length ? positionInteger(length + 1) : positionMidpoint(before, null);
  const next = POSITION_INTEGER_DIGITS[POSITION_INTEGER_DIGITS.indexOf(digits[at]!) + 1]!;
  return POSITION_DIGITS[length]! + digits.slice(0, at) + next + POSITION_INTEGER_DIGITS[0]!.repeat(length - at - 1);
}

/**
 * A position key strictly between `before` and `after` (either may be absent), for fractional
 * sibling ordering. Keys are base-36 strings compared by code unit and never end in `0`, so there's
 * always room between two keys. Appends stay short; prepends (no `before`) still halve toward `0`
 * and grow by about a character every few calls, so nothing should prepend in a loop.
 *
 * @experimental
 */
export function knowledgePositionBetween(before?: string, after?: string): string {
  if (before !== undefined && after !== undefined && before >= after) {
    throw new Error(`Invalid position range: ${before} >= ${after}`);
  }
  return after === undefined ? positionAfter(before ?? '') : positionMidpoint(before ?? '', after);
}

/**
 * A keyed page a declaration creates with its scope, optionally with keyed child pages (same scope).
 * @experimental
 */
export interface KnowledgePageTemplateInput {
  key: string;
  name: string;
  description?: string;
  pages?: KnowledgePageTemplateInput[];
}

/**
 * A scope to materialize, with the child scopes and keyed pages its declaration creates with it.
 *
 * @experimental
 */
export interface MaterializeKnowledgeScopeInput {
  address: string;
  declaration: string;
  name: string;
  description?: string;
  /**
   * Tree parent from `belongsTo`. Atomically sets the first non-null parent, including for an
   * existing unlinked scope. Once linked, the parent is never replaced; a differing non-null
   * request is reported as `parentConflict`. An absent/null request leaves an existing link alone.
   */
  parentId?: string | null;
  /**
   * Parent authorized by the caller. When supplied, compare against the final placement atomically
   * before creating children or templates. A mismatch returns parentConflict without those writes.
   * Omit to retain unconditional materialization; null requires an unlinked scope.
   */
  expectedParentId?: string | null;
  children?: Array<{ address: string; declaration: string; name: string; description?: string }>;
  pages?: KnowledgePageTemplateInput[];
  provenance: KnowledgeProvenance;
}

/** @experimental */
export interface MaterializeKnowledgeScopeResult {
  scope: KnowledgePage;
  /** True when this call created the scope page. */
  created: boolean;
  /** Set when the scope already existed under a different parent than the one requested. */
  parentConflict?: { existingParentId: string | null; requestedParentId: string | null };
}

/** @experimental */
export interface KnowledgePageListOutput {
  pages: KnowledgePage[];
  nextCursor?: string;
}

/** @experimental */
export interface KnowledgeNoteListOutput {
  notes: KnowledgeNote[];
  nextCursor?: string;
}

/** @experimental */
export interface CreateKnowledgePageInput {
  /** @internal Whole record validated by the Knowledge writer. */
  record?: KnowledgePageFacts;
  id?: string;
  /** The tree parent: a scope page for a top-level page, or any page in the same scope. */
  parentId: string;
  /**
   * Unique among the parent's live children ({@link KnowledgePageKeyConflictError} otherwise); must
   * not contain `/`, `#` or `%`.
   */
  key?: string;
  name: string;
  description?: string;
  body?: string;
  /** Defaults to after the last sibling. */
  position?: string;
  /** See {@link KnowledgePage.occurredAt}. */
  occurredAt?: Date;
  provenance: KnowledgeProvenance;
}

/** @experimental */
export interface UpdateKnowledgePageInput {
  /** @internal Whole record validated by the Knowledge writer. */
  record?: KnowledgePageFacts;
  id: string;
  expectedVersion: number;
  name?: string;
  /** Empty string clears it. */
  description?: string;
  body?: string;
  /** See {@link KnowledgePage.occurredAt}. Null clears it. */
  occurredAt?: Date | null;
  provenance: KnowledgeProvenance;
}

/** @internal Facts checked again inside the structural write. */
export interface KnowledgePlacementGuard {
  rows: Pick<KnowledgePage, 'id' | 'version' | 'parentId' | 'scopeId'>[];
  descendants: number;
}

/** @experimental */
export interface MoveKnowledgePageInput {
  /** @internal */
  guard?: KnowledgePlacementGuard;
  /** @internal Whole record validated by the Knowledge writer. */
  record?: KnowledgePageFacts;
  id: string;
  expectedVersion: number;
  /** New tree parent. A different scope moves the page and its subtree to that scope. */
  parentId: string;
  /** Defaults to after the last sibling. */
  position?: string;
  /**
   * A new key for the page, checked like a created page's key and unique among its new siblings.
   * Its descendants keep their own keys, so their key paths follow it. Check
   * `supportsPageRekey` first: stores without it ignore the key.
   */
  key?: string;
  provenance: KnowledgeProvenance;
}

/** @experimental */
export interface MergeKnowledgePagesInput {
  /** @internal */
  guard?: KnowledgePlacementGuard;
  sourceId: string;
  sourceVersion: number;
  targetId: string;
  provenance: KnowledgeProvenance;
}

/** @experimental */
export interface AddKnowledgeNoteInput {
  id?: string;
  pageId: string;
  text: string;
  when?: Date;
  /** Non-empty; scope page ids. */
  stampScopeIds: string[];
  /** Resolved mention targets (page ids). Unresolved mentions stay plain text and aren't passed. */
  mentions: string[];
  provenance: KnowledgeProvenance;
}

/**
 * One write in {@link KnowledgeStorage.applyPageWrites}, with everything the matching single write
 * would work out for itself (scope, depth, position, ids) already decided by the caller, so the store
 * applies it without reading. `scopeId` is the page's scope as of input order (a store may group
 * the statements, so the stored scope can differ when its statement runs); `expectedVersion` is the
 * page's version as of input order, counting earlier writes to it in the same batch.
 *
 * @experimental
 */
export type KnowledgePageWrite =
  | {
      op: 'create';
      id: string;
      scopeId: string;
      parentId: string;
      key?: string;
      name: string;
      description?: string;
      body?: string;
      position: string;
      depth: number;
      occurredAt?: Date;
      provenance: KnowledgeProvenance;
      /** @internal As the single write takes it. Sent only to stores that report `supportsBatchedPageRecords`. */
      record?: KnowledgePageFacts;
    }
  | {
      op: 'update';
      id: string;
      scopeId: string;
      expectedVersion: number;
      name?: string;
      /** Empty string clears it. */
      description?: string;
      body?: string;
      /** Null clears it. */
      occurredAt?: Date | null;
      provenance: KnowledgeProvenance;
      /** @internal As the single write takes it. Sent only to stores that report `supportsBatchedPageRecords`. */
      record?: KnowledgePageFacts;
    }
  | {
      /**
       * Moves the page under `parentId`, and its subtree (deleted rows included) with it, as
       * {@link KnowledgePageStore.movePage}: descendants keep their depth relative to it and take its scope.
       */
      op: 'move';
      id: string;
      fromScopeId: string;
      expectedVersion: number;
      parentId: string;
      scopeId: string;
      depth: number;
      position: string;
      /** A new key, as {@link MoveKnowledgePageInput.key}. */
      key?: string;
      provenance: KnowledgeProvenance;
      /** @internal As the single write takes it. Sent only to stores that report `supportsBatchedPageRecords`. */
      record?: KnowledgePageFacts;
    }
  | { op: 'delete'; id: string; scopeId: string; expectedVersion: number; deletedBy: string }
  | {
      op: 'add-note';
      id: string;
      pageId: string;
      scopeId: string;
      text: string;
      when?: Date;
      /** Non-empty; scope page ids. */
      stampScopeIds: string[];
      mentions: string[];
      provenance: KnowledgeProvenance;
    }
  | {
      op: 'remove-note';
      id: string;
      pageId: string;
      scopeId: string;
      deletedBy: string;
      provenance: KnowledgeProvenance;
    }
  | { op: 'replace-links'; pageId: string; links: KnowledgePageBodyLink[] };

/** @experimental */
export interface SearchKnowledgePagesInput {
  /** Match every named top-level page property exactly, including JSON type. */
  properties?: SearchKnowledgeSequenceItemsInput['properties'];
  query: string;
  read: KnowledgeReadScope;
  /** Narrows to pages (and notes on pages) whose home scope is one of these scope page ids. */
  scopeIds?: string[];
  limit?: number;
}

/** @experimental */
export type KnowledgePageSearchHit =
  | { type: 'page'; page: KnowledgePage }
  | { type: 'note'; note: KnowledgeNote; page: KnowledgePage };

/** @experimental */
export type KnowledgePageActivityAction =
  | 'scope-created'
  | 'page-created'
  | 'page-updated'
  | 'page-moved'
  | 'page-merged'
  | 'page-deleted'
  | 'page-restored'
  | 'note-added'
  | 'note-restamped'
  | 'note-removed'
  | 'note-restored'
  | 'pin-added'
  | 'pin-removed'
  /** An item of the page's sequence was written or removed (one event per write call). */
  | 'sequence-updated';

/** @experimental */
export interface KnowledgePageActivityEvent {
  id: string;
  action: KnowledgePageActivityAction;
  /** The page's home scope at the time of the change (the target scope for a move). */
  scopeId: string;
  pageId: string;
  noteId?: string;
  provenance: KnowledgeProvenance;
  createdAt: Date;
  /**
   * Set on events from oldest-first reads (`order: 'asc'`): this event's place in the feed, an
   * opaque string. Pass it as `after` to continue from here.
   */
  position?: string;
}

/** @experimental */
export interface KnowledgePageActivityInput {
  read: KnowledgeReadScope;
  scopeId?: string;
  pageId?: string;
  cursor?: string;
  limit?: number;
  /** Events at or after this time (dated mode). */
  since?: Date;
  /** Events before this time (dated mode). */
  until?: Date;
  /** Events strictly older than this one in dated `(createdAt, id)` order (dated mode). */
  before?: { createdAt: Date; id: string };
  /**
   * `asc` reads oldest first in the store's commit-safe feed order (on stores reporting
   * `supportsActivityAscending`). Defaults to `desc`.
   */
  order?: 'desc' | 'asc';
  /** Events after this `position` from an earlier oldest-first read. Only with `order: 'asc'`. */
  after?: string;
  /**
   * Only events of this page and descendants in its scope, by where they are now.
   * Check `supportsActivityFolder` first: older stores can ignore this field. Only with
   * `order: 'asc'`. A page moved in brings its earlier events, at their original positions; a page
   * moved out takes its events with it, including the move. A deleted page keeps its place.
   */
  folderId?: string;
}

/** @experimental */
export interface KnowledgePageActivityPage {
  events: KnowledgePageActivityEvent[];
  nextCursor?: string;
  /**
   * Oldest first without `until`, when no more events match: the last position the store checked.
   * Every event from `after` up to it that isn't in `events` doesn't match the read and filters, so a
   * reader can continue `after` it instead of checking those events again.
   */
  scannedTo?: string;
}

/** @experimental */
export interface KnowledgeScopeDeclarationCount {
  declaration: string;
  scopes: number;
}

/** A scope page `renameScopeDeclaration` would re-key. @experimental */
export interface KnowledgeScopeDeclarationRename {
  address: string;
  from: string;
  to: string;
}

/** A host-published discovery edge, distinct from a citation. @experimental */
export interface KnowledgePageRoute {
  id: string;
  sourceId: string;
  targetId: string;
}

export interface KnowledgePageRoutes {
  publish(edge: KnowledgePageRoute): Promise<void>;
  remove(id: string): Promise<void>;
  list(): Promise<KnowledgePageRoute[]>;
}

/**
 * The schema-4 store surface. Reads take a {@link KnowledgeReadScope} and return only what it can
 * see: a hidden page or note is indistinguishable from a missing one, and filtering happens before
 * ordering, limits and cursors. Writes take ids that core has already resolved through the run's
 * read scope and checked against the run's roles; the store enforces structure (same-scope parents,
 * depth, move size, versions, key uniqueness, token bounds), never access.
 *
 * @experimental
 */
export interface KnowledgePageStore {
  readonly routes?: KnowledgePageRoutes;
  // Scopes
  materializeScope(input: MaterializeKnowledgeScopeInput): Promise<MaterializeKnowledgeScopeResult>;
  /** Scope pages by address, unfiltered (names and descriptions are not secret to the host). */
  getScopesByAddress(addresses: string[]): Promise<KnowledgePage[]>;
  /** Every `declaration` key stored on scope pages, with how many scope pages carry it, in key order. */
  listScopeDeclarations(): Promise<KnowledgeScopeDeclarationCount[]>;
  /**
   * Re-keys scope pages created from declaration `from` (and its template children, `from/<name>`)
   * to `to`, atomically. Before writing, calls `check` with every affected scope and its new key;
   * if `check` throws, nothing changes and the error propagates. Returns how many scope pages
   * were re-keyed.
   */
  renameScopeDeclaration(input: {
    from: string;
    to: string;
    check: (scopes: KnowledgeScopeDeclarationRename[]) => void;
  }): Promise<number>;
  /**
   * Scope pages directly under a page (`parentId: null` lists root scopes), by position then id.
   * Without `read` the list is unfiltered and core decides which to list and which as restricted;
   * with `read` only the scopes it can read are listed, filtered before the limit and cursor.
   */
  listChildScopes(input: {
    parentId: string | null;
    read?: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput>;
  /**
   * How many readable child scopes each parent has, keyed by parent id; one call for all the
   * parents. Counts the scopes {@link listChildScopes} would list with the same `read`. Parents with
   * none map to 0; duplicate ids count once.
   */
  countChildScopes(input: { parentIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>>;

  // Pages
  getPage(input: { id: string; read: KnowledgeReadScope }): Promise<KnowledgePage | null>;
  /** Readable live pages among `ids`, in no particular order; missing, deleted or unreadable ids are left out. */
  getPages(input: { ids: string[]; read: KnowledgeReadScope }): Promise<KnowledgePage[]>;
  /**
   * Walks the scope's page tree key by key: `path[0]` is a live child of the scope page with that key,
   * `path[1]` a live child of that page, and so on. Returns the last page, or null when any step is
   * missing, deleted, or unreadable under `read`. An empty path returns null.
   */
  getPageByPath(input: { scopeId: string; path: string[]; read: KnowledgeReadScope }): Promise<KnowledgePage | null>;
  /** Exact canonical-name matches among readable live pages, newest first. */
  findPagesByName(input: {
    name: string;
    read: KnowledgeReadScope;
    scopeId?: string;
    limit?: number;
  }): Promise<KnowledgePage[]>;
  /** Readable live ordinary pages under a parent, by position then id. Scope pages are not included. */
  listChildPages(input: {
    parentId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput>;
  /**
   * How many readable live ordinary child pages each parent has, keyed by parent id; one call for all
   * the parents. Counts the pages {@link listChildPages} would list. Parents with none map to 0;
   * duplicate ids count once.
   */
  countChildPages(input: { parentIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>>;

  // Links
  /**
   * Replaces every body link from `pageId` with `links` in one transaction (an empty list clears
   * them). Rows are keyed by (`pageId`, `ref`); duplicate refs in `links` are a caller error, and no ref
   * is longer than {@link MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH} characters. The store
   * doesn't check the page exists or resolve anything: core resolves refs and calls this on every body
   * write, move, merge and delete. Rows stay when a page is soft-deleted until core clears them, and
   * reads hide them either way.
   */
  replacePageBodyLinks(input: { pageId: string; links: KnowledgePageBodyLink[] }): Promise<void>;
  /**
   * Source page ids (distinct, any order, unfiltered: core-internal) of body links that are
   * unresolved with a `ref` in `refs`, or resolved to a page in `toPageIds`. Core re-resolves these
   * sources after a page is created, moved, renamed, merged or deleted.
   */
  listPageBodyLinkSources(input: { refs?: string[]; toPageIds?: string[] }): Promise<string[]>;
  /**
   * For each page id, how many distinct other pages link to it and it links to, keyed by page id;
   * one call for all the pages. Counts only resolved links whose both ends are live and readable
   * under `read`; a `note` link also needs a live note that is visible under `read` (the same rule as
   * {@link listNotes}). Self-links don't count. `kinds` defaults to both. Ids that are missing,
   * deleted or unreadable map to `{ in: 0, out: 0 }`, so a count never reveals a hidden page.
   */
  countPageLinks(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
    kinds?: KnowledgePageLinkKind[];
  }): Promise<Record<string, KnowledgePageLinkCounts>>;
  /**
   * The resolved links touching `pageIds` (`out`: from them, `in`: to them, `both`: either; default
   * `both`), filtered exactly as {@link countPageLinks}: both ends live and readable, note links only
   * through visible notes, no self-links. One edge per (from, to, kind), ordered by `fromPageId`,
   * `toPageId`, then `kind` (`body` first); at most `limit`, a positive integer (default 1,000, capped at
   * {@link MAX_KNOWLEDGE_PAGE_LINKS}).
   */
  listPageLinks(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
    direction?: 'in' | 'out' | 'both';
    kinds?: KnowledgePageLinkKind[];
    limit?: number;
  }): Promise<KnowledgePageLinkEdge[]>;
  /**
   * The links in and out of `itemIds`, items on the timeline `pageId`, a bounded window for showing
   * them beside the items. Links come from page bodies and item bodies. A link is listed only while
   * both its ends are live and readable under `read`: the pages, their scopes, and each item end with
   * its stamps. A link to a removed or hidden item is never shown as a link to its page.
   *
   * Items come back in `itemIds` order, each once; unknown, removed or unreadable items are left out.
   * Each item gets an equal share of `limit` per direction, `floor(limit / itemIds.length)` and at
   * least 1, so one busy item never hides the others. Edges are one per (from, to), ordered by the
   * other end's `pageId`, then `itemId` (`null` first); `after` maps an item to the other end of the
   * last edge it read in each direction, to continue after it. Every call re-checks access.
   *
   * Refuses an empty `itemIds`, more than {@link MAX_KNOWLEDGE_ITEM_LINK_WINDOW_ITEMS}, and a `limit`
   * that is not a positive integer up to {@link MAX_KNOWLEDGE_ITEM_LINK_WINDOW_EDGES} (the default).
   */
  listItemLinkWindow(input: {
    pageId: string;
    itemIds: string[];
    read: KnowledgeReadScope;
    limit?: number;
    after?: Record<string, { in?: KnowledgeItemLinkEnd; out?: KnowledgeItemLinkEnd }>;
  }): Promise<KnowledgeItemLinkWindowItem[]>;
  /**
   * The timeline items whose bodies link the page `pageId` itself (not one of its items), one edge
   * per item, ordered by `from` (`pageId`, then `itemId`), after `after` when given. A link is listed
   * only while the target page, the item, its timeline page and their scopes are live and readable
   * under `read`, the item's stamps included. `more` says readable edges follow the last one.
   * Items on `pageId`'s own timeline are listed too: the item is the source, though
   * {@link listPageLinks} drops the timeline's edge to itself.
   *
   * Refuses a `limit` that is not a positive integer up to
   * {@link MAX_KNOWLEDGE_ITEM_LINK_WINDOW_EDGES} (the default).
   */
  listItemLinksTo(input: {
    pageId: string;
    read: KnowledgeReadScope;
    limit?: number;
    after?: KnowledgeItemLinkEnd;
  }): Promise<KnowledgeItemLinkPage>;
  /** Readable live ordinary pages, optionally in one scope and by name prefix, by name then id. */
  listPages(input: {
    read: KnowledgeReadScope;
    scopeId?: string;
    namePrefix?: string;
    /** Match every named top-level page property exactly, including JSON type. */
    properties?: SearchKnowledgeSequenceItemsInput['properties'];
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput>;
  createPage(input: CreateKnowledgePageInput): Promise<KnowledgePage>;
  updatePage(input: UpdateKnowledgePageInput): Promise<KnowledgePage>;
  /**
   * Moves the page and its subtree in one transaction; refuses scope pages, cycles, depth and size,
   * and refuses with {@link KnowledgePageKeyConflictError}, before changing anything, when the moved
   * page's key is already used by a live child of the new parent (descendants keep their parents, so
   * they never clash). Old key paths stop resolving; there are no redirects. Size and depth count live pages only;
   * soft-deleted descendants move with their parents without counting.
   */
  movePage(input: MoveKnowledgePageInput): Promise<KnowledgePage>;
  /**
   * Moves the source's notes, child pages and pin audience to the target, retargets mentions of the
   * source, and soft-deletes the source with `mergedInto`. Notes keep their stamps and text. Refuses
   * scope pages on either side, a target inside the source's subtree (or the source itself), and
   * merges past the depth limit or {@link MAX_KNOWLEDGE_MOVE_PAGES} carried pages, and, with
   * {@link KnowledgePageKeyConflictError}, a live child of the source whose key a live child of the
   * target already uses (the source itself is deleted, so its own key never clashes).
   */
  mergePages(input: MergeKnowledgePagesInput): Promise<KnowledgePage>;
  /** Soft-deletes an ordinary page with no live children and drops its pin; refuses scope pages. */
  deletePage(input: {
    guard?: KnowledgePlacementGuard;
    id: string;
    expectedVersion: number;
    deletedBy: string;
  }): Promise<KnowledgePage>;

  // Notes
  getNote(input: { id: string; read: KnowledgeReadScope; includeDeleted?: boolean }): Promise<KnowledgeNote | null>;
  /**
   * How many live notes `read` can see on each page, keyed by page id; one call for all the pages.
   * Pages with no visible notes map to 0. Duplicate ids count once.
   */
  countNotes(input: { pageIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>>;
  /** Visible notes on a page, oldest first. */
  listNotes(input: {
    pageId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
    includeDeleted?: boolean;
  }): Promise<KnowledgeNoteListOutput>;
  /** Visible notes on other pages that mention this page, newest first. */
  listNotesMentioning(input: {
    pageId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgeNoteListOutput>;
  addNote(input: AddKnowledgeNoteInput): Promise<KnowledgeNote>;
  restampNote(input: {
    id: string;
    expectedVersion: number;
    stampScopeIds: string[];
    provenance: KnowledgeProvenance;
  }): Promise<KnowledgeNote>;
  removeNote(input: { id: string; deletedBy: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote>;
  restoreNote(input: { id: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote>;

  // Search and activity
  /**
   * Lexical search over page names, descriptions, bodies and note text; access filtered before ranking
   * and the limit. The query is split on whitespace into lowercased, deduplicated words (an empty
   * query returns nothing); each word matches as a case-insensitive substring. A page hits when at
   * least one word appears in its name, description or body; a note hits when at least one word
   * appears in its text. Scope pages are never returned. Pages and notes are ranked together in one
   * list: pages whose canonical name contains the whole query (trimmed, lowercased, whitespace runs
   * collapsed to one space) first, then every other hit by score, where each matched word adds its
   * rarity weight (its BM25 inverse document frequency over the readable pages and visible notes in
   * the searched scopes, times 1000, rounded, at least 1; a rare word outweighs common ones); then most
   * words matched; then points (each matched word earns 3 if it is in the name, else 2 if in the
   * description, else 1 if in the body or a note's text); then newest `updatedAt`; then pages before
   * notes; then id ascending. Truncated to `limit`. No quoting or operators.
   */
  searchPages(input: SearchKnowledgePagesInput): Promise<KnowledgePageSearchHit[]>;
  /**
   * Events newest first, filtered by the page's and note's state now, not when the event happened:
   * an event is returned only while its page's current home scope is readable under `read` (deleted
   * and merged-away pages included, so a page moved somewhere unreadable takes its whole history with
   * it), and a note event only while the note is also visible (a stamp readable, every resolved
   * mention's page scope readable). The log never reveals a hidden page's or note's id, author or
   * source thread. `scopeId` on an event is the home scope after the change (the target for a move or
   * merge); the `scopeId` filter matches the page's current home scope.
   *
   * `since` (inclusive), `until` (exclusive) and `before` put the read in dated mode, only on stores
   * reporting `supportsActivityDateRange`: events are ordered by `createdAt` then `id`, both newest
   * first, the bounds apply before the limit, and `before` returns only events strictly older than
   * that event in this order. `before` can't be combined with `cursor`. Without any of them the
   * store's existing order and cursor are unchanged.
   *
   * `order: 'asc'`, only on stores reporting `supportsActivityAscending`, reads oldest first in a
   * commit-safe order: an event never appears behind a position a reader already holds, even when
   * its write committed after later-stamped ones. Each event carries a `position`; `after` returns
   * only events past that position, so a reader can store the last position it handled and continue
   * from it later without missing or repeating events. One exception: events of a page or note that
   * becomes readable later (a page moved into the read scope or folder, a note restamped or restored into view)
   * keep their original positions, so they can sit behind a position the reader already holds and
   * aren't returned after it. The move, restamp or restore itself is logged as a new event past that
   * position (for a subtree move, one event for the moved root), so a reader sees it and can read
   * that page's earlier changes newest first. The order is the store's own feed order, not
   * `createdAt` (`since`/`until` still filter by `createdAt`), and it isn't always the order writes
   * committed in: PostgreSQL orders by transaction id (taken at a transaction's first write) and holds back events until every earlier
   * transaction has ended, so a write that started first comes first even if it committed last. `after` needs `order: 'asc'` and can't be combined with `cursor`;
   * `before` can't be used with `order: 'asc'`. Invalid combinations and malformed positions throw
   * a `RangeError`, and so do `order: 'asc'` and `after` on a store that doesn't report the
   * capability. A store can also refuse a position it no longer recognises (for example after its
   * feed was rebuilt by a database restore) with a `RangeError`; restart from `since` then.
   */
  listPageActivity(input: KnowledgePageActivityInput): Promise<KnowledgePageActivityPage>;
  /**
   * @experimental Last visible position of `listPageActivity({ read, order: 'asc' })`, or
   * `undefined` for an empty feed. Pass the opaque position as `after` on the same feed.
   * When absent, walk the ascending feed to its last event instead.
   */
  getPageActivityBoundary?(input: { read: KnowledgeReadScope }): Promise<string | undefined>;

  // Pins
  /**
   * Adds audience entries to the page's pin of `kind` (default `page`), creating it if needed. A `list`
   * pin takes `depth` (default 1; core checks it is 1 to {@link MAX_KNOWLEDGE_PIN_LIST_DEPTH} before
   * calling); pinning it again with another depth sets the new depth. `page` pins ignore `depth`.
   */
  addPinAudience(input: {
    pageId: string;
    kind?: KnowledgePinKind;
    depth?: number;
    audience: string[];
    createdBy: string;
  }): Promise<KnowledgePin>;
  /**
   * Removes audience entries from the page's pin of `kind` (default `page`); the pin is deleted when none
   * remain. Returns null when no pin is left.
   */
  removePinAudience(input: {
    pageId: string;
    kind?: KnowledgePinKind;
    audience: string[];
    removedBy: string;
  }): Promise<KnowledgePin | null>;
  /**
   * Pins of both kinds on readable live pages, newest first (`createdAt` desc, then `id` desc): those
   * whose audience intersects `audience`, or every pin for `'all'`. `'all'` is for host surfaces behind
   * their own auth (Studio); runs always pass their own scopes. `pageIds` narrows to those pages and
   * `kind` to that kind. `excludePageIds` leaves out `page` pins on those pages; `withBody` keeps only
   * `page` pins whose page body has a non-whitespace character (neither touches `list` pins). Each pin
   * carries its page's name. `count` adds `total`, the number of matching pins across all pages of the
   * listing.
   */
  listPins(input: {
    audience: string[] | 'all';
    read: KnowledgeReadScope;
    kind?: KnowledgePinKind;
    pageIds?: string[];
    excludePageIds?: string[];
    withBody?: boolean;
    count?: boolean;
    cursor?: string;
    limit?: number;
  }): Promise<{ pins: KnowledgeListedPin[]; nextCursor?: string; total?: number }>;
}
