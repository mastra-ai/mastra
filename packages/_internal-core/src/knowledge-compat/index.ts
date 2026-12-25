import type { MastraError } from '../error';
import { INDEX_MANIFEST } from './manifest';
export * from './manifest';
export const KNOWLEDGE_STORAGE_CONTRACT_VERSION = 5 as const;
export const KNOWLEDGE_STORAGE_SCHEMA_VERSION = 4 as const;

const TABLE_KNOWLEDGE_NODES = 'mastra_knowledge_nodes';
const TABLE_KNOWLEDGE_RECORDS = 'mastra_knowledge_records';
const TABLE_KNOWLEDGE_MENTIONS = 'mastra_knowledge_mentions';
const TABLE_KNOWLEDGE_ACTIVITY = 'mastra_knowledge_activity';
const TABLE_KNOWLEDGE_SEMANTIC_OUTBOX = 'mastra_knowledge_semantic_outbox';
export const TABLE_KNOWLEDGE_NODE_SCOPES = 'mastra_knowledge_node_scopes';
export const TABLE_KNOWLEDGE_RECORD_SCOPES = 'mastra_knowledge_record_scopes';
export const TABLE_KNOWLEDGE_SCOPE_GRANTS = 'mastra_knowledge_scope_grants';
export const TABLE_KNOWLEDGE_ACCESS_STATE = 'mastra_knowledge_access_state';
export const TABLE_KNOWLEDGE_SCOPE_ADDRESSES = 'mastra_knowledge_scope_addresses';
export const TABLE_KNOWLEDGE_NODE_ADDRESSES = 'mastra_knowledge_node_addresses';
export const TABLE_KNOWLEDGE_IMPORT_STATE = 'mastra_knowledge_import_state';
export const TABLE_KNOWLEDGE_IMPORT_RUNS = 'mastra_knowledge_import_runs';
export const TABLE_KNOWLEDGE_PROPOSALS = 'mastra_knowledge_proposals';

export const KNOWLEDGE_TABLE_NAMES = [
  TABLE_KNOWLEDGE_NODES,
  TABLE_KNOWLEDGE_RECORDS,
  TABLE_KNOWLEDGE_MENTIONS,
  TABLE_KNOWLEDGE_ACTIVITY,
  TABLE_KNOWLEDGE_SEMANTIC_OUTBOX,
  TABLE_KNOWLEDGE_NODE_SCOPES,
  TABLE_KNOWLEDGE_RECORD_SCOPES,
  TABLE_KNOWLEDGE_SCOPE_GRANTS,
  TABLE_KNOWLEDGE_ACCESS_STATE,
  TABLE_KNOWLEDGE_SCOPE_ADDRESSES,
  TABLE_KNOWLEDGE_NODE_ADDRESSES,
  TABLE_KNOWLEDGE_IMPORT_STATE,
  TABLE_KNOWLEDGE_IMPORT_RUNS,
  TABLE_KNOWLEDGE_PROPOSALS,
] as const;

/** Knowledge v1 tables with no v2 equivalent; an explicit schema reset drops them. */
export const RETIRED_KNOWLEDGE_TABLE_NAMES = ['mastra_knowledge_cursors'] as const;

type KnowledgeStorageColumn = {
  type: 'text' | 'timestamp' | 'integer' | 'bigint' | 'jsonb' | 'boolean';
  nullable: boolean;
  primaryKey?: boolean;
  references?: {
    table: string;
    column: string;
  };
};

type KnowledgeSchema = Record<string, KnowledgeStorageColumn>;

// ---------------------------------------------------------------------------
// Knowledge schema 4: pages, notes, stamps, mentions, pins.
//
// Shared names and logical columns for every adapter. Adapters may add denormalized filter or index
// columns (the storage contract leaves physical layout to them) but must keep these names and
// columns so data reads the same across stores. Schema 4 has no migration from schema 1 or 2: a
// store holding any older Knowledge table reports `incompatible-reset-required`, and
// `dangerouslyReset()` drops every name in `KNOWLEDGE_RESETTABLE_TABLE_NAMES` (Knowledge tables only,
// never Memory). Cursors in every list output are adapter-opaque strings.
// ---------------------------------------------------------------------------

export const KNOWLEDGE_PAGES_CORE_FEATURE = 'knowledge-pages';
export const KNOWLEDGE_PAGES_SCHEMA_VERSION = 4 as const;

export const TABLE_KNOWLEDGE_PAGES = 'mastra_knowledge_pages';
export const TABLE_KNOWLEDGE_NOTES = 'mastra_knowledge_notes';
export const TABLE_KNOWLEDGE_NOTE_STAMPS = 'mastra_knowledge_note_stamps';
/** Same name as the schema-2 table; schema 4 re-keys it to note → page. */
export const TABLE_KNOWLEDGE_PAGE_MENTIONS = 'mastra_knowledge_mentions';
export const TABLE_KNOWLEDGE_PINS = 'mastra_knowledge_pins';
/** Same name as schema 2; schema 4 re-keys it to scope/page/note. */
export const TABLE_KNOWLEDGE_PAGE_ACTIVITY = 'mastra_knowledge_activity';
/** Holds `{ id: 'knowledge', schemaVersion: 4 }`, written when the schema-4 tables are created. */
export const TABLE_KNOWLEDGE_PAGES_STATE = 'mastra_knowledge_access_state';

