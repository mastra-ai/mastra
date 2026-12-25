import {
  INDEX_MANIFEST,
  checkIndexRequest,
  commitIndexBatch,
  indexRecords,
  orderIndexRecords,
  assertKnowledgePageWritesBatchable,
  createKnowledgePagesCoreLoader,
  knowledgePageWriteActivity,
  knowledgePageWritePlacements,
  KnowledgePageBatchPlacementError,
  knowledgePageWriteLastWriters,
  knowledgePageWriteVersions,
  createKnowledgeInputErrorClass,
  KNOWLEDGE_PAGE_WRITE_TEXT_FIELDS as TEXT_FIELDS,
  knowledgeNulTextProblem,
  knowledgePageKeyProblem,
  compareKnowledgeItemLinkEnds,
  knowledgeItemLinkLimit,
  knowledgeItemLinkWindowShare,
  compareKnowledgeSearchHits,
  KNOWLEDGE_SEARCH_WEIGHTS,
  knowledgeSearchTermWeights,
  knowledgeSearchWords,
  KnowledgeInvalidCursorError,
  checkPageRecordPlacement,
  isStrictPageRecord,
  checkPageRecordMerge,
} from '@internal/core/knowledge-compat';
import type {
  KnowledgeIndexCommit,
  KnowledgeIndexList,
  KnowledgeIndexRead,
  KnowledgeIndexRecord,
  KnowledgeSearchRank,
} from '@internal/core/knowledge-compat';
import { MastraError } from '@mastra/core/error';
import { coreFeatures } from '@mastra/core/features';
import { createKnowledgeUlid, KnowledgeConflictError, KnowledgeNotFoundError } from '@mastra/core/storage';
import type {
  AddKnowledgeNoteInput,
  CreateKnowledgePageInput,
  KnowledgeNote,
  KnowledgeNoteListOutput,
  KnowledgePage,
  KnowledgePageActivityAction,
  KnowledgeStorage,
  KnowledgePageActivityInput,
  KnowledgePageActivityPage,
  KnowledgePageActivityEvent,
  KnowledgePageBodyLink,
  KnowledgePageLinkCounts,
  KnowledgeItemLinkEdge,
  KnowledgeItemLinkPage,
  KnowledgeItemLinkWindowItem,
  KnowledgePageLinkEdge,
  KnowledgePageLinkKind,
  KnowledgePageListOutput,
  KnowledgePageSearchHit,
  KnowledgePageTemplateInput,
  KnowledgePageWrite,
  KnowledgePageStore,
  KnowledgeListedPin,
  KnowledgePin,
  KnowledgePinKind,
  KnowledgeProvenance,
  KnowledgeHiddenItemTypes,
  KnowledgeReadScope,
  KnowledgeScopeDeclarationCount,
  KnowledgeScopeDeclarationRename,
  MaterializeKnowledgeScopeInput,
  MaterializeKnowledgeScopeResult,
  MergeKnowledgePagesInput,
  MoveKnowledgePageInput,
  SearchKnowledgePagesInput,
  UpdateKnowledgePageInput,
} from '@mastra/core/storage';

import type { DbClient, TxClient } from '../../client';
import { pgKnowledgePageFillsDDL } from './importers';
import { freshLinkIndexes } from './link-indexes';

const KnowledgeToolInputError = createKnowledgeInputErrorClass(MastraError);

const refuseNulText = <T extends object>(input: T, fields: readonly (keyof T & string)[]) => {
  const problem = knowledgeNulTextProblem(input, fields);
  if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_TEXT_INVALID', problem);
};
const refuseNulWrites = (writes: KnowledgePageWrite[]) => {
  for (const write of writes) refuseNulText(write as Record<string, unknown>, TEXT_FIELDS[write.op]);
};
const loadPagesCore = createKnowledgePagesCoreLoader(coreFeatures, () => import('@mastra/core/storage'));

export const pageRecordProbe = (table: string) => `SELECT 1 FROM ${table} WHERE "pageRecord" IS NOT NULL LIMIT 1`;

/** Core's bound checks, loaded lazily by the adapter so an old core fails with a clear message. */
export interface PgKnowledgePagesBounds {
  assertKnowledgePageDescriptionWithinBound(description: string | undefined): void;
  assertKnowledgeNoteTextWithinBound(text: string): void;
}

type Queryable = Pick<DbClient, 'query'> | Pick<TxClient, 'query'>;
type Row = Record<string, unknown>;

const DEFAULT_LIST_LIMIT = 50;
const PG_UNIQUE_VIOLATION = '23505';

export const PG_KNOWLEDGE_PAGES_TABLES = {
  pages: 'mastra_knowledge_pages',
  notes: 'mastra_knowledge_notes',
  stamps: 'mastra_knowledge_note_stamps',
  mentions: 'mastra_knowledge_mentions',
  pins: 'mastra_knowledge_pins',
  activity: 'mastra_knowledge_activity',
  state: 'mastra_knowledge_access_state',
  routes: 'mastra_knowledge_page_routes',
  links: 'mastra_knowledge_page_links',
} as const;

/**
 * Schema-4 DDL. `COLLATE "C"` on every column that is ordered, prefix-matched or compared for
 * equality makes Postgres compare bytes, not locale rules, so address prefixes are case-sensitive and
 * names/positions sort in binary order regardless of the database's default collation.
 */
export function pgKnowledgePagesDDL(schemaName?: string, fresh = true): string[] {
  const q = qualifier(schemaName);
  const t = PG_KNOWLEDGE_PAGES_TABLES;
  const index = (name: string, table: string, columns: string, where = '', unique = false) =>
    `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS "${name}" ON ${q(table)} (${columns})${where ? ` WHERE ${where}` : ''}`;
  return [
    ...pgKnowledgePageFillsDDL(schemaName),
    `CREATE TABLE IF NOT EXISTS ${q(INDEX_MANIFEST)} (
      ns TEXT COLLATE "C" NOT NULL,
      record_key TEXT COLLATE "C" NOT NULL,
      payload TEXT NOT NULL,
      revision TEXT COLLATE "C" NOT NULL,
      PRIMARY KEY(ns,record_key)
    )`,
    `CREATE TABLE IF NOT EXISTS ${q(t.pages)} (
      "id" text PRIMARY KEY,
      "scopeId" text NOT NULL,
      "parentId" text,
      "isScope" boolean NOT NULL,
      "address" text COLLATE "C",
      "declaration" text COLLATE "C",
      "key" text COLLATE "C",
      "position" text COLLATE "C" NOT NULL,
      "name" text COLLATE "C" NOT NULL,
      "canonicalName" text COLLATE "C" NOT NULL,
      "description" text,
      "body" text,
      "depth" integer NOT NULL,
      "version" integer NOT NULL,
      "mergedInto" text,
      "createdBy" jsonb NOT NULL,
      "updatedBy" jsonb NOT NULL,
      "createdAt" timestamptz NOT NULL,
      "updatedAt" timestamptz NOT NULL,
      "deletedAt" timestamptz,
      "deletedBy" text
    )`,
    `CREATE TABLE IF NOT EXISTS ${q(t.notes)} (
      "id" text PRIMARY KEY,
      "pageId" text NOT NULL REFERENCES ${q(t.pages)} ("id"),
      "text" text NOT NULL,
      "when" timestamptz,
      "provenance" jsonb NOT NULL,
      "version" integer NOT NULL,
      "createdAt" timestamptz NOT NULL,
      "updatedAt" timestamptz NOT NULL,
      "deletedAt" timestamptz,
      "deletedBy" text
    )`,
    `CREATE TABLE IF NOT EXISTS ${q(t.stamps)} (
      "noteId" text NOT NULL REFERENCES ${q(t.notes)} ("id"),
      "scopeId" text NOT NULL REFERENCES ${q(t.pages)} ("id"),
      PRIMARY KEY ("noteId", "scopeId")
    )`,
    `CREATE TABLE IF NOT EXISTS ${q(t.mentions)} (
      "noteId" text NOT NULL REFERENCES ${q(t.notes)} ("id"),
      "pageId" text NOT NULL REFERENCES ${q(t.pages)} ("id"),
      PRIMARY KEY ("noteId", "pageId")
    )`,
    `CREATE TABLE IF NOT EXISTS ${q(t.pins)} (
      "id" text PRIMARY KEY,
      "pageId" text NOT NULL REFERENCES ${q(t.pages)} ("id"),
      "kind" text NOT NULL DEFAULT 'page',
      "depth" integer,
      "audience" text[] NOT NULL,
      "createdBy" text NOT NULL,
      "createdAt" timestamptz NOT NULL,
      "updatedAt" timestamptz NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${q(t.activity)} (
      "id" text PRIMARY KEY,
      "action" text NOT NULL,
      "scopeId" text NOT NULL,
      "pageId" text NOT NULL,
      "noteId" text,
      "provenance" jsonb NOT NULL,
      "createdAt" timestamptz NOT NULL,
      "xact" xid8 NOT NULL DEFAULT pg_current_xact_id(),
      "seq" bigserial NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${q(t.state)} (
      "id" text PRIMARY KEY,
      "schemaVersion" integer NOT NULL, "linkLimits" text NOT NULL DEFAULT '${coreFeatures.has('knowledge-page-limits') ? 'active' : 'legacy'}'
    )`,
    index('mastra_knowledge_pages_address_uq', t.pages, '"address"', '"isScope"', true),
    // Earlier alpha schema-4 databases kept page keys unique per scope; keys are now unique among siblings.
    `DROP INDEX IF EXISTS ${q('mastra_knowledge_pages_key_uq')}`,
    index(
      'mastra_knowledge_pages_parent_key_uq',
      t.pages,
      '"parentId","key"',
      '"key" IS NOT NULL AND "deletedAt" IS NULL',
      true,
    ),
    index('mastra_knowledge_pages_scope_decl_parent_idx', t.pages, '"declaration","parentId"', '"isScope"'),
    index('mastra_knowledge_pages_parent_idx', t.pages, '"parentId","position","id"'),
    index('mastra_knowledge_pages_scope_name_idx', t.pages, '"scopeId","name","id"', '"deletedAt" IS NULL'),
    index('mastra_knowledge_pages_name_idx', t.pages, '"name","id"', '"deletedAt" IS NULL AND NOT "isScope"'),
    index('mastra_knowledge_pages_canonical_idx', t.pages, '"canonicalName"', '"deletedAt" IS NULL'),
    index('mastra_knowledge_notes_page_idx', t.notes, '"pageId","createdAt","id"'),
    index('mastra_knowledge_stamps_scope_idx', t.stamps, '"scopeId"'),
    index('mastra_knowledge_mentions_page_idx', t.mentions, '"pageId"'),
    `CREATE INDEX IF NOT EXISTS "mastra_knowledge_pins_audience_gin" ON ${q(t.pins)} USING gin ("audience")`,
    index('mastra_knowledge_pins_created_idx', t.pins, '"createdAt","id"'),
    // Pin kinds arrived after schema 4 shipped: a page holds one pin per kind. Additive, idempotent,
    // no version bump; pins from before kinds stay page pins.
    `ALTER TABLE ${q(t.pins)} ADD COLUMN IF NOT EXISTS "kind" text NOT NULL DEFAULT 'page'`,
    // Page times arrived after schema 4 shipped: additive, idempotent; older pages have none.
    `ALTER TABLE ${q(t.pages)} ADD COLUMN IF NOT EXISTS "pageRecord" text`,
    index('mastra_knowledge_pages_record_idx', t.pages, '"id"', '"pageRecord" IS NOT NULL'),
    `ALTER TABLE ${q(t.pages)} ADD COLUMN IF NOT EXISTS "occurredAt" timestamptz`,
    `ALTER TABLE ${q(t.notes)} ADD COLUMN IF NOT EXISTS "noteRecord" text`,
    `ALTER TABLE ${q(t.pins)} ADD COLUMN IF NOT EXISTS "depth" integer`,
    `ALTER TABLE ${q(t.pins)} DROP CONSTRAINT IF EXISTS "${t.pins}_pageId_key"`,
    index('mastra_knowledge_pins_page_kind_idx', t.pins, '"pageId","kind"', '', true),
    // Body links arrived after schema 4 shipped: additive, idempotent, no version bump.
    `CREATE TABLE IF NOT EXISTS ${q(t.routes)} (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${q(t.links)} (
      "fromPageId" text NOT NULL,
      "ref" text COLLATE "C" NOT NULL,
      "toPageId" text,
      "toItemId" text COLLATE "C",
      "count" integer NOT NULL${coreFeatures.has('knowledge-page-limits') ? '' : ', PRIMARY KEY ("fromPageId", ref)'}
    )`,
    // Item targets arrived after body links: additive, idempotent; older rows name only their page.
    `ALTER TABLE ${q(t.links)} ADD COLUMN IF NOT EXISTS "toItemId" text COLLATE "C"`,
    index('mastra_knowledge_page_links_to_idx', t.links, '"toPageId"', '"toPageId" IS NOT NULL'),
    index('mastra_knowledge_page_links_to_item_idx', t.links, '"toPageId","toItemId"', '"toItemId" IS NOT NULL'),
    ...(fresh ? freshLinkIndexes('page', schemaName) : []),
    index('mastra_knowledge_activity_page_idx', t.activity, '"pageId","createdAt","id"'),
    index('mastra_knowledge_activity_created_idx', t.activity, '"createdAt","id"'),
    // Commit-safe feed positions arrived after schema 4 shipped: additive, idempotent, no version
    // bump. Rows from before get the migrating transaction's id, and seq numbers them in createdAt
    // order (the column is added in heap order, then renumbered over the same range).
    `DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('${q(t.activity)}') AND attname = 'seq' AND NOT attisdropped) THEN
        ALTER TABLE ${q(t.activity)} ADD COLUMN "xact" xid8 NOT NULL DEFAULT pg_current_xact_id();
        ALTER TABLE ${q(t.activity)} ADD COLUMN "seq" bigserial NOT NULL;
        UPDATE ${q(t.activity)} a SET "seq" = o."rank"
          FROM (SELECT "id", ROW_NUMBER() OVER (ORDER BY "createdAt", "id") AS "rank" FROM ${q(t.activity)}) o
          WHERE a."id" = o."id";
      END IF;
    END $$`,
    index('mastra_knowledge_activity_feed_idx', t.activity, '"xact","seq"'),
    // Positions carry this id; rebaseActivityFeed sets a fresh one, so no restore can bring one back.
    `ALTER TABLE ${q(t.state)} ADD COLUMN IF NOT EXISTS "activityIncarnation" text NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '')`,
  ];
}

function qualifier(schemaName?: string) {
  return (table: string) => (schemaName ? `"${schemaName}"."${table}"` : `"${table}"`);
}

/** Collects bind parameters and hands back their `$n` placeholders. */
export class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

/**
 * The read scope as bound arrays, registered once per query so the same `$n` is reused for every
 * check in it. A large frontier travels as a handful of array parameters (`= ANY($n::text[])`,
 * `unnest`), never as a long `IN (...)` list.
 */
export class ReadFilter {
  readonly #all: boolean;
  readonly #pages: string;
  readonly #addresses?: string;
  readonly #prefixes?: [string, string, string];
  readonly #openPrefixes?: [string, string];
  readonly #children?: [string, string];
  readonly #params: Params;
  readonly #hiddenItemTypes?: KnowledgeHiddenItemTypes[];
  #hiddenParam?: string;
  readonly #visible?: string[];
  #visibleParam?: string;
  page(scope: string, alias: string) {
    if (!this.#visible) return this.readable(scope);
    return `(${this.readable(scope)} AND ${this.visible(alias)})`;
  }
  /** The page-level half of {@link page}, for queries that check the scope through an index. */
  visible(alias: string) {
    if (!this.#visible) return 'TRUE';
    return `(${alias}."isScope" OR ${alias}."id" = ANY(${(this.#visibleParam ??= this.#params.add(this.#visible))}::text[]))`;
  }
  item(alias: string) {
    return this.#visible
      ? `(${alias}."pageId" IS NULL OR ${alias}."pageId" = ANY(${(this.#visibleParam ??= this.#params.add(this.#visible))}::text[]))`
      : 'TRUE';
  }

  constructor(read: KnowledgeReadScope, params: Params, pages: string) {
    this.#all = read === 'all';
    this.#pages = pages;
    this.#params = params;
    if (read === 'all') return;
    this.#visible = read.visiblePageIds;
    if (read.hiddenItemTypes?.length) this.#hiddenItemTypes = read.hiddenItemTypes;
    if (read.addresses.length) this.#addresses = `${params.add(read.addresses)}::text[]`;
    const bounded = read.prefixes.filter(entry => prefixUpperBound(entry.prefix) !== null);
    const open = read.prefixes.filter(entry => prefixUpperBound(entry.prefix) === null);
    if (bounded.length) {
      this.#prefixes = [
        `${params.add(bounded.map(entry => entry.declaration))}::text[]`,
        `${params.add(bounded.map(entry => entry.prefix))}::text[]`,
        `${params.add(bounded.map(entry => prefixUpperBound(entry.prefix)))}::text[]`,
      ];
    }
    if (open.length) {
      this.#openPrefixes = [
        `${params.add(open.map(entry => entry.declaration))}::text[]`,
        `${params.add(open.map(entry => entry.prefix))}::text[]`,
      ];
    }
    if (read.children.length) {
      this.#children = [
        `${params.add(read.children.map(entry => entry.declaration))}::text[]`,
        `${params.add(read.children.map(entry => entry.parentId))}::text[]`,
      ];
    }
  }

  /** Whether the filter admits every scope (no restriction to apply). */
  get all(): boolean {
    return this.#all;
  }

  /**
   * The ids of every readable scope page, resolved through indexes: exact addresses hit the
   * address index, prefixes become a binary range on it (`address >= prefix AND address < upper`,
   * rechecked with `starts_with`; a prefix with no finite upper bound uses `>=` alone; the declaration test is `IS NOT DISTINCT FROM` on purpose so the
   * planner walks the address range instead of every scope of that declaration, so `_` and `%` stay literal and matching stays case-sensitive),
   * and one-hop children hit `(declaration, parentId)`.
   */
  readableIds(): string {
    if (this.#all) return `SELECT "id" FROM ${this.#pages} WHERE "isScope"`;
    const branches: string[] = [];
    if (this.#addresses) {
      branches.push(`SELECT "id" FROM ${this.#pages} WHERE "isScope" AND "address" = ANY(${this.#addresses})`);
    }
    if (this.#prefixes) {
      branches.push(
        `SELECT ps."id" FROM unnest(${this.#prefixes[0]}, ${this.#prefixes[1]}, ${this.#prefixes[2]}) AS pr("declaration", "prefix", "upper") JOIN ${this.#pages} ps ON ps."isScope" AND ps."address" >= pr."prefix" AND ps."address" < pr."upper" AND ps."declaration" IS NOT DISTINCT FROM pr."declaration" AND starts_with(ps."address", pr."prefix")`,
      );
    }
    if (this.#openPrefixes) {
      branches.push(
        `SELECT os."id" FROM unnest(${this.#openPrefixes[0]}, ${this.#openPrefixes[1]}) AS po("declaration", "prefix") JOIN ${this.#pages} os ON os."isScope" AND os."address" >= po."prefix" AND os."declaration" IS NOT DISTINCT FROM po."declaration" AND starts_with(os."address", po."prefix")`,
      );
    }
    if (this.#children) {
      branches.push(
        `SELECT cs."id" FROM unnest(${this.#children[0]}, ${this.#children[1]}) AS ch("declaration", "parentId") JOIN ${this.#pages} cs ON cs."isScope" AND cs."address" IS NOT NULL AND cs."deletedAt" IS NULL AND cs."declaration" = ch."declaration" AND cs."parentId" = ch."parentId"`,
      );
    }
    return branches.length ? branches.join(' UNION ') : `SELECT "id" FROM ${this.#pages} WHERE FALSE`;
  }

  /** True when a scope page aliased `scope` is readable. Matching is binary and case-sensitive. */
  readable(scope: string): string {
    return this.readableId(`${scope}."id"`);
  }

  /** The same check for a column that holds a scope page's id. */
  readableId(column: string): string {
    if (this.#all) return 'TRUE';
    return `${column} IN (${this.readableIds()})`;
  }

  /**
   * True when item `alias`'s type is hidden in its sequence's home scope by the read's
   * `hiddenItemTypes`, or '' when the read hides no type. `scope` is an alias of that home scope
   * page when the query already joins it; otherwise it is looked up from the item's sequence.
   * Untyped items are never hidden. Same matching as `knowledgeItemTypeHidden`: exact,
   * case-sensitive, prefixes by `starts_with`. The hidden types depend only on the home scope, so
   * they are one array per scope, not a check per item. Bound on first use only.
   */
  typeHidden(alias: string, scope?: string): string {
    if (!this.#hiddenItemTypes) return '';
    const entries = (this.#hiddenParam ??= `${this.#params.add(JSON.stringify(this.#hiddenItemTypes))}::jsonb`);
    const hs = scope ?? 'hs';
    const from = scope
      ? `jsonb_array_elements(${entries}) h`
      : `${this.#pages} hp JOIN ${this.#pages} hs ON hs."id" = hp."scopeId" CROSS JOIN jsonb_array_elements(${entries}) h`;
    const where = [
      ...(scope ? [] : [`hp."id" = ${alias}."sequenceId"`]),
      `h->>'declaration' = ${hs}."declaration"`,
      `(NOT (h ? 'only') OR COALESCE((h->'only') ? ${hs}."address", FALSE))`,
      `NOT (COALESCE((h->'except'->'addresses') ? ${hs}."address", FALSE) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(h->'except'->'prefixes', '[]'::jsonb)) x("prefix") WHERE starts_with(${hs}."address", x."prefix")) OR COALESCE((h->'except'->'parentIds') ? ${hs}."parentId", FALSE))`,
    ];
    return `(${alias}."type" IS NOT NULL AND ${alias}."type" = ANY(ARRAY(SELECT jsonb_array_elements_text(h->'types') COLLATE "C" FROM ${from} WHERE ${where.join(' AND ')})))`;
  }
}

/** Smallest string greater than every string starting with `prefix`, or null when none exists. */
function prefixUpperBound(prefix: string): string | null {
  const points = Array.from(prefix);
  const last = points.pop()?.codePointAt(0);
  if (last === undefined || last >= 0x10ffff || (last >= 0xd7ff && last < 0xe000)) return null;
  return points.join('') + String.fromCodePoint(last + 1);
}

const PG_XID8_MAX = 2n ** 64n - 1n;
const PG_BIGINT_MAX = 2n ** 63n - 1n;

/** How far up a folder check walks: deeper than any store lets pages nest. */
const MAX_FOLDER_DEPTH = 100;

function activityPosition(row: Row): string {
  return `${String(row.feedIncarnation)}:${String(row.xactText)}:${String(row.seqText)}`;
}

/** An oldest-first feed position: `<incarnation>:<xact>:<seq>`. */
function parseActivityPosition(position: string): { incarnation: string; xact: string; seq: string } {
  const match = /^([0-9a-f]{32}):(\d{1,20}):(\d{1,19})$/.exec(position);
  if (match) {
    const [, incarnation, xact, seq] = match as unknown as [string, string, string, string];
    if (BigInt(xact) <= PG_XID8_MAX && BigInt(seq) <= PG_BIGINT_MAX) return { incarnation, xact, seq };
  }
  throw new RangeError('Knowledge activity position is not one this store issued');
}

/**
 * Explains an empty read after `after` from the read's own row of feed state: refuses a position
 * from another incarnation of the feed, or one ahead of every transaction id this cluster has handed
 * out (the database went back to an earlier point and wasn't rebased). A position this cluster
 * handed out is always below `xmax`.
 */
function checkActivityPosition(after: { incarnation: string }, feed: Row | undefined): void {
  if (feed?.feedIncarnation !== after.incarnation) {
    throw new RangeError(
      'Knowledge activity position is from before the feed was rebased (after a database restore); restart from since',
    );
  }
  if (!feed?.inRange) {
    throw new RangeError(
      'Knowledge activity position is ahead of this feed. On a read replica that is behind, retry later. If the database went back to an earlier point (a restore, or a failover to a standby that was behind), run rebaseActivityFeed() once and restart from since',
    );
  }
}

function encodeCursor(parts: unknown[]): string {
  return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

function decodeCursor(cursor: string, arity: number): string[] {
  try {
    const parts: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(parts) && parts.length === arity && parts.every(part => typeof part === 'string')) {
      return parts as string[];
    }
  } catch {
    // fall through
  }
  throw new KnowledgeInvalidCursorError(cursor);
}

function clampLimit(limit: number | undefined, max: number): number {
  const value = limit ?? DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(value) || value < 1) throw new Error('Knowledge list limit must be a positive integer');
  return Math.min(value, max);
}

function iso(value: Date): string {
  return value.toISOString();
}

/** A page time earlier than PostgreSQL stores. */
class PageTimeRangeError extends Error {}

/**
 * A page time as PostgreSQL reads it back to the same instant. An ISO year at or before zero is
 * written as an era year: ISO 0000 is 1 BC, which `timestamptz` holds but rejects in ISO form.
 */
function pgTime(value: Date | null | undefined): string | null {
  if (!value) return null;
  const year = value.getUTCFullYear();
  if (year >= 1 && year <= 9999) return value.toISOString();
  if (year < -4712) throw new PageTimeRangeError('A page time before 4713 BC is earlier than PostgreSQL stores');
  const rest = value.toISOString().replace(/^[+-]?\d+/, '');
  return `${String(year >= 1 ? year : 1 - year).padStart(4, '0')}${rest} ${year >= 1 ? 'AD' : 'BC'}`;
}

/**
 * A note hit's page time in epoch milliseconds. `row_to_json` writes a time as text in the session's
 * time zone, which can carry a seconds offset or an era a JavaScript date can't parse; the instant
 * itself reads back exactly. Read through `to_jsonb` so a schema without the column reads null.
 */
const PAGE_TIME_MS = `(extract(epoch FROM (to_jsonb(np)->>'occurredAt')::timestamptz) * 1000)::float8`;

function optionalDate(value: unknown): Date | undefined {
  return value == null ? undefined : new Date(value as string | Date);
}

function parseJson<T>(value: unknown): T {
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}

/**
 * Property text can hold a NUL character or half of a surrogate pair, which jsonb refuses. Both sides of
 * a comparison write those escapes as U+0001 and the code. U+0001 itself becomes U+0001 and `0001`, so
 * different texts stay different. An escape follows an even number of backslashes: after an odd one,
 * `u0000` is ordinary text.
 */
function comparableJson(value: unknown): string {
  return JSON.stringify(value).replace(/(?<!\\)((?:\\\\)*)\\u(000[01]|d[89a-f][0-9a-f]{2})/g, '$1\\u0001$2');
}

/** {@link comparableJson} for JSON text the database holds, as jsonb. */
function comparableJsonb(text: string): string {
  return `(CASE WHEN strpos(${text}, '\\u') > 0 THEN regexp_replace(${text}, '(?<!\\\\)((?:\\\\\\\\)*)\\\\u(000[01]|d[89a-f][0-9a-f]{2})', '\\1\\\\u0001\\2', 'g') ELSE ${text} END)::jsonb`;
}

function pageMatches(
  alias: 'p' | 'np',
  params: Params,
  properties: NonNullable<SearchKnowledgePagesInput['properties']>,
) {
  return `NOT EXISTS (SELECT 1 FROM jsonb_each(${params.add(comparableJson(properties))}::jsonb) f WHERE (${comparableJsonb(`${alias}."pageRecord"`)} -> 'properties' -> f.key) IS DISTINCT FROM f.value)`;
}

function toPage(row: Row): KnowledgePage {
  return {
    ...(row.pageRecord == null ? {} : JSON.parse(String(row.pageRecord))),
    id: String(row.id),
    scopeId: String(row.scopeId),
    parentId: row.parentId == null ? null : String(row.parentId),
    isScope: row.isScope === true,
    ...(row.address == null ? {} : { address: String(row.address) }),
    ...(row.declaration == null ? {} : { declaration: String(row.declaration) }),
    ...(row.key == null ? {} : { key: String(row.key) }),
    position: String(row.position),
    name: String(row.name),
    ...(row.description == null ? {} : { description: String(row.description) }),
    ...(row.body == null ? {} : { body: String(row.body) }),
    version: Number(row.version),
    ...(row.mergedInto == null ? {} : { mergedInto: String(row.mergedInto) }),
    createdBy: parseJson<KnowledgeProvenance>(row.createdBy),
    updatedBy: parseJson<KnowledgeProvenance>(row.updatedBy),
    createdAt: new Date(row.createdAt as string | Date),
    updatedAt: new Date(row.updatedAt as string | Date),
    ...(row.occurredAt == null ? {} : { occurredAt: new Date(row.occurredAt as string | Date) }),
    ...(row.deletedAt == null ? {} : { deletedAt: new Date(row.deletedAt as string | Date) }),
    ...(row.deletedBy == null ? {} : { deletedBy: String(row.deletedBy) }),
  };
}

function toNote(row: Row): KnowledgeNote {
  const when = optionalDate(row.when);
  const deletedAt = optionalDate(row.deletedAt);
  return {
    id: String(row.id),
    pageId: String(row.pageId),
    text: String(row.text),
    ...(when ? { when } : {}),
    stampScopeIds: (row.stampScopeIds as string[] | null) ?? [],
    mentions: (row.mentions as string[] | null) ?? [],
    provenance: parseJson<KnowledgeProvenance>(row.provenance),
    version: Number(row.version),
    createdAt: new Date(row.createdAt as string | Date),
    updatedAt: new Date(row.updatedAt as string | Date),
    ...(deletedAt ? { deletedAt } : {}),
    ...(row.deletedBy == null ? {} : { deletedBy: String(row.deletedBy) }),
  };
}

function toPin(row: Row): KnowledgePin {
  return {
    id: String(row.id),
    pageId: String(row.pageId),
    kind: String(row.kind) as KnowledgePinKind,
    ...(row.depth == null ? {} : { depth: Number(row.depth) }),
    audience: (row.audience as string[]) ?? [],
    createdBy: String(row.createdBy),
    createdAt: new Date(row.createdAt as string | Date),
    updatedAt: new Date(row.updatedAt as string | Date),
  };
}

function toListedPin(row: Row): KnowledgeListedPin {
  return { ...toPin(row), pageName: String(row.pageName) };
}

export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, match => `\\${match}`);
}