/** Each property schema definition pages were saved with, by name and fingerprint. Older databases lack it. */
export const TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS = 'mastra_knowledge_schema_definitions';

export const KNOWLEDGE_PAGES_TABLE_NAMES = [
  TABLE_KNOWLEDGE_PAGES,
  TABLE_KNOWLEDGE_NOTES,
  TABLE_KNOWLEDGE_NOTE_STAMPS,
  TABLE_KNOWLEDGE_PAGE_MENTIONS,
  TABLE_KNOWLEDGE_PINS,
  TABLE_KNOWLEDGE_PAGE_ACTIVITY,
  TABLE_KNOWLEDGE_PAGES_STATE,
] as const;

/** Every Knowledge table any schema version created. Reset drops these and nothing else. */
export const KNOWLEDGE_RESETTABLE_TABLE_NAMES: readonly string[] = [
  ...new Set<string>([
    INDEX_MANIFEST,
    TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS,
    ...KNOWLEDGE_PAGES_TABLE_NAMES,
    ...KNOWLEDGE_TABLE_NAMES,
    ...RETIRED_KNOWLEDGE_TABLE_NAMES,
  ]),
];

/** Schema-1/2 tables whose presence means the store needs a reset before schema 4 can run. */
export const LEGACY_KNOWLEDGE_TABLE_NAMES: ReadonlySet<string> = new Set(
  [...KNOWLEDGE_TABLE_NAMES, ...RETIRED_KNOWLEDGE_TABLE_NAMES].filter(
    name => !(KNOWLEDGE_PAGES_TABLE_NAMES as readonly string[]).includes(name),
  ),
);

/** Pages and scope pages. `scopeId` equals `id` on scope pages; `address`/`declaration` only on scope pages. */
export const KNOWLEDGE_PAGES_SCHEMA = {
  id: { type: 'text', nullable: false, primaryKey: true },
  scopeId: { type: 'text', nullable: false },
  parentId: { type: 'text', nullable: true },
  isScope: { type: 'boolean', nullable: false },
  address: { type: 'text', nullable: true },
  declaration: { type: 'text', nullable: true },
  key: { type: 'text', nullable: true },
  position: { type: 'text', nullable: false },
  name: { type: 'text', nullable: false },
  canonicalName: { type: 'text', nullable: false },
  description: { type: 'text', nullable: true },
  body: { type: 'text', nullable: true },
  version: { type: 'integer', nullable: false },
  mergedInto: { type: 'text', nullable: true },
  createdBy: { type: 'jsonb', nullable: false },
  updatedBy: { type: 'jsonb', nullable: false },
  createdAt: { type: 'timestamp', nullable: false },
  updatedAt: { type: 'timestamp', nullable: false },
  deletedAt: { type: 'timestamp', nullable: true },
  deletedBy: { type: 'text', nullable: true },
} as const satisfies KnowledgeSchema;

export const KNOWLEDGE_NOTES_SCHEMA = {
  id: { type: 'text', nullable: false, primaryKey: true },
  pageId: { type: 'text', nullable: false, references: { table: TABLE_KNOWLEDGE_PAGES, column: 'id' } },
  text: { type: 'text', nullable: false },
  when: { type: 'timestamp', nullable: true },
  provenance: { type: 'jsonb', nullable: false },
  version: { type: 'integer', nullable: false },
  createdAt: { type: 'timestamp', nullable: false },
  updatedAt: { type: 'timestamp', nullable: false },
  deletedAt: { type: 'timestamp', nullable: true },
  deletedBy: { type: 'text', nullable: true },
} as const satisfies KnowledgeSchema;

/** One row per (note, stamp scope). Primary key is the pair. */
export const KNOWLEDGE_NOTE_STAMPS_SCHEMA = {
  noteId: { type: 'text', nullable: false, references: { table: TABLE_KNOWLEDGE_NOTES, column: 'id' } },
  scopeId: { type: 'text', nullable: false, references: { table: TABLE_KNOWLEDGE_PAGES, column: 'id' } },
} as const satisfies KnowledgeSchema;

/** One row per (note, mentioned page). Primary key is the pair. */
export const KNOWLEDGE_PAGE_MENTIONS_SCHEMA = {
  noteId: { type: 'text', nullable: false, references: { table: TABLE_KNOWLEDGE_NOTES, column: 'id' } },
  pageId: { type: 'text', nullable: false, references: { table: TABLE_KNOWLEDGE_PAGES, column: 'id' } },
} as const satisfies KnowledgeSchema;

/** `audience` is a JSON array of scope addresses (PG may store it as `text[]`, Mongo as an array). */
export const KNOWLEDGE_PINS_SCHEMA = {
  id: { type: 'text', nullable: false, primaryKey: true },
  pageId: { type: 'text', nullable: false, references: { table: TABLE_KNOWLEDGE_PAGES, column: 'id' } },
  audience: { type: 'jsonb', nullable: false },
  createdBy: { type: 'text', nullable: false },
  createdAt: { type: 'timestamp', nullable: false },
  updatedAt: { type: 'timestamp', nullable: false },
} as const satisfies KnowledgeSchema;

export const KNOWLEDGE_PAGE_ACTIVITY_SCHEMA = {
  id: { type: 'text', nullable: false, primaryKey: true },
  action: { type: 'text', nullable: false },
  scopeId: { type: 'text', nullable: false },
  pageId: { type: 'text', nullable: false },
  noteId: { type: 'text', nullable: true },
  provenance: { type: 'jsonb', nullable: false },
  createdAt: { type: 'timestamp', nullable: false },
} as const satisfies KnowledgeSchema;

export const KNOWLEDGE_PAGES_STATE_SCHEMA = {
  id: { type: 'text', nullable: false, primaryKey: true },
  schemaVersion: { type: 'integer', nullable: false },
} as const satisfies KnowledgeSchema;

export type KnowledgePagesSchemaInspection =
  | { status: 'compatible'; schemaVersion: typeof KNOWLEDGE_PAGES_SCHEMA_VERSION }
  | { status: 'uninitialized'; schemaVersion: null }
  | { status: 'incompatible-reset-required'; schemaVersion: number | null; reason: string };

/**
 * Classifies what an adapter found before creating schema-4 tables. `tableNames` is every
 * `mastra_knowledge_*` table present; `schemaVersion` is the state row's version, if any.
 */
export function inspectKnowledgePagesSchema(snapshot: {
  tableNames: readonly string[];
  schemaVersion?: number;
}): KnowledgePagesSchemaInspection {
  const legacy = snapshot.tableNames.filter(name => LEGACY_KNOWLEDGE_TABLE_NAMES.has(name));
  if (legacy.length > 0) {
    return {
      status: 'incompatible-reset-required',
      schemaVersion: snapshot.schemaVersion ?? null,
      reason: `found Knowledge tables from an earlier schema (${legacy.join(', ')})`,
    };
  }
  if (snapshot.schemaVersion === KNOWLEDGE_PAGES_SCHEMA_VERSION) {
    return { status: 'compatible', schemaVersion: KNOWLEDGE_PAGES_SCHEMA_VERSION };
  }
  if (snapshot.schemaVersion === undefined) {
    const present = snapshot.tableNames.filter(name =>
      (KNOWLEDGE_PAGES_TABLE_NAMES as readonly string[]).includes(name),
    );
    if (present.length === 0) return { status: 'uninitialized', schemaVersion: null };
    return {
      status: 'incompatible-reset-required',
      schemaVersion: null,
      reason: `found Knowledge tables (${present.join(', ')}) without a schema version`,
    };
  }
  return {
    status: 'incompatible-reset-required',
    schemaVersion: snapshot.schemaVersion,
    reason: `Knowledge schema version ${snapshot.schemaVersion} is not ${KNOWLEDGE_PAGES_SCHEMA_VERSION}`,
  };
}

/** Schema-2 table names schema 4 reuses with a different shape. */
const REUSED_KNOWLEDGE_TABLE_NAMES = KNOWLEDGE_TABLE_NAMES.filter(name =>
  (KNOWLEDGE_PAGES_TABLE_NAMES as readonly string[]).includes(name),
);

/**
 * The old Knowledge tables an adapter drops on init, rows included: Knowledge before schema 4 was an
 * experimental store with no migration. Every schema-1/2-only table present is dropped. The table
 * names schema 4 reuses (mentions, activity, the state table) are dropped too, but only when an old
 * table is present and no schema-4 state row exists, so they are old-shaped. Schema-4-only tables
 * are never listed. On a schema-4 store this lists only tables an older process recreated during a
 * rolling deploy. Drop order is safe for adapters that enforce references.
 */
export function legacyKnowledgeTablesToDrop(snapshot: {
  tableNames: readonly string[];
  schemaVersion?: number;
}): string[] {
  const present = new Set(snapshot.tableNames);
  const legacy = [...LEGACY_KNOWLEDGE_TABLE_NAMES].filter(name => present.has(name));
  if (legacy.length === 0) return [];
  const reused =
    snapshot.schemaVersion === KNOWLEDGE_PAGES_SCHEMA_VERSION
      ? []
      : REUSED_KNOWLEDGE_TABLE_NAMES.filter(name => present.has(name));
  const drop = new Set([...legacy, ...reused]);
  return [...RETIRED_KNOWLEDGE_TABLE_NAMES, ...[...KNOWLEDGE_TABLE_NAMES].reverse()].filter(name => drop.has(name));
}

/** Message for the error an adapter throws on `incompatible-reset-required`. */
export function knowledgePagesResetMessage(reason: string): string {
  return `Knowledge storage needs a reset before this version can use it: ${reason}. Knowledge data has no migration; run \`await storage.stores?.knowledge?.dangerouslyReset()\` to drop the Knowledge tables (Memory tables are untouched).`;
}

/**
 * A list cursor the store cannot decode (malformed, or from another store or version). Defined
 * here so every adapter can throw it on any core version; core re-exports it from
 * `@mastra/core/storage`. Recognise it by `name`.
 * @experimental
 */