let capitalsByLower: Map<string, string> | undefined;

/**
 * For each lowercase letter, the non-ASCII characters JavaScript lowercases to it (á ← Á,
 * в ← В, k ← the Kelvin sign…). Cased scripts all sit below U+20000. İ lowercases to two
 * characters and is handled in {@link knowledgeSearchRegex}.
 */
function nonAsciiCapitalsByLower(): Map<string, string> {
  if (!capitalsByLower) {
    capitalsByLower = new Map();
    for (let cp = 0x80; cp < 0x20000; cp++) {
      const char = String.fromCodePoint(cp);
      const lower = char.toLowerCase();
      if (lower !== char && [...lower].length === 1)
        capitalsByLower.set(lower, (capitalsByLower.get(lower) ?? '') + char);
    }
    // JavaScript lowercases Σ to ς at the end of a word, so a query's ς can match a stored Σ too.
    capitalsByLower.set('ς', 'Σ');
  }
  return capitalsByLower;
}

const DOTTED_CAPITAL_I = '\u0130';
const COMBINING_DOT = '\u0307';

/** One regular-expression piece matching `char`, or any stored character that lowercases to it. */
function regexChar(char: string, extra = ''): string {
  const set = (nonAsciiCapitalsByLower().get(char) ?? '') + extra;
  if (set) return `[${char}${set}]`;
  return /[\\^$.|?*+()[\]{}]/.test(char) ? `\\${char}` : char;
}

/**
 * A regular expression, to test against `lower(column COLLATE "C")`, that matches where
 * JavaScript's `column.toLowerCase().includes(word)` does (#31774), for a word already lowercased
 * in JavaScript. Under `"C"`, `lower()` folds ASCII only, and other locales miss capitals such as
 * the Kelvin sign; each word letter that a non-ASCII capital lowercases to becomes a class such as
 * `[áÁ]`. The expression is bound as a parameter, so the SQL stays the same size whatever the
 * query's script. İ lowercases to i plus a combining dot, so a word holding that pair, starting
 * with the dot or ending in i gets alternatives where the stored İ stands for it. Each pair uses
 * its own group, so all combinations fit in one expression whose size grows linearly with the word.
 */
export function knowledgeSearchRegex(word: string): string {
  const chars = [...word];
  let pattern = '';
  for (let at = 0; at < chars.length; at++) {
    const char = chars[at]!;
    if (char === 'i' && chars[at + 1] === COMBINING_DOT) {
      pattern += `(?:${DOTTED_CAPITAL_I}|${regexChar('i')}${COMBINING_DOT})`;
      at++;
      continue;
    }
    const takesDottedI = (char === COMBINING_DOT && at === 0) || (char === 'i' && at === chars.length - 1);
    pattern += regexChar(char, takesDottedI ? DOTTED_CAPITAL_I : '');
  }
  return pattern;
}

// Only literal patterns without LIKE metacharacters can bypass the Unicode regex alternatives.
function searchPattern(word: string, params: Params): string {
  const regex = knowledgeSearchRegex(word);
  return /^[a-z0-9]+$/.test(regex) ? `LIKE ${params.add(`%${regex}%`)}` : `~ ${params.add(regex)}`;
}

function foldedColumn(column: string): string {
  return `lower(COALESCE(${column}, '') COLLATE "C")`;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === PG_UNIQUE_VIOLATION;
}

/**
 * Postgres implementation of the schema-4 {@link KnowledgePageStore}.
 *
 * Visibility is computed with live joins (a note's page home scope, its stamps, its mentioned pages'
 * current home scopes), so a move or merge, which rewrites `scopeId` on the moved pages in the same
 * transaction, can never leave a stale denormalized copy.
 */
/** Rounds of lock-and-reread before a move whose subtree keeps changing is refused. */
const MOVE_LOCK_ROUNDS = 3;

/**
 * Finds a batch's pages a sequence places: `table` is the sequences table (null before it exists).
 * A batch that would change a sequence's page items is refused.
 */
export type PgPagesPlaced = {
  table: (tx: TxClient) => Promise<string | null>;
};

/** Called after a page write that can change its sequence item: `from` is the page's parent before it. */
export type PgPagePlaced = (
  tx: TxClient,
  pageId: string,
  from: string | null,
  options?: { reposition?: boolean; actor?: string },
) => Promise<void>;

/** Told about page writes that end a page's wait for its imported text, inside their transaction. */
export interface PgPageFillHooks {
  /** The pages' text was written, even if it reads the same. */
  textSaved(tx: TxClient, pageIds: string[]): Promise<void>;
  /** The pages were deleted. */
  pagesDeleted(tx: TxClient, pageIds: string[]): Promise<void>;
}

export class PgKnowledgePages implements KnowledgePageStore {
  pageDepth = 10;
  readonly #client: DbClient;
  readonly #schemaName?: string;
  readonly #bounds: () => Promise<PgKnowledgePagesBounds>;
  readonly #q: (table: string) => string;
  /** Keeps sequence page items in step with a child page, in the page's write transaction. */
  readonly #placed?: PgPagePlaced;
  readonly #pagesPlaced?: PgPagesPlaced;
  readonly #fills?: PgPageFillHooks;
  readonly #lockStructure?: (key: string, exclusive: boolean) => Promise<void>;

  constructor(options: {
    client: DbClient;
    schemaName?: string;
    bounds: () => Promise<PgKnowledgePagesBounds>;
    placed?: PgPagePlaced;
    pagesPlaced?: PgPagesPlaced;
    fills?: PgPageFillHooks;
    lockStructure?: (key: string, exclusive: boolean) => Promise<void>;
    itemLinks?: { links: string; items: string; sequences: string };
  }) {
    this.#client = options.client;
    this.#schemaName = options.schemaName;
    this.#bounds = options.bounds;
    this.#q = qualifier(options.schemaName);
    this.#placed = options.placed;
    this.#pagesPlaced = options.pagesPlaced;
    this.#fills = options.fills;
    this.#lockStructure = options.lockStructure;
    this.#itemLinks = options.itemLinks;
  }

  /** The sequence item tables (unqualified), when sequences are on: item body links count as body links from their sequence page. */
  readonly #itemLinks?: { links: string; items: string; sequences: string };