export class KnowledgeInvalidCursorError extends Error {
  constructor(readonly cursor: string) {
    super('Invalid Knowledge cursor: this store cannot decode it');
    this.name = 'KnowledgeInvalidCursorError';
  }
}

/**
 * The page-store runtime pieces adapters take from `@mastra/core/storage`. They are loaded through
 * `createKnowledgePagesCoreLoader` instead of static imports so adapters keep loading on cores
 * older than the `knowledge-pages` feature without raising their `@mastra/core` peer floor.
 */
export interface KnowledgePagesCore {
  assertKnowledgePageDescriptionWithinBound(description: string | undefined): void;
  assertKnowledgeNoteTextWithinBound(text: string): void;
  canonicalKnowledgeName(name: string): string;
  knowledgePositionBetween(before?: string, after?: string): string;
  MAX_KNOWLEDGE_MOVE_PAGES: number;
  MAX_KNOWLEDGE_PAGE_DEPTH: number;
  MAX_KNOWLEDGE_PAGE_LIST_LIMIT: number;
  MAX_KNOWLEDGE_PAGE_LINKS: number;
  KnowledgeMoveTooLargeError: new (pageId: string, pages: number) => Error;
  KnowledgePageDepthError: new (pageId: string, limit?: number) => Error;
  KnowledgePageHasChildrenError: new (pageId: string) => Error;
  KnowledgePageKeyConflictError: new (key: string, parentId: string) => Error;
}

const KNOWLEDGE_PAGES_CORE_FUNCTIONS = [
  'assertKnowledgePageDescriptionWithinBound',
  'assertKnowledgeNoteTextWithinBound',
  'canonicalKnowledgeName',
  'knowledgePositionBetween',
  'KnowledgeMoveTooLargeError',
  'KnowledgePageDepthError',
  'KnowledgePageHasChildrenError',
  'KnowledgePageKeyConflictError',
] as const;
const KNOWLEDGE_PAGES_CORE_NUMBERS = [
  'MAX_KNOWLEDGE_MOVE_PAGES',
  'MAX_KNOWLEDGE_PAGE_DEPTH',
  'MAX_KNOWLEDGE_PAGE_LIST_LIMIT',
  'MAX_KNOWLEDGE_PAGE_LINKS',
] as const;

function resolveKnowledgePagesCore(storageModule: unknown): KnowledgePagesCore {
  const module = (typeof storageModule === 'object' && storageModule !== null ? storageModule : {}) as Record<
    string,
    unknown
  >;
  const missing = [
    ...KNOWLEDGE_PAGES_CORE_FUNCTIONS.filter(name => typeof module[name] !== 'function'),
    ...KNOWLEDGE_PAGES_CORE_NUMBERS.filter(name => typeof module[name] !== 'number'),
  ];
  if (missing.length > 0) {
    throw new Error(
      `@mastra/core advertises Knowledge pages without the required storage API (missing ${missing.join(', ')})`,
    );
  }
  return module as unknown as KnowledgePagesCore;
}

/** Loads core's page-store runtime once, after checking core advertises `knowledge-pages`. */
export function createKnowledgePagesCoreLoader(
  features: ReadonlySet<string>,
  loadStorageModule: () => Promise<unknown>,
): () => Promise<KnowledgePagesCore> {
  let core: Promise<KnowledgePagesCore> | undefined;
  return async () => {
    if (!features.has(KNOWLEDGE_PAGES_CORE_FEATURE)) {
      throw new Error(
        `Knowledge requires a @mastra/core release with the "${KNOWLEDGE_PAGES_CORE_FEATURE}" feature. Upgrade @mastra/core to use Knowledge; other storage domains keep working on this version.`,
      );
    }
    core ??= loadStorageModule()
      .then(resolveKnowledgePagesCore)
      .catch(error => {
        core = undefined;
        throw error;
      });
    return core;
  };
}

/** Most words one keyword search uses; every word adds a substring check per page in each store. */
export const KNOWLEDGE_SEARCH_MAX_WORDS = 16;

/**
 * Longest search word, in characters (code points). Every store scans page text for each word, so a
 * longer word only makes that scan slower; no real word or identifier needs more.
 */
export const KNOWLEDGE_SEARCH_MAX_WORD_LENGTH = 128;

/**
 * A keyword search the store refuses, such as one with a word over
 * {@link KNOWLEDGE_SEARCH_MAX_WORD_LENGTH} characters. Recognise it by `name`; adapters bundle their
 * own copy.
 * @experimental
 */
export class KnowledgeInvalidSearchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeInvalidSearchError';
  }
}

/** Chinese, Japanese and Korean letters, written without spaces between words (#32361). */
const CJK_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC]/u;
const CJK_RUNS = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC]+)/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/**
 * Punctuation written with CJK text: CJK symbols (、。「」…), full-width ASCII punctuation (，（）：！？…,
 * leaving full-width letters and digits alone), half-width forms, vertical and small forms, and curly
 * quotes, ellipses and dashes. Between CJK runs it separates words instead of joining them.
 */
const CJK_PUNCTUATION =
  /[\u3000-\u303F\u30FB\uFE10-\uFE1F\uFE30-\uFE4F\uFE50-\uFE6F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65\u2010-\u2027]+/u;