  get #pages() {
    return this.#q(PG_KNOWLEDGE_PAGES_TABLES.pages);
  }
  get #notes() {
    return this.#q(PG_KNOWLEDGE_PAGES_TABLES.notes);
  }
  get #stamps() {
    return this.#q(PG_KNOWLEDGE_PAGES_TABLES.stamps);
  }
  get #mentions() {
    return this.#q(PG_KNOWLEDGE_PAGES_TABLES.mentions);
  }
  get #pins() {
    return this.#q(PG_KNOWLEDGE_PAGES_TABLES.pins);
  }
  get #links() {
    return this.#q(PG_KNOWLEDGE_PAGES_TABLES.links);
  }
  get #activity() {
    return this.#q(PG_KNOWLEDGE_PAGES_TABLES.activity);
  }

  /**
   * Whether the pages table has `occurredAt`, as last seen. A database provisioned before page times
   * and opened with initialization disabled has none: its pages are written without a time. Every
   * page row read for a write refreshes it, and a batch looks again while it is missing, so the column
   * added later by init, here or by another store, is picked up by the next write.
   */
  #pageTimes?: boolean;

  async #hasPageTimes(db: Queryable, recheck = false): Promise<boolean> {
    if (this.#pageTimes === undefined || (recheck && !this.#pageTimes)) {
      const rows = await this.#rows(
        db,
        `SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'occurredAt' AND NOT attisdropped`,
        [this.#pages],
      );
      this.#pageTimes = rows.length > 0;
    }
    return this.#pageTimes;
  }

  async #rows(db: Queryable, sql: string, params: unknown[] = []): Promise<Row[]> {
    const result = await db.query(sql, params);
    return result.rows as Row[];
  }

  #tx<T>(operation: (tx: TxClient) => Promise<T>): Promise<T> {
    return this.#client.tx(operation);
  }

  /** The read-side `FROM` for notes: the note, its page, and the page's home scope. */
  #visibleNotes(filter: ReadFilter, alias = 'n'): string {
    return `${this.#notes} ${alias}
      JOIN ${this.#pages} np ON np."id" = ${alias}."pageId"
      JOIN ${this.#pages} nps ON nps."id" = np."scopeId"
      WHERE ${filter.page('nps', 'np')}
        AND EXISTS (SELECT 1 FROM ${this.#stamps} st JOIN ${this.#pages} sts ON sts."id" = st."scopeId" WHERE st."noteId" = ${alias}."id" AND ${filter.readable('sts')})
        AND NOT EXISTS (SELECT 1 FROM ${this.#mentions} mn JOIN ${this.#pages} mp ON mp."id" = mn."pageId" JOIN ${this.#pages} mps ON mps."id" = mp."scopeId" WHERE mn."noteId" = ${alias}."id" AND NOT ${filter.page('mps', 'mp')})`;
  }

  /** Same note visibility as a bare predicate, for filters that start from another table. */
  #noteVisible(filter: ReadFilter, noteIdColumn: string): string {
    return `EXISTS (SELECT 1 FROM ${this.#notes} vn JOIN ${this.#pages} vp ON vp."id" = vn."pageId" JOIN ${this.#pages} vps ON vps."id" = vp."scopeId"
        WHERE vn."id" = ${noteIdColumn} AND ${filter.page('vps', 'vp')}
        AND EXISTS (SELECT 1 FROM ${this.#stamps} vst JOIN ${this.#pages} vsts ON vsts."id" = vst."scopeId" WHERE vst."noteId" = vn."id" AND ${filter.readable('vsts')})
        AND NOT EXISTS (SELECT 1 FROM ${this.#mentions} vmn JOIN ${this.#pages} vmp ON vmp."id" = vmn."pageId" JOIN ${this.#pages} vmps ON vmps."id" = vmp."scopeId" WHERE vmn."noteId" = vn."id" AND NOT ${filter.page('vmps', 'vmp')}))`;
  }

  #noteColumns(alias = 'n'): string {
    return `${alias}.*,
      ARRAY(SELECT st."scopeId" FROM ${this.#stamps} st WHERE st."noteId" = ${alias}."id" ORDER BY st."scopeId") AS "stampScopeIds",
      ARRAY(SELECT mn."pageId" FROM ${this.#mentions} mn WHERE mn."noteId" = ${alias}."id" ORDER BY mn."pageId") AS "mentions"`;
  }

  async #logActivity(
    db: Queryable,
    event: {
      action: KnowledgePageActivityAction;
      scopeId: string;
      pageId: string;
      noteId?: string;
      provenance: KnowledgeProvenance;
      at: Date;
    },
  ): Promise<void> {
    await db.query(
      `INSERT INTO ${this.#activity} ("id","action","scopeId","pageId","noteId","provenance","createdAt") VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
      [
        createKnowledgeUlid(),
        event.action,
        event.scopeId,
        event.pageId,
        event.noteId ?? null,
        JSON.stringify(event.provenance),
        iso(event.at),
      ],
    );
  }

  // Lock order: table-set structure key, sorted address keys, then page rows.
  async #advisory(db: Queryable, keys: string[], shared = false): Promise<void> {
    if (!keys.length) return;
    const rows = await this.#rows(db, 'SELECT DISTINCT hashtext(key) AS hash FROM unnest($1::text[]) AS key', [keys]);
    const hashes = rows.map(row => Number(row.hash)).sort((a, b) => a - b);
    for (const hash of hashes)
      await db.query(`SELECT ${shared ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock'}($1::bigint)`, [hash]);
  }

  async #structuralFence(db: Queryable, exclusive = false): Promise<void> {
    if (this.#lockStructure) return this.#lockStructure(`${this.#pages}:structure`, exclusive);
    await db.query(
      `SELECT ${exclusive ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}(hashtext($1)::bigint)`,
      [`${this.#pages}:structure`],
    );
  }

  async lockStructure(): Promise<void> {
    await this.#structuralFence(this.#client);
  }

  async lockScopeDeletion(input: { address: string; scopeId: string }): Promise<void> {
    await this.#structuralFence(this.#client, true);
    await this.#advisory(this.#client, [`mastra-knowledge-scope:${this.#schemaName ?? ''}:${input.address}`]);
    const scope = await this.#requireLivePage(this.#client, input.scopeId);
    if (scope.address !== input.address) throw new KnowledgeConflictError(input.scopeId);
  }

  async #requireLivePage(db: Queryable, id: string, lock = true): Promise<KnowledgePage> {
    const rows = await this.#rows(db, `SELECT * FROM ${this.#pages} WHERE "id" = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
    if (rows[0]) this.#pageTimes = 'occurredAt' in rows[0];
    const page = rows[0] ? toPage(rows[0]) : null;
    if (!page || page.deletedAt) throw new KnowledgeNotFoundError('page', id);
    return page;
  }

  /** Position after the last live child of `parentId`. */
  async #lastPosition(db: Queryable, parentId: string | null): Promise<string | undefined> {
    const rows = await this.#rows(
      db,
      parentId === null
        ? `SELECT "position" FROM ${this.#pages} WHERE "parentId" IS NULL AND "deletedAt" IS NULL ORDER BY "position" DESC LIMIT 1`
        : `SELECT "position" FROM ${this.#pages} WHERE "parentId" = $1 AND "deletedAt" IS NULL ORDER BY "position" DESC LIMIT 1`,
      parentId === null ? [] : [parentId],
    );
    return rows[0] ? String(rows[0].position) : undefined;
  }

  /** Ordinary descendants of `rootId` (excluding it), as a recursive CTE named `sub`. */
  #subtree(rootParam: string): string {
    return `WITH RECURSIVE sub("id") AS (
      SELECT c."id" FROM ${this.#pages} c WHERE c."parentId" = ${rootParam} AND NOT c."isScope"
      UNION ALL
      SELECT c."id" FROM ${this.#pages} c JOIN sub ON c."parentId" = sub."id" WHERE NOT c."isScope"
    )`;
  }

  /**
   * Locks the live descendants of `rootId` and returns their ids once the set stops changing. One
   * recursive locking read decides membership from its own snapshot, so a child committed while it
   * waited for a lock is missed; a fresh read after locking sees it. Once every live member is
   * locked, a new child can't be added under one (`createPage` locks its parent) until this
   * transaction ends. Each read stops at `cap` rows, and a subtree that reaches it is refused before
   * any of it is locked.
   *
   * Deleted pages aren't locked: they get no children and nothing writes them except a move or
   * merge of a live ancestor, which holds that ancestor's lock. They still move with their parent.
   */
  async #lockStableSubtree(db: Queryable, rootId: string, cap: number): Promise<string[]> {
    const core = await loadPagesCore();
    const read = async () => {
      const ids = (
        await this.#rows(
          db,
          `WITH RECURSIVE sub("id") AS (
             SELECT c."id" FROM ${this.#pages} c WHERE c."parentId" = $1 AND NOT c."isScope" AND c."deletedAt" IS NULL
             UNION ALL
             SELECT c."id" FROM ${this.#pages} c JOIN sub ON c."parentId" = sub."id" WHERE NOT c."isScope" AND c."deletedAt" IS NULL
           ) SELECT "id" FROM sub LIMIT $2`,
          [rootId, cap],
        )
      ).map(row => String(row.id));
      // With the root, `cap` descendants already make one page too many.
      if (ids.length >= cap) throw new core.KnowledgeMoveTooLargeError(rootId, ids.length + 1);
      return ids;
    };
    const locked = new Set<string>();
    let members = await read();
    for (let round = 0; round < MOVE_LOCK_ROUNDS; round++) {
      const fresh = members.filter(id => !locked.has(id));
      if (fresh.length) {
        await db.query(`SELECT "id" FROM ${this.#pages} WHERE "id" = ANY($1) ORDER BY "id" FOR UPDATE`, [fresh]);
        for (const id of fresh) locked.add(id);
      }
      const again = await read();
      if (again.length === locked.size && again.every(id => locked.has(id))) return again;
      members = again;
    }
    throw new KnowledgeConflictError(rootId);
  }

  /** Live descendants, capped, and the deepest live level. */
  async #subtreeStats(db: Queryable, rootId: string): Promise<{ live: number; maxDepth: number }> {
    const core = await loadPagesCore();
    const rows = await this.#rows(
      db,
      `${this.#subtree('$1')}
       SELECT (SELECT count(*) FROM (SELECT 1 FROM sub JOIN ${this.#pages} p ON p."id" = sub."id" WHERE p."deletedAt" IS NULL LIMIT ${core.MAX_KNOWLEDGE_MOVE_PAGES + 1}) l) AS live,
              (SELECT COALESCE(max(p."depth"), 0) FROM sub JOIN ${this.#pages} p ON p."id" = sub."id" WHERE p."deletedAt" IS NULL) AS "maxDepth"`,
      [rootId],
    );
    return { live: Number(rows[0]?.live ?? 0), maxDepth: Number(rows[0]?.maxDepth ?? 0) };
  }

  /**
   * Refuses before any write when a live page arriving under `parentId` has a key a live child of
   * `parentId` already uses: the moved root itself, or, for a merge, the source's live children.
   */
  async #assertNoKeyConflicts(
    db: Queryable,
    arriving: { rootId?: string; childrenOf?: string },
    parentId: string,
    exceptId?: string,
  ) {
    const core = await loadPagesCore();
    const arrivingWhere = arriving.rootId ? `c."id" = $1` : `c."parentId" = $1 AND NOT c."isScope"`;
    const rows = await this.#rows(
      db,
      `SELECT c."key" FROM ${this.#pages} c
       JOIN ${this.#pages} t ON t."parentId" = $2 AND t."key" = c."key" AND t."deletedAt" IS NULL AND t."id" <> c."id" AND t."id" IS DISTINCT FROM $3::text
       WHERE ${arrivingWhere} AND c."key" IS NOT NULL AND c."deletedAt" IS NULL
       LIMIT 1`,
      [arriving.rootId ?? arriving.childrenOf, parentId, exceptId ?? null],
    );
    if (rows[0]) throw new core.KnowledgePageKeyConflictError(String(rows[0].key), parentId);
  }

  /**
   * Locks two live pages in the one order every structural writer uses: an ancestor before its
   * descendant (as marking a sequence and locking a subtree do), and otherwise the lower id first.
   * `maybeAncestor` is the page that may sit above `other`; the pair comes back in argument order.
   */
  async #lockPair(db: Queryable, maybeAncestor: string, other: string): Promise<[KnowledgePage, KnowledgePage]> {
    if (maybeAncestor < other || (await this.#isInSubtree(db, maybeAncestor, other))) {
      const first = await this.#requireLivePage(db, maybeAncestor);
      return [first, await this.#requireLivePage(db, other)];
    }
    const second = await this.#requireLivePage(db, other);
    return [await this.#requireLivePage(db, maybeAncestor), second];
  }

  async #isInSubtree(db: Queryable, rootId: string, candidateId: string): Promise<boolean> {
    const rows = await this.#rows(db, `${this.#subtree('$1')} SELECT 1 FROM sub WHERE "id" = $2 LIMIT 1`, [
      rootId,
      candidateId,
    ]);
    return rows.length > 0;
  }

  // Scopes ---------------------------------------------------------------------------------------

  async materializeScope(input: MaterializeKnowledgeScopeInput): Promise<MaterializeKnowledgeScopeResult> {
    refuseNulText(input, ['address', 'declaration', 'name', 'description', 'children', 'pages', 'provenance']);
    const bounds = await this.#bounds();
    bounds.assertKnowledgePageDescriptionWithinBound(input.description);
    for (const child of input.children ?? []) bounds.assertKnowledgePageDescriptionWithinBound(child.description);
    const checkTemplates = (templates: KnowledgePageTemplateInput[]) => {
      for (const template of templates) {
        bounds.assertKnowledgePageDescriptionWithinBound(template.description);
        checkTemplates(template.pages ?? []);
      }
    };
    checkTemplates(input.pages ?? []);

    return this.#tx(async tx => {
      await this.#structuralFence(tx);
      await this.#advisory(
        tx,
        [input.address, ...(input.children ?? []).map(child => child.address)].map(
          address => `mastra-knowledge-scope:${this.#schemaName ?? ''}:${address}`,
        ),
      );
      if (input.parentId) {
        const parent = await this.#rows(
          tx,
          `SELECT "id" FROM ${this.#pages} WHERE "id" = $1 AND "deletedAt" IS NULL FOR SHARE`,
          [input.parentId],
        );
        if (!parent.length) throw new KnowledgeNotFoundError('page', input.parentId);
      }
      const now = new Date();
      const existing = await this.#scopeByAddress(tx, input.address);
      let scope = existing;
      let created = false;
      let parentConflict: MaterializeKnowledgeScopeResult['parentConflict'];

      if (!scope) {
        if (input.parentId) await this.#requireLivePage(tx, input.parentId, false);
        scope = await this.#insertScope(tx, {
          address: input.address,
          declaration: input.declaration,
          name: input.name,
          description: input.description,
          parentId: input.parentId ?? null,
          provenance: input.provenance,
          at: now,
        });
        created = true;
      } else if (input.parentId && scope.parentId === null) {
        // Late link: the first non-null parent wins; the advisory lock above makes it atomic.
        await this.#requireLivePage(tx, input.parentId, false);
        const rows = await this.#rows(
          tx,
          `UPDATE ${this.#pages} SET "parentId" = $2 WHERE "id" = $1 AND "parentId" IS NULL RETURNING *`,
          [scope.id, input.parentId],
        );
        scope = toPage(rows[0]!);
      } else if (input.parentId !== undefined && (input.parentId ?? null) !== scope.parentId) {
        parentConflict = { existingParentId: scope.parentId, requestedParentId: input.parentId ?? null };
      }

      if (input.expectedParentId !== undefined && input.expectedParentId !== scope.parentId) {
        return {
          scope,
          created,
          parentConflict: { existingParentId: scope.parentId, requestedParentId: input.expectedParentId },
        };
      }
      await tx.query(`SELECT "id" FROM ${this.#pages} WHERE "id" = $1 AND "deletedAt" IS NULL FOR SHARE`, [scope.id]);
      for (const child of input.children ?? []) {
        if (await this.#scopeByAddress(tx, child.address)) continue;
        await this.#insertScope(tx, {
          address: child.address,
          declaration: child.declaration,
          name: child.name,
          description: child.description,
          parentId: scope.id,
          provenance: input.provenance,
          at: now,
        });
      }

      await this.#materializeTemplates(tx, scope, input.pages ?? [], input.provenance, now);

      return { scope, created, ...(parentConflict ? { parentConflict } : {}) };
    });
  }

  async #materializeTemplates(
    db: Queryable,
    parent: KnowledgePage,
    templates: KnowledgePageTemplateInput[],
    provenance: KnowledgeProvenance,
    at: Date,
  ): Promise<void> {
    const core = await loadPagesCore();
    for (const template of templates) {
      const problem = knowledgePageKeyProblem(template.key);
      if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      const rows = await this.#rows(
        db,
        `SELECT * FROM ${this.#pages} WHERE "parentId" = $1 AND "key" = $2 AND "deletedAt" IS NULL`,
        [parent.id, template.key],
      );
      const page =
        rows[0] === undefined
          ? await this.#insertPage(db, {
              parent,
              key: template.key,
              name: template.name,
              description: template.description,
              provenance,
              at,
            })
          : toPage(rows[0]);
      if (template.pages?.length) await this.#materializeTemplates(db, page, template.pages, provenance, at);
    }
  }

  async #scopeByAddress(db: Queryable, address: string): Promise<KnowledgePage | null> {
    const rows = await this.#rows(db, `SELECT * FROM ${this.#pages} WHERE "isScope" AND "address" = $1`, [address]);
    return rows[0] ? toPage(rows[0]) : null;
  }

  async #insertScope(
    db: Queryable,
    input: {
      address: string;
      declaration: string;
      name: string;
      description?: string;
      parentId: string | null;
      provenance: KnowledgeProvenance;
      at: Date;
    },
  ): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    const id = createKnowledgeUlid();
    const position = core.knowledgePositionBetween(await this.#lastPosition(db, input.parentId));
    const rows = await this.#rows(
      db,
      `INSERT INTO ${this.#pages} ("id","scopeId","parentId","isScope","address","declaration","position","name","canonicalName","description","depth","version","createdBy","updatedBy","createdAt","updatedAt")
       VALUES ($1,$1,$2,TRUE,$3,$4,$5,$6,$7,$8,0,1,$9::jsonb,$9::jsonb,$10,$10) RETURNING *`,
      [
        id,
        input.parentId,
        input.address,
        input.declaration,
        position,
        input.name,
        core.canonicalKnowledgeName(input.name),
        input.description ?? null,
        JSON.stringify(input.provenance),
        iso(input.at),
      ],
    );
    await this.#logActivity(db, {
      action: 'scope-created',
      scopeId: id,
      pageId: id,
      provenance: input.provenance,
      at: input.at,
    });
    return toPage(rows[0]!);
  }

  async getScopesByAddress(addresses: string[]): Promise<KnowledgePage[]> {
    if (addresses.length === 0) return [];
    const rows = await this.#rows(
      this.#client,
      `SELECT * FROM ${this.#pages} WHERE "isScope" AND "address" = ANY($1::text[])`,
      // PostgreSQL can't store or bind a NUL, so no scope has such an address.
      [addresses.filter(address => !address.includes('\u0000'))],
    );
    const byAddress = new Map(rows.map(row => [String(row.address), toPage(row)]));
    return [...new Set(addresses)].flatMap(address => byAddress.get(address) ?? []);
  }

  async listScopeDeclarations(): Promise<KnowledgeScopeDeclarationCount[]> {
    const rows = await this.#rows(
      this.#client,
      `SELECT "declaration", COUNT(*)::int AS "scopes" FROM ${this.#pages}
       WHERE "isScope" AND "deletedAt" IS NULL AND "declaration" IS NOT NULL
       GROUP BY "declaration" ORDER BY "declaration" COLLATE "C"`,
      [],
    );
    return rows.map(row => ({ declaration: String(row.declaration), scopes: Number(row.scopes) }));
  }

  async renameScopeDeclaration(input: {
    from: string;
    to: string;
    check: (scopes: KnowledgeScopeDeclarationRename[]) => void;
  }): Promise<number> {
    refuseNulText(input, ['to']);
    return this.#tx(async tx => {
      const rows = await this.#rows(
        tx,
        `SELECT "id", "address", "declaration" FROM ${this.#pages}
         WHERE "isScope" AND "deletedAt" IS NULL AND ("declaration" = $1 OR starts_with("declaration", $2))
         ORDER BY "id" FOR UPDATE`,
        [input.from, `${input.from}/`],
      );
      if (rows.length === 0) return 0;
      const renames = rows.map(row => ({
        address: String(row.address),
        from: String(row.declaration),
        to: input.to + String(row.declaration).slice(input.from.length),
      }));
      input.check(renames);
      await tx.query(
        `UPDATE ${this.#pages} p SET "declaration" = r."to"
         FROM unnest($1::text[], $2::text[]) AS r("id", "to") WHERE p."id" = r."id"`,
        [rows.map(row => String(row.id)), renames.map(rename => rename.to)],
      );
      return rows.length;
    });
  }

  async listChildScopes(input: {
    parentId: string | null;
    read?: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const params = new Params();
    const where = [`"isScope"`, `"deletedAt" IS NULL`];
    where.push(input.parentId === null ? `"parentId" IS NULL` : `"parentId" = ${params.add(input.parentId)}`);
    if (input.read && input.read !== 'all') {
      where.push(`"id" IN (${new ReadFilter(input.read, params, this.#pages).readableIds()})`);
    }
    if (input.cursor) {
      const [position, id] = decodeCursor(input.cursor, 2);
      where.push(`("position", "id") > (${params.add(position)}, ${params.add(id)})`);
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT * FROM ${this.#pages} WHERE ${where.join(' AND ')} ORDER BY "position", "id" LIMIT ${limit + 1}`,
      params.values,
    );
    return this.#pageOutput(rows, limit, page => [page.position, page.id]);
  }

  #pageOutput(rows: Row[], limit: number, cursorOf: (page: KnowledgePage) => string[]): KnowledgePageListOutput {
    const pages = rows.slice(0, limit).map(toPage);
    const last = pages[pages.length - 1];
    return { pages, ...(rows.length > limit && last ? { nextCursor: encodeCursor(cursorOf(last)) } : {}) };
  }

  // Pages ----------------------------------------------------------------------------------------

  /** Inside a transaction: locks the pages' rows until commit, in id order, and returns their versions. */
  async lockPages(ids: string[]): Promise<{ id: string; version: number }[]> {
    if (ids.length === 0) return [];
    await this.#structuralFence(this.#client);
    const result = await this.#client.query(
      `SELECT "id", "version" FROM ${this.#pages} WHERE "id" = ANY($1) ORDER BY "id" FOR UPDATE`,
      [[...new Set(ids)]],
    );
    return (result.rows as { id: string; version: number | string }[]).map(row => ({
      id: row.id,
      version: Number(row.version),
    }));
  }

  async lockSubtree(rootId: string): Promise<string[]> {
    await this.#structuralFence(this.#client);
    const core = await loadPagesCore();
    return this.#lockStableSubtree(this.#client, rootId, core.MAX_KNOWLEDGE_MOVE_PAGES);
  }

  async hasPageRecords() {
    return (await this.#rows(this.#client, pageRecordProbe(this.#pages), [])).length > 0;
  }

  async getPage(input: { id: string; read: KnowledgeReadScope }): Promise<KnowledgePage | null> {
    const params = new Params();
    const id = params.add(input.id);
    const filter = new ReadFilter(input.read, params, this.#pages);
    const rows = await this.#rows(
      this.#client,
      `SELECT p.* FROM ${this.#pages} p JOIN ${this.#pages} s ON s."id" = p."scopeId" WHERE p."id" = ${id} AND ${filter.page('s', 'p')}`,
      params.values,
    );
    return rows[0] ? toPage(rows[0]) : null;
  }

  /** One recursive query; each row passes the same scope join and read filter as {@link getPage}. */
  async getPageParents(input: { parentId: string; read: KnowledgeReadScope }): Promise<KnowledgePage[]> {
    const params = new Params();
    const id = params.add(input.parentId);
    const filter = new ReadFilter(input.read, params, this.#pages);
    const rows = await this.#rows(
      this.#client,
      `WITH RECURSIVE chain AS (
         SELECT p.*, 1 AS "__depth" FROM ${this.#pages} p JOIN ${this.#pages} s ON s."id" = p."scopeId"
         WHERE p."id" = ${id} AND ${filter.page('s', 'p')}
         UNION ALL
         SELECT p.*, c."__depth" + 1 FROM chain c
         JOIN ${this.#pages} p ON p."id" = c."parentId" JOIN ${this.#pages} s ON s."id" = p."scopeId"
         WHERE NOT c."isScope" AND c."__depth" <= ${this.pageDepth} AND ${filter.page('s', 'p')}
       )
       SELECT * FROM chain ORDER BY "__depth"`,
      params.values,
    );
    return rows.map(toPage);
  }

  /** {@link getPageParents} for many seeds: one recursive query, each row filtered as there. */
  async getPageChains(input: { ids: string[]; read: KnowledgeReadScope }): Promise<Record<string, KnowledgePage[]>> {
    const seeds = [...new Set(input.ids)];
    const chains: Record<string, KnowledgePage[]> = Object.fromEntries(seeds.map(id => [id, []]));
    if (!seeds.length) return chains;
    const params = new Params();
    const ids = params.add(seeds);
    const filter = new ReadFilter(input.read, params, this.#pages);
    const rows = await this.#rows(
      this.#client,
      `WITH RECURSIVE chain AS (
         SELECT p.*, p."id" AS "__seed", 1 AS "__depth" FROM ${this.#pages} p JOIN ${this.#pages} s ON s."id" = p."scopeId"
         WHERE p."id" = ANY(${ids}::text[]) AND ${filter.page('s', 'p')}
         UNION ALL
         SELECT p.*, c."__seed", c."__depth" + 1 FROM chain c
         JOIN ${this.#pages} p ON p."id" = c."parentId" JOIN ${this.#pages} s ON s."id" = p."scopeId"
         WHERE NOT c."isScope" AND c."__depth" <= ${this.pageDepth} AND ${filter.page('s', 'p')}
       )
       SELECT * FROM chain ORDER BY "__seed", "__depth"`,
      params.values,
    );
    for (const row of rows) chains[row.__seed as string]!.push(toPage(row));
    return chains;
  }

  /** {@link getPageByPath} for many paths under one scope: {@link getPagesAtPaths}. */
  async getPagesByPaths(input: {
    scopeId: string;
    paths: string[][];
    read: KnowledgeReadScope;
  }): Promise<(KnowledgePage | null)[]> {
    return this.getPagesAtPaths({
      lookups: input.paths.map(path => ({ scopeId: input.scopeId, path })),
      read: input.read,
    });
  }

  /** {@link getPageByPath} for many scopes and paths: one recursive walk down from each scope, path by path. */
  async getPagesAtPaths(input: {
    lookups: { scopeId: string; path: string[] }[];
    read: KnowledgeReadScope;
  }): Promise<(KnowledgePage | null)[]> {
    const found: (KnowledgePage | null)[] = input.lookups.map(() => null);
    // PostgreSQL can't store or bind a NUL, so no page has such a path. An empty path finds nothing.
    const paths = input.lookups.map(({ path }) => (path.some(key => key.includes('\u0000')) ? [] : path));
    if (!paths.some(path => path.length)) return found;
    const params = new Params();
    const lookups = params.add(JSON.stringify(input.lookups.map((lookup, i) => [lookup.scopeId, paths[i]])));
    const filter = new ReadFilter(input.read, params, this.#pages);
    const live = `p."deletedAt" IS NULL AND NOT p."isScope" AND ${filter.page('s', 'p')}`;
    const rows = await this.#rows(
      this.#client,
      `WITH RECURSIVE input AS (
         SELECT (o - 1)::int AS "__path", x.lookup->>0 AS "scopeId", x.lookup->1 AS path
         FROM jsonb_array_elements(${lookups}::jsonb) WITH ORDINALITY AS x(lookup, o)
         WHERE jsonb_array_length(x.lookup->1) > 0
       ), walk AS (
         SELECT i."__path", 1 AS "__depth", p.* FROM input i
         JOIN ${this.#pages} p ON p."parentId" = i."scopeId" AND p."key" = i.path->>0
         JOIN ${this.#pages} s ON s."id" = p."scopeId"
         WHERE ${live}
         UNION ALL
         SELECT w."__path", w."__depth" + 1, p.* FROM walk w JOIN input i ON i."__path" = w."__path"
         JOIN ${this.#pages} p ON p."parentId" = w."id" AND p."key" = i.path->>w."__depth"
         JOIN ${this.#pages} s ON s."id" = p."scopeId"
         WHERE w."__depth" < jsonb_array_length(i.path) AND ${live}
       )
       SELECT w.* FROM walk w JOIN input i ON i."__path" = w."__path" WHERE w."__depth" = jsonb_array_length(i.path)`,
      params.values,
    );
    for (const row of rows) found[Number(row.__path)] ??= toPage(row);
    return found;
  }

  /** The position {@link #lastPosition} gives each parent, in one query. */
  async getLastChildPositions(input: { parentIds: string[] }): Promise<Record<string, string | null>> {
    const ids = [...new Set(input.parentIds)];
    const positions: Record<string, string | null> = Object.fromEntries(ids.map(id => [id, null]));
    if (!ids.length) return positions;
    const rows = await this.#rows(
      this.#client,
      `SELECT DISTINCT ON ("parentId") "parentId", "position" FROM ${this.#pages}
       WHERE "parentId" = ANY($1::text[]) AND "deletedAt" IS NULL ORDER BY "parentId", "position" DESC`,
      [ids],
    );
    for (const row of rows) positions[row.parentId as string] = row.position as string;
    return positions;
  }

  /**
   * Each root's live ordinary descendants in one recursive query, read as {@link #lockStableSubtree}
   * reads them. The query stops at `limit` rows per root in total; roots it may have cut short are
   * read again one by one.
   */
  async getPageSubtrees(input: { rootIds: string[]; limit: number }): Promise<Record<string, KnowledgePage[] | null>> {
    const ids = [...new Set(input.rootIds)];
    const out: Record<string, KnowledgePage[] | null> = Object.fromEntries(ids.map(id => [id, []]));
    const read = async (roots: string[], cap: number) =>
      this.#rows(
        this.#client,
        `WITH RECURSIVE sub AS (
           SELECT c.*, c."parentId" AS "__root" FROM ${this.#pages} c
           WHERE c."parentId" = ANY($1::text[]) AND NOT c."isScope" AND c."deletedAt" IS NULL
           UNION ALL
           SELECT c.*, sub."__root" FROM ${this.#pages} c JOIN sub ON c."parentId" = sub."id"
           WHERE NOT c."isScope" AND c."deletedAt" IS NULL
         ) SELECT * FROM sub LIMIT $2`,
        [roots, cap],
      );
    const collect = (rows: Row[]) => {
      const byRoot = new Map<string, KnowledgePage[]>();
      for (const row of rows) {
        const root = String(row.__root);
        const pages = byRoot.get(root);
        if (pages) pages.push(toPage(row));
        else byRoot.set(root, [toPage(row)]);
      }
      return byRoot;
    };
    if (!ids.length) return out;
    const cap = ids.length * input.limit + 1;
    const rows = await read(ids, cap);
    const byRoot = collect(rows);
    for (const id of ids) {
      const pages = byRoot.get(id) ?? [];
      if (pages.length > input.limit) out[id] = null;
      else if (rows.length < cap) out[id] = pages;
      else {
        const alone = collect(await read([id], input.limit + 1)).get(id) ?? [];
        out[id] = alone.length > input.limit ? null : alone;
      }
    }
    return out;
  }

  async getPageByPath(input: {
    scopeId: string;
    path: string[];
    read: KnowledgeReadScope;
  }): Promise<KnowledgePage | null> {
    const [page] = await this.getPagesAtPaths({
      lookups: [{ scopeId: input.scopeId, path: input.path }],
      read: input.read,
    });
    return page ?? null;
  }

  async findPagesByName(input: {
    name: string;
    read: KnowledgeReadScope;
    scopeId?: string;
    limit?: number;
  }): Promise<KnowledgePage[]> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const params = new Params();
    const where = [
      `p."canonicalName" = ${params.add(core.canonicalKnowledgeName(input.name))}`,
      `p."deletedAt" IS NULL`,
    ];
    if (input.scopeId) where.push(`p."scopeId" = ${params.add(input.scopeId)}`);
    const filter = new ReadFilter(input.read, params, this.#pages);
    where.push(filter.page('s', 'p'));
    if (input.read !== 'all' && input.read.scopeDiscovery) {
      const { routed, legacy, published } = input.read.scopeDiscovery;
      const routes = params.add(routed);
      where.push(
        `(NOT p."isScope" OR p."id" = ANY(${params.add(published)}::text[]) OR p."address" = ANY(${params.add(legacy)}::text[]) OR (p."declaration" <> ALL(${routes}::text[]) AND p."address" <> ALL(${routes}::text[])))`,
      );
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT p.* FROM ${this.#pages} p JOIN ${this.#pages} s ON s."id" = p."scopeId"
       WHERE ${where.join(' AND ')} ORDER BY p."createdAt" DESC, p."id" DESC LIMIT ${limit}`,
      params.values,
    );
    return rows.map(toPage);
  }

  /** {@link findPagesByName} for each name, in one query: one window partition per name. */
  async findPagesByNames(input: {
    names: string[];
    read: KnowledgeReadScope;
    scopeId?: string;
    limit?: number;
  }): Promise<Record<string, KnowledgePage[]>> {
    const names = [...new Set(input.names)];
    const found: Record<string, KnowledgePage[]> = Object.fromEntries(names.map(name => [name, []]));
    if (!names.length) return found;
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const params = new Params();
    const input_ = `unnest(${params.add(names)}::text[], ${params.add(names.map(name => core.canonicalKnowledgeName(name)))}::text[]) AS n("name", "canonical")`;
    const where = [`p."deletedAt" IS NULL`];
    if (input.scopeId) where.push(`p."scopeId" = ${params.add(input.scopeId)}`);
    const filter = new ReadFilter(input.read, params, this.#pages);
    where.push(filter.page('s', 'p'));
    if (input.read !== 'all' && input.read.scopeDiscovery) {
      const { routed, legacy, published } = input.read.scopeDiscovery;
      const routes = params.add(routed);
      where.push(
        `(NOT p."isScope" OR p."id" = ANY(${params.add(published)}::text[]) OR p."address" = ANY(${params.add(legacy)}::text[]) OR (p."declaration" <> ALL(${routes}::text[]) AND p."address" <> ALL(${routes}::text[])))`,
      );
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT * FROM (
         SELECT p.*, n."name" AS "__name",
           ROW_NUMBER() OVER (PARTITION BY n."name" ORDER BY p."createdAt" DESC, p."id" DESC) AS "__rank"
         FROM ${input_} JOIN ${this.#pages} p ON p."canonicalName" = n."canonical"
         JOIN ${this.#pages} s ON s."id" = p."scopeId"
         WHERE ${where.join(' AND ')}
       ) x WHERE "__rank" <= ${limit} ORDER BY "__name", "__rank"`,
      params.values,
    );
    for (const row of rows) found[String(row.__name)]!.push(toPage(row));
    return found;
  }

  async listChildPages(input: {
    parentId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const params = new Params();
    const where = [`p."parentId" = ${params.add(input.parentId)}`, `NOT p."isScope"`, `p."deletedAt" IS NULL`];
    const filter = new ReadFilter(input.read, params, this.#pages);
    where.push(filter.page('s', 'p'));
    if (input.cursor) {
      const [position, id] = decodeCursor(input.cursor, 2);
      where.push(`(p."position", p."id") > (${params.add(position)}, ${params.add(id)})`);
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT p.* FROM ${this.#pages} p JOIN ${this.#pages} s ON s."id" = p."scopeId"
       WHERE ${where.join(' AND ')} ORDER BY p."position", p."id" LIMIT ${limit + 1}`,
      params.values,
    );
    return this.#pageOutput(rows, limit, page => [page.position, page.id]);
  }

  async listPages(input: {
    read: KnowledgeReadScope;
    scopeId?: string;
    namePrefix?: string;
    properties?: SearchKnowledgePagesInput['properties'];
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput> {
    if (input.properties !== undefined)
      (await import('@mastra/core/storage')).checkKnowledgeSearchProperties(input.properties);
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const where = [`p."scopeId" = r."id"`, `NOT p."isScope"`, `p."deletedAt" IS NULL`];
    if (input.properties) where.push(pageMatches('p', params, input.properties));
    if (input.namePrefix)
      where.push(`starts_with(p."canonicalName", ${params.add(core.canonicalKnowledgeName(input.namePrefix))})`);
    if (input.cursor) {
      const [name, id] = decodeCursor(input.cursor, 2);
      where.push(`(p."name", p."id") > (${params.add(name)}, ${params.add(id)})`);
    }
    if (filter.all) {
      const direct = where.slice(1);
      if (input.scopeId) direct.unshift(`p."scopeId" = ${params.add(input.scopeId)}`);
      const rows = await this.#rows(
        this.#client,
        `SELECT p.* FROM ${this.#pages} p WHERE ${direct.join(' AND ')} ORDER BY p."name", p."id" LIMIT ${limit + 1}`,
        params.values,
      );
      return this.#pageOutput(rows, limit, page => [page.name, page.id]);
    }
    if (input.read !== 'all' && input.read.visiblePageIds) {
      where.push(`p."id" = ANY(${params.add(input.read.visiblePageIds)}::text[])`);
    }
    const scopes = input.scopeId
      ? `SELECT "id" FROM (${filter.readableIds()}) ri WHERE "id" = ${params.add(input.scopeId)}`
      : filter.readableIds();
    // Readable scopes first, then each scope's pages through (scopeId, name, id), merged: a
    // tenant's listing never walks other tenants' rows.
    const rows = await this.#rows(
      this.#client,
      `SELECT x.* FROM (${scopes}) r CROSS JOIN LATERAL (
         SELECT p.* FROM ${this.#pages} p WHERE ${where.join(' AND ')} ORDER BY p."name", p."id" LIMIT ${limit + 1}
       ) x ORDER BY x."name", x."id" LIMIT ${limit + 1}`,
      params.values,
    );
    return this.#pageOutput(rows, limit, page => [page.name, page.id]);
  }

  async createPage(input: CreateKnowledgePageInput): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.create);
    const bounds = await this.#bounds();
    bounds.assertKnowledgePageDescriptionWithinBound(input.description);
    const core = await loadPagesCore();
    if (input.key !== undefined) {
      const problem = knowledgePageKeyProblem(input.key);
      if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
    }
    return this.#tx(async tx => {
      const parent = await this.#requireLivePage(tx, input.parentId);
      const page = await this.#insertPage(tx, {
        id: input.id,
        parent,
        key: input.key,
        name: input.name,
        description: input.description,
        body: input.body,
        record: input.record,
        position: input.position,
        occurredAt: input.occurredAt,
        provenance: input.provenance,
        at: new Date(),
      });
      if (!this.#placed) return page;
      await this.#placed(tx, page.id, null, { reposition: input.position === undefined });
      return toPage((await this.#rows(tx, `SELECT * FROM ${this.#pages} WHERE "id" = $1`, [page.id]))[0]!);
    });
  }

  async #insertPage(
    db: Queryable,
    input: {
      id?: string;
      parent: KnowledgePage;
      key?: string;
      name: string;
      description?: string;
      body?: string;
      record?: CreateKnowledgePageInput['record'];
      position?: string;
      occurredAt?: Date;
      provenance: KnowledgeProvenance;
      at: Date;
    },
  ): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    checkPageRecordPlacement(input.record, input.parent);
    const id = input.id ?? createKnowledgeUlid();
    const scopeId = input.parent.isScope ? input.parent.id : input.parent.scopeId;
    const depth = input.parent.isScope ? 1 : (await this.#depthOf(db, input.parent.id)) + 1;
    if (depth > this.pageDepth) throw new core.KnowledgePageDepthError(id, this.pageDepth);
    const position = input.position ?? core.knowledgePositionBetween(await this.#lastPosition(db, input.parent.id));
    const times = await this.#hasPageTimes(db);
    try {
      const rows = await this.#rows(
        db,
        `INSERT INTO ${this.#pages} ("id","scopeId","parentId","isScope","key","position","name","canonicalName","description","body","depth","version","createdBy","updatedBy","createdAt","updatedAt"${input.record ? ',"pageRecord"' : ''}${times ? ',"occurredAt"' : ''})
         VALUES ($1,$2,$3,FALSE,$4,$5,$6,$7,$8,$9,$10,1,$11::jsonb,$11::jsonb,$12,$12${input.record ? ',$13' : ''}${times ? (input.record ? ',$14' : ',$13') : ''}) RETURNING *`,
        [
          id,
          scopeId,
          input.parent.id,
          input.key ?? null,
          position,
          input.name,
          core.canonicalKnowledgeName(input.name),
          input.description ?? null,
          input.body ?? null,
          depth,
          JSON.stringify(input.provenance),
          iso(input.at),
          ...(input.record ? [JSON.stringify(input.record)] : []),
          ...(times ? [pgTime(input.occurredAt)] : []),
        ],
      );
      await this.#logActivity(db, {
        action: 'page-created',
        scopeId,
        pageId: id,
        provenance: input.provenance,
        at: input.at,
      });
      return toPage(rows[0]!);
    } catch (error) {
      if (isUniqueViolation(error)) {
        if (input.key) throw new core.KnowledgePageKeyConflictError(input.key, input.parent.id);
        throw new KnowledgeConflictError(id);
      }
      throw error;
    }
  }

  async #depthOf(db: Queryable, id: string): Promise<number> {
    const rows = await this.#rows(db, `SELECT "depth" FROM ${this.#pages} WHERE "id" = $1`, [id]);
    return Number(rows[0]?.depth ?? 0);
  }

  async updatePage(input: UpdateKnowledgePageInput): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.update);
    const core = await loadPagesCore();
    const bounds = await this.#bounds();
    bounds.assertKnowledgePageDescriptionWithinBound(input.description);
    return this.#tx(async tx => {
      const page = await this.#requireLivePage(tx, input.id);
      if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      const parentId = page.parentId;
      // The page lock fixes its parent, whose collection policy is immutable. Locking the
      // parent here would block edits to children while an importer holds the ancestor.
      checkPageRecordPlacement(
        input.record,
        parentId ? await this.#requireLivePage(tx, parentId, false) : undefined,
        page,
      );
      const now = new Date();
      const sets = [`"version" = "version" + 1`, `"updatedAt" = $2`, `"updatedBy" = $3::jsonb`];
      const params = new Params();
      params.add(input.id);
      params.add(iso(now));
      params.add(JSON.stringify(input.provenance));
      if (input.name !== undefined) {
        sets.push(
          `"name" = ${params.add(input.name)}`,
          `"canonicalName" = ${params.add(core.canonicalKnowledgeName(input.name))}`,
        );
      }
      if (input.description !== undefined)
        sets.push(`"description" = ${params.add(input.description === '' ? null : input.description)}`);
      if (input.record) sets.push(`"pageRecord" = ${params.add(JSON.stringify(input.record))}`);
      if (input.body !== undefined) sets.push(`"body" = ${params.add(input.body)}`);
      if (input.occurredAt !== undefined && (await this.#hasPageTimes(tx)))
        sets.push(`"occurredAt" = ${params.add(pgTime(input.occurredAt))}`);
      const rows = await this.#rows(
        tx,
        `UPDATE ${this.#pages} SET ${sets.join(', ')} WHERE "id" = $1 RETURNING *`,
        params.values,
      );
      if (input.body !== undefined) await this.#fills?.textSaved(tx, [input.id]);
      if (input.name !== undefined || input.occurredAt !== undefined) await this.#placed?.(tx, input.id, page.parentId);
      await this.#logActivity(tx, {
        action: 'page-updated',
        scopeId: page.scopeId,
        pageId: page.id,
        provenance: input.provenance,
        at: now,
      });
      return toPage(rows[0]!);
    });
  }

  async #checkGuard(tx: Queryable, guard: MoveKnowledgePageInput['guard']) {
    if (!guard) return;
    for (const expected of guard.rows) {
      const row = await this.#requireLivePage(tx, expected.id);
      if (row.version !== expected.version || row.parentId !== expected.parentId || row.scopeId !== expected.scopeId)
        throw new KnowledgeConflictError(expected.id);
    }
  }

  async movePage(input: MoveKnowledgePageInput): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.move);
    const core = await loadPagesCore();
    return this.#tx(async tx => {
      if (input.parentId === input.id) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MOVE_CYCLE',
          `Knowledge page ${input.id} can't move under itself or its own subtree`,
        );
      }
      await this.#structuralFence(tx);
      await this.#checkGuard(tx, input.guard);
      const [parent, page] = await this.#lockPair(tx, input.parentId, input.id);
      checkPageRecordPlacement(input.record, parent, page);
      if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      if (page.isScope)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SCOPE_PAGE_FIXED',
          `Knowledge scope page ${input.id} can't be moved`,
        );
      if (input.key !== undefined) {
        const problem = knowledgePageKeyProblem(input.key);
        if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      }
      if (await this.#isInSubtree(tx, input.id, input.parentId)) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MOVE_CYCLE',
          `Knowledge page ${input.id} can't move under itself or its own subtree`,
        );
      }
      const live = await this.#lockStableSubtree(tx, input.id, core.MAX_KNOWLEDGE_MOVE_PAGES);
      if (input.guard && live.length !== input.guard.descendants) throw new KnowledgeConflictError(input.id);
      const stats = await this.#subtreeStats(tx, input.id);
      if (stats.live + 1 > core.MAX_KNOWLEDGE_MOVE_PAGES) {
        throw new core.KnowledgeMoveTooLargeError(input.id, stats.live + 1);
      }
      const newScopeId = parent.isScope ? parent.id : parent.scopeId;
      const newDepth = parent.isScope ? 1 : (await this.#depthOf(tx, parent.id)) + 1;
      const delta = newDepth - (await this.#depthOf(tx, page.id));
      if (input.key === undefined) await this.#assertNoKeyConflicts(tx, { rootId: input.id }, parent.id);
      else if (
        (
          await this.#rows(
            tx,
            `SELECT 1 FROM ${this.#pages} WHERE "parentId" = $1 AND "key" = $2 AND "deletedAt" IS NULL AND "id" <> $3 LIMIT 1`,
            [parent.id, input.key, input.id],
          )
        ).length
      ) {
        throw new core.KnowledgePageKeyConflictError(input.key, parent.id);
      }
      if (stats.maxDepth + delta > this.pageDepth || newDepth > this.pageDepth) {
        throw new core.KnowledgePageDepthError(input.id, this.pageDepth);
      }
      const position = input.position ?? core.knowledgePositionBetween(await this.#lastPosition(tx, parent.id));
      const now = new Date();
      try {
        await tx.query(`UPDATE ${this.#pages} SET "scopeId" = $2, "depth" = "depth" + $3 WHERE "id" = ANY($1)`, [
          live,
          newScopeId,
          delta,
        ]);
        // Deleted pages under the subtree follow it, as on the other stores.
        await tx.query(
          `${this.#subtree('$1')} UPDATE ${this.#pages} SET "scopeId" = $2, "depth" = "depth" + $3 WHERE "id" IN (SELECT "id" FROM sub) AND "deletedAt" IS NOT NULL`,
          [input.id, newScopeId, delta],
        );
        const rows = await this.#rows(
          tx,
          `UPDATE ${this.#pages} SET "parentId" = $2, "scopeId" = $3, "depth" = $4, "position" = $5, "key" = COALESCE($8, "key"), "version" = "version" + 1, "updatedAt" = $6, "updatedBy" = $7::jsonb WHERE "id" = $1 RETURNING *`,
          [
            input.id,
            parent.id,
            newScopeId,
            newDepth,
            position,
            iso(now),
            JSON.stringify(input.provenance),
            input.key ?? null,
          ],
        );
        await this.#logActivity(tx, {
          action: 'page-moved',
          scopeId: newScopeId,
          pageId: input.id,
          provenance: input.provenance,
          at: now,
        });
        if (!this.#placed) return toPage(rows[0]!);
        await this.#placed(tx, input.id, page.parentId, { reposition: input.position === undefined });
        return toPage((await this.#rows(tx, `SELECT * FROM ${this.#pages} WHERE "id" = $1`, [input.id]))[0]!);
      } catch (error) {
        if (isUniqueViolation(error))
          throw new KnowledgeConflictError(
            (input.key ?? page.key) ? `${newScopeId}#${input.key ?? page.key}` : input.id,
          );
        throw error;
      }
    });
  }

  async mergePages(input: MergeKnowledgePagesInput): Promise<KnowledgePage> {
    refuseNulText(input, ['provenance']);
    const core = await loadPagesCore();
    return this.#tx(async tx => {
      if (input.sourceId === input.targetId)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MERGE_CYCLE',
          `Knowledge page ${input.sourceId} can't merge into itself or its own subtree`,
        );
      await this.#structuralFence(tx);
      await this.#checkGuard(tx, input.guard);
      const [target, source] = await this.#lockPair(tx, input.targetId, input.sourceId);
      checkPageRecordMerge(source, target);
      if (source.version !== input.sourceVersion) throw new KnowledgeConflictError(input.sourceId);
      if (source.isScope || target.isScope)
        throw new KnowledgeToolInputError('KNOWLEDGE_SCOPE_PAGE_FIXED', "Knowledge scope pages can't be merged");
      if (await this.#isInSubtree(tx, source.id, target.id)) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MERGE_CYCLE',
          `Knowledge page ${source.id} can't merge into itself or its own subtree`,
        );
      }
      if (
        input.guard &&
        (await this.#lockStableSubtree(tx, source.id, core.MAX_KNOWLEDGE_MOVE_PAGES)).length !== input.guard.descendants
      )
        throw new KnowledgeConflictError(source.id);
      const stats = await this.#subtreeStats(tx, source.id);
      if (stats.live > core.MAX_KNOWLEDGE_MOVE_PAGES) throw new core.KnowledgeMoveTooLargeError(source.id, stats.live);
      // Source's children become target's children, one level below the target.
      const delta = (await this.#depthOf(tx, target.id)) - (await this.#depthOf(tx, source.id));
      await this.#assertNoKeyConflicts(tx, { childrenOf: source.id }, target.id, source.id);
      if (stats.maxDepth > 0 && stats.maxDepth + delta > this.pageDepth) {
        throw new core.KnowledgePageDepthError(source.id, this.pageDepth);
      }
      const now = new Date();
      // Retire the source first: its key may equal a child's, which must be free under the target.
      await tx.query(
        `UPDATE ${this.#pages} SET "deletedAt" = $2, "deletedBy" = $3, "mergedInto" = $4, "scopeId" = $6, "version" = "version" + 1, "updatedAt" = $2, "updatedBy" = $5::jsonb WHERE "id" = $1`,
        [source.id, iso(now), input.provenance.author, target.id, JSON.stringify(input.provenance), target.scopeId],
      );
      try {
        await tx.query(
          `${this.#subtree('$1')} UPDATE ${this.#pages} SET "scopeId" = $2, "depth" = "depth" + $3 WHERE "id" IN (SELECT "id" FROM sub)`,
          [source.id, target.scopeId, delta],
        );
        const moved = await this.#rows(
          tx,
          `WITH moved AS (UPDATE ${this.#pages} SET "parentId" = $2 WHERE "parentId" = $1 AND NOT "isScope" RETURNING "id", "position", "deletedAt")
           SELECT "id" FROM moved WHERE "deletedAt" IS NULL ORDER BY "position" COLLATE "C", "id" COLLATE "C"`,
          [source.id, target.id],
        );
        // Live children join the target's sequence, if it is one, after its items in their old order.
        for (const child of moved)
          await this.#placed?.(tx, String(child.id), source.id, {
            reposition: true,
            actor: input.provenance.author,
          });
      } catch (error) {
        if (isUniqueViolation(error)) throw new KnowledgeConflictError(source.id);
        throw error;
      }
      await this.#placed?.(tx, source.id, source.parentId);
      await this.#fills?.pagesDeleted(tx, [source.id]);
      await tx.query(`UPDATE ${this.#notes} SET "pageId" = $2 WHERE "pageId" = $1`, [source.id, target.id]);
      await tx.query(
        `DELETE FROM ${this.#mentions} m WHERE m."pageId" = $1 AND EXISTS (SELECT 1 FROM ${this.#mentions} t WHERE t."noteId" = m."noteId" AND t."pageId" = $2)`,
        [source.id, target.id],
      );
      await tx.query(`UPDATE ${this.#mentions} SET "pageId" = $2 WHERE "pageId" = $1`, [source.id, target.id]);

      const sourcePins = await this.#rows(
        tx,
        `SELECT * FROM ${this.#pins} WHERE "pageId" = $1 ORDER BY "kind" FOR UPDATE`,
        [source.id],
      );
      for (const sourcePin of sourcePins) {
        await this.#upsertPinAudience(tx, {
          pageId: target.id,
          kind: String(sourcePin.kind) as KnowledgePinKind,
          depth: sourcePin.depth == null ? null : Number(sourcePin.depth),
          audience: (sourcePin.audience as string[]) ?? [],
          createdBy: String(sourcePin.createdBy),
          now,
          keepDepth: true,
        });
        await tx.query(`DELETE FROM ${this.#pins} WHERE "id" = $1`, [String(sourcePin.id)]);
      }

      const rows = await this.#rows(tx, `SELECT * FROM ${this.#pages} WHERE "id" = $1`, [target.id]);
      await this.#logActivity(tx, {
        action: 'page-merged',
        scopeId: target.scopeId,
        pageId: source.id,
        provenance: input.provenance,
        at: now,
      });
      return toPage(rows[0]!);
    });
  }

  async retireScope(input: Parameters<KnowledgePageStore['deletePage']>[0]): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.delete);
    return this.#deletePage(input, true);
  }

  async restoreDeletedPage(
    input: Parameters<NonNullable<KnowledgeStorage['restoreDeletedPage']>>[0],
  ): Promise<KnowledgePage> {
    refuseNulText(input, ['provenance']);
    const { KnowledgePageRestoreError, KnowledgeSequenceItemInvalidError } = await import('@mastra/core/storage');
    return this.#tx(async tx => {
      await this.#structuralFence(tx);
      // Find the lock set first. Lock it in the same ID order as notes, then recheck the tombstone.
      const [location] = await this.#rows(tx, `SELECT "parentId", "scopeId" FROM ${this.#pages} WHERE "id" = $1`, [
        input.id,
      ]);
      if (!location) throw new KnowledgePageRestoreError('changed');
      const rows = await this.#rows(tx, `SELECT * FROM ${this.#pages} WHERE "id" = ANY($1) ORDER BY "id" FOR UPDATE`, [
        [input.id, location.parentId, location.scopeId],
      ]);
      const locked = new Map(rows.map(row => [String(row.id), row]));
      const row = locked.get(input.id);
      if (row?.mergedInto != null) throw new KnowledgePageRestoreError('merged');
      if (
        !row?.deletedAt ||
        row.isScope ||
        Number(row.version) !== input.expectedVersion ||
        row.parentId !== location.parentId ||
        row.scopeId !== location.scopeId
      )
        throw new KnowledgePageRestoreError('changed');
      const page = toPage(row);
      const parent = page.parentId && locked.get(page.parentId);
      const scope = locked.get(page.scopeId);
      if (!parent || parent.deletedAt || !scope?.isScope || scope.deletedAt)
        throw new KnowledgePageRestoreError('parent_missing');
      const depth = parent.isScope ? 1 : Number(parent.depth) + 1;
      if (
        (parent.isScope ? parent.id : parent.scopeId) !== page.scopeId ||
        depth !== Number(row.depth) ||
        depth > this.pageDepth
      )
        throw new KnowledgePageRestoreError('parent_changed');
      if (page.key !== undefined) {
        const [occupant] = await this.#rows(
          tx,
          `SELECT 1 FROM ${this.#pages} WHERE "parentId" = $1 AND "key" = $2 AND "deletedAt" IS NULL`,
          [page.parentId, page.key],
        );
        if (occupant) throw new KnowledgePageRestoreError('key_reused');
      }
      await input.validate(page, toPage(parent));
      const now = new Date();
      let restored: Row | undefined;
      try {
        [restored] = await this.#rows(
          tx,
          `UPDATE ${this.#pages} SET "deletedAt" = NULL, "deletedBy" = NULL, "version" = "version" + 1, "updatedAt" = $3, "updatedBy" = $4::jsonb WHERE "id" = $1 AND "version" = $2 AND "deletedAt" IS NOT NULL RETURNING *`,
          [input.id, input.expectedVersion, iso(now), JSON.stringify(input.provenance)],
        );
      } catch (error) {
        if (isUniqueViolation(error)) throw new KnowledgePageRestoreError('key_reused');
        throw error;
      }
      if (!restored) throw new KnowledgePageRestoreError('changed');
      // An older version can have deleted the page without ending its wait.
      await this.#fills?.pagesDeleted(tx, [input.id]);
      try {
        await this.#placed?.(tx, input.id, page.parentId);
      } catch (error) {
        if (error instanceof KnowledgeSequenceItemInvalidError) throw new KnowledgePageRestoreError('replaced');
        throw error;
      }
      await this.#logActivity(tx, {
        action: 'page-restored',
        scopeId: page.scopeId,
        pageId: input.id,
        provenance: input.provenance,
        at: now,
      });
      return toPage(restored);
    });
  }

  async deletePage(input: Parameters<KnowledgePageStore['deletePage']>[0]): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.delete);
    return this.#deletePage(input, false);
  }

  async #deletePage(input: Parameters<KnowledgePageStore['deletePage']>[0], retire: boolean): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    return this.#tx(async tx => {
      await this.#checkGuard(tx, input.guard);
      const page = await this.#requireLivePage(tx, input.id);
      if (page.version !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      if (page.isScope !== retire)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SCOPE_PAGE_FIXED',
          `Knowledge scope page ${input.id} can't be deleted`,
        );
      const children = await this.#rows(
        tx,
        `SELECT 1 FROM ${this.#pages} WHERE "parentId" = $1 AND "deletedAt" IS NULL LIMIT 1`,
        [input.id],
      );
      if (children.length) throw new core.KnowledgePageHasChildrenError(input.id);
      const now = new Date();
      const rows = await this.#rows(
        tx,
        `UPDATE ${this.#pages} SET "deletedAt" = $2, "deletedBy" = $3, "version" = "version" + 1, "updatedAt" = $2, "updatedBy" = $4::jsonb, "address" = CASE WHEN $5 THEN NULL ELSE "address" END, "body" = CASE WHEN $5 THEN NULL ELSE "body" END WHERE "id" = $1 RETURNING *`,
        [input.id, iso(now), input.deletedBy, JSON.stringify({ author: input.deletedBy }), retire],
      );
      await this.#placed?.(tx, input.id, page.parentId);
      await this.#fills?.pagesDeleted(tx, [input.id]);
      await tx.query(`DELETE FROM ${this.#pins} WHERE "pageId" = $1`, [input.id]);
      await this.#logActivity(tx, {
        action: 'page-deleted',
        scopeId: page.scopeId,
        pageId: page.id,
        provenance: { author: input.deletedBy },
        at: now,
      });
      return toPage(rows[0]!);
    });
  }

  // Notes ----------------------------------------------------------------------------------------

  async getNote(input: {
    id: string;
    read: KnowledgeReadScope;
    includeDeleted?: boolean;
  }): Promise<KnowledgeNote | null> {
    const params = new Params();
    const id = params.add(input.id);
    const filter = new ReadFilter(input.read, params, this.#pages);
    const rows = await this.#rows(
      this.#client,
      `SELECT ${this.#noteColumns()} FROM ${this.#visibleNotes(filter)} AND n."id" = ${id}${input.includeDeleted ? '' : ' AND n."deletedAt" IS NULL'}`,
      params.values,
    );
    return rows[0] ? toNote(rows[0]) : null;
  }

  async listNotes(input: {
    pageId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
    includeDeleted?: boolean;
  }): Promise<KnowledgeNoteListOutput> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const extra = [`n."pageId" = ${params.add(input.pageId)}`];
    if (!input.includeDeleted) extra.push(`n."deletedAt" IS NULL`);
    if (input.cursor) {
      const [createdAt, id] = decodeCursor(input.cursor, 2);
      extra.push(`(n."createdAt", n."id") > (${params.add(createdAt)}::timestamptz, ${params.add(id)})`);
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT ${this.#noteColumns()} FROM ${this.#visibleNotes(filter)} AND ${extra.join(' AND ')} ORDER BY n."createdAt", n."id" LIMIT ${limit + 1}`,
      params.values,
    );
    return this.#noteOutput(rows, limit);
  }

  /** The pages only `author` wrote, from their history in the order it was saved. */
  async getPagesWrittenOnlyBy(input: { pageIds: string[]; noteIds: string[]; author: string }): Promise<string[]> {
    if (!input.pageIds.length) return [];
    // seq is taken while the writer holds the page's lock; xact and createdAt can come from before the wait.
    const rows = await this.#rows(
      this.#client,
      `SELECT a."pageId" FROM ${this.#activity} a WHERE a."pageId" = ANY($1::text[])
       GROUP BY a."pageId"
       HAVING MAX(a."seq") FILTER (WHERE (a."action" = 'page-created' AND a."provenance"->>'author' = $3)
           OR (a."action" = 'note-added' AND a."noteId" = ANY($2::text[])))
         > COALESCE(MAX(a."seq") FILTER (WHERE (a."action" = 'page-updated' OR (a."action" = 'note-removed' AND a."noteId" LIKE 'knowledge-import-original:%')) AND a."provenance"->>'author' IS DISTINCT FROM $3), 0)`,
      [input.pageIds, input.noteIds, input.author],
    );
    return rows.map(row => String(row.pageId));
  }

  /** Every live note {@link listNotes} returns for each page, all pages of them, in one query. */
  async listNotesByPages(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
  }): Promise<Record<string, KnowledgeNote[]>> {
    const ids = [...new Set(input.pageIds)];
    const notes: Record<string, KnowledgeNote[]> = Object.fromEntries(ids.map(id => [id, []]));
    if (!ids.length) return notes;
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const rows = await this.#rows(
      this.#client,
      `SELECT ${this.#noteColumns()} FROM ${this.#visibleNotes(filter)} AND n."pageId" = ANY(${params.add(ids)}::text[]) AND n."deletedAt" IS NULL
       ORDER BY n."pageId", n."createdAt", n."id"`,
      params.values,
    );
    for (const row of rows) notes[row.pageId as string]!.push(toNote(row));
    return notes;
  }

  async countChildScopes(input: { parentIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.parentIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (!ids.length) return counts;
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const rows = await this.#rows(
      this.#client,
      `SELECT s."parentId" AS "parentId", count(*)::int AS "count" FROM ${this.#pages} s
       WHERE s."parentId" = ANY(${params.add(ids)}::text[]) AND s."isScope" AND s."deletedAt" IS NULL AND ${filter.readable('s')}
       GROUP BY s."parentId"`,
      params.values,
    );
    for (const row of rows) counts[row.parentId as string] = Number(row.count);
    return counts;
  }

  async countChildPages(input: { parentIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.parentIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (!ids.length) return counts;
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const rows = await this.#rows(
      this.#client,
      `SELECT p."parentId" AS "parentId", count(*)::int AS "count" FROM ${this.#pages} p JOIN ${this.#pages} s ON s."id" = p."scopeId"
       WHERE p."parentId" = ANY(${params.add(ids)}::text[]) AND NOT p."isScope" AND p."deletedAt" IS NULL AND ${filter.page('s', 'p')}
       GROUP BY p."parentId"`,
      params.values,
    );
    for (const row of rows) counts[row.parentId as string] = Number(row.count);
    return counts;
  }

  /**
   * {@link KnowledgeStorage.applyPageWrites}: deletes and note removals, creates, updates (one
   * statement per round of repeat updates), moves (one statement each, in input order), note adds,
   * link replaces, then every activity row in one insert, in input order.
   */
  applyPageWrites(input: { writes: KnowledgePageWrite[] }): Promise<void> {
    return this.#applyPageWrites(input, false);
  }

  /** `looking`: the one rewrite of a batch the schema rejected for its time column; it looks first. */
  async #applyPageWrites(input: { writes: KnowledgePageWrite[] }, looking: boolean, deadlocked = false): Promise<void> {
    const writes = input.writes;
    assertKnowledgePageWritesBatchable(writes);
    refuseNulWrites(writes);
    if (!writes.length) return;
    const core = await loadPagesCore();
    const bounds = await this.#bounds();
    for (const write of writes) {
      if (write.op === 'create' || write.op === 'update')
        bounds.assertKnowledgePageDescriptionWithinBound(write.description || undefined);
      if (write.op === 'add-note') bounds.assertKnowledgeNoteTextWithinBound(write.text);
      if ((write.op === 'create' || write.op === 'move') && write.key !== undefined) {
        const problem = knowledgePageKeyProblem(write.key);
        if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      }
    }
    // Run order: deletes, creates, updates by round, then moves.
    const rank = { delete: 0, create: 1, update: 2, move: 3 } as const;
    const runOrder = writes
      .filter(w => w.op in rank)
      .sort((a, b) => rank[a.op as keyof typeof rank] - rank[b.op as keyof typeof rank]);
    const required = knowledgePageWriteVersions(writes, runOrder);
    if (!required) throw new KnowledgeConflictError(writes.find(w => w.op === 'update' || w.op === 'move')!.id);
    const now = new Date();
    const at = iso(now);
    const conflictOnKey = async <T>(id: string, run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        if (isUniqueViolation(error)) throw new KnowledgeConflictError(id);
        throw error;
      }
    };
    const expectCount = (rows: Row[], ids: string[]) => {
      const done = new Set(rows.map(row => String(row.id)));
      const missing = ids.find(id => !done.has(id));
      if (missing !== undefined) throw new KnowledgeConflictError(missing);
    };
    const of = <K extends KnowledgePageWrite['op']>(op: K) =>
      writes.filter((write): write is Extract<KnowledgePageWrite, { op: K }> => write.op === op);

    // A batch assumes the time column rather than spend a statement looking for it. A schema from
    // before page times, opened without init, rejects the column: the batch is rolled back and
    // written again, once, looking first. Only while the column is known missing does a batch look,
    // under a table lock that init's ALTER waits on, so the column can't arrive between look and write.
    const looks = looking || this.#pageTimes === false;
    let times = !looks;
    await this.#tx(async tx => {
      if (looks) {
        await tx.query(`LOCK TABLE ${this.#pages} IN ROW EXCLUSIVE MODE`);
        times = await this.#hasPageTimes(tx, true);
      }
      // A move's parent before the batch: a page moved out of a timeline changes its page items too.
      const formerParents = new Map<string, string | null>();
      // A child created or moved in locks its parent first, as a single write does, so marking the
      // parent a sequence either sees the child or is seen by the refusal below. Parents are locked,
      // in id order, before any page the batch writes. No one order matches every structural writer
      // (marking locks a parent then its children by id; a single move, the pair by id), so a batch
      // can still deadlock with one; the batch rolled back for it is written again, once. Inside a
      // caller's transaction the rewrite rolls back only to the batch's savepoint: locks the caller
      // took before it stay held, so a cycle through them deadlocks again and the error reaches the caller.
      // Deleted pages are locked FOR UPDATE with the parents, so a note being written on one either
      // lands first or finds it gone.
      const destinations = [
        ...new Set([...of('create'), ...of('move')].map(w => w.parentId).concat(of('delete').map(w => w.id))),
      ];
      // The lock rides on the batch's first statement, deletes or creates, so it costs none; a batch of
      // only updates and moves takes it alone. Riding on deletes only takes it before any page is
      // written; the create still locks if it doesn't (and deletes that match nothing fail the batch).
      const deletes = of('delete');
      const lockWith = (n: number) =>
        `WITH destinations AS (SELECT "id" FROM ${this.#pages} WHERE "id" = ANY($${n}::text[]) ORDER BY "id" FOR UPDATE) `;
      const lockJoin = ` CROSS JOIN (SELECT count(*) FROM destinations) AS locked`;
      const lockOn = !destinations.length ? null : deletes.length ? 'delete' : of('create').length ? 'create' : null;
      if (destinations.length && !lockOn)
        await tx.query(`SELECT "id" FROM ${this.#pages} WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, [
          destinations,
        ]);
      if (deletes.length) {
        const rows = await this.#rows(
          tx,
          `${lockOn === 'delete' ? lockWith(5) : ''}UPDATE ${this.#pages} p SET "deletedAt" = $1, "deletedBy" = v.by, "version" = p."version" + 1, "updatedAt" = $1, "updatedBy" = jsonb_build_object('author', v.by)
           FROM unnest($2::text[], $3::int[], $4::text[]) AS v(id, ver, by)${lockOn === 'delete' ? lockJoin : ''}
           WHERE p."id" = v.id AND p."version" = v.ver AND p."deletedAt" IS NULL AND NOT p."isScope" RETURNING p."id"`,
          [
            at,
            deletes.map(w => w.id),
            deletes.map(w => required.get(w)!),
            deletes.map(w => w.deletedBy),
            ...(lockOn === 'delete' ? [destinations] : []),
          ],
        );
        expectCount(
          rows,
          deletes.map(w => w.id),
        );
        await tx.query(`DELETE FROM ${this.#pins} WHERE "pageId" = ANY($1::text[])`, [deletes.map(w => w.id)]);
        await this.#fills?.pagesDeleted(
          tx,
          deletes.map(w => w.id),
        );
      }
      const removes = of('remove-note');
      if (removes.length) {
        const rows = await this.#rows(
          tx,
          `UPDATE ${this.#notes} n SET "deletedAt" = $1, "deletedBy" = v.by, "version" = n."version" + 1, "updatedAt" = $1
           FROM unnest($2::text[], $3::text[], $4::text[]) AS v(id, by, page) WHERE n."id" = v.id AND n."pageId" = v.page AND n."deletedAt" IS NULL RETURNING n."id"`,
          [at, removes.map(w => w.id), removes.map(w => w.deletedBy), removes.map(w => w.pageId)],
        );
        expectCount(
          rows,
          removes.map(w => w.id),
        );
      }
      const creates = of('create');
      if (creates.length) {
        // Named only when a page has one: a schema from before page records has no such column.
        const records = creates.some(w => w.record);
        const recordAt = lockOn === 'create' ? 15 : 14;
        await conflictOnKey(creates[0]!.id, () =>
          tx.query(
            `${lockOn === 'create' ? lockWith(14) : ''}INSERT INTO ${this.#pages} ("id","scopeId","parentId","isScope","key","position","name","canonicalName","description","body","depth","version","createdBy","updatedBy","createdAt","updatedAt"${times ? ',"occurredAt"' : ''}${records ? ',"pageRecord"' : ''})
             SELECT id, scope, parent, FALSE, key, position, name, canonical, description, body, depth, 1, by, by, $1::timestamptz, $1::timestamptz${times ? ', occurred' : ''}${records ? ', record' : ''}
             FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::int[], $12::jsonb[], $13::timestamptz[]${records ? `, $${recordAt}::text[]` : ''})
               AS v(id, scope, parent, key, position, name, canonical, description, body, depth, by, occurred${records ? ', record' : ''})${lockOn === 'create' ? lockJoin : ''}`,
            [
              at,
              creates.map(w => w.id),
              creates.map(w => w.scopeId),
              creates.map(w => w.parentId),
              creates.map(w => w.key ?? null),
              creates.map(w => w.position),
              creates.map(w => w.name),
              creates.map(w => core.canonicalKnowledgeName(w.name)),
              creates.map(w => w.description ?? null),
              creates.map(w => w.body ?? null),
              creates.map(w => w.depth),
              creates.map(w => JSON.stringify(w.provenance)),
              creates.map(w => (times ? pgTime(w.occurredAt) : null)),
              ...(lockOn === 'create' ? [destinations] : []),
              ...(records ? [creates.map(w => (w.record ? JSON.stringify(w.record) : null))] : []),
            ],
          ),
        );
      }
      // A page updated twice is updated in two statements: an UPDATE changes a row once.
      const rounds: Extract<KnowledgePageWrite, { op: 'update' }>[][] = [];
      const seen = new Map<string, number>();
      for (const write of of('update')) {
        const round = seen.get(write.id) ?? 0;
        seen.set(write.id, round + 1);
        (rounds[round] ??= []).push(write);
      }
      for (const round of rounds) {
        const records = round.some(w => w.record);
        const rows = await this.#rows(
          tx,
          `UPDATE ${this.#pages} p SET
             "name" = CASE WHEN v.set_name THEN v.name ELSE p."name" END,
             "canonicalName" = CASE WHEN v.set_name THEN v.canonical ELSE p."canonicalName" END,
             "description" = CASE WHEN v.set_description THEN NULLIF(v.description, '') ELSE p."description" END,
             "body" = CASE WHEN v.set_body THEN v.body ELSE p."body" END,
             ${times ? `"occurredAt" = CASE WHEN v.set_occurred THEN v.occurred ELSE p."occurredAt" END,` : ''}
             ${records ? `"pageRecord" = COALESCE(v.record, p."pageRecord"),` : ''}
             "version" = p."version" + 1, "updatedAt" = $1, "updatedBy" = v.by
           FROM unnest($2::text[], $3::int[], $4::boolean[], $5::text[], $6::text[], $7::boolean[], $8::text[], $9::boolean[], $10::text[], $11::jsonb[], $12::boolean[], $13::timestamptz[]${records ? ', $14::text[]' : ''})
             AS v(id, ver, set_name, name, canonical, set_description, description, set_body, body, by, set_occurred, occurred${records ? ', record' : ''})
           WHERE p."id" = v.id AND p."version" = v.ver AND p."deletedAt" IS NULL AND ((to_jsonb(p)->>'pageRecord') IS NULL${records ? ' OR v.record IS NOT NULL' : ''}) RETURNING p."id"`,
          [
            at,
            round.map(w => w.id),
            round.map(w => required.get(w)!),
            round.map(w => w.name !== undefined),
            round.map(w => w.name ?? null),
            round.map(w => (w.name === undefined ? null : core.canonicalKnowledgeName(w.name))),
            round.map(w => w.description !== undefined),
            round.map(w => w.description ?? null),
            round.map(w => w.body !== undefined),
            round.map(w => w.body ?? null),
            round.map(w => JSON.stringify(w.provenance)),
            round.map(w => w.occurredAt !== undefined),
            round.map(w => (times ? pgTime(w.occurredAt) : null)),
            ...(records ? [round.map(w => (w.record ? JSON.stringify(w.record) : null))] : []),
          ],
        );
        expectCount(
          rows,
          round.map(w => w.id),
        );
      }
      const texts = of('update').filter(w => w.body !== undefined);
      if (texts.length) await this.#fills?.textSaved(tx, [...new Set(texts.map(w => w.id))]);
      for (const [index, write] of writes.entries()) {
        if (write.op !== 'move') continue;
        // Pages this batch creates later already carry their final scope and depth.
        const later = writes.slice(index + 1).flatMap(w => (w.op === 'create' ? [w.id] : []));
        const rows = await conflictOnKey(write.id, () =>
          this.#rows(
            tx,
            `WITH RECURSIVE sub("id") AS (
               SELECT c."id" FROM ${this.#pages} c WHERE c."parentId" = $1 AND NOT c."isScope"
               UNION ALL
               SELECT c."id" FROM ${this.#pages} c JOIN sub ON c."parentId" = sub."id" WHERE NOT c."isScope"
             ),
             old AS (SELECT "depth", "parentId" FROM ${this.#pages} WHERE "id" = $1),
             moved AS (
               UPDATE ${this.#pages} SET "parentId" = $2, "scopeId" = $3, "depth" = $4, "position" = $5, "key" = COALESCE($10, "key"), "version" = "version" + 1, "updatedAt" = $6, "updatedBy" = $7::jsonb
               WHERE "id" = $1 AND "version" = $8 AND "deletedAt" IS NULL AND NOT "isScope"
                 AND ($11::boolean OR NOT EXISTS (SELECT 1 FROM ${this.#pages} src WHERE src."id" = $1 AND to_jsonb(src)->>'pageRecord' IS NOT NULL)) RETURNING "id"
             ),
             carried AS (
               UPDATE ${this.#pages} SET "scopeId" = $3, "depth" = "depth" + ($4 - (SELECT "depth" FROM old))
               WHERE "id" IN (SELECT "id" FROM sub) AND NOT ("id" = ANY($9::text[])) AND EXISTS (SELECT 1 FROM moved) RETURNING 1
             )
             SELECT "id", (SELECT "parentId" FROM old) AS "from" FROM moved`,
            [
              write.id,
              write.parentId,
              write.scopeId,
              write.depth,
              write.position,
              at,
              JSON.stringify(write.provenance),
              required.get(write)!,
              later,
              write.key ?? null,
              !!write.record,
            ],
          ),
        );
        expectCount(rows, [write.id]);
        const from = rows[0]!.from;
        if (!formerParents.has(write.id)) formerParents.set(write.id, from == null ? null : String(from));
      }
      // A page both moved and updated ends with the writer it would end with one by one.
      const lastWriters = knowledgePageWriteLastWriters(writes, runOrder);
      if (lastWriters.length) {
        await tx.query(
          `UPDATE ${this.#pages} p SET "updatedBy" = v.by FROM unnest($1::text[], $2::jsonb[]) AS v(id, by) WHERE p."id" = v.id`,
          [lastWriters.map(w => w.id), lastWriters.map(w => JSON.stringify(w.provenance))],
        );
      }
      const adds = of('add-note');
      if (adds.length) {
        const created = new Set(of('create').map(w => w.id));
        await this.#lockNoteTargets(
          tx,
          [...new Set(adds.map(w => w.pageId))].filter(id => !created.has(id)),
          [...new Set(adds.flatMap(w => w.stampScopeIds))],
        );
        await tx.query(
          `INSERT INTO ${this.#notes} ("id","pageId","text","when","provenance","version","createdAt","updatedAt")
           SELECT id, page, text, at, by, 1, $1::timestamptz, $1::timestamptz FROM unnest($2::text[], $3::text[], $4::text[], $5::timestamptz[], $6::jsonb[]) AS v(id, page, text, at, by)`,
          [
            at,
            adds.map(w => w.id),
            adds.map(w => w.pageId),
            adds.map(w => w.text),
            adds.map(w => (w.when ? iso(w.when) : null)),
            adds.map(w => JSON.stringify(w.provenance)),
          ],
        );
        const pairs = (pick: (write: (typeof adds)[number]) => string[]) =>
          adds.flatMap(w => [...new Set(pick(w))].map(target => [w.id, target] as const));
        const stamps = pairs(w => w.stampScopeIds);
        await tx.query(
          `INSERT INTO ${this.#stamps} ("noteId","scopeId") SELECT * FROM unnest($1::text[], $2::text[])`,
          [stamps.map(([note]) => note), stamps.map(([, scope]) => scope)],
        );
        const mentions = pairs(w => w.mentions);
        if (mentions.length) {
          await tx.query(
            `INSERT INTO ${this.#mentions} ("noteId","pageId") SELECT * FROM unnest($1::text[], $2::text[])`,
            [mentions.map(([note]) => note), mentions.map(([, page]) => page)],
          );
        }
      }
      // The last replace of a page wins, as it would one by one.
      const links = new Map(of('replace-links').map(w => [w.pageId, w.links]));
      if (links.size) {
        await tx.query(`DELETE FROM ${this.#links} WHERE "fromPageId" = ANY($1::text[])`, [[...links.keys()]]);
        const rows = [...links].flatMap(([pageId, list]) => list.map(link => ({ pageId, ...link })));
        if (rows.length) {
          await tx.query(
            `INSERT INTO ${this.#links} ("fromPageId","ref","toPageId","toItemId","count") SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::int[])`,
            [
              rows.map(r => r.pageId),
              rows.map(r => r.ref),
              rows.map(r => r.toPageId),
              rows.map(r => r.toItemId ?? null),
              rows.map(r => r.count),
            ],
          );
        }
      }
      const events = writes.flatMap(write => {
        const event = knowledgePageWriteActivity(write);
        return event ? [event] : [];
      });
      // A batch doesn't place page items yet: one that would change a sequence's items is rolled back,
      // for its caller to write page by page. The check for pages under, or moved from, a sequence page
      // rides on the activity insert's statement, so a batch that places nothing pays none for it.
      // It must stay a statement after the parent lock: its own snapshot is what sees a sequence
      // committed while the lock was awaited.
      const placements = knowledgePageWritePlacements(writes, formerParents);
      const sequences = placements.length ? await this.#pagesPlaced?.table(tx) : null;
      const placedAt = events.length ? 8 : 1;
      const placedSql = placements.length
        ? `SELECT v."id" FROM unnest($${placedAt}::text[], $${placedAt + 1}::text[], $${placedAt + 2}::boolean[]) AS v("id", "from", strict)
             JOIN ${this.#pages} p ON p."id" = v."id"
             WHERE NOT v.strict AND EXISTS (SELECT 1 FROM ${this.#pages} dest WHERE dest."id" = p."parentId" AND ${comparableJsonb(`(to_jsonb(dest)->>'pageRecord')`)}->>'requireStrictPages' = 'true')
             ${sequences ? `OR EXISTS (SELECT 1 FROM ${sequences} s WHERE s."pageId" = p."parentId" OR s."pageId" = v."from")` : ''}
             LIMIT 1`
        : null;
      // A strict record allows its page under a collection that requires one. A page's binding never
      // changes, so any write of the batch that carries it answers for the page.
      const strict = new Set(writes.flatMap(w => ('record' in w && isStrictPageRecord(w.record) ? [w.id] : [])));
      const placedArgs = placedSql
        ? [
            placements.map(each => each.pageId),
            placements.map(each => each.from),
            placements.map(each => strict.has(each.pageId)),
          ]
        : [];
      let placed: Row[] = [];
      if (events.length) {
        // seq follows row order, and rows come in ordinality order.
        const insert = `INSERT INTO ${this.#activity} ("id","action","scopeId","pageId","noteId","provenance","createdAt")
           SELECT id, action, scope, page, note, by, $1::timestamptz FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::jsonb[])
             WITH ORDINALITY AS v(id, action, scope, page, note, by, n) ORDER BY n`;
        const args = [
          at,
          events.map(() => createKnowledgeUlid()),
          events.map(e => e.action),
          events.map(e => e.scopeId),
          events.map(e => e.pageId),
          events.map(e => e.noteId ?? null),
          events.map(e => JSON.stringify(e.provenance)),
        ];
        if (placedSql)
          placed = await this.#rows(tx, `WITH logged AS (${insert}) ${placedSql}`, [...args, ...placedArgs]);
        else await tx.query(insert, args);
      } else if (placedSql) {
        placed = await this.#rows(tx, placedSql, placedArgs);
      }
      if (placed.length) throw new KnowledgePageBatchPlacementError();
    }).catch(async error => {
      const missing = error as { code?: string; message?: string };
      if (missing.code === '40P01' && !deadlocked) return this.#applyPageWrites(input, looking, true);
      // A time PostgreSQL can't store is refused only by a schema that would store it.
      if (error instanceof PageTimeRangeError && !looks && this.#pageTimes === undefined) {
        return this.#applyPageWrites(input, true, deadlocked);
      }
      if (looks || missing.code !== '42703' || !missing.message?.includes('occurredAt')) throw error;
      this.#pageTimes = false;
      await this.#applyPageWrites(input, true, deadlocked);
    });
  }

  readonly routes: NonNullable<KnowledgePageStore['routes']> = {
    publish: async edge => {
      await this.#client.query(
        `INSERT INTO ${this.#q(PG_KNOWLEDGE_PAGES_TABLES.routes)} (id,source_id,target_id) VALUES ($1,$2,$3)`,
        [edge.id, edge.sourceId, edge.targetId],
      );
    },
    remove: async id => {
      await this.#client.query(`DELETE FROM ${this.#q(PG_KNOWLEDGE_PAGES_TABLES.routes)} WHERE id = $1`, [id]);
    },
    list: async () =>
      (
        await this.#rows(
          this.#client,
          `SELECT id,source_id,target_id FROM ${this.#q(PG_KNOWLEDGE_PAGES_TABLES.routes)}`,
        )
      ).map(row => ({ id: String(row.id), sourceId: String(row.source_id), targetId: String(row.target_id) })),
  };

  async replacePageBodyLinks(input: { pageId: string; links: KnowledgePageBodyLink[] }): Promise<void> {
    refuseNulText(input, TEXT_FIELDS['replace-links']);
    await this.#tx(async tx => {
      await tx.query(`DELETE FROM ${this.#links} WHERE "fromPageId" = $1`, [input.pageId]);
      if (!input.links.length) return;
      await tx.query(
        `INSERT INTO ${this.#links} ("fromPageId","ref","toPageId","toItemId","count") SELECT $1, r, t, i, c FROM unnest($2::text[], $3::text[], $4::text[], $5::int[]) AS x(r, t, i, c)`,
        [
          input.pageId,
          input.links.map(l => l.ref),
          input.links.map(l => l.toPageId),
          input.links.map(l => l.toItemId ?? null),
          input.links.map(l => l.count),
        ],
      );
    });
  }

  #refMatch(param: string) {
    const exact = `"ref" = ANY(${param}::text[])`;
    return this.pageDepth === 10
      ? exact
      : `md5("ref") = ANY(ARRAY(SELECT md5(v) FROM unnest(${param}::text[]) AS refs(v))) AND ${exact}`;
  }
  async listPageBodyLinkSources(input: { refs?: string[]; toPageIds?: string[] }): Promise<string[]> {
    const refs = [...new Set(input.refs ?? [])];
    const targets = [...new Set(input.toPageIds ?? [])];
    if (!refs.length && !targets.length) return [];
    const parts: string[] = [];
    const params = new Params();
    if (refs.length) {
      parts.push(`("toPageId" IS NULL AND ${this.#refMatch(params.add(refs))})`);
    }
    if (targets.length) {
      parts.push(`"toPageId" = ANY(${params.add(targets)}::text[])`);
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT DISTINCT "fromPageId" FROM ${this.#links} WHERE ${parts.join(' OR ')}`,
      params.values,
    );
    return rows.map(row => String(row.fromPageId));
  }

  async listPageBodyLinkSourcesByRef(input: { refs: string[]; toPageIds: string[] }): Promise<string[]> {
    const refs = [...new Set(input.refs)];
    const targets = [...new Set(input.toPageIds)];
    if (!refs.length || !targets.length) return [];
    const params = new Params();
    const rows = await this.#rows(
      this.#client,
      `SELECT DISTINCT "fromPageId" FROM ${this.#links} WHERE "toPageId" = ANY(${params.add(targets)}::text[]) AND ${this.#refMatch(params.add(refs))}`,
      params.values,
    );
    return rows.map(row => String(row.fromPageId));
  }

  async #hasItemLinkTables(): Promise<boolean> {
    if (!this.#itemLinks) return false;
    // Check before querying: a missing relation would abort the caller's transaction.
    const rows = await this.#rows(
      this.#client,
      'SELECT bool_and(to_regclass(name) IS NOT NULL) AS present FROM unnest($1::text[]) name',
      [Object.values(this.#itemLinks).map(table => this.#q(table))],
    );
    return rows[0]?.present === true;
  }

  /**
   * Same rule as the sequences store: unstamped, or one live stamp scope is readable; and its type
   * isn't hidden in its home scope (scope `itemTypeAccess`).
   */
  #itemStampReadable(alias: string, filter: ReadFilter): string {
    const readable = filter.readable('sp');
    const hidden = filter.typeHidden(alias);
    const stamped =
      readable === 'TRUE'
        ? 'TRUE'
        : `(${alias}."stampScopeIds" IS NULL OR EXISTS (SELECT 1 FROM unnest(${alias}."stampScopeIds") st("id") JOIN ${this.#pages} sp ON sp."id" = st."id" AND sp."isScope" AND sp."deletedAt" IS NULL WHERE ${readable}))`;
    return hidden ? `${stamped} AND NOT ${hidden}` : stamped;
  }

  /**
   * Every resolved link touching `ids` whose both ends are live and readable, one row per
   * (from, to, kind); no self-links. Note links go through the same visible-note rule as listNotes.
   */
  #visibleLinkEdges(
    filter: ReadFilter,
    params: Params,
    ids: string[],
    direction: 'in' | 'out' | 'both',
    kinds: KnowledgePageLinkKind[] | undefined,
    includeItemLinks: boolean,
    itemRows: 'each' | 'pairs' = 'each',
  ): string {
    const wanted = new Set(kinds ?? ['body', 'note']);
    const idsParam = `${params.add(ids)}::text[]`;
    const touch = (from: string, to: string) =>
      direction === 'out'
        ? `${from} = ANY(${idsParam})`
        : direction === 'in'
          ? `${to} = ANY(${idsParam})`
          : `(${from} = ANY(${idsParam}) OR ${to} = ANY(${idsParam}))`;
    const branches: string[] = [];
    if (wanted.has('body')) {
      const itemTables = includeItemLinks ? this.#itemLinks : undefined;
      // A link to an item counts only while that item is live and readable; it never falls back to its page.
      const targetLive = (alias: string) =>
        itemTables
          ? `(${alias}."toItemId" IS NULL OR EXISTS (SELECT 1 FROM ${this.#q(itemTables.items)} ti WHERE ti."sequenceId" = ${alias}."toPageId" AND ti."id" = ${alias}."toItemId" AND ti."deletedAt" IS NULL AND ${this.#itemStampReadable('ti', filter)}))`
          : `${alias}."toItemId" IS NULL`;
      const itemLinks = itemTables ? this.#q(itemTables.links) : '';
      const itemRowsSql = !itemTables
        ? ''
        : itemRows === 'each'
          ? // One link per live item and target page, whatever its ref count, summed with the page body's.
            ` UNION ALL SELECT il."sequenceId", il."toPageId", 1 FROM (SELECT DISTINCT x."sequenceId", x."itemId", x."toPageId" FROM ${itemLinks} x WHERE x."toPageId" IS NOT NULL AND ${touch('x."sequenceId"', 'x."toPageId"')} AND ${targetLive('x')}) il JOIN ${this.#q(itemTables.items)} i ON i."sequenceId" = il."sequenceId" AND i."id" = il."itemId" AND i."deletedAt" IS NULL WHERE ${this.#itemStampReadable('i', filter)}`
          : // Totals only need to know which timeline/page pairs have one live, readable item link.
            // Skip-scan the distinct pairs touching the ids (one index probe per pair, both ways), then
            // stop at the first live linking item of each: a timeline with 100k links to one page
            // costs a few probes, not 100k visibility checks. A per-row LIMIT 1 subplan keeps the
            // planner from hashing the whole items table.
            ` UNION ALL SELECT pr."s", pr."t", 1 FROM (
                WITH RECURSIVE o("s", "t") AS (
                  SELECT q."s", (SELECT min(x."toPageId") FROM ${itemLinks} x WHERE x."sequenceId" = q."s" AND x."toPageId" IS NOT NULL) FROM unnest(${idsParam}) q("s")
                  UNION ALL
                  SELECT o."s", (SELECT min(x."toPageId") FROM ${itemLinks} x WHERE x."sequenceId" = o."s" AND x."toPageId" > o."t") FROM o WHERE o."t" IS NOT NULL
                ), i("t", "s") AS (
                  SELECT q."t", (SELECT min(x."sequenceId") FROM ${itemLinks} x WHERE x."toPageId" = q."t") FROM unnest(${idsParam}) q("t")
                  UNION ALL
                  SELECT i."t", (SELECT min(x."sequenceId") FROM ${itemLinks} x WHERE x."toPageId" = i."t" AND x."sequenceId" > i."s") FROM i WHERE i."s" IS NOT NULL
                )
                SELECT DISTINCT "s"::text AS "s", "t"::text AS "t" FROM (SELECT "s", "t" FROM o WHERE "t" IS NOT NULL UNION ALL SELECT "s", "t" FROM i WHERE "s" IS NOT NULL) q
              ) pr
              WHERE (SELECT TRUE FROM ${itemLinks} x JOIN ${this.#q(itemTables.items)} i ON i."sequenceId" = x."sequenceId" AND i."id" = x."itemId" AND i."deletedAt" IS NULL
                WHERE x."sequenceId" = pr."s" AND x."toPageId" = pr."t" AND ${targetLive('x')} AND ${this.#itemStampReadable('i', filter)} LIMIT 1)`;
      // Rows fold per page pair before the page and scope checks: 100k item links to one page cost
      // one pair of page lookups, not 100k.
      branches.push(`SELECT l."fromPageId" AS "fromPageId", l."toPageId" AS "toPageId", 'body'::text AS "kind", sum(l."count")::int AS "count"
        FROM (SELECT u."fromPageId", u."toPageId", sum(u."count") AS "count" FROM (SELECT pl."fromPageId", pl."toPageId", pl."count" FROM ${this.#links} pl WHERE pl."toPageId" IS NOT NULL AND ${touch('pl."fromPageId"', 'pl."toPageId"')} AND ${targetLive('pl')}${itemRowsSql}) u GROUP BY u."fromPageId", u."toPageId") l
        JOIN ${this.#pages} fp ON fp."id" = l."fromPageId" AND fp."deletedAt" IS NULL
        JOIN ${this.#pages} fs ON fs."id" = fp."scopeId"
        JOIN ${this.#pages} tp ON tp."id" = l."toPageId" AND tp."deletedAt" IS NULL
        JOIN ${this.#pages} ts ON ts."id" = tp."scopeId"
        WHERE l."toPageId" IS NOT NULL AND l."fromPageId" <> l."toPageId" AND ${touch('l."fromPageId"', 'l."toPageId"')}
          AND ${filter.page('fs', 'fp')} AND ${filter.page('ts', 'tp')}
        GROUP BY l."fromPageId", l."toPageId"`);
    }
    if (wanted.has('note')) {
      branches.push(`SELECT vn."pageId" AS "fromPageId", mn."pageId" AS "toPageId", 'note'::text AS "kind", count(*)::int AS "count"
        FROM (SELECT n."id", n."pageId" FROM ${this.#visibleNotes(filter)}
          AND n."deletedAt" IS NULL AND np."deletedAt" IS NULL
          AND (n."pageId" = ANY(${idsParam}) OR n."id" IN (SELECT mm."noteId" FROM ${this.#mentions} mm WHERE mm."pageId" = ANY(${idsParam})))) vn
        JOIN ${this.#mentions} mn ON mn."noteId" = vn."id"
        JOIN ${this.#pages} tp ON tp."id" = mn."pageId" AND tp."deletedAt" IS NULL
        JOIN ${this.#pages} ts ON ts."id" = tp."scopeId"
        WHERE mn."pageId" <> vn."pageId" AND ${touch('vn."pageId"', 'mn."pageId"')} AND ${filter.page('ts', 'tp')}
        GROUP BY vn."pageId", mn."pageId"`);
    }
    return branches.length
      ? branches.join(' UNION ALL ')
      : `SELECT NULL::text AS "fromPageId", NULL::text AS "toPageId", NULL::text AS "kind", NULL::int AS "count" WHERE FALSE`;
  }

  async countPageLinks(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
    kinds?: KnowledgePageLinkKind[];
  }): Promise<Record<string, KnowledgePageLinkCounts>> {
    const ids = [...new Set(input.pageIds)];
    const counts: Record<string, KnowledgePageLinkCounts> = Object.fromEntries(ids.map(id => [id, { in: 0, out: 0 }]));
    if (!ids.length) return counts;
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const edges = this.#visibleLinkEdges(
      filter,
      params,
      ids,
      'both',
      input.kinds,
      await this.#hasItemLinkTables(),
      'pairs',
    );
    const rows = await this.#rows(
      this.#client,
      `WITH e AS (${edges}), r AS (
         SELECT "fromPageId" AS "id", count(DISTINCT "toPageId")::int AS "out", 0 AS "in" FROM e WHERE "fromPageId" = ANY(${params.add(ids)}::text[]) GROUP BY "fromPageId"
         UNION ALL
         SELECT "toPageId", 0, count(DISTINCT "fromPageId")::int FROM e WHERE "toPageId" = ANY(${params.add(ids)}::text[]) GROUP BY "toPageId")
       SELECT "id", sum("out")::int AS "out", sum("in")::int AS "in" FROM r GROUP BY "id"`,
      params.values,
    );
    for (const row of rows) counts[String(row.id)] = { in: Number(row.in), out: Number(row.out) };
    return counts;
  }

  async listPageLinks(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
    direction?: 'in' | 'out' | 'both';
    kinds?: KnowledgePageLinkKind[];
    limit?: number;
  }): Promise<KnowledgePageLinkEdge[]> {
    const limit = input.limit ?? 1_000;
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Knowledge link limit must be a positive integer');
    const core = await loadPagesCore();
    const ids = [...new Set(input.pageIds)];
    if (!ids.length) return [];
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const edges = this.#visibleLinkEdges(
      filter,
      params,
      ids,
      input.direction ?? 'both',
      input.kinds,
      await this.#hasItemLinkTables(),
    );
    const sql = `SELECT * FROM (${edges}) e ORDER BY "fromPageId" COLLATE "C", "toPageId" COLLATE "C", CASE "kind" WHEN 'body' THEN 0 ELSE 1 END LIMIT ${Math.min(limit, core.MAX_KNOWLEDGE_PAGE_LINKS)}`;
    // A timeline with 100k links to one page costs ~250 ms to count, but its estimate crosses the
    // JIT threshold, and compiling the plan alone takes ~800 ms. The read is index probes: no JIT.
    const rows = await this.#tx(async tx => {
      await tx.query('SET LOCAL jit = off');
      return this.#rows(tx, sql, params.values);
    });
    return rows.map(row => ({
      fromPageId: String(row.fromPageId),
      toPageId: String(row.toPageId),
      kind: row.kind as KnowledgePageLinkKind,
      count: Number(row.count),
    }));
  }

  async listItemLinkWindow(
    input: Parameters<KnowledgePageStore['listItemLinkWindow']>[0],
  ): Promise<KnowledgeItemLinkWindowItem[]> {
    const { itemIds, share } = knowledgeItemLinkWindowShare(input);
    if (!this.#itemLinks || !(await this.#hasItemLinkTables())) return [];
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const page = `${params.add(input.pageId)}::text`;
    const links = this.#q(this.#itemLinks.links);
    const items = this.#q(this.#itemLinks.items);
    const sequences = this.#q(this.#itemLinks.sequences);
    const after = (dir: 'in' | 'out', end: 'pageId' | 'itemId') =>
      `${params.add(itemIds.map(id => input.after?.[id]?.[dir]?.[end] ?? null))}::text[]`;
    // The other end sorts by page, then item with the page itself first; a cursor continues after it.
    const past = (pageCol: string, itemCol: string, dir: 'in' | 'out') =>
      `(w."${dir}Page" IS NULL OR ${pageCol} COLLATE "C" > w."${dir}Page" COLLATE "C" OR (${pageCol} = w."${dir}Page" AND ${itemCol} IS NOT NULL AND (w."${dir}Item" IS NULL OR ${itemCol} COLLATE "C" > w."${dir}Item" COLLATE "C")))`;
    const order = (pageCol: string, itemCol: string) =>
      `${pageCol} COLLATE "C", ${itemCol} IS NOT NULL, ${itemCol} COLLATE "C"`;
    const livePage = (alias: string, id: string) =>
      `EXISTS (SELECT 1 FROM ${this.#pages} ${alias} JOIN ${this.#pages} ${alias}s ON ${alias}s."id" = ${alias}."scopeId" WHERE ${alias}."id" = ${id} AND ${alias}."deletedAt" IS NULL AND ${filter.page(`${alias}s`, alias)})`;
    const liveItem = (alias: string, pageCol: string, itemCol: string) =>
      `EXISTS (SELECT 1 FROM ${items} ${alias} JOIN ${sequences} ${alias}q ON ${alias}q."pageId" = ${alias}."sequenceId" WHERE ${alias}."sequenceId" = ${pageCol} AND ${alias}."id" = ${itemCol} AND ${alias}."deletedAt" IS NULL AND ${this.#itemStampReadable(alias, filter)})`;
    // Each wanted item that is live and readable on a live, readable timeline, with its cursors.
    const wanted = `SELECT w.* FROM unnest(${params.add(itemIds)}::text[], ${after('in', 'pageId')}, ${after('in', 'itemId')}, ${after('out', 'pageId')}, ${after('out', 'itemId')}) WITH ORDINALITY w("id", "inPage", "inItem", "outPage", "outItem", "ord")
        WHERE ${livePage('tp', page)} AND ${liveItem('ti', page, 'w."id"')}`;
    const limit = share + 1;
    const rows = await this.#rows(
      this.#client,
      `WITH w AS (${wanted})
       SELECT w."id", w."ord", 'item' AS "dir", NULL::text AS "pageId", NULL::text AS "itemId", NULL::int AS "count" FROM w
       UNION ALL
       SELECT w."id", w."ord", 'in', e."pageId", e."itemId", e."count" FROM w
       CROSS JOIN LATERAL (
         SELECT s.* FROM (
           (SELECT l."fromPageId" AS "pageId", NULL::text AS "itemId", sum(l."count")::int AS "count"
             FROM ${this.#links} l WHERE l."toPageId" = ${page} AND l."toItemId" = w."id" COLLATE "C"
               AND ${past('l."fromPageId"', 'NULL::text', 'in')} AND ${livePage('fp', 'l."fromPageId"')}
             GROUP BY l."fromPageId" ORDER BY l."fromPageId" COLLATE "C" LIMIT ${limit})
           UNION ALL
           -- Walks the (toPageId, toItemId, sequenceId, itemId) index in order and stops after the
           -- window's share, so a hot item linked by 100k items costs no more than any other. Each
           -- check is a per-row subplan (LIMIT 1), never a hash over the whole items table.
           (SELECT g."sequenceId", g."itemId", g."count" FROM (
               SELECT il."sequenceId", il."itemId", sum(il."count")::int AS "count"
                 FROM ${links} il
                 WHERE il."toPageId" = ${page} AND il."toItemId" = w."id" COLLATE "C"
                   AND (il."sequenceId", il."itemId") > (coalesce(w."inPage", '') COLLATE "C", coalesce(w."inItem", '') COLLATE "C")
                 GROUP BY il."sequenceId", il."itemId" ORDER BY il."sequenceId", il."itemId"
             ) g
             WHERE (SELECT TRUE FROM ${items} si WHERE si."sequenceId" = g."sequenceId" AND si."id" = g."itemId" AND si."deletedAt" IS NULL AND ${this.#itemStampReadable('si', filter)} LIMIT 1)
               AND (SELECT TRUE FROM ${this.#pages} fp JOIN ${this.#pages} fps ON fps."id" = fp."scopeId" WHERE fp."id" = g."sequenceId" AND fp."deletedAt" IS NULL AND ${filter.page('fps', 'fp')} LIMIT 1)
             ORDER BY g."sequenceId", g."itemId" LIMIT ${limit})
         ) s
         ORDER BY ${order('s."pageId"', 's."itemId"')} LIMIT ${limit}
       ) e
       UNION ALL
       SELECT w."id", w."ord", 'out', e."pageId", e."itemId", e."count" FROM w
       CROSS JOIN LATERAL (
         SELECT il."toPageId" AS "pageId", il."toItemId" AS "itemId", sum(il."count")::int AS "count"
           FROM ${links} il
           WHERE il."sequenceId" = ${page} AND il."itemId" = w."id" AND il."toPageId" IS NOT NULL
             AND ${past('il."toPageId"', 'il."toItemId"', 'out')} AND ${livePage('op', 'il."toPageId"')}
             AND (il."toItemId" IS NULL OR ${liveItem('oi', 'il."toPageId"', 'il."toItemId"')})
           GROUP BY il."toPageId", il."toItemId"
           ORDER BY ${order('il."toPageId"', 'il."toItemId"')} LIMIT ${limit}
       ) e`,
      params.values,
    );
    const found = new Map<string, { ord: number; in: KnowledgeItemLinkEdge[]; out: KnowledgeItemLinkEdge[] }>();
    const self = (itemId: string) => ({ pageId: input.pageId, itemId });
    // An 'item' row marks each live, readable item, so items with no links still come back.
    for (const row of rows) {
      if (row.dir === 'item') found.set(String(row.id), { ord: Number(row.ord), in: [], out: [] });
    }
    for (const row of rows) {
      const entry = found.get(String(row.id));
      if (!entry || row.dir === 'item') continue;
      const other = { pageId: String(row.pageId), itemId: row.itemId === null ? null : String(row.itemId) };
      const count = Number(row.count);
      if (row.dir === 'in') entry.in.push({ from: other, to: self(String(row.id)), count });
      else entry.out.push({ from: self(String(row.id)), to: other, count });
    }
    const pageOf = (edges: KnowledgeItemLinkEdge[], side: 'from' | 'to') => {
      edges.sort((a, b) => compareKnowledgeItemLinkEnds(a[side], b[side]));
      return { edges: edges.slice(0, share), more: edges.length > share };
    };
    return [...found]
      .sort((a, b) => a[1].ord - b[1].ord)
      .map(([itemId, entry]) => ({ itemId, in: pageOf(entry.in, 'from'), out: pageOf(entry.out, 'to') }));
  }

  async listItemLinksTo(input: Parameters<KnowledgePageStore['listItemLinksTo']>[0]): Promise<KnowledgeItemLinkPage> {
    const limit = knowledgeItemLinkLimit(input.limit);
    if (!this.#itemLinks || !(await this.#hasItemLinkTables())) return { edges: [], more: false };
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const page = `${params.add(input.pageId)}::text`;
    const links = this.#q(this.#itemLinks.links);
    const items = this.#q(this.#itemLinks.items);
    const sequences = this.#q(this.#itemLinks.sequences);
    const livePage = (alias: string, id: string) =>
      `EXISTS (SELECT 1 FROM ${this.#pages} ${alias} JOIN ${this.#pages} ${alias}s ON ${alias}s."id" = ${alias}."scopeId" WHERE ${alias}."id" = ${id} AND ${alias}."deletedAt" IS NULL AND ${filter.page(`${alias}s`, alias)})`;
    let past = 'TRUE';
    if (input.after) {
      const afterPage = `${params.add(input.after.pageId)}::text`;
      // Items sort after their page's own end, so a page end continues at that page's first item.
      past =
        input.after.itemId === null
          ? `il."sequenceId" >= ${afterPage}`
          : `(il."sequenceId", il."itemId") > (${afterPage}, ${params.add(input.after.itemId)}::text)`;
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT il."sequenceId", il."itemId", sum(il."count")::int AS "count" FROM ${links} il
       WHERE il."toPageId" = ${page} AND il."toItemId" IS NULL AND ${past} AND ${livePage('tp', page)}
         AND EXISTS (SELECT 1 FROM ${items} si JOIN ${sequences} sq ON sq."pageId" = si."sequenceId" WHERE si."sequenceId" = il."sequenceId" AND si."id" = il."itemId" AND si."deletedAt" IS NULL AND ${this.#itemStampReadable('si', filter)})
         AND ${livePage('fp', 'il."sequenceId"')}
       GROUP BY il."sequenceId", il."itemId"
       ORDER BY il."sequenceId", il."itemId" LIMIT ${limit + 1}`,
      params.values,
    );
    const edges = rows.slice(0, limit).map(row => ({
      from: { pageId: String(row.sequenceId), itemId: String(row.itemId) },
      to: { pageId: input.pageId, itemId: null },
      count: Number(row.count),
    }));
    return { edges, more: rows.length > limit };
  }

  async countNotes(input: { pageIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.pageIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (!ids.length) return counts;
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const rows = await this.#rows(
      this.#client,
      `SELECT n."pageId" AS "pageId", count(*)::int AS "count" FROM ${this.#visibleNotes(filter)} AND n."deletedAt" IS NULL AND n."pageId" = ANY(${params.add(ids)}::text[]) GROUP BY n."pageId"`,
      params.values,
    );
    for (const row of rows) counts[row.pageId as string] = Number(row.count);
    return counts;
  }

  async listNotesMentioning(input: {
    pageId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgeNoteListOutput> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const params = new Params();
    const filter = new ReadFilter(input.read, params, this.#pages);
    const pageParam = params.add(input.pageId);
    const extra = [
      `n."deletedAt" IS NULL`,
      `n."pageId" <> ${pageParam}`,
      `np."deletedAt" IS NULL`,
      `EXISTS (SELECT 1 FROM ${this.#mentions} tm WHERE tm."noteId" = n."id" AND tm."pageId" = ${pageParam})`,
    ];
    if (input.cursor) {
      const [createdAt, id] = decodeCursor(input.cursor, 2);
      extra.push(`(n."createdAt", n."id") < (${params.add(createdAt)}::timestamptz, ${params.add(id)})`);
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT ${this.#noteColumns()} FROM ${this.#visibleNotes(filter)} AND ${extra.join(' AND ')} ORDER BY n."createdAt" DESC, n."id" DESC LIMIT ${limit + 1}`,
      params.values,
    );
    return this.#noteOutput(rows, limit);
  }

  #noteOutput(rows: Row[], limit: number): KnowledgeNoteListOutput {
    const notes = rows.slice(0, limit).map(toNote);
    const last = notes[notes.length - 1];
    return {
      notes,
      ...(rows.length > limit && last ? { nextCursor: encodeCursor([iso(last.createdAt), last.id]) } : {}),
    };
  }

  async addNote(input: AddKnowledgeNoteInput): Promise<KnowledgeNote> {
    refuseNulText(input, TEXT_FIELDS['add-note']);
    const bounds = await this.#bounds();
    bounds.assertKnowledgeNoteTextWithinBound(input.text);
    if (input.stampScopeIds.length === 0)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_NOTE_STAMP_REQUIRED',
        'A Knowledge note needs at least one stamp scope',
      );
    return this.#tx(async tx => {
      const stampIds = [...new Set(input.stampScopeIds)];
      const page = (await this.#lockNoteTargets(tx, [input.pageId], stampIds)).get(input.pageId)!;
      const mentionIds = [...new Set(input.mentions)];
      if (mentionIds.length) {
        const found = await this.#rows(tx, `SELECT "id" FROM ${this.#pages} WHERE "id" = ANY($1::text[])`, [
          mentionIds,
        ]);
        const missing = mentionIds.find(id => !found.some(row => row.id === id));
        if (missing) throw new KnowledgeNotFoundError('page', missing);
      }
      const id = input.id ?? createKnowledgeUlid();
      const now = new Date();
      await tx.query(
        `INSERT INTO ${this.#notes} ("id","pageId","text","when","provenance","version","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5::jsonb,1,$6,$6)`,
        [id, page.id, input.text, input.when ? iso(input.when) : null, JSON.stringify(input.provenance), iso(now)],
      );
      await tx.query(`INSERT INTO ${this.#stamps} ("noteId","scopeId") SELECT $1, unnest($2::text[])`, [id, stampIds]);
      if (mentionIds.length) {
        await tx.query(`INSERT INTO ${this.#mentions} ("noteId","pageId") SELECT $1, unnest($2::text[])`, [
          id,
          mentionIds,
        ]);
      }
      await this.#logActivity(tx, {
        action: 'note-added',
        scopeId: page.scopeId,
        pageId: page.id,
        noteId: id,
        provenance: input.provenance,
        at: now,
      });
      return this.#noteById(tx, id);
    });
  }

  /**
   * Locks the pages notes attach to and the scopes they are stamped with, in id order, then checks
   * them as they are once the lock is granted. Every path that deletes a page or retires a scope
   * locks its row FOR UPDATE first, so a note either commits before the delete, which then sees it,
   * or finds its page or scope gone. FOR KEY SHARE is the weakest lock that conflicts with FOR
   * UPDATE: notes on one page don't wait for each other, and plain page edits don't wait for notes.
   * `deletedPages` lets a deleted ordinary page through, for a note that stays hidden with it.
   */
  async #lockNoteTargets(
    db: Queryable,
    pageIds: string[],
    stampIds: string[],
    deletedPages = false,
  ): Promise<Map<string, KnowledgePage>> {
    const ids = [...new Set([...pageIds, ...stampIds])];
    const rows = await this.#rows(
      db,
      `SELECT * FROM ${this.#pages} WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR KEY SHARE`,
      [ids],
    );
    if (rows[0]) this.#pageTimes = 'occurredAt' in rows[0];
    const pages = new Map(rows.map(row => [String(row.id), toPage(row)]));
    for (const id of pageIds) {
      const page = pages.get(id);
      if (!page || (page.deletedAt && (page.isScope || !deletedPages))) throw new KnowledgeNotFoundError('page', id);
    }
    for (const id of stampIds) {
      const scope = pages.get(id);
      if (scope && !scope.isScope)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_NOTE_STAMP_INVALID',
          `Knowledge note stamp ${id} is not a scope page`,
        );
      if (!scope || scope.deletedAt) throw new KnowledgeNotFoundError('page', id);
    }
    return pages;
  }

  async #noteById(db: Queryable, id: string, lock = false): Promise<KnowledgeNote> {
    const rows = await this.#rows(
      db,
      `SELECT ${this.#noteColumns()} FROM ${this.#notes} n WHERE n."id" = $1${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    if (!rows[0]) throw new KnowledgeNotFoundError('note', id);
    return toNote(rows[0]);
  }

  async restampNote(input: {
    id: string;
    expectedVersion: number;
    stampScopeIds: string[];
    provenance: KnowledgeProvenance;
  }): Promise<KnowledgeNote> {
    refuseNulText(input, ['provenance']);
    if (input.stampScopeIds.length === 0)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_NOTE_STAMP_REQUIRED',
        'A Knowledge note needs at least one stamp scope',
      );
    return this.#tx(async tx => {
      const lockedRows = await this.#rows(tx, `SELECT * FROM ${this.#notes} WHERE "id" = $1 FOR UPDATE`, [input.id]);
      const note = lockedRows[0];
      if (!note || note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      if (Number(note.version) !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      const stampIds = [...new Set(input.stampScopeIds)];
      await this.#lockNoteTargets(tx, [], stampIds);
      const now = new Date();
      await tx.query(`DELETE FROM ${this.#stamps} WHERE "noteId" = $1`, [input.id]);
      await tx.query(`INSERT INTO ${this.#stamps} ("noteId","scopeId") SELECT $1, unnest($2::text[])`, [
        input.id,
        stampIds,
      ]);
      await tx.query(`UPDATE ${this.#notes} SET "version" = "version" + 1, "updatedAt" = $2 WHERE "id" = $1`, [
        input.id,
        iso(now),
      ]);
      const page = await this.#pageScope(tx, String(note.pageId));
      await this.#logActivity(tx, {
        action: 'note-restamped',
        scopeId: page,
        pageId: String(note.pageId),
        noteId: input.id,
        provenance: input.provenance,
        at: now,
      });
      return this.#noteById(tx, input.id);
    });
  }

  async #pageScope(db: Queryable, pageId: string): Promise<string> {
    const rows = await this.#rows(db, `SELECT "scopeId" FROM ${this.#pages} WHERE "id" = $1`, [pageId]);
    return String(rows[0]?.scopeId);
  }

  async removeNote(input: { id: string; deletedBy: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote> {
    refuseNulText(input, TEXT_FIELDS['remove-note']);
    return this.#tx(async tx => {
      const note = await this.#noteById(tx, input.id, true);
      if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      const now = new Date();
      await tx.query(
        `UPDATE ${this.#notes} SET "deletedAt" = $2, "deletedBy" = $3, "version" = "version" + 1, "updatedAt" = $2 WHERE "id" = $1`,
        [input.id, iso(now), input.deletedBy],
      );
      await this.#logActivity(tx, {
        action: 'note-removed',
        scopeId: await this.#pageScope(tx, note.pageId),
        pageId: note.pageId,
        noteId: input.id,
        provenance: input.provenance,
        at: now,
      });
      return this.#noteById(tx, input.id);
    });
  }

  async restoreNote(input: { id: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote> {
    refuseNulText(input, ['provenance']);
    return this.#tx(async tx => {
      const note = await this.#noteById(tx, input.id, true);
      if (!note.deletedAt) return note;
      // A note can't come back on, or stamped with, a scope retired since it was removed.
      await this.#lockNoteTargets(tx, [note.pageId], note.stampScopeIds, true);
      const now = new Date();
      await tx.query(
        `UPDATE ${this.#notes} SET "deletedAt" = NULL, "deletedBy" = NULL, "version" = "version" + 1, "updatedAt" = $2 WHERE "id" = $1`,
        [input.id, iso(now)],
      );
      await this.#logActivity(tx, {
        action: 'note-restored',
        scopeId: await this.#pageScope(tx, note.pageId),
        pageId: note.pageId,
        noteId: input.id,
        provenance: input.provenance,
        at: now,
      });
      await this.#manifest(tx).commit({
        namespace: 'knowledgerestores',
        changes: [
          {
            key: 'restore:' + crypto.randomUUID(),
            expected: null,
            value: JSON.stringify({ id: input.id, version: note.version + 1 }),
          },
        ],
      });
      return this.#noteById(tx, input.id);
    });
  }

  // Search and activity ----------------------------------------------------------------------------

  async searchPages(input: SearchKnowledgePagesInput): Promise<KnowledgePageSearchHit[]> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    if (input.properties !== undefined)
      (await import('@mastra/core/storage')).checkKnowledgeSearchProperties(input.properties);
    if (input.scopeIds?.length === 0) return [];
    const words = knowledgeSearchWords(input.query);
    if (!words.length && !input.properties) return [];
    const phrase = input.query.trim().toLowerCase().replace(/\s+/g, ' ');

    // Builds the readable page and note sources, for ranking and, for multiple words, counting frequencies.
    const pageSource = () => {
      const params = new Params();
      const filter = new ReadFilter(input.read, params, this.#pages);
      const patterns = words.map(word => searchPattern(word, params));
      const where = [`p."deletedAt" IS NULL`, `NOT p."isScope"`, filter.page('s', 'p')];
      if (input.properties) where.push(pageMatches('p', params, input.properties));
      if (input.scopeIds?.length) where.push(`p."scopeId" = ANY(${params.add(input.scopeIds)}::text[])`);
      const has = patterns.map(
        pattern =>
          `(${foldedColumn('p."name"')} ${pattern} OR ${foldedColumn('p."description"')} ${pattern} OR ${foldedColumn('p."body"')} ${pattern})`,
      );
      return {
        params,
        patterns,
        has,
        from: `${this.#pages} p JOIN ${this.#pages} s ON s."id" = p."scopeId" WHERE ${where.join(' AND ')}`,
      };
    };
    const noteSource = () => {
      const params = new Params();
      const filter = new ReadFilter(input.read, params, this.#pages);
      const extra = [`n."deletedAt" IS NULL`, `np."deletedAt" IS NULL`];
      if (input.properties) extra.push(pageMatches('np', params, input.properties));
      if (input.scopeIds?.length) extra.push(`np."scopeId" = ANY(${params.add(input.scopeIds)}::text[])`);
      const has = words.map(word => `${foldedColumn('n."text"')} ${searchPattern(word, params)}`);
      return { params, has, from: `${this.#visibleNotes(filter)} AND ${extra.join(' AND ')}` };
    };

    // How many searchable documents (pages and notes) there are, and how many contain each word.
    const counts = (has: string[]) =>
      ['COUNT(*)::int AS total', ...has.map((h, i) => `COUNT(*) FILTER (WHERE ${h})::int AS df${i}`)].join(', ');
    const pageStats = pageSource();
    if (!words.length) {
      const rows = await this.#rows(
        this.#client,
        `SELECT p.* FROM ${pageStats.from} ORDER BY p."name", p."id" LIMIT ${limit}`,
        pageStats.params.values,
      );
      return rows.map(row => ({ type: 'page', page: toPage(row) }));
    }
    // Every single-word hit gets the same internal score, so its weight cannot affect order.
    let weights = [1];
    if (words.length > 1) {
      const noteStats = noteSource();
      const [pageCount] = await this.#rows(
        this.#client,
        `SELECT ${counts(pageStats.has)} FROM ${pageStats.from}`,
        pageStats.params.values,
      );
      const [noteCount] = await this.#rows(
        this.#client,
        `SELECT ${counts(noteStats.has)} FROM ${noteStats.from}`,
        noteStats.params.values,
      );
      const stat = (row: Row | undefined, key: string) => Number(row?.[key] ?? 0);
      weights = knowledgeSearchTermWeights(
        words.map((_, i) => stat(pageCount, `df${i}`) + stat(noteCount, `df${i}`)),
        stat(pageCount, 'total') + stat(noteCount, 'total'),
      );
    }
    const sum = (has: string[], value: (i: number) => string | number) =>
      words.length === 1 ? '1' : has.map((h, i) => `(CASE WHEN ${h} THEN ${value(i)} ELSE 0 END)`).join(' + ');

    const ranked: (KnowledgeSearchRank & { hit: KnowledgePageSearchHit })[] = [];
    {
      const { params, patterns, has, from } = pageSource();
      const phrasePattern = params.add(`%${escapeLike(phrase)}%`);
      // With one word the filter already proved a hit. Missing both higher fields implies a body hit.
      const points = patterns
        .map(pattern => {
          const body =
            words.length === 1
              ? `ELSE ${KNOWLEDGE_SEARCH_WEIGHTS.body}`
              : `WHEN ${foldedColumn('p."body"')} ${pattern} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.body} ELSE 0`;
          return `(CASE WHEN ${foldedColumn('p."name"')} ${pattern} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.name} WHEN ${foldedColumn('p."description"')} ${pattern} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.description} ${body} END)`;
        })
        .join(' + ');
      const rows = await this.#rows(
        this.#client,
        `SELECT * FROM (SELECT p.*, CASE WHEN p."canonicalName" LIKE ${phrasePattern} THEN 0 ELSE 1 END AS "searchTier", (${sum(has, i => `${params.add(weights[i]!)}::int`)}) AS "searchScore", (${sum(has, () => 1)}) AS "searchMatched", (${points}) AS "searchPoints" FROM ${from} AND (${has.join(' OR ')})) ranked ORDER BY "searchTier", "searchScore" DESC, "searchMatched" DESC, "searchPoints" DESC, "updatedAt" DESC, "id" COLLATE "C" ASC LIMIT ${limit}`,
        params.values,
      );
      for (const row of rows) {
        const page = toPage(row);
        ranked.push({
          tier: Number(row.searchTier),
          score: Number(row.searchScore),
          matched: Number(row.searchMatched),
          points: Number(row.searchPoints),
          updatedAt: page.updatedAt,
          type: 'page',
          id: page.id,
          hit: { type: 'page', page },
        });
      }
    }
    {
      const { params, has, from } = noteSource();
      const score = sum(has, i => `${params.add(weights[i]!)}::int`);
      const matched = sum(has, () => 1);
      const rows = await this.#rows(
        this.#client,
        `SELECT ${this.#noteColumns()}, row_to_json(np) AS "pageJson", ${PAGE_TIME_MS} AS "pageTimeMs", (${score}) AS "searchScore", (${matched}) AS "searchMatched" FROM ${from} AND (${has.join(' OR ')}) ORDER BY "searchScore" DESC, "searchMatched" DESC, n."updatedAt" DESC, n."id" COLLATE "C" ASC LIMIT ${limit}`,
        params.values,
      );
      for (const row of rows) {
        const note = toNote(row);
        const matchedWords = Number(row.searchMatched);
        ranked.push({
          tier: 1,
          score: Number(row.searchScore),
          matched: matchedWords,
          points: matchedWords * KNOWLEDGE_SEARCH_WEIGHTS.body,
          updatedAt: note.updatedAt,
          type: 'note',
          id: note.id,
          hit: { type: 'note', note, page: toPage({ ...parseJson<Row>(row.pageJson), occurredAt: row.pageTimeMs }) },
        });
      }
    }
    return ranked
      .sort(compareKnowledgeSearchHits)
      .slice(0, limit)
      .map(rank => rank.hit);
  }

  #activityQuery(read: KnowledgeReadScope, ascending: boolean, scopeId?: string) {
    const params = new Params();
    const filter = new ReadFilter(read, params, this.#pages);
    const scoped = scopeId === undefined ? undefined : params.add(scopeId);
    const noteVisible = this.#noteVisible(filter, 'a."noteId"');
    let join: string;
    let where: string[];
    if (ascending) {
      // Oldest first is a poll that wants a few events after a position. Each check is a scalar
      // subquery, which PostgreSQL cannot turn into a join: it walks the feed index in order and stops
      // at the limit. As joins, one low estimate of a scope's size makes it start from every page in
      // the scope and work out who can see every note, for one page of events.
      join = `${this.#activity} a`;
      const checks = [
        filter.all
          ? `EXISTS (SELECT 1 FROM ${this.#pages} s WHERE s."id" = p."scopeId")`
          : filter.readableId('p."scopeId"'),
        filter.visible('p'),
        ...(scoped ? [`p."scopeId" = ${scoped}`] : []),
      ];
      where = [
        `(SELECT ${checks.join(' AND ')} FROM ${this.#pages} p WHERE p."id" = a."pageId")`,
        `(a."noteId" IS NULL OR (SELECT ${noteVisible}))`,
        `a."xact" < pg_snapshot_xmin(pg_current_snapshot())`,
      ];
    } else {
      join = `${this.#activity} a JOIN ${this.#pages} p ON p."id" = a."pageId" JOIN ${this.#pages} s ON s."id" = p."scopeId"`;
      where = [
        filter.page('s', 'p'),
        `(a."noteId" IS NULL OR ${noteVisible})`,
        ...(scoped ? [`s."id" = ${scoped}`] : []),
      ];
    }
    const incarnation = `(SELECT "activityIncarnation" FROM ${this.#q(PG_KNOWLEDGE_PAGES_TABLES.state)} WHERE "id" = 'knowledge')`;
    return { params, where, join, incarnation };
  }

  async getPageActivityBoundary({ read }: { read: KnowledgeReadScope }): Promise<string | undefined> {
    const { params, where, join, incarnation } = this.#activityQuery(read, true);
    const [row] = await this.#rows(
      this.#client,
      `SELECT ${incarnation} AS "feedIncarnation", a."xact"::text AS "xactText", a."seq"::text AS "seqText"
       FROM ${join} WHERE ${where.join(' AND ')} ORDER BY a."xact" DESC, a."seq" DESC LIMIT 1`,
      params.values,
    );
    return row && activityPosition(row);
  }

  async listPageActivity(input: KnowledgePageActivityInput): Promise<KnowledgePageActivityPage> {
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
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const { params, where, join, incarnation } = this.#activityQuery(input.read, ascending, input.scopeId || undefined);
    if (input.pageId) where.push(`a."pageId" = ${params.add(input.pageId)}`);
    if (input.folderId !== undefined) {
      // Walks up from each event's page, so the cost follows the events read, not the folder's size.
      // A scalar subquery, like the other oldest-first checks, keeps the walk of the feed in order.
      const folder = params.add(input.folderId);
      where.push(
        `COALESCE((WITH RECURSIVE up("id", "parentId", "isScope", "n") AS (
           SELECT u."id", u."parentId", u."isScope", 0 FROM ${this.#pages} u WHERE u."id" = a."pageId"
           UNION ALL
           SELECT u."id", u."parentId", u."isScope", up."n" + 1 FROM ${this.#pages} u JOIN up ON u."id" = up."parentId"
           WHERE NOT up."isScope" AND up."id" <> ${folder} AND up."n" < ${MAX_FOLDER_DEPTH}
         ) SELECT true FROM up WHERE up."id" = ${folder} LIMIT 1), false)`,
      );
    }
    // Oldest first walks the feed index and stops at the limit. The added interval keeps PostgreSQL off
    // the date index, where it would check who can see every event in the range before the first sort.
    const createdAt = ascending ? `(a."createdAt" + interval '0')` : `a."createdAt"`;
    if (input.since) where.push(`${createdAt} >= ${params.add(iso(input.since))}::timestamptz`);
    if (input.until) where.push(`${createdAt} < ${params.add(iso(input.until))}::timestamptz`);
    const toEvent = (row: Row): KnowledgePageActivityEvent => ({
      id: String(row.id),
      action: String(row.action) as KnowledgePageActivityAction,
      scopeId: String(row.scopeId),
      pageId: String(row.pageId),
      ...(row.noteId == null ? {} : { noteId: String(row.noteId) }),
      provenance: parseJson<KnowledgeProvenance>(row.provenance),
      createdAt: new Date(row.createdAt as string | Date),
    });

    if (ascending) {
      // Ordered by (transaction id, sequence) and capped at the snapshot horizon: every transaction
      // below it has committed or aborted, so no event can later appear behind a position handed out.
      // The incarnation and the bounds check come from the same statement, so the same snapshot, as
      // the events, also when no event matches: a rebase or a new transaction id that commits
      // mid-read can't let an old or unissued position through.
      const from = input.after ?? input.cursor;
      const after = from === undefined ? undefined : parseActivityPosition(from);
      let inRange = 'true';
      // The newest event the read could have checked: below the same horizon and after the same position.
      const checked = [`c."xact" < pg_snapshot_xmin(pg_current_snapshot())`];
      if (after) {
        const xact = `${params.add(after.xact)}::xid8`;
        const seq = `${params.add(after.seq)}::bigint`;
        inRange = `${xact} < pg_snapshot_xmax(pg_current_snapshot())`;
        where.push(
          `${incarnation} = ${params.add(after.incarnation)}`,
          inRange,
          `(a."xact", a."seq") > (${xact}, ${seq})`,
        );
        checked.push(`(c."xact", c."seq") > (${xact}, ${seq})`);
      }
      const last = input.until
        ? `NULL::text AS "lastXact", NULL::text AS "lastSeq"`
        : `c."xact"::text AS "lastXact", c."seq"::text AS "lastSeq"`;
      const all = await this.#rows(
        this.#client,
        `SELECT f."feedIncarnation", f."inRange", f."lastXact", f."lastSeq", e.* FROM (
           SELECT ${incarnation} AS "feedIncarnation", ${inRange} AS "inRange", ${last}
           FROM (SELECT 1) one LEFT JOIN LATERAL (
             SELECT c."xact", c."seq" FROM ${this.#activity} c WHERE ${checked.join(' AND ')}
             ORDER BY c."xact" DESC, c."seq" DESC LIMIT 1
           ) c ON true
         ) f
         LEFT JOIN LATERAL (SELECT a.*, a."xact"::text AS "xactText", a."seq"::text AS "seqText" FROM ${join}
           WHERE ${where.join(' AND ')} ORDER BY a."xact" ASC, a."seq" ASC LIMIT ${limit + 1}) e ON true
         ORDER BY e."xact" ASC, e."seq" ASC`,
        params.values,
      );
      const rows = all.filter(row => row.id != null);
      if (after && rows.length === 0) checkActivityPosition(after, all[0]);
      const events = rows.slice(0, limit).map(row => ({
        ...toEvent(row),
        position: activityPosition(row),
      }));
      const end = events[events.length - 1];
      if (rows.length > limit && end) return { events, nextCursor: end.position };
      const feed = all[0];
      return {
        events,
        ...(feed?.lastXact == null
          ? {}
          : { scannedTo: activityPosition({ ...feed, xactText: feed.lastXact, seqText: feed.lastSeq }) }),
      };
    }

    const position = input.before
      ? [iso(input.before.createdAt), input.before.id]
      : input.cursor
        ? decodeCursor(input.cursor, 2)
        : undefined;
    if (position) {
      const [createdAt, id] = position;
      where.push(`(a."createdAt", a."id") < (${params.add(createdAt)}::timestamptz, ${params.add(id)})`);
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT a.* FROM ${join}
       WHERE ${where.join(' AND ')} ORDER BY a."createdAt" DESC, a."id" DESC LIMIT ${limit + 1}`,
      params.values,
    );
    const events = rows.slice(0, limit).map(toEvent);
    const last = events[events.length - 1];
    return {
      events,
      ...(rows.length > limit && last ? { nextCursor: encodeCursor([iso(last.createdAt), last.id]) } : {}),
    };
  }

  /**
   * Run once after any restore that doesn't replay to the end: a logical dump (`pg_dump`/`pg_restore`),
   * a point-in-time recovery, or an older base backup. Run it too after a failover to an asynchronous
   * standby that hadn't received every transaction: the store can't tell that from a normal restart,
   * because the feed's incarnation id is a table row the standby already had. Oldest-first positions are built from
   * transaction ids. A logical restore keeps the old cluster's ids, which hide restored events from
   * oldest-first reads until this runs; an earlier-point restore hands out ids again that readers
   * already passed. This renumbers the events into this cluster, keeping their feed order, and gives
   * the feed a fresh incarnation id, so positions handed out before are refused and readers restart
   * from `since`. Not needed after `pg_upgrade` or a physical restore that replays all of the WAL.
   */
  async rebaseActivityFeed(): Promise<void> {
    await this.#tx(async tx => {
      await tx.query(`LOCK TABLE ${this.#activity} IN EXCLUSIVE MODE`);
      // Every row gets this transaction's id, so seq alone orders them afterwards: renumber it in
      // the old (xact, seq) order first, in the same statement.
      await tx.query(
        `UPDATE ${this.#activity} a SET "xact" = pg_current_xact_id(), "seq" = o."rank"
         FROM (SELECT "id", ROW_NUMBER() OVER (ORDER BY "xact", "seq") AS "rank" FROM ${this.#activity}) o
         WHERE a."id" = o."id"`,
      );
      await tx.query(
        `UPDATE ${this.#q(PG_KNOWLEDGE_PAGES_TABLES.state)} SET "activityIncarnation" = replace(gen_random_uuid()::text, '-', '') WHERE "id" = 'knowledge'`,
      );
    });
  }

  // Pins -----------------------------------------------------------------------------------------

  async addPinAudience(input: Parameters<KnowledgePageStore['addPinAudience']>[0]): Promise<KnowledgePin> {
    refuseNulText(input, ['audience', 'createdBy']);
    const kind = input.kind ?? 'page';
    return this.#tx(async tx => {
      const page = await this.#requireLivePage(tx, input.pageId, false);
      const now = new Date();
      const { pin, changed } = await this.#upsertPinAudience(tx, {
        pageId: page.id,
        kind,
        depth: kind === 'list' ? (input.depth ?? 1) : null,
        audience: input.audience,
        createdBy: input.createdBy,
        now,
      });
      if (changed) {
        await this.#logActivity(tx, {
          action: 'pin-added',
          scopeId: page.scopeId,
          pageId: page.id,
          provenance: { author: input.createdBy },
          at: now,
        });
      }
      return pin;
    });
  }

  /** `keepDepth` (merges) leaves an existing pin's depth as it is instead of setting `depth`. */
  async #upsertPinAudience(
    db: Queryable,
    input: {
      pageId: string;
      kind: KnowledgePinKind;
      depth: number | null;
      audience: string[];
      createdBy: string;
      now: Date;
      keepDepth?: boolean;
    },
  ): Promise<{ pin: KnowledgePin; changed: boolean }> {
    const { pageId, kind, audience, now } = input;
    const existing = (
      await this.#rows(db, `SELECT * FROM ${this.#pins} WHERE "pageId" = $1 AND "kind" = $2 FOR UPDATE`, [pageId, kind])
    )[0];
    if (!existing) {
      const rows = await this.#rows(
        db,
        `INSERT INTO ${this.#pins} ("id","pageId","kind","depth","audience","createdBy","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5::text[],$6,$7,$7) RETURNING *`,
        [createKnowledgeUlid(), pageId, kind, input.depth, [...new Set(audience)], input.createdBy, iso(now)],
      );
      return { pin: toPin(rows[0]!), changed: true };
    }
    const current = (existing.audience as string[]) ?? [];
    const merged = [...new Set([...current, ...audience])];
    const currentDepth = existing.depth == null ? null : Number(existing.depth);
    const depth = input.keepDepth ? currentDepth : input.depth;
    if (merged.length === current.length && depth === currentDepth) return { pin: toPin(existing), changed: false };
    const rows = await this.#rows(
      db,
      `UPDATE ${this.#pins} SET "audience" = $2::text[], "depth" = $3, "updatedAt" = $4 WHERE "id" = $1 RETURNING *`,
      [String(existing.id), merged, depth, iso(now)],
    );
    return { pin: toPin(rows[0]!), changed: true };
  }

  async removePinAudience(input: Parameters<KnowledgePageStore['removePinAudience']>[0]): Promise<KnowledgePin | null> {
    refuseNulText(input, ['removedBy']);
    return this.#tx(async tx => {
      const existing = (
        await this.#rows(tx, `SELECT * FROM ${this.#pins} WHERE "pageId" = $1 AND "kind" = $2 FOR UPDATE`, [
          input.pageId,
          input.kind ?? 'page',
        ])
      )[0];
      if (!existing) return null;
      const current = (existing.audience as string[]) ?? [];
      const remaining = current.filter(entry => !input.audience.includes(entry));
      if (remaining.length === current.length) return toPin(existing);
      const now = new Date();
      let pin: KnowledgePin | null = null;
      if (remaining.length === 0) {
        await tx.query(`DELETE FROM ${this.#pins} WHERE "id" = $1`, [String(existing.id)]);
      } else {
        const rows = await this.#rows(
          tx,
          `UPDATE ${this.#pins} SET "audience" = $2::text[], "updatedAt" = $3 WHERE "id" = $1 RETURNING *`,
          [String(existing.id), remaining, iso(now)],
        );
        pin = toPin(rows[0]!);
      }
      await this.#logActivity(tx, {
        action: 'pin-removed',
        scopeId: await this.#pageScope(tx, input.pageId),
        pageId: input.pageId,
        provenance: { author: input.removedBy },
        at: now,
      });
      return pin;
    });
  }

  #manifest(client: Pick<DbClient, 'query'>) {
    const table = this.#q(INDEX_MANIFEST);
    const run = async (sql: string, args: string[]) => (await client.query(sql, args)).rows;
    const select = `SELECT record_key,payload,revision FROM ${table} WHERE ns=$1 AND`;
    const read = async ({ namespace, keys }: KnowledgeIndexRead) => {
      if (!keys.length) return [];
      const placeholders = keys.map((_, i) => `$${i + 2}`).join(',');
      const rows = await run(`${select} record_key IN (${placeholders})`, [namespace, ...keys]);
      return orderIndexRecords(keys, indexRecords(rows));
    };
    return {
      async read(input: KnowledgeIndexRead) {
        checkIndexRequest(input);
        return read(input);
      },
      async list(input: KnowledgeIndexList) {
        checkIndexRequest(input);
        return indexRecords(
          await run(
            `${select} record_key >= $2 AND record_key < $3 AND record_key > $4 ORDER BY record_key LIMIT ${input.limit}`,
            [input.namespace, input.prefix, input.prefix + '~', input.after ?? ''],
          ),
        );
      },
      commit(input: KnowledgeIndexCommit) {
        const { namespace } = input;
        const put = async (records: KnowledgeIndexRecord[]) => {
          const rows = records.map((_, i) => '(' + [1, 2, 3, 4].map(n => `$${i * 4 + n}`).join(',') + ')').join(',');
          await run(
            `INSERT INTO ${table} (ns,record_key,payload,revision) VALUES ${rows}
            ON CONFLICT(ns,record_key) DO UPDATE SET payload=excluded.payload, revision=excluded.revision`,
            records.flatMap(row => [namespace, row.key, row.value, row.version]),
          );
        };
        return commitIndexBatch(input, {
          lock: () => put([{ key: '', value: '', version: '' }]),
          read: keys => read({ namespace, keys }),
          put,
          async remove(keys) {
            const placeholders = keys.map((_, i) => `$${i + 2}`).join(',');
            await run(`DELETE FROM ${table} WHERE ns=$1 AND record_key IN (${placeholders})`, [namespace, ...keys]);
          },
        });
      },
    };
  }
  readIndexRecords(input: KnowledgeIndexRead) {
    return this.#manifest(this.#client).read(input);
  }
  listIndexRecords(input: KnowledgeIndexList) {
    return this.#manifest(this.#client).list(input);
  }
  async lockEmbeddingSource(pageId: string, noteId?: string) {
    await this.#client.query(`SELECT 1 FROM ${this.#pages} WHERE "id" = $1 FOR UPDATE`, [pageId]);
    if (noteId) await this.#client.query(`SELECT 1 FROM ${this.#notes} WHERE "id" = $1 FOR UPDATE`, [noteId]);
  }
  commitIndexRecords(input: KnowledgeIndexCommit) {
    return this.#client.tx(tx => this.#manifest(tx).commit(input));
  }
  /** Deletes every row but keeps the tables and the schema-version marker. */
  /** `alsoClear` (qualified names) go in the same `TRUNCATE`, so either every table clears or none does. */
  async clearAll(alsoClear: string[] = []): Promise<void> {
    const t = PG_KNOWLEDGE_PAGES_TABLES;
    const tables = [
      ...alsoClear,
      ...[INDEX_MANIFEST, t.activity, t.pins, t.mentions, t.stamps, t.notes, t.links, t.routes, t.pages].map(name =>
        this.#q(name),
      ),
    ].join(', ');
    await this.#client.query(`TRUNCATE ${tables}`);
  }

  async getPages(input: { ids: string[]; read: KnowledgeReadScope }): Promise<KnowledgePage[]> {
    if (!input.ids.length) return [];
    const params = new Params();
    const ids = params.add([...new Set(input.ids)]);
    const filter = new ReadFilter(input.read, params, this.#pages);
    const rows = await this.#rows(
      this.#client,
      `SELECT p.* FROM ${this.#pages} p JOIN ${this.#pages} s ON s."id" = p."scopeId"
       WHERE p."id" = ANY(${ids}::text[]) AND p."deletedAt" IS NULL AND ${filter.page('s', 'p')}`,
      params.values,
    );
    return rows.map(toPage);
  }

  get #pinsFrom(): string {
    return `FROM ${this.#pins} pn JOIN ${this.#pages} p ON p."id" = pn."pageId" JOIN ${this.#pages} s ON s."id" = p."scopeId"`;
  }

  /** The conditions {@link listPins} lists pins by, before its cursor. */
  #pinFilters(
    input: {
      audience: string[] | 'all';
      read: KnowledgeReadScope;
      kind?: KnowledgePinKind;
      pageIds?: string[];
      excludePageIds?: string[];
      withBody?: boolean;
    },
    params: Params,
  ): string[] {
    const filter = new ReadFilter(input.read, params, this.#pages);
    const where = [`p."deletedAt" IS NULL`, filter.page('s', 'p')];
    if (input.audience !== 'all') where.push(`pn."audience" && ${params.add(input.audience)}::text[]`);
    if (input.kind) where.push(`pn."kind" = ${params.add(input.kind)}`);
    if (input.read !== 'all' && input.read.scopeDiscovery) {
      const { routed, legacy, published } = input.read.scopeDiscovery;
      const routes = params.add(routed);
      where.push(
        `(NOT p."isScope" OR p."id" = ANY(${params.add(published)}::text[]) OR p."address" = ANY(${params.add(legacy)}::text[]) OR (p."declaration" <> ALL(${routes}::text[]) AND p."address" <> ALL(${routes}::text[])))`,
      );
    }
    if (input.pageIds) where.push(`pn."pageId" = ANY(${params.add(input.pageIds)}::text[])`);
    // Page exclusions and the body check concern page pins; a listing pin stands for the tree below.
    if (input.excludePageIds?.length) {
      where.push(`(pn."kind" <> 'page' OR pn."pageId" <> ALL(${params.add(input.excludePageIds)}::text[]))`);
    }
    if (input.withBody) where.push(`(pn."kind" <> 'page' OR p."body" ~ '\\S')`);
    return where;
  }

  /** {@link listPins} tier by tier in one query; with `count`, the window count gives the total. */
  async listPinsByTier(input: {
    tiers: string[][];
    read: KnowledgeReadScope;
    excludePageIds?: string[];
    withBody?: boolean;
    count?: boolean;
    limit?: number;
  }): Promise<{ pins: KnowledgeListedPin[]; total?: number }> {
    if (input.tiers.length === 0) return { pins: [], ...(input.count ? { total: 0 } : {}) };
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const params = new Params();
    const where = this.#pinFilters({ ...input, audience: input.tiers.flat() }, params);
    const rank = `CASE ${input.tiers
      .map((tier, i) => `WHEN pn."audience" && ${params.add(tier)}::text[] THEN ${i}`)
      .join(' ')} END`;
    const rows = await this.#rows(
      this.#client,
      `SELECT pn.*, p."name" AS "pageName"${input.count ? `, count(*) OVER ()::int AS "__total"` : ''} ${this.#pinsFrom}
       WHERE ${where.join(' AND ')} ORDER BY ${rank}, pn."createdAt" DESC, pn."id" DESC LIMIT ${limit}`,
      params.values,
    );
    return {
      pins: rows.map(toListedPin),
      ...(input.count ? { total: Number(rows[0]?.__total ?? 0) } : {}),
    };
  }

  async listPins(input: {
    audience: string[] | 'all';
    read: KnowledgeReadScope;
    kind?: KnowledgePinKind;
    pageIds?: string[];
    excludePageIds?: string[];
    withBody?: boolean;
    count?: boolean;
    cursor?: string;
    limit?: number;
  }): Promise<{ pins: KnowledgeListedPin[]; nextCursor?: string; total?: number }> {
    const core = await loadPagesCore();
    const limit = clampLimit(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const params = new Params();
    const where = this.#pinFilters(input, params);
    const from = this.#pinsFrom;
    // The total ignores the cursor and the limit; it shares every other condition and parameter.
    const totalWhere = where.join(' AND ');
    if (input.cursor) {
      const [createdAt, id] = decodeCursor(input.cursor, 2);
      where.push(`(pn."createdAt", pn."id") < (${params.add(createdAt)}::timestamptz, ${params.add(id)})`);
    }
    const rows = await this.#rows(
      this.#client,
      `SELECT pn.*, p."name" AS "pageName" ${from}
       WHERE ${where.join(' AND ')} ORDER BY pn."createdAt" DESC, pn."id" DESC LIMIT ${limit + 1}`,
      params.values,
    );
    let total: number | undefined;
    if (input.count) {
      const counted = await this.#rows(
        this.#client,
        `SELECT count(*)::int AS "total" ${from} WHERE ${totalWhere}`,
        params.values.slice(0, params.values.length - (input.cursor ? 2 : 0)),
      );
      total = Number(counted[0]?.total ?? 0);
    }
    const pins = rows.slice(0, limit).map(toListedPin);
    const last = pins[pins.length - 1];
    return {
      pins,
      ...(rows.length > limit && last ? { nextCursor: encodeCursor([iso(last.createdAt), last.id]) } : {}),
      ...(total === undefined ? {} : { total }),
    };
  }
}