/**
 * The search words in one whitespace-separated piece of a query. A piece with no CJK letters is one
 * word, as typed. In a piece with CJK letters, each run of them becomes its overlapping two-letter
 * pairs (a one-letter run stays one word), since those scripts have no spaces to split words on;
 * the text between runs, such as the `A` in `客户A`, is split on CJK punctuation such as `，` and
 * `（）`, and each part is a word of its own when it holds a letter or digit.
 */
function pieceWords(piece: string): string[] {
  if (!CJK_LETTER.test(piece)) return [piece];
  const words: string[] = [];
  for (const part of piece.split(CJK_RUNS)) {
    if (!part) continue;
    if (!CJK_LETTER.test(part)) {
      for (const word of part.split(CJK_PUNCTUATION)) if (LETTER_OR_DIGIT.test(word)) words.push(word);
      continue;
    }
    const letters = [...part];
    if (letters.length === 1) words.push(part);
    for (let i = 0; i + 1 < letters.length; i++) words.push(letters[i]! + letters[i + 1]!);
  }
  return words;
}

/**
 * Keyword-search words: the query split on whitespace, runs of Chinese, Japanese or Korean letters
 * split into overlapping two-letter pairs, lowercased, deduplicated, keeping the first
 * {@link KNOWLEDGE_SEARCH_MAX_WORDS}. A hit needs at least one of them (as a case-insensitive
 * substring); an empty list means the search returns nothing. Throws
 * {@link KnowledgeInvalidSearchError} for any whitespace-separated piece over
 * {@link KNOWLEDGE_SEARCH_MAX_WORD_LENGTH} characters rather than dropping or cutting it, which would
 * match the wrong pages.
 */
export function knowledgeSearchWords(query: string): string[] {
  const words: string[] = [];
  for (const raw of query.split(/\s+/)) {
    if (!raw) continue;
    // Every piece is checked, even past the 16 words a search uses, so an over-long one is always
    // refused. Count it as typed: lowercasing can lengthen it (İ becomes two code points). UTF-16
    // length is never below the code-point count, so only long pieces pay for the count.
    const length = raw.length > KNOWLEDGE_SEARCH_MAX_WORD_LENGTH ? [...raw].length : raw.length;
    if (length > KNOWLEDGE_SEARCH_MAX_WORD_LENGTH) {
      throw new KnowledgeInvalidSearchError(
        `Knowledge search words can be at most ${KNOWLEDGE_SEARCH_MAX_WORD_LENGTH} characters; one word has ${length}`,
      );
    }
    for (const piece of pieceWords(raw)) {
      if (words.length === KNOWLEDGE_SEARCH_MAX_WORDS) break;
      const word = piece.toLowerCase();
      if (!words.includes(word)) words.push(word);
    }
  }
  return words;
}

/**
 * Points one matched search word earns on a page, by the best field it appears in: name, then
 * description, then body; a note's text counts like a body. They break ties between hits with the
 * same {@link knowledgeSearchTermWeights} score and word count.
 */
export const KNOWLEDGE_SEARCH_WEIGHTS = { name: 3, description: 2, body: 1 } as const;

/**
 * How much one matched search word counts, by how rare it is (r506): the BM25 inverse document
 * frequency `ln(1 + (total - df + 0.5) / (df + 0.5))`, scaled by 1000 and rounded, at least 1.
 * `total` is how many documents the search could return (readable pages and visible notes in its
 * scope) and `df[i]` how many of them contain `words[i]`. Integers so every store sums and orders
 * scores the same way, whether in SQL, MongoDB or JavaScript.
 */
export function knowledgeSearchTermWeights(df: readonly number[], total: number): number[] {
  return df.map(count => Math.max(1, Math.round(1000 * Math.log(1 + (total - count + 0.5) / (count + 0.5)))));
}

/** One page or note hit with the keys {@link compareKnowledgeSearchHits} orders by. */
export interface KnowledgeSearchRank {
  /** 0 for a page whose canonical name contains the whole query, else 1 (always 1 for a note). */
  tier: number;
  /** Sum of the matched words' {@link knowledgeSearchTermWeights}. */
  score: number;
  /** How many query words matched. */
  matched: number;
  /** Sum of the matched words' {@link KNOWLEDGE_SEARCH_WEIGHTS} by field. */
  points: number;
  updatedAt: Date;
  type: 'page' | 'note';
  id: string;
}

/** Compares strings by code point, the order of UTF-8 bytes and of the stores' binary `ORDER BY id`. */
function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(j)!;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  return a.length - i - (b.length - j);
}

/**
 * Keyword-search order, the same for pages and notes so they share one list: whole query in the name
 * first, then highest score (rarer words count more), then most words matched, then most points, then
 * newest, then pages before notes, then id in code point order.
 */
export function compareKnowledgeSearchHits(a: KnowledgeSearchRank, b: KnowledgeSearchRank): number {
  return (
    a.tier - b.tier ||
    b.score - a.score ||
    b.matched - a.matched ||
    b.points - a.points ||
    b.updatedAt.getTime() - a.updatedAt.getTime() ||
    (a.type === b.type ? 0 : a.type === 'page' ? -1 : 1) ||
    compareCodePoints(a.id, b.id)
  );
}

/**
 * Why `key` can't be a Knowledge page key, or undefined when it can. Keys are one path segment:
 * non-empty, with no `/` (path separator), `#` (scope/path separator) or `%` (escape character).
 */
export function knowledgePageKeyProblem(key: string): string | undefined {
  if (!key) return 'Knowledge page key must not be empty';
  if (/[/#%]/.test(key)) return `Knowledge page key "${key}" must not contain "/", "#" or "%"`;
  return undefined;
}

/**
 * Why a database whose text columns can't hold a NUL character refuses `input`, naming the first of
 * `fields` with one, nested values included. PostgreSQL fails such a write without naming the field;
 * SQLite saves it and reads it back without what follows the NUL.
 */
export function knowledgeNulTextProblem<T extends object>(
  input: T,
  fields: readonly (keyof T & string)[],
): string | undefined {
  const holdsNul = (value: unknown): boolean =>
    typeof value === 'string'
      ? value.includes('\u0000')
      : typeof value === 'object' && value !== null && Object.values(value).some(holdsNul);
  const field = fields.find(field => holdsNul(input[field]));
  return (
    field && `Knowledge ${field} contains a NUL character, which this database can't save. Remove it and save again.`
  );
}

/** The caller's text in each batched page write, for {@link knowledgeNulTextProblem}. */
export const KNOWLEDGE_PAGE_WRITE_TEXT_FIELDS = {
  create: ['id', 'name', 'description', 'body', 'key', 'position', 'provenance'],
  update: ['name', 'description', 'body', 'provenance'],
  move: ['key', 'position', 'provenance'],
  delete: ['deletedBy'],
  'add-note': ['id', 'text', 'provenance'],
  'remove-note': ['deletedBy', 'provenance'],
  'replace-links': ['links'],
} as const;

/** {@link knowledgeNulTextProblem} for an importer's saved state, naming the state key. */
export function knowledgeNulStateProblem(state: Record<string, string>): string | undefined {
  const odd = Object.entries(state).find(entry => entry.some(text => text.includes('\u0000')));
  return odd && `Importer state ${JSON.stringify(odd[0])} contains a NUL character, which this database can't save.`;
}

/**
 * The error class for refused Knowledge input: `id` is stable, `message` is for the calling tool.
 * The serialized forms carry the id in place of the message, which can quote references and submitted
 * text. Takes the caller's `MastraError`, so an adapter that bundles this module still throws errors
 * that are `instanceof` the one from `@mastra/core/error`.
 */
export function createKnowledgeInputErrorClass(
  Base: typeof MastraError,
): new (id: `KNOWLEDGE_${Uppercase<string>}`, text: string) => MastraError {
  return class extends Base {
    constructor(id: `KNOWLEDGE_${Uppercase<string>}`, text: string) {
      super({ id, domain: 'TOOL', category: 'USER', text });
    }

    override toJSON() {
      return { ...super.toJSON(), message: this.id };
    }

    override toJSONDetails() {
      return { ...super.toJSONDetails(), message: this.id };
    }
  };
}

/** The fields of a batch page write (core's `KnowledgePageWrite`) the helpers below read. */
type KnowledgeBatchWrite = {
  op: 'create' | 'update' | 'move' | 'delete' | 'add-note' | 'remove-note' | 'replace-links';
  id?: string;
  pageId?: string;
  scopeId?: string;
  expectedVersion?: number;
  deletedBy?: string;
  provenance?: { author: string };
};
type KnowledgeBatchRowWrite = KnowledgeBatchWrite & { op: 'create' | 'update' | 'move' | 'delete'; id: string };

const isRowWrite = (write: KnowledgeBatchWrite): write is KnowledgeBatchRowWrite =>
  write.op === 'create' || write.op === 'update' || write.op === 'move' || write.op === 'delete';

/**
 * Throws unless the batch holds `applyPageWrites`' first rule: at most one create, one move and one
 * delete per page, no create, update or move of a page the batch deletes, and at most one write
 * per note (stores apply note removals before additions, so two writes of one note can't keep
 * input order).
 */
export function assertKnowledgePageWritesBatchable(writes: readonly KnowledgeBatchWrite[]): void {
  const rows = new Map<string, string[]>();
  const notes = new Map<string, string>();
  for (const write of writes) {
    if (isRowWrite(write)) rows.set(write.id, [...(rows.get(write.id) ?? []), write.op]);
    // '' is a valid note id (stores accept it), so compare against undefined, not truthiness.
    if ((write.op === 'add-note' || write.op === 'remove-note') && write.id !== undefined) {
      const seen = notes.get(write.id);
      if (seen !== undefined)
        throw new Error(`Knowledge page writes can't apply ${seen}, ${write.op} to note ${write.id} in one batch`);
      notes.set(write.id, write.op);
    }
  }
  for (const [id, ops] of rows) {
    const count = (op: string) => ops.filter(o => o === op).length;
    if (count('create') > 1 || count('move') > 1 || count('delete') > 1 || (count('delete') === 1 && ops.length > 1)) {
      throw new Error(`Knowledge page writes can't apply ${ops.join(', ')} to page ${id} in one batch`);
    }
  }
}

/**
 * The stored version each versioned write (update, move, delete) must find when a store runs the
 * batch's page-row writes in `order` (which must keep a page's create first and its updates in
 * input order), so the batch ends as the writes would one by one. Null when the writes'
 * `expectedVersion`s aren't consecutive per page: one by one, one of them would conflict.
 */
export function knowledgePageWriteVersions<W extends KnowledgeBatchWrite>(
  writes: readonly W[],
  order: readonly W[],
): Map<W, number> | null {
  const base = new Map<string, number>();
  const count = new Map<string, number>();
  for (const write of writes) {
    if (!isRowWrite(write)) continue;
    const seen = count.get(write.id) ?? 0;
    count.set(write.id, seen + 1);
    if (write.op === 'create') {
      if (seen > 0) return null;
      base.set(write.id, 0);
      continue;
    }
    if (seen === 0) base.set(write.id, write.expectedVersion!);
    else if (write.expectedVersion !== base.get(write.id)! + seen) return null;
  }
  const required = new Map<W, number>();
  const ran = new Map<string, number>();
  for (const write of order) {
    if (!isRowWrite(write)) continue;
    const before = ran.get(write.id) ?? 0;
    ran.set(write.id, before + 1);
    if (write.op !== 'create') required.set(write, base.get(write.id)! + before);
  }
  return required;
}

/**
 * The pages whose `updatedBy` would end wrong when a store runs the batch's page-row writes in
 * `order`: those whose last update or move in input order isn't the last one the store runs. Each
 * comes with the provenance the single writes would leave, for the store to set at the end (it
 * doesn't change the version). Empty unless a page is both moved and updated.
 */
export function knowledgePageWriteLastWriters<W extends KnowledgeBatchWrite>(
  writes: readonly W[],
  order: readonly W[],
): { id: string; provenance: { author: string } }[] {
  const last = (list: readonly W[]) => {
    const found = new Map<string, W>();
    for (const write of list) if (write.op === 'update' || write.op === 'move') found.set(write.id!, write);
    return found;
  };
  const ran = last(order);
  return [...last(writes)]
    .filter(([id, write]) => ran.get(id) !== write)
    .map(([id, write]) => ({ id, provenance: write.provenance! }));
}

/**
 * The pages a batch writes whose sequence page items the single writes would place, once each in
 * input order: created, moved, deleted, and updated with a new name or time. A moved page comes with
 * `from`, its parent before the batch from `formerParents`; the rest with null.
 */
export function knowledgePageWritePlacements(
  writes: readonly (KnowledgeBatchWrite & { name?: string; occurredAt?: Date | null })[],
  formerParents: ReadonlyMap<string, string | null>,
): { pageId: string; from: string | null }[] {
  const placements = new Map<string, string | null>();
  for (const write of writes) {
    const places =
      write.op === 'create' ||
      write.op === 'move' ||
      write.op === 'delete' ||
      (write.op === 'update' && (write.name !== undefined || write.occurredAt !== undefined));
    if (!places) continue;
    const from = write.op === 'move' ? (formerParents.get(write.id!) ?? null) : null;
    placements.set(write.id!, placements.get(write.id!) ?? from);
  }
  return [...placements].map(([pageId, from]) => ({ pageId, from }));
}

/**
 * Thrown by a store's page batch that would change a sequence's page items. Batches don't place
 * pages on a timeline yet, so the batch is rolled back and its caller writes the pages one at a time,
 * which places them.
 */
export class KnowledgePageBatchPlacementError extends Error {
  constructor() {
    super('A page batch that changes a sequence page item is written one page at a time');
    this.name = 'KnowledgePageBatchPlacementError';
  }
}

/** The activity row the single write would log for `write`, or null (`replace-links` logs none). */
export function knowledgePageWriteActivity(write: KnowledgeBatchWrite): {
  action: 'page-created' | 'page-updated' | 'page-moved' | 'page-deleted' | 'note-added' | 'note-removed';
  scopeId: string;
  pageId: string;
  noteId?: string;
  provenance: { author: string };
} | null {
  const page = { scopeId: write.scopeId!, pageId: write.id! };
  switch (write.op) {
    case 'create':
      return { action: 'page-created', ...page, provenance: write.provenance! };
    case 'update':
      return { action: 'page-updated', ...page, provenance: write.provenance! };
    case 'move':
      return { action: 'page-moved', ...page, provenance: write.provenance! };
    case 'delete':
      return { action: 'page-deleted', ...page, provenance: { author: write.deletedBy! } };
    case 'add-note':
      return {
        action: 'note-added',
        scopeId: write.scopeId!,
        pageId: write.pageId!,
        noteId: write.id!,
        provenance: write.provenance!,
      };
    case 'remove-note':
      return {
        action: 'note-removed',
        scopeId: write.scopeId!,
        pageId: write.pageId!,
        noteId: write.id!,
        provenance: write.provenance!,
      };
    case 'replace-links':
      return null;
  }
}

/** Most items one Knowledge item link window read covers. */
export const MAX_KNOWLEDGE_ITEM_LINK_WINDOW_ITEMS = 20;
/** Most edges one Knowledge item link window read returns per direction, over all its items. */
export const MAX_KNOWLEDGE_ITEM_LINK_WINDOW_EDGES = 100;

/** Checks a Knowledge item link read's limit, defaulting to the most a read returns per direction. */
export function knowledgeItemLinkLimit(limit: number | undefined): number {
  const checked = limit ?? MAX_KNOWLEDGE_ITEM_LINK_WINDOW_EDGES;
  if (!Number.isInteger(checked) || checked < 1 || checked > MAX_KNOWLEDGE_ITEM_LINK_WINDOW_EDGES) {
    throw new RangeError(
      `Knowledge item link limit must be a positive integer up to ${MAX_KNOWLEDGE_ITEM_LINK_WINDOW_EDGES}`,
    );
  }
  return checked;
}

/**
 * Checks a Knowledge item link window input and returns the distinct item ids with each one's share of the limit per direction. Adapters call it so they refuse and share alike.
 */
export function knowledgeItemLinkWindowShare(input: { itemIds: string[]; limit?: number }): {
  itemIds: string[];
  share: number;
} {
  const limit = knowledgeItemLinkLimit(input.limit);
  const itemIds = [...new Set(input.itemIds)];
  if (!itemIds.length || itemIds.length > MAX_KNOWLEDGE_ITEM_LINK_WINDOW_ITEMS) {
    throw new RangeError(`Knowledge item link reads take 1 to ${MAX_KNOWLEDGE_ITEM_LINK_WINDOW_ITEMS} items`);
  }
  return { itemIds, share: Math.max(1, Math.floor(limit / itemIds.length)) };
}

/**
 * Orders strings by code point, as SQLite BINARY and Postgres COLLATE "C" do. Plain `<` compares UTF-16
 * units, which puts a surrogate pair (U+10000 and up) before U+E000–U+FFFF.
 */
function byCodePoint(x: string, y: string): number {
  const length = Math.min(x.length, y.length);
  for (let i = 0; i < length; i++) {
    let a = x.charCodeAt(i);
    let b = y.charCodeAt(i);
    if (a === b) continue;
    if (a >= 0xd800 && b >= 0xd800) {
      // Lift surrogates above U+E000–U+FFFF and lower that range under them.
      a = a >= 0xe000 ? a - 0x800 : a + 0x2000;
      b = b >= 0xe000 ? b - 0x800 : b + 0x2000;
    }
    return a - b;
  }
  return x.length - y.length;
}

/** Orders link ends as a Knowledge item link window does: by page id, then item id, page first. */
export function compareKnowledgeItemLinkEnds(
  a: { pageId: string; itemId: string | null },
  b: { pageId: string; itemId: string | null },
): number {
  return (
    byCodePoint(a.pageId, b.pageId) ||
    (a.itemId === null ? (b.itemId === null ? 0 : -1) : b.itemId === null ? 1 : byCodePoint(a.itemId, b.itemId))
  );
}

// Keep the adapter-side guard structural so older cores can still read ordinary pages.
interface StoredPageFacts {
  schema?: string;
  type?: string;
  properties?: Record<string, unknown>;
  requireStrictPages?: boolean;
  schemaBinding?: { fingerprint: string; strict: boolean; revision?: string };
}
/** True for a record a collection that requires strict pages takes. */
export function isStrictPageRecord(record: StoredPageFacts | undefined): boolean {
  return !!(record?.schemaBinding?.strict && record.schemaBinding.revision && record.type);
}
export function checkPageRecordPlacement(
  record: StoredPageFacts | undefined,
  parent?: StoredPageFacts,
  current?: StoredPageFacts,
  rewrite = false,
) {
  if (rewrite && (!current?.schemaBinding || !record?.schemaBinding || !record.properties))
    throw new Error('A rewrite needs two bound records and complete properties.');
  if (
    current &&
    ((current.schemaBinding && !record) ||
      (record &&
        (record.requireStrictPages !== current.requireStrictPages ||
          record.schema !== current.schema ||
          (!rewrite &&
            (record.type !== current.type ||
              record.schemaBinding?.fingerprint !== current.schemaBinding?.fingerprint)))))
  )
    throw new Error('Page record must preserve the validated binding and collection policy.');
  if (parent?.requireStrictPages && !isStrictPageRecord(record))
    throw new Error('This collection requires a strict page schema with a reviewed revision.');
}
export function checkPageRecordMerge(...pages: StoredPageFacts[]) {
  if (
    pages.some(
      page =>
        page.schema !== undefined ||
        page.type !== undefined ||
        page.properties !== undefined ||
        page.requireStrictPages !== undefined,
    )
  )
    throw new Error('Cannot merge structured pages or strict collections.');
}

/** Match literal keys, without treating absent properties as JSON null. */
export function matchesKnowledgeProperties(
  properties: Record<string, unknown> | null | undefined,
  filter: Record<string, string | number | boolean | null> | undefined,
) {
  return (
    !filter ||
    Object.keys(filter).every(
      key => properties != null && Object.hasOwn(properties, key) && properties[key] === filter[key],
    )
  );
}
