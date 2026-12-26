import {
  INDEX_MANIFEST,
  checkIndexRequest,
  commitIndexBatch,
  indexRecords,
  orderIndexRecords,
  assertKnowledgePageWritesBatchable,
  createKnowledgePagesCoreLoader,
  createKnowledgeInputErrorClass,
  KNOWLEDGE_PAGE_WRITE_TEXT_FIELDS as TEXT_FIELDS,
  knowledgeNulTextProblem,
  knowledgePageKeyProblem,
  knowledgePageWriteActivity,
  knowledgePageWritePlacements,
  KnowledgePageBatchPlacementError,
  knowledgePageWriteLastWriters,
  knowledgePageWriteVersions,
  compareKnowledgeSearchHits,
  KNOWLEDGE_SEARCH_WEIGHTS,
  knowledgeSearchTermWeights,
  knowledgeSearchWords,
  KnowledgeInvalidCursorError,
  TABLE_KNOWLEDGE_PAGES_STATE,
  compareKnowledgeItemLinkEnds,
  knowledgeItemLinkLimit,
  knowledgeItemLinkWindowShare,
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
  KnowledgeItemLinkEdge,
  KnowledgeItemLinkEnd,
  KnowledgeItemLinkWindowItem,
  CreateKnowledgePageInput,
  KnowledgeNote,
  KnowledgeNoteListOutput,
  KnowledgePage,
  KnowledgePageActivityAction,
  KnowledgePageActivityInput,
  KnowledgePageActivityPage,
  KnowledgePageActivityEvent,
  KnowledgePageListOutput,
  KnowledgePageSearchHit,
  KnowledgePageStore,
  KnowledgePageWrite,
  KnowledgeListedPin,
  KnowledgeScopeDeclarationCount,
  KnowledgeScopeDeclarationRename,
  KnowledgePin,
  KnowledgePinKind,
  KnowledgeProvenance,
  KnowledgeReadScope,
  MaterializeKnowledgeScopeInput,
  MaterializeKnowledgeScopeResult,
  MergeKnowledgePagesInput,
  MoveKnowledgePageInput,
  SearchKnowledgePagesInput,
  UpdateKnowledgePageInput,
} from '@mastra/core/storage';
import type { SqliteInValue as InValue, SqliteResultSet as ResultSet } from '../../db/client';
import { KNOWLEDGE_PAGE_FILLS_DDL } from './importers';

const KnowledgeToolInputError = createKnowledgeInputErrorClass(MastraError);

const refuseNulText = <T extends object>(input: T, fields: readonly (keyof T & string)[]) => {
  const problem = knowledgeNulTextProblem(input, fields);
  if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_TEXT_INVALID', problem);
};
const refuseNulWrites = (writes: KnowledgePageWrite[]) => {
  for (const write of writes) refuseNulText(write as Record<string, unknown>, TEXT_FIELDS[write.op]);
};
const loadPagesCore = createKnowledgePagesCoreLoader(coreFeatures, () => import('@mastra/core/storage'));
const assertKnowledgePageDescriptionWithinBound = async (description: string | undefined) =>
  (await loadPagesCore()).assertKnowledgePageDescriptionWithinBound(description);
const assertKnowledgeNoteTextWithinBound = async (text: string) =>
  (await loadPagesCore()).assertKnowledgeNoteTextWithinBound(text);

export interface PageExecutor {
  execute(statement: string | { sql: string; args?: InValue[] }): Promise<ResultSet>;
}

/** Runs `operation` in one write transaction. */
export type PageTransaction = <T>(operation: (tx: PageExecutor) => Promise<T>) => Promise<T>;

/** Whether a batch's written pages include one a sequence places; see `LibSQLKnowledgeSequences.pagesPlaced`. */
export type PagesPlaced = (tx: PageExecutor, placements: { pageId: string; from: string | null }[]) => Promise<boolean>;

/** Called after a page write that can change its sequence item: `from` is the page's parent before it. */
export type PagePlaced = (
  tx: PageExecutor,
  pageId: string,
  from: string | null,
  options?: { reposition?: boolean; actor?: string },
) => Promise<void>;

export const KNOWLEDGE_PAGE_TABLES = {
  pages: 'mastra_knowledge_pages',
  notes: 'mastra_knowledge_notes',
  stamps: 'mastra_knowledge_note_stamps',
  mentions: 'mastra_knowledge_mentions',
  pins: 'mastra_knowledge_pins',
  pinAudiences: 'mastra_knowledge_pin_audiences',
  activity: 'mastra_knowledge_activity',
  routes: 'mastra_knowledge_page_routes',
  coordination: 'mastra_knowledge_coordination',
  links: 'mastra_knowledge_page_links',
} as const;

const T = KNOWLEDGE_PAGE_TABLES;

export const pageRecordProbe = `SELECT 1 FROM "${T.pages}" WHERE pageRecord IS NOT NULL LIMIT 1`;

function pinsTableDDL(name: string): string {
  return `CREATE TABLE IF NOT EXISTS "${name}" (
    id TEXT PRIMARY KEY,
    pageId TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'page',
    depth INTEGER,
    audience TEXT NOT NULL,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    UNIQUE (pageId, kind)
  )`;
}

/**
 * Pins tables from before pin kinds kept one pin per page (`pageId UNIQUE`). SQLite can't drop that
 * constraint in place, so the table is rebuilt with every existing pin as a `page` pin. Run after
 * {@link KNOWLEDGE_PAGE_DDL}, in the same transaction; a no-op once `kind` exists.
 */
export async function upgradeKnowledgePinKinds(tx: PageExecutor): Promise<void> {
  const columns = await tx.execute(`SELECT name FROM pragma_table_info('${T.pins}')`);
  if (columns.rows.some(row => String(row.name) === 'kind')) return;
  const next = `${T.pins}_kinds`;
  await tx.execute(`DROP TABLE IF EXISTS "${next}"`);
  await tx.execute(pinsTableDDL(next));
  await tx.execute(
    `INSERT INTO "${next}" (id, pageId, kind, audience, createdBy, createdAt, updatedAt) SELECT id, pageId, 'page', audience, createdBy, createdAt, updatedAt FROM "${T.pins}"`,
  );
  await tx.execute(`DROP TABLE "${T.pins}"`);
  await tx.execute(`ALTER TABLE "${next}" RENAME TO "${T.pins}"`);
}

/**
 * Activity tables from before feed positions have no `seq`. Adds it, numbers existing events in
 * createdAt order, and indexes it. Also gives the feed its incarnation id. Run after
 * {@link KNOWLEDGE_PAGE_DDL} and the state row's insert, in the same transaction; idempotent.
 */
/**
 * Link tables from before item targets get a nullable `toItemId`: an `<page>@<item>` link written
 * earlier names only its timeline page until its source is next written or reindexed. Then each gets
 * the index a link window reads one item's incoming links by. Run after the DDL that creates `table`,
 * in the same transaction; idempotent.
 */
export async function upgradeKnowledgeLinkItemTargets(tx: PageExecutor, table: string): Promise<void> {
  const columns = await tx.execute(`SELECT name FROM pragma_table_info('${table}')`);
  if (!columns.rows.some(row => String(row.name) === 'toItemId')) {
    await tx.execute(`ALTER TABLE "${table}" ADD COLUMN toItemId TEXT`);
  }
  await tx.execute(
    `CREATE INDEX IF NOT EXISTS "idx_${table}_to_item" ON "${table}" (toPageId, toItemId) WHERE toItemId IS NOT NULL`,
  );
}

/** Page tables from before page times get a nullable `occurredAt`; older pages have none. Idempotent. */
export async function upgradeKnowledgePageTimes(tx: PageExecutor): Promise<void> {
  const columns = await tx.execute(`SELECT name FROM pragma_table_info('${T.pages}')`);
  if (!columns.rows.some(row => String(row.name) === 'pageRecord'))
    await tx.execute(`ALTER TABLE "${T.pages}" ADD COLUMN pageRecord TEXT`);
  await tx.execute(`CREATE INDEX IF NOT EXISTS idx_kpages_record ON "${T.pages}" (id) WHERE pageRecord IS NOT NULL`);
  if (!columns.rows.some(row => String(row.name) === 'occurredAt')) {
    await tx.execute(`ALTER TABLE "${T.pages}" ADD COLUMN occurredAt TEXT`);
  }
}

export async function upgradeKnowledgeNoteRecord(tx: PageExecutor): Promise<void> {
  const notes = await tx.execute(`SELECT name FROM pragma_table_info('${T.notes}')`);
  if (!notes.rows.some(row => String(row.name) === 'noteRecord')) {
    await tx.execute(`ALTER TABLE "${T.notes}" ADD COLUMN noteRecord TEXT`);
  }
}

export async function upgradeKnowledgeActivityFeed(tx: PageExecutor): Promise<void> {
  const columns = await tx.execute(`SELECT name FROM pragma_table_info('${T.activity}')`);
  if (!columns.rows.some(row => String(row.name) === 'seq')) {
    await tx.execute(`ALTER TABLE "${T.activity}" ADD COLUMN seq INTEGER`);
    await tx.execute(
      `UPDATE "${T.activity}" SET seq = o.rank FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY createdAt, id) AS rank FROM "${T.activity}") AS o WHERE o.id = "${T.activity}".id`,
    );
  }
  const state = await tx.execute(`SELECT name FROM pragma_table_info('${TABLE_KNOWLEDGE_PAGES_STATE}')`);
  if (!state.rows.some(row => String(row.name) === 'activityIncarnation')) {
    await tx.execute(`ALTER TABLE "${TABLE_KNOWLEDGE_PAGES_STATE}" ADD COLUMN activityIncarnation TEXT`);
  }
  await tx.execute(
    `UPDATE "${TABLE_KNOWLEDGE_PAGES_STATE}" SET activityIncarnation = ${NEW_INCARNATION} WHERE id = 'knowledge' AND activityIncarnation IS NULL`,
  );
  await tx.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_kactivity_seq ON "${T.activity}" (seq)`);
  // A writer from before feed positions inserts without seq. Number its event in the same write
  // transaction, so it still lands in commit order instead of staying invisible to oldest-first reads.
  await tx.execute(
    `CREATE TRIGGER IF NOT EXISTS trg_kactivity_seq AFTER INSERT ON "${T.activity}" WHEN NEW.seq IS NULL BEGIN UPDATE "${T.activity}" SET seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM "${T.activity}") WHERE rowid = NEW.rowid; END`,
  );
}

/** SQL for a fresh feed incarnation id: 32 random hex digits. */
const NEW_INCARNATION = 'lower(hex(randomblob(16)))';
const FEED_INCARNATION = `(SELECT activityIncarnation FROM "${TABLE_KNOWLEDGE_PAGES_STATE}" WHERE id = 'knowledge')`;

/** An oldest-first feed position: `<incarnation>:<seq>`. */
function parseActivityPosition(position: string): { incarnation: string; seq: number } {
  const match = /^([0-9a-f]{32}):(\d{1,16})$/.exec(position);
  if (match) {
    const seq = Number(match[2]);
    if (Number.isSafeInteger(seq)) return { incarnation: match[1]!, seq };
  }
  throw new RangeError('Knowledge activity position is not one this store issued');
}

/**
 * Explains an empty read after a position from the read's own row of feed state: refuses one from
 * another incarnation of the feed (cleared or rebased since), or one past the highest `seq` (an
 * older copy of the file restored).
 */
function checkActivityPosition(after: { incarnation: string; seq: number }, feed: Row | undefined): void {
  if (feed?.feedIncarnation !== after.incarnation) {
    throw new RangeError(
      'Knowledge activity position is from before the feed was cleared or rebased (after a database restore); restart from since',
    );
  }
  if (after.seq > Number(feed.maxSeq)) {
    throw new RangeError(
      'Knowledge activity position is ahead of this feed. On an embedded replica that is behind, retry after it syncs. If an older copy of the database was restored, or the app moved to a copy that was behind, run rebaseActivityFeed() once and restart from since',
    );
  }
}

/** DDL for the schema-4 page tables, in creation order. Every statement is idempotent. */
export const KNOWLEDGE_PAGE_DDL: string[] = [
  ...KNOWLEDGE_PAGE_FILLS_DDL,
  `CREATE TABLE IF NOT EXISTS "mastra_knowledge_access_state" (
    id TEXT PRIMARY KEY,
    schemaVersion INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${INDEX_MANIFEST} (
      ns TEXT NOT NULL,
      record_key TEXT NOT NULL,
      payload TEXT NOT NULL,
      revision TEXT NOT NULL,
      PRIMARY KEY(ns,record_key)
    )`,
  `CREATE TABLE IF NOT EXISTS "${T.pages}" (
    id TEXT PRIMARY KEY,
    scopeId TEXT NOT NULL,
    isScope INTEGER NOT NULL,
    address TEXT,
    declaration TEXT,
    key TEXT,
    parentId TEXT,
    position TEXT NOT NULL,
    path TEXT NOT NULL,
    depth INTEGER NOT NULL,
    name TEXT NOT NULL,
    canonicalName TEXT NOT NULL,
    description TEXT,
    body TEXT,
    version INTEGER NOT NULL,
    mergedInto TEXT,
    createdBy TEXT NOT NULL,
    updatedBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    deletedAt TEXT,
    deletedBy TEXT,
    pageRecord TEXT,
    occurredAt TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_kpages_address ON "${T.pages}" (address) WHERE isScope = 1`,
  `DROP INDEX IF EXISTS idx_kpages_key`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_kpages_parent_key ON "${T.pages}" (parentId, key) WHERE key IS NOT NULL AND deletedAt IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_kpages_scope ON "${T.pages}" (scopeId)`,
  `CREATE INDEX IF NOT EXISTS idx_kpages_parent ON "${T.pages}" (parentId, position, id)`,
  `CREATE INDEX IF NOT EXISTS idx_kpages_path ON "${T.pages}" (path)`,
  `CREATE INDEX IF NOT EXISTS idx_kpages_declaration_parent ON "${T.pages}" (declaration, parentId) WHERE isScope = 1`,
  `CREATE INDEX IF NOT EXISTS idx_kpages_canonical ON "${T.pages}" (canonicalName)`,
  `CREATE TABLE IF NOT EXISTS "${T.notes}" (
    id TEXT PRIMARY KEY,
    pageId TEXT NOT NULL,
    text TEXT NOT NULL,
    "when" TEXT,
    provenance TEXT NOT NULL,
    version INTEGER NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    deletedAt TEXT,
    deletedBy TEXT,
    noteRecord TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_knotes_page ON "${T.notes}" (pageId, createdAt, id)`,
  `CREATE TABLE IF NOT EXISTS "${T.stamps}" (
    noteId TEXT NOT NULL,
    scopeId TEXT NOT NULL,
    PRIMARY KEY (noteId, scopeId)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_kstamps_scope ON "${T.stamps}" (scopeId)`,
  `CREATE TABLE IF NOT EXISTS "${T.mentions}" (
    noteId TEXT NOT NULL,
    pageId TEXT NOT NULL,
    PRIMARY KEY (noteId, pageId)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_kmentions_page ON "${T.mentions}" (pageId)`,
  pinsTableDDL(T.pins),
  `CREATE TABLE IF NOT EXISTS "${T.pinAudiences}" (
    pinId TEXT NOT NULL,
    audience TEXT NOT NULL,
    PRIMARY KEY (audience, pinId)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_kpin_audiences_pin ON "${T.pinAudiences}" (pinId)`,
  // Pins created before the audience index existed.
  `INSERT OR IGNORE INTO "${T.pinAudiences}" (audience, pinId) SELECT j.value, pin.id FROM "${T.pins}" pin, json_each(pin.audience) j`,
  `CREATE TABLE IF NOT EXISTS "${T.activity}" (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    scopeId TEXT NOT NULL,
    pageId TEXT NOT NULL,
    noteId TEXT,
    provenance TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    seq INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_kactivity_page ON "${T.activity}" (pageId, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_kactivity_created ON "${T.activity}" (createdAt DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS "${T.coordination}" (id TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS "${T.routes}" (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL)`,
  // Outgoing body `[[links]]` per page; an unresolved link keeps its ref with a null target.
  `CREATE TABLE IF NOT EXISTS "${T.links}" (
    fromPageId TEXT NOT NULL,
    ref TEXT NOT NULL,
    toPageId TEXT,
    toItemId TEXT,
    count INTEGER NOT NULL,
    PRIMARY KEY (fromPageId, ref)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_klinks_to ON "${T.links}" (toPageId) WHERE toPageId IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_klinks_ref ON "${T.links}" (ref) WHERE toPageId IS NULL`,
];

type Row = Record<string, unknown>;

function str(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function date(value: unknown): Date | undefined {
  return value === null || value === undefined ? undefined : new Date(String(value));
}

function provenance(raw: unknown): KnowledgeProvenance {
  return JSON.parse(String(raw)) as KnowledgeProvenance;
}

function pageFilter(properties: SearchKnowledgePagesInput['properties'], args: InValue[]) {
  if (!properties) return '';
  const json = JSON.stringify(properties);
  args.push(json);
  return ` AND NOT EXISTS (SELECT 1 FROM json_each(?) f WHERE NOT EXISTS (
    SELECT 1 FROM json_each(p.pageRecord,'$.properties') v WHERE v.key = f.key AND v.atom IS f.atom
    AND (v.type = f.type OR (v.type IN ('integer','real') AND f.type IN ('integer','real')))
  ))`;
}

function toPage(row: Row): KnowledgePage {
  return {
    ...(row.pageRecord == null ? {} : JSON.parse(String(row.pageRecord))),
    id: String(row.id),
    scopeId: String(row.scopeId),
    parentId: str(row.parentId) ?? null,
    isScope: Number(row.isScope) === 1,
    ...(row.address !== null && row.address !== undefined ? { address: String(row.address) } : {}),
    ...(row.declaration !== null && row.declaration !== undefined ? { declaration: String(row.declaration) } : {}),
    ...(row.key !== null && row.key !== undefined ? { key: String(row.key) } : {}),
    position: String(row.position),
    name: String(row.name),
    ...(row.description !== null && row.description !== undefined ? { description: String(row.description) } : {}),
    ...(row.body !== null && row.body !== undefined ? { body: String(row.body) } : {}),
    version: Number(row.version),
    ...(row.mergedInto !== null && row.mergedInto !== undefined ? { mergedInto: String(row.mergedInto) } : {}),
    createdBy: provenance(row.createdBy),
    updatedBy: provenance(row.updatedBy),
    createdAt: new Date(String(row.createdAt)),
    updatedAt: new Date(String(row.updatedAt)),
    ...(row.occurredAt ? { occurredAt: new Date(String(row.occurredAt)) } : {}),
    ...(row.deletedAt ? { deletedAt: new Date(String(row.deletedAt)) } : {}),
    ...(row.deletedBy ? { deletedBy: String(row.deletedBy) } : {}),
  };
}

function toNote(row: Row, stamps: string[], mentions: string[]): KnowledgeNote {
  const when = date(row.when);
  return {
    id: String(row.id),
    pageId: String(row.pageId),
    text: String(row.text),
    ...(when ? { when } : {}),
    stampScopeIds: stamps,
    mentions,
    provenance: provenance(row.provenance),
    version: Number(row.version),
    createdAt: new Date(String(row.createdAt)),
    updatedAt: new Date(String(row.updatedAt)),
    ...(row.deletedAt ? { deletedAt: new Date(String(row.deletedAt)) } : {}),
    ...(row.deletedBy ? { deletedBy: String(row.deletedBy) } : {}),
  };
}

function toPin(row: Row): KnowledgePin {
  return {
    id: String(row.id),
    pageId: String(row.pageId),
    kind: String(row.kind) as KnowledgePinKind,
    ...(row.depth !== null && row.depth !== undefined ? { depth: Number(row.depth) } : {}),
    audience: JSON.parse(String(row.audience)) as string[],
    createdBy: String(row.createdBy),
    createdAt: new Date(String(row.createdAt)),
    updatedAt: new Date(String(row.updatedAt)),
  };
}

function toListedPin(row: Row): KnowledgeListedPin {
  return { ...toPin(row), pageName: String(row.pageName) };
}

function limitOf(limit: number | undefined, max: number): number {
  return Math.max(1, Math.min(limit ?? max, max));
}

function encodeCursor(value: unknown[]): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decodeCursor(cursor: string | undefined, length: number): string[] | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && parsed.length === length && parsed.every(item => typeof item === 'string')) {
      return parsed as string[];
    }
  } catch {
    // fall through
  }
  throw new KnowledgeInvalidCursorError(cursor);
}

export function escapeLike(value: string): string {
  return value.replace(/[=%_]/g, match => `=${match}`);
}

let capitalsByLower: Map<string, string> | undefined;

/**
 * For each lowercase letter, the non-ASCII characters JavaScript lowercases to it (á ← Á,
 * в ← В, k ← the Kelvin sign…). SQLite's `lower()` changes ASCII letters only. Cased scripts all
 * sit below U+20000. İ lowercases to two characters and is handled in {@link knowledgeSearchGlobs}.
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
const MAX_DOTTED_I_VARIANTS = 8;
/** How far down a folder read walks: deeper than any store lets pages nest. */
const MAX_FOLDER_DEPTH = 100;

function needsDottedIFold(word: string): boolean {
  return (word.match(/i\u0307/g)?.length ?? 0) > 3;
}

/** One GLOB pattern piece matching `char`, or any stored character that lowercases to it. */
function globChar(char: string, extra = ''): string {
  const set = (nonAsciiCapitalsByLower().get(char) ?? '') + extra;
  if (set) return `[${char}${set}]`;
  return '*?['.includes(char) ? `[${char}]` : char;
}

/**
 * GLOB patterns, to test against `lower(column)`, that together match where JavaScript's
 * `column.toLowerCase().includes(word)` does (#31774), for a word already lowercased in JavaScript.
 * `lower()` folds ASCII; each word letter that a non-ASCII capital lowercases to becomes a class
 * such as `[áÁ]`. Patterns are bound as parameters, so the SQL stays the same size whatever the
 * query's script. İ lowercases to i plus a combining dot, so a word holding that pair, starting
 * with the dot or ending in i gets patterns where the stored İ stands for it. Above three pairs,
 * match one pattern against a column with stored İ expanded to i + dot instead of dropping variants.
 */
export function knowledgeSearchGlobs(word: string): string[] {
  const chars = [...word];
  if (needsDottedIFold(word)) return [`*${chars.map(char => globChar(char)).join('')}*`];
  const patterns: string[] = [];
  const pending = [{ at: 0, prefix: '' }];
  while (pending.length && patterns.length < MAX_DOTTED_I_VARIANTS) {
    let { at, prefix } = pending.pop()!;
    while (at < chars.length) {
      const char = chars[at]!;
      const last = at === chars.length - 1;
      if (char === 'i' && chars[at + 1] === COMBINING_DOT) {
        pending.push({ at: at + 1, prefix: prefix + globChar('i') });
        prefix += DOTTED_CAPITAL_I;
        at += 2;
        continue;
      }
      const takesDottedI = (char === COMBINING_DOT && at === 0) || (char === 'i' && last);
      prefix += globChar(char, takesDottedI ? DOTTED_CAPITAL_I : '');
      at++;
    }
    patterns.push(`*${prefix}*`);
  }
  return patterns;
}

interface Fragment {
  sql: string;
  args: InValue[];
}

/**
 * A string above every string that starts with `prefix`, comparing by code point (which is also
 * UTF-8 byte order, so it matches SQLite's BINARY collation). `column >= prefix AND column < bound`
 * is an exact, case-sensitive prefix match that an index range scan can serve, where
 * `substr(column, 1, length(prefix)) = prefix` cannot. When the last code point cannot be raised
 * (an empty prefix, or one made only of U+10FFFF), the bound is the prefix plus more U+10FFFF than
 * any stored column can hold.
 */
function prefixUpperBound(prefix: string): string {
  const points = Array.from(prefix);
  while (points.length > 0) {
    const last = points.pop()!.codePointAt(0)!;
    if (last < 0x10ffff) {
      const next = last === 0xd7ff ? 0xe000 : last + 1;
      return points.join('') + String.fromCodePoint(next);
    }
  }
  return prefix + '\u{10FFFF}'.repeat(4096);
}

/** `column` starts with `prefix`, as an index-friendly range. */
function prefixRange(column: string, prefix: string): Fragment {
  return { sql: `(${column} >= ? AND ${column} < ?)`, args: [prefix, prefixUpperBound(prefix)] };
}

/**
 * The readable scope page ids as a subquery. The caller's addresses, prefixes and children go in as
 * JSON arrays so a large read scope never hits a bind-parameter limit. Each kind is its own index
 * lookup (address equality, address range for a prefix, `(declaration, parentId)` for children),
 * unioned, so the cost follows the caller's reach rather than the number of scopes in the store.
 */
/** An item is readable when unstamped, or when `read` reads one of its live stamp scopes. */
export function stampReadable(alias: string, read: KnowledgeReadScope): Fragment {
  if (read === 'all') return { sql: 'TRUE', args: [] };
  const scopes = readableScopes(read);
  return {
    sql: `(${alias}.stampScopeIds IS NULL OR EXISTS (SELECT 1 FROM json_each(${alias}.stampScopeIds) st JOIN "${T.pages}" sp ON sp.id = st.value AND sp.isScope = 1 AND sp.deletedAt IS NULL WHERE sp.id IN (${scopes.sql})))`,
    args: scopes.args,
  };
}

/**
 * Item `alias` is unstamped, or one of its stamps is a scope readable under `read`, matched by the
 * same scope rules as pages; and its type isn't hidden in its sequence's home scope.
 */
export function itemReadable(alias: string, read: KnowledgeReadScope): Fragment {
  const stamped = stampReadable(alias, read);
  if (read !== 'all' && read.visiblePageIds) {
    stamped.sql += ` AND (${alias}.pageId IS NULL OR ${alias}.pageId IN (SELECT value FROM json_each(?)))`;
    stamped.args.push(jsonList(read.visiblePageIds));
  }
  const hidden = typeHidden(alias, read);
  return hidden ? { sql: `${stamped.sql} AND NOT ${hidden.sql}`, args: [...stamped.args, ...hidden.args] } : stamped;
}

/**
 * True when item `alias`'s type is hidden in the home scope of sequence `sequence` (a SQL
 * expression, default the item's own) by the read's `hiddenItemTypes`, or null when the read hides
 * no type. Untyped items are never hidden. Same matching as `knowledgeItemTypeHidden`: exact and
 * case-sensitive, prefixes by leading substring. The hidden types depend only on the home scope.
 */
export function typeHidden(alias: string, read: KnowledgeReadScope, sequence = `${alias}.sequenceId`): Fragment | null {
  if (read === 'all' || !read.hiddenItemTypes?.length) return null;
  return {
    sql: `(${alias}.type IS NOT NULL AND ${alias}.type IN (SELECT tv.value FROM "${T.pages}" hp JOIN "${T.pages}" hs ON hs.id = hp.scopeId JOIN json_each(?) h JOIN json_each(h.value, '$.types') tv WHERE hp.id = ${sequence} AND json_extract(h.value, '$.declaration') = hs.declaration AND (json_type(h.value, '$.only') IS NULL OR hs.address IN (SELECT value FROM json_each(h.value, '$.only'))) AND NOT (COALESCE(hs.address IN (SELECT value FROM json_each(h.value, '$.except.addresses')), 0) OR EXISTS (SELECT 1 FROM json_each(h.value, '$.except.prefixes') x WHERE substr(hs.address, 1, length(x.value)) = x.value) OR COALESCE(hs.parentId IN (SELECT value FROM json_each(h.value, '$.except.parentIds')), 0))))`,
    args: [JSON.stringify(read.hiddenItemTypes)],
  };
}

export function readableScopes(read: KnowledgeReadScope): Fragment {
  if (read === 'all') return { sql: `SELECT id FROM "${T.pages}" WHERE isScope = 1`, args: [] };
  const parts: string[] = [];
  const args: InValue[] = [];
  if (read.addresses.length > 0) {
    parts.push(`SELECT id FROM "${T.pages}" WHERE isScope = 1 AND address IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(read.addresses));
  }
  if (read.prefixes.length > 0) {
    parts.push(
      `SELECT sp.id FROM json_each(?) j CROSS JOIN "${T.pages}" sp ON sp.isScope = 1 AND sp.address >= json_extract(j.value, '$.lo') AND sp.address < json_extract(j.value, '$.hi') AND +sp.declaration = json_extract(j.value, '$.declaration')`,
    );
    args.push(
      JSON.stringify(
        read.prefixes.map(entry => ({
          declaration: entry.declaration,
          lo: entry.prefix,
          hi: prefixUpperBound(entry.prefix),
        })),
      ),
    );
  }
  if (read.children.length > 0) {
    parts.push(
      `SELECT sp.id FROM json_each(?) j CROSS JOIN "${T.pages}" sp ON sp.isScope = 1 AND sp.address IS NOT NULL AND sp.deletedAt IS NULL AND sp.declaration = json_extract(j.value, '$.declaration') AND sp.parentId IS json_extract(j.value, '$.parentId')`,
    );
    args.push(JSON.stringify(read.children));
  }
  if (parts.length === 0) return { sql: `SELECT id FROM "${T.pages}" WHERE 0`, args: [] };
  return { sql: parts.join(' UNION '), args };
}

/** `alias.scopeId` is readable. */
export function pageReadable(alias: string, read: KnowledgeReadScope): Fragment {
  const scopes = readableScopes(read);
  const visible = read !== 'all' && read.visiblePageIds;
  return {
    sql: `${alias}.scopeId IN (${scopes.sql})${visible ? ` AND (${alias}.isScope = 1 OR ${alias}.id IN (SELECT value FROM json_each(?)))` : ''}`,
    args: visible ? [...scopes.args, jsonList(visible)] : scopes.args,
  };
}

/**
 * Note `alias` is visible: its page's scope is readable, a stamp is readable, and every resolved
 * mention's page sits in a readable scope.
 */
function noteReadable(alias: string, read: KnowledgeReadScope): Fragment {
  const scopes = readableScopes(read);
  const parent = pageReadable('vp', read);
  const mentioned = pageReadable('vmp', read);
  return {
    sql: `EXISTS (SELECT 1 FROM "${T.pages}" vp WHERE vp.id = ${alias}.pageId AND ${parent.sql})
      AND EXISTS (SELECT 1 FROM "${T.stamps}" vs WHERE vs.noteId = ${alias}.id AND vs.scopeId IN (${scopes.sql}))
      AND NOT EXISTS (SELECT 1 FROM "${T.mentions}" vm JOIN "${T.pages}" vmp ON vmp.id = vm.pageId WHERE vm.noteId = ${alias}.id AND NOT (${mentioned.sql}))`,
    args: [...parent.args, ...scopes.args, ...mentioned.args],
  };
}

function jsonList(values: string[]): string {
  return JSON.stringify(values);
}

/** Told about page writes that end a page's wait for its imported text, inside their transaction. */
export interface PageFillHooks {
  /** The pages' text was written, even if it reads the same. */
  textSaved(tx: PageExecutor, pageIds: string[]): Promise<void>;
  /** The pages were deleted. */
  pagesDeleted(tx: PageExecutor, pageIds: string[]): Promise<void>;
}

export class LibSQLKnowledgePages implements KnowledgePageStore {
  readonly #pageDepth: number;
  readonly #read: PageExecutor;
  readonly #transaction: PageTransaction;
  /** Keeps sequence page items in step with a child page, in the page's write transaction. */
  readonly #placed?: PagePlaced;
  readonly #pagesPlaced?: PagesPlaced;
  readonly #fills?: PageFillHooks;
  /** The sequence item tables, when sequences are on: item body links count as body links from their sequence page. */
  readonly #itemLinks?: { links: string; items: string; sequences: string };

  constructor(config: {
    pageDepth?: number;
    read: PageExecutor;
    transaction: PageTransaction;
    placed?: PagePlaced;
    pagesPlaced?: PagesPlaced;
    fills?: PageFillHooks;
    itemLinks?: { links: string; items: string; sequences: string };
  }) {
    this.#pageDepth = config.pageDepth ?? 10;
    this.#read = config.read;
    this.#transaction = config.transaction;
    this.#placed = config.placed;
    this.#pagesPlaced = config.pagesPlaced;
    this.#fills = config.fills;
    this.#itemLinks = config.itemLinks;
  }

  #manifest(client: PageExecutor) {
    const table = INDEX_MANIFEST;
    const run = async (sql: string, args: string[]) => (await client.execute({ sql, args })).rows;
    const select = `SELECT record_key,payload,revision FROM ${table} WHERE ns=? AND`;
    const read = async ({ namespace, keys }: KnowledgeIndexRead) => {
      if (!keys.length) return [];
      const placeholders = keys.map(() => '?').join(',');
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
            `${select} record_key >= ? AND record_key < ? AND record_key > ? ORDER BY record_key LIMIT ${input.limit}`,
            [input.namespace, input.prefix, input.prefix + '~', input.after ?? ''],
          ),
        );
      },
      commit(input: KnowledgeIndexCommit) {
        const { namespace } = input;
        const put = async (records: KnowledgeIndexRecord[]) => {
          const rows = records.map(() => '(?,?,?,?)').join(',');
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
            const placeholders = keys.map(() => '?').join(',');
            await run(`DELETE FROM ${table} WHERE ns=? AND record_key IN (${placeholders})`, [namespace, ...keys]);
          },
        });
      },
    };
  }
  readIndexRecords(input: KnowledgeIndexRead) {
    return this.#manifest(this.#read).read(input);
  }
  listIndexRecords(input: KnowledgeIndexList) {
    return this.#manifest(this.#read).list(input);
  }
  commitIndexRecords(input: KnowledgeIndexCommit) {
    return this.#transaction(tx => this.#manifest(tx).commit(input));
  }
  /** Deletes every row from the page tables (scopes, pages, notes, pins, activity, links). */
  /** `alsoClear` empties in the same transaction, so either every table clears or none does. */
  async clearAll(alsoClear: string[] = []): Promise<void> {
    await this.#transaction(async tx => {
      for (const table of [
        ...alsoClear,
        INDEX_MANIFEST,
        T.coordination,
        T.routes,
        T.links,
        T.activity,
        T.pinAudiences,
        T.pins,
        T.mentions,
        T.stamps,
        T.notes,
        T.pages,
      ]) {
        await tx.execute({ sql: `DELETE FROM ${table}`, args: [] });
      }
      // seq starts again at 1, so positions held from before must be refused, not resumed.
      await this.#newIncarnation(tx);
    });
  }

  /**
   * Run once after restoring an older copy of the database file. `seq` is in the file and goes back
   * with it, so numbers a reader already passed get handed out again. This gives the feed a fresh
   * incarnation id: positions from before are refused and readers restart from `since`.
   */
  async rebaseActivityFeed(): Promise<void> {
    await this.#transaction(tx => this.#newIncarnation(tx));
  }

  async #newIncarnation(tx: PageExecutor): Promise<void> {
    await tx.execute({
      sql: `UPDATE "${TABLE_KNOWLEDGE_PAGES_STATE}" SET activityIncarnation = ${NEW_INCARNATION} WHERE id = 'knowledge'`,
      args: [],
    });
  }

  async #query(executor: PageExecutor, sql: string, args: InValue[] = []): Promise<Row[]> {
    const result = await executor.execute({ sql, args });
    return result.rows as unknown as Row[];
  }

  /** Set once the pages table is known to have `occurredAt`; columns are never dropped. */
  #pageTimes = false;
  #pageRecords = false;

  /**
   * Whether the pages table has `occurredAt`. A database provisioned before page times and opened
   * with initialization disabled has none: its pages are written without a time.
   */
  async #hasPageTimes(executor: PageExecutor): Promise<boolean> {
    if (!this.#pageTimes) {
      const columns = await this.#query(executor, `SELECT name FROM pragma_table_info('${T.pages}')`);
      this.#pageRecords = columns.some(row => String(row.name) === 'pageRecord');
      this.#pageTimes = columns.some(row => String(row.name) === 'occurredAt');
    }
    return this.#pageTimes;
  }

  async #pageRow(executor: PageExecutor, id: string): Promise<Row | undefined> {
    return (await this.#query(executor, `SELECT * FROM "${T.pages}" WHERE id = ?`, [id]))[0];
  }

  async #livePage(executor: PageExecutor, id: string): Promise<Row> {
    const row = await this.#pageRow(executor, id);
    if (!row || row.deletedAt) throw new KnowledgeNotFoundError('page', id);
    return row;
  }

  async #logActivity(
    tx: PageExecutor,
    action: KnowledgePageActivityAction,
    event: { scopeId: string; pageId: string; noteId?: string; provenance: KnowledgeProvenance },
    now: string,
  ): Promise<void> {
    await tx.execute({
      // seq is numbered inside the write transaction. SQLite lets one writer at a time hold the
      // database, across clients and processes, so seq follows commit order whatever each clock says.
      sql: `INSERT INTO "${T.activity}" (id, action, scopeId, pageId, noteId, provenance, createdAt, seq) VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM "${T.activity}"))`,
      args: [
        createKnowledgeUlid(),
        action,
        event.scopeId,
        event.pageId,
        event.noteId ?? null,
        JSON.stringify(event.provenance),
        now,
      ],
    });
  }

  async #lastPosition(tx: PageExecutor, parentId: string | null, scopesOnly: boolean): Promise<string | undefined> {
    const rows = await this.#query(
      tx,
      `SELECT position FROM "${T.pages}" WHERE parentId IS ? AND isScope = ? AND deletedAt IS NULL ORDER BY position DESC, id DESC LIMIT 1`,
      [parentId, scopesOnly ? 1 : 0],
    );
    return rows[0] ? String(rows[0].position) : undefined;
  }

  // Scopes

  async materializeScope(input: MaterializeKnowledgeScopeInput): Promise<MaterializeKnowledgeScopeResult> {
    refuseNulText(input, ['address', 'declaration', 'name', 'description', 'children', 'pages', 'provenance']);
    const core = await loadPagesCore();
    await assertKnowledgePageDescriptionWithinBound(input.description);
    return this.#transaction(async tx => {
      const now = new Date().toISOString();
      const ensureScope = async (
        spec: { address: string; declaration: string; name: string; description?: string },
        parentId: string | null,
      ) => {
        await assertKnowledgePageDescriptionWithinBound(spec.description);
        const existing = (
          await this.#query(tx, `SELECT * FROM "${T.pages}" WHERE isScope = 1 AND address = ?`, [spec.address])
        )[0];
        if (existing) return { row: existing, created: false };
        if (parentId !== null) await this.#livePage(tx, parentId);
        const id = createKnowledgeUlid();
        const position = core.knowledgePositionBetween(await this.#lastPosition(tx, parentId, true));
        const who = JSON.stringify(input.provenance);
        await tx.execute({
          sql: `INSERT INTO "${T.pages}" (id, scopeId, isScope, address, declaration, parentId, position, path, depth, name, canonicalName, description, version, createdBy, updatedBy, createdAt, updatedAt) VALUES (?, ?, 1, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, ?, ?, ?, ?)`,
          args: [
            id,
            id,
            spec.address,
            spec.declaration,
            parentId,
            position,
            `/${id}/`,
            spec.name,
            core.canonicalKnowledgeName(spec.name),
            spec.description ?? null,
            who,
            who,
            now,
            now,
          ],
        });
        await this.#logActivity(tx, 'scope-created', { scopeId: id, pageId: id, provenance: input.provenance }, now);
        return { row: (await this.#pageRow(tx, id))!, created: true };
      };

      const ensured = await ensureScope(input, input.parentId ?? null);
      let row = ensured.row;
      const created = ensured.created;
      const scopeId = String(row.id);
      if (!created && input.parentId != null && str(row.parentId) === undefined) {
        // An unlinked scope takes its first parent; the conditional UPDATE keeps the first writer's link.
        await this.#livePage(tx, input.parentId);
        if (input.parentId === scopeId) throw new Error(`Scope ${scopeId} cannot be its own parent`);
        let ancestor: string | undefined = input.parentId;
        while (ancestor) {
          const up = (await this.#pageRow(tx, ancestor))!;
          if (String(up.id) === scopeId) throw new Error(`Scope ${scopeId} cannot be linked under its own descendant`);
          ancestor = str(up.parentId);
        }
        await tx.execute({
          sql: `UPDATE "${T.pages}" SET parentId = ?, position = ?, version = version + 1, updatedAt = ? WHERE id = ? AND parentId IS NULL`,
          args: [
            input.parentId,
            core.knowledgePositionBetween(await this.#lastPosition(tx, input.parentId, true)),
            now,
            scopeId,
          ],
        });
        row = (await this.#pageRow(tx, scopeId))!;
      }
      let parentConflict: MaterializeKnowledgeScopeResult['parentConflict'];
      if (!created && input.parentId !== undefined && (str(row.parentId) ?? null) !== input.parentId) {
        parentConflict = { existingParentId: str(row.parentId) ?? null, requestedParentId: input.parentId };
      }
      if (input.expectedParentId !== undefined && input.expectedParentId !== (str(row.parentId) ?? null)) {
        return {
          scope: toPage(row),
          created,
          parentConflict: { existingParentId: str(row.parentId) ?? null, requestedParentId: input.expectedParentId },
        };
      }
      for (const child of input.children ?? []) await ensureScope(child, scopeId);
      const ensureTemplates = async (
        templates: NonNullable<MaterializeKnowledgeScopeInput['pages']>,
        parentId: string,
      ): Promise<void> => {
        for (const template of templates) {
          const problem = knowledgePageKeyProblem(template.key);
          if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
          const existing = (
            await this.#query(
              tx,
              `SELECT id FROM "${T.pages}" WHERE parentId = ? AND isScope = 0 AND key = ? AND deletedAt IS NULL`,
              [parentId, template.key],
            )
          )[0];
          const id = existing
            ? String(existing.id)
            : (
                await this.#insertPage(tx, {
                  parentId,
                  key: template.key,
                  name: template.name,
                  description: template.description,
                  provenance: input.provenance,
                })
              ).id;
          if (template.pages?.length) await ensureTemplates(template.pages, id);
        }
      };
      await ensureTemplates(input.pages ?? [], scopeId);
      return {
        scope: toPage((await this.#pageRow(tx, scopeId))!),
        created,
        ...(parentConflict ? { parentConflict } : {}),
      };
    });
  }

  async listScopeDeclarations(): Promise<KnowledgeScopeDeclarationCount[]> {
    const rows = await this.#query(
      this.#read,
      `SELECT declaration, COUNT(*) AS scopes FROM "${T.pages}" WHERE isScope = 1 AND deletedAt IS NULL AND declaration IS NOT NULL GROUP BY declaration ORDER BY declaration`,
    );
    return rows.map(row => ({ declaration: String(row.declaration), scopes: Number(row.scopes) }));
  }

  async renameScopeDeclaration(input: {
    from: string;
    to: string;
    check: (scopes: KnowledgeScopeDeclarationRename[]) => void;
  }): Promise<number> {
    refuseNulText(input, ['to']);
    return this.#transaction(async tx => {
      const within = prefixRange('declaration', `${input.from}/`);
      const rows = await this.#query(
        tx,
        `SELECT id, address, declaration FROM "${T.pages}" WHERE isScope = 1 AND deletedAt IS NULL AND (declaration = ? OR ${within.sql})`,
        [input.from, ...within.args],
      );
      // Collations may pad or fold; keep only exact, case-sensitive matches.
      const affected = rows
        .map(row => ({ id: String(row.id), address: String(row.address), from: String(row.declaration) }))
        .filter(row => row.from === input.from || row.from.startsWith(`${input.from}/`))
        .map(row => ({ ...row, to: input.to + row.from.slice(input.from.length) }));
      input.check(affected.map(({ address, from, to }) => ({ address, from, to })));
      for (const row of affected) {
        await tx.execute({ sql: `UPDATE "${T.pages}" SET declaration = ? WHERE id = ?`, args: [row.to, row.id] });
      }
      return affected.length;
    });
  }

  async getScopesByAddress(addresses: string[]): Promise<KnowledgePage[]> {
    if (addresses.length === 0) return [];
    const rows = await this.#query(
      this.#read,
      `SELECT * FROM "${T.pages}" WHERE isScope = 1 AND address IN (SELECT value FROM json_each(?))`,
      [jsonList(addresses)],
    );
    return rows.map(toPage);
  }

  async listChildScopes(input: {
    parentId: string | null;
    read?: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgePageListOutput> {
    const core = await loadPagesCore();
    const limit = limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const cursor = decodeCursor(input.cursor, 2);
    const args: InValue[] = [input.parentId];
    let filter = '';
    if (input.read) {
      const readable = readableScopes(input.read);
      filter = ` AND id IN (${readable.sql})`;
      args.push(...readable.args);
    }
    let after = '';
    if (cursor) {
      after = ` AND (position > ? OR (position = ? AND id > ?))`;
      args.push(cursor[0]!, cursor[0]!, cursor[1]!);
    }
    args.push(limit + 1);
    const rows = await this.#query(
      this.#read,
      `SELECT * FROM "${T.pages}" WHERE isScope = 1 AND deletedAt IS NULL AND parentId IS ?${filter}${after} ORDER BY position, id LIMIT ?`,
      args,
    );
    return this.#pageOutput(rows, limit, row => [String(row.position), String(row.id)]);
  }

  #pageOutput(rows: Row[], limit: number, cursorOf: (row: Row) => string[]): KnowledgePageListOutput {
    const page = rows.slice(0, limit);
    return {
      pages: page.map(toPage),
      ...(rows.length > limit ? { nextCursor: encodeCursor(cursorOf(page[page.length - 1]!)) } : {}),
    };
  }

  // Pages

  async hasPageRecords() {
    return (await this.#query(this.#read, pageRecordProbe, [])).length > 0;
  }

  async getPage(input: { id: string; read: KnowledgeReadScope }): Promise<KnowledgePage | null> {
    const readable = pageReadable('p', input.read);
    const rows = await this.#query(this.#read, `SELECT p.* FROM "${T.pages}" p WHERE p.id = ? AND ${readable.sql}`, [
      input.id,
      ...readable.args,
    ]);
    return rows[0] ? toPage(rows[0]) : null;
  }

  /** One recursive query; each row passes the same read filter as {@link getPage}. */
  async getPageParents(input: { parentId: string; read: KnowledgeReadScope }): Promise<KnowledgePage[]> {
    const readable = pageReadable('p', input.read);
    const rows = await this.#query(
      this.#read,
      `WITH RECURSIVE chain AS (
         SELECT p.*, 1 AS __depth FROM "${T.pages}" p WHERE p.id = ? AND ${readable.sql}
         UNION ALL
         SELECT p.*, c.__depth + 1 FROM chain c JOIN "${T.pages}" p ON p.id = c.parentId
         WHERE c.isScope = 0 AND c.__depth <= ? AND ${readable.sql}
       )
       SELECT * FROM chain ORDER BY __depth`,
      [input.parentId, ...readable.args, this.#pageDepth, ...readable.args],
    );
    return rows.map(toPage);
  }

  async getPages(input: { ids: string[]; read: KnowledgeReadScope }): Promise<KnowledgePage[]> {
    const ids = [...new Set(input.ids)];
    if (ids.length === 0) return [];
    const readable = pageReadable('p', input.read);
    const rows = await this.#query(
      this.#read,
      `SELECT p.* FROM "${T.pages}" p WHERE p.deletedAt IS NULL AND p.id IN (SELECT value FROM json_each(?)) AND ${readable.sql}`,
      [jsonList(ids), ...readable.args],
    );
    return rows.map(toPage);
  }

  /** {@link getPageParents} for many seeds: one recursive query, each row filtered as there. */
  async getPageChains(input: { ids: string[]; read: KnowledgeReadScope }): Promise<Record<string, KnowledgePage[]>> {
    const seeds = [...new Set(input.ids)];
    const chains: Record<string, KnowledgePage[]> = Object.fromEntries(seeds.map(id => [id, []]));
    if (seeds.length === 0) return chains;
    const readable = pageReadable('p', input.read);
    const rows = await this.#query(
      this.#read,
      `WITH RECURSIVE chain AS (
         SELECT p.*, p.id AS __seed, 1 AS __depth FROM "${T.pages}" p
         WHERE p.id IN (SELECT value FROM json_each(?)) AND ${readable.sql}
         UNION ALL
         SELECT p.*, c.__seed, c.__depth + 1 FROM chain c JOIN "${T.pages}" p ON p.id = c.parentId
         WHERE c.isScope = 0 AND c.__depth <= ? AND ${readable.sql}
       )
       SELECT * FROM chain ORDER BY __seed, __depth`,
      [jsonList(seeds), ...readable.args, this.#pageDepth, ...readable.args],
    );
    for (const row of rows) chains[String(row.__seed)]!.push(toPage(row));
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
    if (!input.lookups.some(lookup => lookup.path.length)) return found;
    const readable = pageReadable('p', input.read);
    const live = `p.isScope = 0 AND p.deletedAt IS NULL AND ${readable.sql}`;
    const rows = await this.#query(
      this.#read,
      `WITH RECURSIVE input AS (
         SELECT CAST(key AS INTEGER) AS __path, json_extract(value, '$[0]') AS __scopeId, json_extract(value, '$[1]') AS path
         FROM json_each(?) WHERE json_array_length(value, '$[1]') > 0
       ), walk AS (
         SELECT i.__path, 1 AS __depth, p.* FROM input i
         JOIN "${T.pages}" p ON p.parentId = i.__scopeId AND p.key = json_extract(i.path, '$[0]')
         WHERE ${live}
         UNION ALL
         SELECT w.__path, w.__depth + 1, p.* FROM walk w JOIN input i ON i.__path = w.__path
         JOIN "${T.pages}" p ON p.parentId = w.id AND p.key = json_extract(i.path, '$[' || w.__depth || ']')
         WHERE w.__depth < json_array_length(i.path) AND ${live}
       )
       SELECT w.* FROM walk w JOIN input i ON i.__path = w.__path WHERE w.__depth = json_array_length(i.path)`,
      [JSON.stringify(input.lookups.map(lookup => [lookup.scopeId, lookup.path])), ...readable.args, ...readable.args],
    );
    for (const row of rows) found[Number(row.__path)] ??= toPage(row);
    return found;
  }

  /** The position {@link #lastPosition} gives each parent's page children, in one query. */
  async getLastChildPositions(input: { parentIds: string[] }): Promise<Record<string, string | null>> {
    const ids = [...new Set(input.parentIds)];
    const positions: Record<string, string | null> = Object.fromEntries(ids.map(id => [id, null]));
    if (ids.length === 0) return positions;
    const rows = await this.#query(
      this.#read,
      `SELECT parentId, position FROM (
         SELECT parentId, position, ROW_NUMBER() OVER (PARTITION BY parentId ORDER BY position DESC, id DESC) AS rn
         FROM "${T.pages}" WHERE parentId IN (SELECT value FROM json_each(?)) AND isScope = 0 AND deletedAt IS NULL
       ) WHERE rn = 1`,
      [jsonList(ids)],
    );
    for (const row of rows) positions[String(row.parentId)] = String(row.position);
    return positions;
  }

  /**
   * Each root's live ordinary descendants in one recursive query. The query stops at `limit` rows per
   * root in total; roots it may have cut short are read again one by one.
   */
  async getPageSubtrees(input: { rootIds: string[]; limit: number }): Promise<Record<string, KnowledgePage[] | null>> {
    const ids = [...new Set(input.rootIds)];
    const out: Record<string, KnowledgePage[] | null> = Object.fromEntries(ids.map(id => [id, []]));
    const read = (roots: string[], cap: number) =>
      this.#query(
        this.#read,
        `WITH RECURSIVE sub AS (
           SELECT c.*, c.parentId AS __root FROM "${T.pages}" c
           WHERE c.parentId IN (SELECT value FROM json_each(?)) AND c.isScope = 0 AND c.deletedAt IS NULL
           UNION ALL
           SELECT c.*, sub.__root FROM "${T.pages}" c JOIN sub ON c.parentId = sub.id
           WHERE c.isScope = 0 AND c.deletedAt IS NULL
         ) SELECT * FROM sub LIMIT ?`,
        [jsonList(roots), cap],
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
    const readable = pageReadable('p', input.read);
    const args: InValue[] = [core.canonicalKnowledgeName(input.name), ...readable.args];
    let scope = '';
    if (input.read !== 'all' && input.read.scopeDiscovery) {
      const { routed, legacy, published } = input.read.scopeDiscovery;
      scope += ` AND (p.isScope = 0 OR p.id IN (SELECT value FROM json_each(?)) OR p.address IN (SELECT value FROM json_each(?)) OR (p.declaration NOT IN (SELECT value FROM json_each(?)) AND p.address NOT IN (SELECT value FROM json_each(?))))`;
      args.push(jsonList(published), jsonList(legacy), jsonList(routed), jsonList(routed));
    }
    if (input.scopeId !== undefined) {
      scope += ` AND p.scopeId = ?`;
      args.push(input.scopeId);
    }
    args.push(limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT));
    const rows = await this.#query(
      this.#read,
      `SELECT p.* FROM "${T.pages}" p WHERE p.canonicalName = ? AND p.deletedAt IS NULL AND ${readable.sql}${scope} ORDER BY p.createdAt DESC, p.id DESC LIMIT ?`,
      args,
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
    const readable = pageReadable('p', input.read);
    const args: InValue[] = [
      JSON.stringify(names.map(name => [name, core.canonicalKnowledgeName(name)])),
      ...readable.args,
    ];
    let scope = '';
    if (input.read !== 'all' && input.read.scopeDiscovery) {
      const { routed, legacy, published } = input.read.scopeDiscovery;
      scope += ` AND (p.isScope = 0 OR p.id IN (SELECT value FROM json_each(?)) OR p.address IN (SELECT value FROM json_each(?)) OR (p.declaration NOT IN (SELECT value FROM json_each(?)) AND p.address NOT IN (SELECT value FROM json_each(?))))`;
      args.push(jsonList(published), jsonList(legacy), jsonList(routed), jsonList(routed));
    }
    if (input.scopeId !== undefined) {
      scope += ` AND p.scopeId = ?`;
      args.push(input.scopeId);
    }
    args.push(limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT));
    const rows = await this.#query(
      this.#read,
      `SELECT * FROM (
         SELECT p.*, n.name AS __name,
           ROW_NUMBER() OVER (PARTITION BY n.name ORDER BY p.createdAt DESC, p.id DESC) AS __rank
         FROM (SELECT json_extract(value, '$[0]') AS name, json_extract(value, '$[1]') AS canonical FROM json_each(?)) n
         JOIN "${T.pages}" p ON p.canonicalName = n.canonical
         WHERE p.deletedAt IS NULL AND ${readable.sql}${scope}
       ) WHERE __rank <= ? ORDER BY __name, __rank`,
      args,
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
    const limit = limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const cursor = decodeCursor(input.cursor, 2);
    const readable = pageReadable('p', input.read);
    const args: InValue[] = [input.parentId, ...readable.args];
    let after = '';
    if (cursor) {
      after = ` AND (p.position > ? OR (p.position = ? AND p.id > ?))`;
      args.push(cursor[0]!, cursor[0]!, cursor[1]!);
    }
    args.push(limit + 1);
    const rows = await this.#query(
      this.#read,
      `SELECT p.* FROM "${T.pages}" p WHERE p.parentId = ? AND p.isScope = 0 AND p.deletedAt IS NULL AND ${readable.sql}${after} ORDER BY p.position, p.id LIMIT ?`,
      args,
    );
    return this.#pageOutput(rows, limit, row => [String(row.position), String(row.id)]);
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
    const limit = limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const cursor = decodeCursor(input.cursor, 2);
    const readable = pageReadable('p', input.read);
    const args: InValue[] = [...readable.args];
    let filters = pageFilter(input.properties, args);
    if (input.scopeId !== undefined) {
      filters += ` AND p.scopeId = ?`;
      args.push(input.scopeId);
    }
    if (input.namePrefix) {
      const prefix = core.canonicalKnowledgeName(input.namePrefix);
      filters += ` AND substr(p.canonicalName, 1, length(?)) = ?`;
      args.push(prefix, prefix);
    }
    if (cursor) {
      filters += ` AND (p.name > ? OR (p.name = ? AND p.id > ?))`;
      args.push(cursor[0]!, cursor[0]!, cursor[1]!);
    }
    args.push(limit + 1);
    const rows = await this.#query(
      this.#read,
      `SELECT p.* FROM "${T.pages}" p WHERE p.isScope = 0 AND p.deletedAt IS NULL AND ${readable.sql}${filters} ORDER BY p.name, p.id LIMIT ?`,
      args,
    );
    return this.#pageOutput(rows, limit, row => [String(row.name), String(row.id)]);
  }

  async #insertPage(tx: PageExecutor, input: CreateKnowledgePageInput): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    await assertKnowledgePageDescriptionWithinBound(input.description);
    const parent = await this.#livePage(tx, input.parentId);
    checkPageRecordPlacement(input.record, toPage(parent));
    const isScopeParent = Number(parent.isScope) === 1;
    const scopeId = isScopeParent ? String(parent.id) : String(parent.scopeId);
    const depth = isScopeParent ? 1 : Number(parent.depth) + 1;
    if (depth > this.#pageDepth) throw new core.KnowledgePageDepthError(input.parentId, this.#pageDepth);
    const id = input.id ?? createKnowledgeUlid();
    if (await this.#pageRow(tx, id)) throw new KnowledgeConflictError(id);
    if (input.key !== undefined) {
      const problem = knowledgePageKeyProblem(input.key);
      if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      const clash = await this.#query(
        tx,
        `SELECT id FROM "${T.pages}" WHERE parentId = ? AND isScope = 0 AND key = ? AND deletedAt IS NULL`,
        [String(parent.id), input.key],
      );
      if (clash.length > 0) throw new core.KnowledgePageKeyConflictError(input.key, String(parent.id));
    }
    const position =
      input.position ?? core.knowledgePositionBetween(await this.#lastPosition(tx, String(parent.id), false));
    const now = new Date().toISOString();
    const who = JSON.stringify(input.provenance);
    const times = await this.#hasPageTimes(tx);
    await tx.execute({
      sql: `INSERT INTO "${T.pages}" (id, scopeId, isScope, key, parentId, position, path, depth, name, canonicalName, description, body${input.record ? ', pageRecord' : ''}, version, createdBy, updatedBy, createdAt, updatedAt${times ? ', occurredAt' : ''}) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?,  ?${input.record ? ', ?' : ''}, 1, ?, ?, ?, ?${times ? ', ?' : ''})`,
      args: [
        id,
        scopeId,
        input.key ?? null,
        String(parent.id),
        position,
        `${String(parent.path)}${id}/`,
        depth,
        input.name,
        core.canonicalKnowledgeName(input.name),
        input.description || null,
        input.body ?? null,
        ...(input.record ? [JSON.stringify(input.record)] : []),
        who,
        who,
        now,
        now,
        ...(times ? [input.occurredAt ? input.occurredAt.toISOString() : null] : []),
      ],
    });
    await this.#placed?.(tx, id, null, { reposition: input.position === undefined });
    await this.#logActivity(tx, 'page-created', { scopeId, pageId: id, provenance: input.provenance }, now);
    return toPage((await this.#pageRow(tx, id))!);
  }

  async createPage(input: CreateKnowledgePageInput): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.create);
    await assertKnowledgePageDescriptionWithinBound(input.description);
    return this.#transaction(tx => this.#insertPage(tx, input));
  }

  async updatePage(input: UpdateKnowledgePageInput): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.update);
    const core = await loadPagesCore();
    await assertKnowledgePageDescriptionWithinBound(input.description);
    return this.#transaction(async tx => {
      const row = await this.#livePage(tx, input.id);
      if (Number(row.version) !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      const parentId = toPage(row).parentId;
      checkPageRecordPlacement(
        input.record,
        parentId ? toPage(await this.#livePage(tx, parentId)) : undefined,
        toPage(row),
      );
      const now = new Date().toISOString();
      const name = input.name ?? String(row.name);
      const description = input.description === undefined ? (row.description ?? null) : input.description || null;
      const body = input.body === undefined ? (row.body ?? null) : input.body;
      const times = await this.#hasPageTimes(tx);
      const occurredAt =
        input.occurredAt === undefined ? (row.occurredAt ?? null) : (input.occurredAt?.toISOString() ?? null);
      await tx.execute({
        sql: `UPDATE "${T.pages}" SET name = ?, canonicalName = ?, description = ?, body = ?, ${input.record ? 'pageRecord = ?, ' : ''}${times ? 'occurredAt = ?, ' : ''}version = version + 1, updatedBy = ?, updatedAt = ? WHERE id = ?`,
        args: [
          name,
          core.canonicalKnowledgeName(name),
          description as InValue,
          body as InValue,
          ...(input.record ? [JSON.stringify(input.record)] : []),
          ...(times ? [occurredAt as InValue] : []),
          JSON.stringify(input.provenance),
          now,
          input.id,
        ],
      });
      if (input.body !== undefined) await this.#fills?.textSaved(tx, [input.id]);
      if (input.name !== undefined || input.occurredAt !== undefined)
        await this.#placed?.(tx, input.id, String(row.parentId));
      await this.#logActivity(
        tx,
        'page-updated',
        { scopeId: String(row.scopeId), pageId: input.id, provenance: input.provenance },
        now,
      );
      return toPage((await this.#pageRow(tx, input.id))!);
    });
  }

  /**
   * Rehomes `root` (and its subtree) under `parent`: new path prefix, scope and depth in one go.
   * Throws when the subtree is too large, too deep, or the root's key clashes with a live child of `parent`.
   */
  async #rehome(
    tx: PageExecutor,
    root: Row,
    parent: Row,
    options: { position?: string; countLimitId: string; skipRootCount?: boolean; key?: string },
  ): Promise<{ moved: number; scopeId: string }> {
    const core = await loadPagesCore();
    const isScopeParent = Number(parent.isScope) === 1;
    const newScopeId = isScopeParent ? String(parent.id) : String(parent.scopeId);
    const newDepth = isScopeParent ? 1 : Number(parent.depth) + 1;
    const oldPath = String(root.path);
    const within = prefixRange('path', oldPath);
    const subtree = await this.#query(
      tx,
      `SELECT id, key, depth, deletedAt FROM "${T.pages}" WHERE ${within.sql}`,
      within.args,
    );
    const live = subtree.filter(row => !row.deletedAt);
    if (live.length > core.MAX_KNOWLEDGE_MOVE_PAGES)
      throw new core.KnowledgeMoveTooLargeError(options.countLimitId, live.length);
    const shift = newDepth - Number(root.depth);
    const deepest = Math.max(...live.map(row => Number(row.depth)));
    if (deepest + shift > this.#pageDepth) throw new core.KnowledgePageDepthError(String(root.id), this.#pageDepth);
    const key = options.key ?? (root.key === null ? null : String(root.key));
    if (!root.deletedAt && key !== null) {
      const clash = await this.#query(
        tx,
        `SELECT id FROM "${T.pages}" WHERE parentId = ? AND isScope = 0 AND key = ? AND deletedAt IS NULL AND id <> ?`,
        [String(parent.id), key, String(root.id)],
      );
      if (clash.length > 0) throw new core.KnowledgePageKeyConflictError(key, String(parent.id));
    }
    const newPath = `${String(parent.path)}${String(root.id)}/`;
    const position =
      options.position ?? core.knowledgePositionBetween(await this.#lastPosition(tx, String(parent.id), false));
    await tx.execute({
      sql: `UPDATE "${T.pages}" SET path = ? || substr(path, length(?) + 1), depth = depth + ?, scopeId = ? WHERE ${within.sql}`,
      args: [newPath, oldPath, shift, newScopeId, ...within.args],
    });
    await tx.execute({
      sql: `UPDATE "${T.pages}" SET parentId = ?, position = ?, key = ? WHERE id = ?`,
      args: [String(parent.id), position, key, String(root.id)],
    });
    return { moved: live.length, scopeId: newScopeId };
  }

  async #checkGuard(tx: PageExecutor, guard: MoveKnowledgePageInput['guard'], root?: Row) {
    if (!guard) return;
    for (const expected of guard.rows) {
      const [current] = await this.#query(
        tx,
        `SELECT version, parentId, scopeId FROM ${T.pages} WHERE id = ? AND deletedAt IS NULL`,
        [expected.id],
      );
      if (
        !current ||
        Number(current.version) !== expected.version ||
        current.parentId !== expected.parentId ||
        current.scopeId !== expected.scopeId
      )
        throw new KnowledgeConflictError(expected.id);
    }
    if (root) {
      const within = prefixRange('path', String(root.path));
      const live = await this.#query(
        tx,
        `SELECT id FROM ${T.pages} WHERE ${within.sql} AND deletedAt IS NULL AND isScope = 0`,
        within.args,
      );
      if (live.length !== guard.descendants + 1) throw new KnowledgeConflictError(String(root.id));
    }
  }

  async movePage(input: MoveKnowledgePageInput): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.move);
    return this.#transaction(async tx => {
      const row = await this.#livePage(tx, input.id);
      await this.#checkGuard(tx, input.guard, row);
      if (Number(row.isScope) === 1)
        throw new KnowledgeToolInputError('KNOWLEDGE_SCOPE_PAGE_FIXED', `Cannot move ${input.id}: it is a scope page`);
      if (Number(row.version) !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      if (input.key !== undefined) {
        const problem = knowledgePageKeyProblem(input.key);
        if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      }
      const parent = await this.#livePage(tx, input.parentId);
      checkPageRecordPlacement(input.record, toPage(parent), toPage(row));
      const path = String(row.path);
      if (String(parent.id) === input.id || String(parent.path).startsWith(path)) {
        throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_MOVE_CYCLE', `Cannot move ${input.id} into its own subtree`);
      }
      const now = new Date().toISOString();
      const { scopeId } = await this.#rehome(tx, row, parent, {
        position: input.position,
        countLimitId: input.id,
        key: input.key,
      });
      await tx.execute({
        sql: `UPDATE "${T.pages}" SET version = version + 1, updatedBy = ?, updatedAt = ? WHERE id = ?`,
        args: [JSON.stringify(input.provenance), now, input.id],
      });
      await this.#placed?.(tx, input.id, String(row.parentId), { reposition: input.position === undefined });
      await this.#logActivity(tx, 'page-moved', { scopeId, pageId: input.id, provenance: input.provenance }, now);
      return toPage((await this.#pageRow(tx, input.id))!);
    });
  }

  async mergePages(input: MergeKnowledgePagesInput): Promise<KnowledgePage> {
    refuseNulText(input, ['provenance']);
    const core = await loadPagesCore();
    return this.#transaction(async tx => {
      const source = await this.#livePage(tx, input.sourceId);
      await this.#checkGuard(tx, input.guard, source);
      const target = await this.#livePage(tx, input.targetId);
      checkPageRecordMerge(toPage(source), toPage(target));
      if (Number(source.isScope) === 1 || Number(target.isScope) === 1) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SCOPE_PAGE_FIXED',
          'Cannot merge a scope page: merging applies to non-scope pages only',
        );
      }
      if (Number(source.version) !== input.sourceVersion) throw new KnowledgeConflictError(input.sourceId);
      const sourcePath = String(source.path);
      if (input.sourceId === input.targetId || String(target.path).startsWith(sourcePath)) {
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_PAGE_MERGE_CYCLE',
          `Page ${input.targetId} is inside page ${input.sourceId}; it cannot be the merge target (subtree)`,
        );
      }
      const within = prefixRange('path', sourcePath);
      const carried = await this.#query(
        tx,
        `SELECT COUNT(*) AS n FROM "${T.pages}" WHERE ${within.sql} AND id <> ? AND deletedAt IS NULL`,
        [...within.args, input.sourceId],
      );
      if (Number(carried[0]!.n) > core.MAX_KNOWLEDGE_MOVE_PAGES) {
        throw new core.KnowledgeMoveTooLargeError(input.sourceId, Number(carried[0]!.n));
      }
      const now = new Date().toISOString();
      // The source goes first so its own key never clashes with a child that takes the same parent.
      await tx.execute({
        sql: `UPDATE "${T.pages}" SET deletedAt = ?, deletedBy = ?, mergedInto = ?, scopeId = ?, version = version + 1, updatedBy = ?, updatedAt = ? WHERE id = ?`,
        args: [
          now,
          input.provenance.author,
          input.targetId,
          String(target.scopeId),
          JSON.stringify(input.provenance),
          now,
          input.sourceId,
        ],
      });
      const children = await this.#query(
        tx,
        `SELECT * FROM "${T.pages}" WHERE parentId = ? AND isScope = 0 ORDER BY position, id`,
        [input.sourceId],
      );
      for (const child of children) {
        await this.#rehome(tx, child, target, {
          position: String(child.position),
          countLimitId: input.sourceId,
        });
        await this.#placed?.(tx, String(child.id), input.sourceId, {
          reposition: true,
          actor: input.provenance.author,
        });
      }
      await this.#placed?.(tx, input.sourceId, source.parentId === null ? null : String(source.parentId));
      await this.#fills?.pagesDeleted(tx, [input.sourceId]);
      await tx.execute({
        sql: `UPDATE "${T.notes}" SET pageId = ? WHERE pageId = ?`,
        args: [input.targetId, input.sourceId],
      });
      await tx.execute({
        sql: `UPDATE OR IGNORE "${T.mentions}" SET pageId = ? WHERE pageId = ?`,
        args: [input.targetId, input.sourceId],
      });
      await tx.execute({ sql: `DELETE FROM "${T.mentions}" WHERE pageId = ?`, args: [input.sourceId] });
      const pins = await this.#query(tx, `SELECT * FROM "${T.pins}" WHERE pageId IN (?, ?)`, [
        input.sourceId,
        input.targetId,
      ]);
      for (const sourcePin of pins.filter(pin => String(pin.pageId) === input.sourceId)) {
        const targetPin = pins.find(pin => String(pin.pageId) === input.targetId && pin.kind === sourcePin.kind);
        const audience = JSON.parse(String(sourcePin.audience)) as string[];
        if (targetPin) {
          const merged = [...new Set([...(JSON.parse(String(targetPin.audience)) as string[]), ...audience])];
          await tx.execute({
            sql: `UPDATE "${T.pins}" SET audience = ?, updatedAt = ? WHERE id = ?`,
            args: [JSON.stringify(merged), now, String(targetPin.id)],
          });
          await this.#indexAudience(tx, String(targetPin.id), merged);
          await this.#indexAudience(tx, String(sourcePin.id), []);
          await tx.execute({ sql: `DELETE FROM "${T.pins}" WHERE id = ?`, args: [String(sourcePin.id)] });
        } else {
          await tx.execute({
            sql: `UPDATE "${T.pins}" SET pageId = ?, updatedAt = ? WHERE id = ?`,
            args: [input.targetId, now, String(sourcePin.id)],
          });
        }
      }
      await this.#logActivity(
        tx,
        'page-merged',
        { scopeId: String(target.scopeId), pageId: input.sourceId, provenance: input.provenance },
        now,
      );
      return toPage((await this.#pageRow(tx, input.targetId))!);
    });
  }

  async lockScopeDeletion(_input: { address: string; scopeId: string }): Promise<void> {}

  async retireScope(input: Parameters<KnowledgePageStore['deletePage']>[0]): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.delete);
    return this.#deletePage(input, true);
  }

  async deletePage(input: Parameters<KnowledgePageStore['deletePage']>[0]): Promise<KnowledgePage> {
    refuseNulText(input, TEXT_FIELDS.delete);
    return this.#deletePage(input, false);
  }

  async #deletePage(input: Parameters<KnowledgePageStore['deletePage']>[0], retire: boolean): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    return this.#transaction(async tx => {
      await this.#checkGuard(tx, input.guard);
      const row = await this.#livePage(tx, input.id);
      if ((Number(row.isScope) === 1) !== retire)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SCOPE_PAGE_FIXED',
          `Cannot delete ${input.id}: it is a scope page`,
        );
      if (Number(row.version) !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      const children = await this.#query(
        tx,
        `SELECT 1 FROM "${T.pages}" WHERE parentId = ? AND deletedAt IS NULL LIMIT 1`,
        [input.id],
      );
      if (children.length > 0) throw new core.KnowledgePageHasChildrenError(input.id);
      const now = new Date().toISOString();
      await tx.execute({
        sql: `UPDATE "${T.pages}" SET deletedAt = ?, deletedBy = ?, version = version + 1, updatedBy = ?, updatedAt = ? WHERE id = ?`,
        args: [now, input.deletedBy, JSON.stringify({ author: input.deletedBy }), now, input.id],
      });
      if (retire)
        await tx.execute({ sql: `UPDATE "${T.pages}" SET address = NULL, body = NULL WHERE id = ?`, args: [input.id] });
      await this.#placed?.(tx, input.id, String(row.parentId));
      await this.#fills?.pagesDeleted(tx, [input.id]);
      await tx.execute({
        sql: `DELETE FROM "${T.pinAudiences}" WHERE pinId IN (SELECT id FROM "${T.pins}" WHERE pageId = ?)`,
        args: [input.id],
      });
      await tx.execute({ sql: `DELETE FROM "${T.pins}" WHERE pageId = ?`, args: [input.id] });
      await this.#logActivity(
        tx,
        'page-deleted',
        { scopeId: String(row.scopeId), pageId: input.id, provenance: { author: input.deletedBy } },
        now,
      );
      return toPage((await this.#pageRow(tx, input.id))!);
    });
  }

  // Notes

  async #hydrateNotes(executor: PageExecutor, rows: Row[]): Promise<KnowledgeNote[]> {
    if (rows.length === 0) return [];
    const ids = jsonList(rows.map(row => String(row.id)));
    const stamps = await this.#query(
      executor,
      `SELECT noteId, scopeId FROM "${T.stamps}" WHERE noteId IN (SELECT value FROM json_each(?)) ORDER BY scopeId`,
      [ids],
    );
    const mentions = await this.#query(
      executor,
      `SELECT noteId, pageId FROM "${T.mentions}" WHERE noteId IN (SELECT value FROM json_each(?)) ORDER BY pageId`,
      [ids],
    );
    const byNote = (found: Row[], column: string) => {
      const grouped = new Map<string, string[]>();
      for (const row of found) {
        const noteId = String(row.noteId);
        const values = grouped.get(noteId);
        if (values) values.push(String(row[column]));
        else grouped.set(noteId, [String(row[column])]);
      }
      return grouped;
    };
    const stampsByNote = byNote(stamps, 'scopeId');
    const mentionsByNote = byNote(mentions, 'pageId');
    return rows.map(row =>
      toNote(row, stampsByNote.get(String(row.id)) ?? [], mentionsByNote.get(String(row.id)) ?? []),
    );
  }

  async #noteById(executor: PageExecutor, id: string): Promise<KnowledgeNote | null> {
    const rows = await this.#query(executor, `SELECT * FROM "${T.notes}" WHERE id = ?`, [id]);
    return (await this.#hydrateNotes(executor, rows))[0] ?? null;
  }

  async getNote(input: {
    id: string;
    read: KnowledgeReadScope;
    includeDeleted?: boolean;
  }): Promise<KnowledgeNote | null> {
    const readable = noteReadable('n', input.read);
    const rows = await this.#query(
      this.#read,
      `SELECT n.* FROM "${T.notes}" n WHERE n.id = ?${input.includeDeleted ? '' : ' AND n.deletedAt IS NULL'} AND ${readable.sql}`,
      [input.id, ...readable.args],
    );
    return (await this.#hydrateNotes(this.#read, rows))[0] ?? null;
  }

  /** The pages only `author` wrote, from their history in the order it was saved. */
  async getPagesWrittenOnlyBy(input: { pageIds: string[]; noteIds: string[]; author: string }): Promise<string[]> {
    if (!input.pageIds.length) return [];
    const rows = await this.#query(
      this.#read,
      `SELECT pageId FROM "${T.activity}" WHERE pageId IN (SELECT value FROM json_each(?1))
       GROUP BY pageId
       HAVING MAX(CASE WHEN (action = 'page-created' AND json_extract(provenance, '$.author') = ?3)
           OR (action = 'note-added' AND noteId IN (SELECT value FROM json_each(?2))) THEN seq END)
         > COALESCE(MAX(CASE WHEN (action = 'page-updated' OR (action = 'note-removed' AND noteId LIKE 'knowledge-import-original:%')) AND json_extract(provenance, '$.author') IS NOT ?3 THEN seq END), 0)`,
      [jsonList(input.pageIds), jsonList(input.noteIds), input.author],
    );
    return rows.map(row => String(row.pageId));
  }

  /** Every live note {@link listNotes} returns for each page, all pages of them: one note query plus stamps and mentions. */
  async listNotesByPages(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
  }): Promise<Record<string, KnowledgeNote[]>> {
    const ids = [...new Set(input.pageIds)];
    const notes: Record<string, KnowledgeNote[]> = Object.fromEntries(ids.map(id => [id, []]));
    if (ids.length === 0) return notes;
    const readable = noteReadable('n', input.read);
    const rows = await this.#query(
      this.#read,
      `SELECT n.* FROM "${T.notes}" n WHERE n.pageId IN (SELECT value FROM json_each(?)) AND n.deletedAt IS NULL AND ${readable.sql}
       ORDER BY n.pageId, n.createdAt, n.id`,
      [jsonList(ids), ...readable.args],
    );
    for (const note of await this.#hydrateNotes(this.#read, rows)) notes[note.pageId]!.push(note);
    return notes;
  }

  async listNotes(input: {
    pageId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
    includeDeleted?: boolean;
  }): Promise<KnowledgeNoteListOutput> {
    const core = await loadPagesCore();
    const limit = limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const cursor = decodeCursor(input.cursor, 2);
    const readable = noteReadable('n', input.read);
    const args: InValue[] = [input.pageId, ...readable.args];
    let after = '';
    if (cursor) {
      after = ` AND (n.createdAt > ? OR (n.createdAt = ? AND n.id > ?))`;
      args.push(cursor[0]!, cursor[0]!, cursor[1]!);
    }
    args.push(limit + 1);
    const rows = await this.#query(
      this.#read,
      `SELECT n.* FROM "${T.notes}" n WHERE n.pageId = ?${input.includeDeleted ? '' : ' AND n.deletedAt IS NULL'} AND ${readable.sql}${after} ORDER BY n.createdAt, n.id LIMIT ?`,
      args,
    );
    return this.#noteOutput(rows, limit);
  }

  async countChildScopes(input: { parentIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.parentIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (ids.length === 0) return counts;
    const readable = readableScopes(input.read);
    const rows = await this.#query(
      this.#read,
      `SELECT parentId, COUNT(*) AS total FROM "${T.pages}" WHERE parentId IN (SELECT value FROM json_each(?)) AND isScope = 1 AND deletedAt IS NULL AND id IN (${readable.sql}) GROUP BY parentId`,
      [jsonList(ids), ...readable.args],
    );
    for (const row of rows) counts[String(row.parentId)] = Number(row.total);
    return counts;
  }

  async countChildPages(input: { parentIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.parentIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (ids.length === 0) return counts;
    const readable = pageReadable('p', input.read);
    const rows = await this.#query(
      this.#read,
      `SELECT p.parentId AS parentId, COUNT(*) AS total FROM "${T.pages}" p WHERE p.parentId IN (SELECT value FROM json_each(?)) AND p.isScope = 0 AND p.deletedAt IS NULL AND ${readable.sql} GROUP BY p.parentId`,
      [jsonList(ids), ...readable.args],
    );
    for (const row of rows) counts[String(row.parentId)] = Number(row.total);
    return counts;
  }

  /**
   * {@link KnowledgeStorage.applyPageWrites}: deletes and note removals; then creates and moves in
   * input order (a run of creates in one insert, each move in three statements), since a created
   * page's path comes from its parent's path as it stands then; then updates (one statement per
   * round of repeat updates), note adds, link replaces, and every activity row in one insert.
   */
  async applyPageWrites(input: { writes: KnowledgePageWrite[] }): Promise<void> {
    const writes = input.writes;
    assertKnowledgePageWritesBatchable(writes);
    refuseNulWrites(writes);
    if (!writes.length) return;
    const core = await loadPagesCore();
    for (const write of writes) {
      if (write.op === 'create' || write.op === 'update')
        await assertKnowledgePageDescriptionWithinBound(write.description || undefined);
      if (write.op === 'add-note') await assertKnowledgeNoteTextWithinBound(write.text);
      if ((write.op === 'create' || write.op === 'move') && write.key !== undefined) {
        const problem = knowledgePageKeyProblem(write.key);
        if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      }
    }
    const runOrder = [
      ...writes.filter(w => w.op === 'delete'),
      ...writes.filter(w => w.op === 'create' || w.op === 'move'),
      ...writes.filter(w => w.op === 'update'),
    ];
    const required = knowledgePageWriteVersions(writes, runOrder);
    if (!required) throw new KnowledgeConflictError(writes.find(w => w.op === 'update' || w.op === 'move')!.id);
    const now = new Date().toISOString();
    const json = (value: unknown) => JSON.stringify(value);
    const expectIds = (rows: Row[], ids: string[]) => {
      const done = new Set(rows.map(row => String(row.id)));
      const missing = ids.find(id => !done.has(id));
      if (missing !== undefined) throw new KnowledgeConflictError(missing);
    };
    const conflictOnKey = async <T>(id: string, run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        if (String((error as Error)?.message).includes('UNIQUE constraint failed'))
          throw new KnowledgeConflictError(id);
        throw error;
      }
    };
    const of = <K extends KnowledgePageWrite['op']>(op: K) =>
      writes.filter((write): write is Extract<KnowledgePageWrite, { op: K }> => write.op === op);

    await this.#transaction(async tx => {
      const times = await this.#hasPageTimes(tx);
      const formerParents = new Map<string, string | null>();
      const deletes = of('delete');
      if (deletes.length) {
        const rows = await this.#query(
          tx,
          `UPDATE "${T.pages}" AS p SET deletedAt = ?1, deletedBy = json_extract(v.value, '$.by'), version = p.version + 1,
             updatedBy = json_object('author', json_extract(v.value, '$.by')), updatedAt = ?1
           FROM json_each(?2) AS v
           WHERE p.id = json_extract(v.value, '$.id') AND p.version = json_extract(v.value, '$.ver') AND p.deletedAt IS NULL AND p.isScope = 0
           RETURNING id`,
          [now, json(deletes.map(w => ({ id: w.id, ver: required.get(w), by: w.deletedBy })))],
        );
        expectIds(
          rows,
          deletes.map(w => w.id),
        );
        const ids = json(deletes.map(w => w.id));
        await tx.execute({
          sql: `DELETE FROM "${T.pinAudiences}" WHERE pinId IN (SELECT id FROM "${T.pins}" WHERE pageId IN (SELECT value FROM json_each(?)))`,
          args: [ids],
        });
        await tx.execute({
          sql: `DELETE FROM "${T.pins}" WHERE pageId IN (SELECT value FROM json_each(?))`,
          args: [ids],
        });
        await this.#fills?.pagesDeleted(
          tx,
          deletes.map(w => w.id),
        );
      }
      const removes = of('remove-note');
      if (removes.length) {
        const rows = await this.#query(
          tx,
          `UPDATE "${T.notes}" AS n SET deletedAt = ?1, deletedBy = json_extract(v.value, '$.by'), version = n.version + 1, updatedAt = ?1
           FROM json_each(?2) AS v WHERE n.id = json_extract(v.value, '$.id') AND n.pageId = json_extract(v.value, '$.page') AND n.deletedAt IS NULL RETURNING id`,
          [now, json(removes.map(w => ({ id: w.id, by: w.deletedBy, page: w.pageId })))],
        );
        expectIds(
          rows,
          removes.map(w => w.id),
        );
      }

      // Creates and moves, in input order: a run of creates is one insert.
      const created = new Map<string, string>();
      const pending: Extract<KnowledgePageWrite, { op: 'create' }>[] = [];
      const flushCreates = async () => {
        if (!pending.length) return;
        const outside = [...new Set(pending.map(w => w.parentId).filter(id => !created.has(id)))];
        const paths = new Map(
          (
            await this.#query(
              tx,
              `SELECT id, path${this.#pageRecords ? ", json_extract(pageRecord, '$.requireStrictPages') AS strict" : ''} FROM "${T.pages}" WHERE id IN (SELECT value FROM json_each(?))`,
              [json(outside)],
            )
          ).map(row => [String(row.id), { path: String(row.path), strict: Number(row.strict) === 1 }]),
        );
        const records = pending.some(w => w.record);
        const rows = pending.map(w => {
          const outer = paths.get(w.parentId);
          const parentPath = created.get(w.parentId) ?? outer?.path;
          if (parentPath === undefined || (outer?.strict && !isStrictPageRecord(w.record)))
            throw new KnowledgeConflictError(w.parentId);
          const path = `${parentPath}${w.id}/`;
          created.set(w.id, path);
          return {
            id: w.id,
            scope: w.scopeId,
            key: w.key ?? null,
            parent: w.parentId,
            position: w.position,
            path,
            depth: w.depth,
            name: w.name,
            canonical: core.canonicalKnowledgeName(w.name),
            description: w.description || null,
            body: w.body ?? null,
            by: json(w.provenance),
            occurred: w.occurredAt ? w.occurredAt.toISOString() : null,
            record: w.record ? json(w.record) : null,
          };
        });
        pending.length = 0;
        await conflictOnKey(rows[0]!.id, () =>
          tx.execute({
            sql: `INSERT INTO "${T.pages}" (id, scopeId, isScope, key, parentId, position, path, depth, name, canonicalName, description, body, version, createdBy, updatedBy, createdAt, updatedAt${times ? ', occurredAt' : ''}${records ? ', pageRecord' : ''})
                  SELECT json_extract(value, '$.id'), json_extract(value, '$.scope'), 0, json_extract(value, '$.key'), json_extract(value, '$.parent'),
                    json_extract(value, '$.position'), json_extract(value, '$.path'), json_extract(value, '$.depth'), json_extract(value, '$.name'),
                    json_extract(value, '$.canonical'), json_extract(value, '$.description'), json_extract(value, '$.body'), 1,
                    json_extract(value, '$.by'), json_extract(value, '$.by'), ?, ?${times ? ", json_extract(value, '$.occurred')" : ''}${records ? ", json_extract(value, '$.record')" : ''} FROM json_each(?) ORDER BY key`,
            args: [now, now, json(rows)],
          }),
        );
      };
      for (const write of writes) {
        if (write.op === 'create') {
          pending.push(write);
          continue;
        }
        if (write.op !== 'move') continue;
        await flushCreates();
        // A move rewrites paths, so paths of pages created so far are read again when needed.
        created.clear();
        const rows = await this.#query(tx, `SELECT * FROM "${T.pages}" WHERE id IN (?, ?)`, [write.id, write.parentId]);
        const root = rows.find(row => String(row.id) === write.id);
        const parent = rows.find(row => String(row.id) === write.parentId);
        if (!root || !parent) throw new KnowledgeConflictError(write.id);
        checkPageRecordPlacement(write.record, toPage(parent), toPage(root));
        if (!formerParents.has(write.id)) {
          formerParents.set(write.id, root.parentId == null ? null : String(root.parentId));
        }
        const moved = await conflictOnKey(write.id, () =>
          this.#query(
            tx,
            `UPDATE "${T.pages}" SET parentId = ?, position = ?, key = COALESCE(?, key), version = version + 1, updatedBy = ?, updatedAt = ?
             WHERE id = ? AND version = ? AND deletedAt IS NULL AND isScope = 0 RETURNING id`,
            [
              write.parentId,
              write.position,
              write.key ?? null,
              json(write.provenance),
              now,
              write.id,
              required.get(write)!,
            ],
          ),
        );
        expectIds(moved, [write.id]);
        const oldPath = String(root.path);
        const within = prefixRange('path', oldPath);
        await tx.execute({
          sql: `UPDATE "${T.pages}" SET path = ? || substr(path, length(?) + 1), depth = depth + ?, scopeId = ? WHERE ${within.sql}`,
          args: [
            `${String(parent.path)}${write.id}/`,
            oldPath,
            write.depth - Number(root.depth),
            write.scopeId,
            ...within.args,
          ],
        });
      }
      await flushCreates();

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
        const rows = await this.#query(
          tx,
          `UPDATE "${T.pages}" AS p SET
             name = CASE WHEN json_type(v.value, '$.name') IS NULL THEN p.name ELSE json_extract(v.value, '$.name') END,
             canonicalName = CASE WHEN json_type(v.value, '$.name') IS NULL THEN p.canonicalName ELSE json_extract(v.value, '$.canonical') END,
             description = CASE WHEN json_type(v.value, '$.description') IS NULL THEN p.description ELSE NULLIF(json_extract(v.value, '$.description'), '') END,
             body = CASE WHEN json_type(v.value, '$.body') IS NULL THEN p.body ELSE json_extract(v.value, '$.body') END,
             ${times ? "occurredAt = CASE WHEN json_type(v.value, '$.occurred') IS NULL THEN p.occurredAt ELSE json_extract(v.value, '$.occurred') END," : ''}
             ${records ? "pageRecord = COALESCE(json_extract(v.value, '$.record'), p.pageRecord)," : ''}
             version = p.version + 1, updatedBy = json_extract(v.value, '$.by'), updatedAt = ?1
           FROM json_each(?2) AS v
           WHERE p.id = json_extract(v.value, '$.id') AND p.version = json_extract(v.value, '$.ver') AND p.deletedAt IS NULL ${this.#pageRecords ? "AND (p.pageRecord IS NULL OR json_type(v.value, '$.record') IS NOT NULL)" : ''}
           RETURNING id`,
          [
            now,
            json(
              round.map(w => ({
                id: w.id,
                ver: required.get(w),
                name: w.name,
                canonical: w.name === undefined ? undefined : core.canonicalKnowledgeName(w.name),
                description: w.description,
                body: w.body,
                by: json(w.provenance),
                occurred: w.occurredAt === undefined ? undefined : (w.occurredAt?.toISOString() ?? null),
                record: w.record && json(w.record),
              })),
            ),
          ],
        );
        expectIds(
          rows,
          round.map(w => w.id),
        );
      }
      const texts = of('update').filter(w => w.body !== undefined);
      if (texts.length) await this.#fills?.textSaved(tx, [...new Set(texts.map(w => w.id))]);

      // A page both moved and updated ends with the writer it would end with one by one.
      const lastWriters = knowledgePageWriteLastWriters(writes, runOrder);
      if (lastWriters.length) {
        await tx.execute({
          sql: `UPDATE "${T.pages}" AS p SET updatedBy = json_extract(v.value, '$.by') FROM json_each(?) AS v WHERE p.id = json_extract(v.value, '$.id')`,
          args: [json(lastWriters.map(w => ({ id: w.id, by: json(w.provenance) })))],
        });
      }

      const adds = of('add-note');
      if (adds.length) {
        await tx.execute({
          sql: `INSERT INTO "${T.notes}" (id, pageId, text, "when", provenance, version, createdAt, updatedAt)
                SELECT json_extract(value, '$.id'), json_extract(value, '$.page'), json_extract(value, '$.text'), json_extract(value, '$.when'),
                  json_extract(value, '$.by'), 1, ?, ? FROM json_each(?)`,
          args: [
            now,
            now,
            json(
              adds.map(w => ({
                id: w.id,
                page: w.pageId,
                text: w.text,
                when: w.when ? w.when.toISOString() : null,
                by: json(w.provenance),
              })),
            ),
          ],
        });
        const pairs = (pick: (write: (typeof adds)[number]) => string[]) =>
          json(adds.flatMap(w => [...new Set(pick(w))].map(target => [w.id, target])));
        await tx.execute({
          sql: `INSERT INTO "${T.stamps}" (noteId, scopeId) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`,
          args: [pairs(w => w.stampScopeIds)],
        });
        if (adds.some(w => w.mentions.length)) {
          await tx.execute({
            sql: `INSERT INTO "${T.mentions}" (noteId, pageId) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`,
            args: [pairs(w => w.mentions)],
          });
        }
      }

      // The last replace of a page wins, as it would one by one.
      const links = new Map(of('replace-links').map(w => [w.pageId, w.links]));
      if (links.size) {
        await tx.execute({
          sql: `DELETE FROM "${T.links}" WHERE fromPageId IN (SELECT value FROM json_each(?))`,
          args: [json([...links.keys()])],
        });
        const rows = [...links].flatMap(([from, list]) =>
          list.map(({ ref, toPageId, toItemId, count }) => ({
            from,
            ref,
            toPageId,
            toItemId: toItemId ?? null,
            count,
          })),
        );
        if (rows.length) {
          await tx.execute({
            sql: `INSERT INTO "${T.links}" (fromPageId, ref, toPageId, toItemId, count) SELECT json_extract(value, '$.from'), json_extract(value, '$.ref'), json_extract(value, '$.toPageId'), json_extract(value, '$.toItemId'), json_extract(value, '$.count') FROM json_each(?)`,
            args: [json(rows)],
          });
        }
      }

      // A batch doesn't place page items yet: one that would change a sequence's items is rolled back,
      // for its caller to write page by page.
      if (this.#pagesPlaced && (await this.#pagesPlaced(tx, knowledgePageWritePlacements(writes, formerParents))))
        throw new KnowledgePageBatchPlacementError();
      const events = writes.flatMap(write => {
        const event = knowledgePageWriteActivity(write);
        return event ? [event] : [];
      });
      if (events.length) {
        // seq is MAX(seq) + the row's input index + 1, inside the write transaction (see #logActivity).
        // Whether SQLite evaluates the MAX once or per inserted row, ORDER BY key keeps seq ascending in
        // input order, and the write transaction keeps other writers out until commit.
        await tx.execute({
          sql: `INSERT INTO "${T.activity}" (id, action, scopeId, pageId, noteId, provenance, createdAt, seq)
                SELECT json_extract(value, '$.id'), json_extract(value, '$.action'), json_extract(value, '$.scope'), json_extract(value, '$.page'),
                  json_extract(value, '$.note'), json_extract(value, '$.by'), ?, (SELECT COALESCE(MAX(seq), 0) FROM "${T.activity}") + key + 1
                FROM json_each(?) ORDER BY key`,
          args: [
            now,
            json(
              events.map(e => ({
                id: createKnowledgeUlid(),
                action: e.action,
                scope: e.scopeId,
                page: e.pageId,
                note: e.noteId ?? null,
                by: json(e.provenance),
              })),
            ),
          ],
        });
      }
    });
  }

  readonly routes: NonNullable<KnowledgePageStore['routes']> = {
    publish: async edge => {
      await this.#transaction(async tx => {
        await tx.execute({
          sql: `INSERT INTO "${T.routes}" (id,source_id,target_id) VALUES (?,?,?)`,
          args: [edge.id, edge.sourceId, edge.targetId],
        });
      });
    },
    remove: async id => {
      await this.#transaction(async tx => {
        await tx.execute({ sql: `DELETE FROM "${T.routes}" WHERE id = ?`, args: [id] });
      });
    },
    list: async () =>
      (await this.#query(this.#read, `SELECT id,source_id,target_id FROM "${T.routes}"`)).map(row => ({
        id: String(row.id),
        sourceId: String(row.source_id),
        targetId: String(row.target_id),
      })),
  };

  async replacePageBodyLinks(input: Parameters<KnowledgePageStore['replacePageBodyLinks']>[0]): Promise<void> {
    refuseNulText(input, TEXT_FIELDS['replace-links']);
    await this.#transaction(async tx => {
      await tx.execute({ sql: `DELETE FROM "${T.links}" WHERE fromPageId = ?`, args: [input.pageId] });
      if (input.links.length === 0) return;
      await tx.execute({
        sql: `INSERT INTO "${T.links}" (fromPageId, ref, toPageId, toItemId, count) SELECT ?, json_extract(value, '$.ref'), json_extract(value, '$.toPageId'), json_extract(value, '$.toItemId'), json_extract(value, '$.count') FROM json_each(?)`,
        args: [
          input.pageId,
          JSON.stringify(
            input.links.map(({ ref, toPageId, toItemId, count }) => ({
              ref,
              toPageId,
              toItemId: toItemId ?? null,
              count,
            })),
          ),
        ],
      });
    });
  }

  async listPageBodyLinkSources(
    input: Parameters<KnowledgePageStore['listPageBodyLinkSources']>[0],
  ): Promise<string[]> {
    const refs = input.refs ?? [];
    const targets = input.toPageIds ?? [];
    if (refs.length === 0 && targets.length === 0) return [];
    const rows = await this.#query(
      this.#read,
      `SELECT DISTINCT fromPageId FROM "${T.links}" WHERE (toPageId IS NULL AND ref IN (SELECT value FROM json_each(?))) OR toPageId IN (SELECT value FROM json_each(?)) ORDER BY fromPageId`,
      [jsonList(refs), jsonList(targets)],
    );
    return rows.map(row => String(row.fromPageId));
  }

  async listPageBodyLinkSourcesByRef(input: { refs: string[]; toPageIds: string[] }): Promise<string[]> {
    if (!input.refs.length || !input.toPageIds.length) return [];
    const rows = await this.#query(
      this.#read,
      `SELECT DISTINCT fromPageId FROM "${T.links}" WHERE toPageId IN (SELECT value FROM json_each(?)) AND ref IN (SELECT value FROM json_each(?)) ORDER BY fromPageId`,
      [jsonList(input.toPageIds), jsonList(input.refs)],
    );
    return rows.map(row => String(row.fromPageId));
  }

  async #hasItemLinkTables(): Promise<boolean> {
    if (!this.#itemLinks) return false;
    const rows = await this.#query(this.#read, 'SELECT name FROM sqlite_master WHERE type = ? AND name IN (?, ?, ?)', [
      'table',
      this.#itemLinks.links,
      this.#itemLinks.items,
      this.#itemLinks.sequences,
    ]);
    return rows.length === 3;
  }

  /**
   * Visible links touching `ids` (from them for `out`, to them for `in`): resolved, both ends live
   * and readable, not self-links; a note link also needs a visible live note. One row per
   * (from, to, kind), counts summed.
   */
  async #links(
    read: KnowledgeReadScope,
    kinds: Parameters<KnowledgePageStore['listPageLinks']>[0]['kinds'],
    ids: string[],
    direction: 'in' | 'out' | 'both',
  ): Promise<Row[]> {
    const wanted = new Set(kinds ?? ['body', 'note']);
    const touches = (from: string, to: string): Fragment => {
      const parts: string[] = [];
      const args: InValue[] = [];
      if (direction !== 'in') {
        parts.push(`${from} IN (SELECT value FROM json_each(?))`);
        args.push(jsonList(ids));
      }
      if (direction !== 'out') {
        parts.push(`${to} IN (SELECT value FROM json_each(?))`);
        args.push(jsonList(ids));
      }
      return { sql: `(${parts.join(' OR ')})`, args };
    };
    const sources: string[] = [];
    const args: InValue[] = [];
    if (wanted.has('body')) {
      const itemTables = this.#itemLinks && (await this.#hasItemLinkTables()) ? this.#itemLinks : undefined;
      // A link to an item counts only while that item is live and readable; it never falls back to its page.
      const targetLive = (alias: string): Fragment => {
        if (!itemTables) return { sql: `${alias}.toItemId IS NULL`, args: [] };
        const stamped = itemReadable('ti', read);
        return {
          sql: `(${alias}.toItemId IS NULL OR EXISTS (SELECT 1 FROM "${itemTables.items}" ti WHERE ti.sequenceId = ${alias}.toPageId AND ti.id = ${alias}.toItemId AND ti.deletedAt IS NULL AND ${stamped.sql}))`,
          args: stamped.args,
        };
      };
      const near = touches('l.fromPageId', 'l.toPageId');
      const live = targetLive('l');
      sources.push(
        `SELECT l.fromPageId AS fromPageId, l.toPageId AS toPageId, 'body' AS kind, l.count AS count FROM "${T.links}" l WHERE l.toPageId IS NOT NULL AND ${near.sql} AND ${live.sql}`,
      );
      args.push(...near.args, ...live.args);
      if (itemTables) {
        // One link per live item and target page, whatever its ref count.
        const itemNear = touches('il.sequenceId', 'il.toPageId');
        const itemLive = targetLive('il');
        const stamped = itemReadable('i', read);
        sources.push(
          `SELECT il.sequenceId AS fromPageId, il.toPageId AS toPageId, 'body' AS kind, 1 AS count FROM (SELECT DISTINCT il.sequenceId, il.itemId, il.toPageId FROM "${itemTables.links}" il WHERE il.toPageId IS NOT NULL AND ${itemNear.sql} AND ${itemLive.sql}) il JOIN "${itemTables.items}" i ON i.sequenceId = il.sequenceId AND i.id = il.itemId AND i.deletedAt IS NULL WHERE ${stamped.sql}`,
        );
        args.push(...itemNear.args, ...itemLive.args, ...stamped.args);
      }
    }
    if (wanted.has('note')) {
      const near = touches('n.pageId', 'm.pageId');
      const visible = noteReadable('n', read);
      sources.push(
        `SELECT n.pageId AS fromPageId, m.pageId AS toPageId, 'note' AS kind, 1 AS count FROM "${T.mentions}" m JOIN "${T.notes}" n ON n.id = m.noteId WHERE n.deletedAt IS NULL AND ${near.sql} AND ${visible.sql}`,
      );
      args.push(...near.args, ...visible.args);
    }
    if (sources.length === 0) return [];
    const fromReadable = pageReadable('fp', read);
    const toReadable = pageReadable('tp', read);
    return this.#query(
      this.#read,
      `SELECT e.fromPageId AS fromPageId, e.toPageId AS toPageId, e.kind AS kind, SUM(e.count) AS count
        FROM (${sources.join(' UNION ALL ')}) e
        JOIN "${T.pages}" fp ON fp.id = e.fromPageId AND fp.deletedAt IS NULL AND ${fromReadable.sql}
        JOIN "${T.pages}" tp ON tp.id = e.toPageId AND tp.deletedAt IS NULL AND ${toReadable.sql}
        WHERE e.fromPageId <> e.toPageId
        GROUP BY e.fromPageId, e.toPageId, e.kind
        ORDER BY e.fromPageId, e.toPageId, CASE e.kind WHEN 'body' THEN 0 ELSE 1 END`,
      [...args, ...fromReadable.args, ...toReadable.args],
    );
  }

  async countPageLinks(
    input: Parameters<KnowledgePageStore['countPageLinks']>[0],
  ): Promise<Record<string, { in: number; out: number }>> {
    const ids = [...new Set(input.pageIds)];
    const linked = new Map(ids.map(id => [id, { in: new Set<string>(), out: new Set<string>() }]));
    if (ids.length === 0) return {};
    for (const row of await this.#links(input.read, input.kinds, ids, 'both')) {
      const from = String(row.fromPageId);
      const to = String(row.toPageId);
      linked.get(from)?.out.add(to);
      linked.get(to)?.in.add(from);
    }
    return Object.fromEntries([...linked].map(([id, sets]) => [id, { in: sets.in.size, out: sets.out.size }]));
  }

  async listPageLinks(
    input: Parameters<KnowledgePageStore['listPageLinks']>[0],
  ): ReturnType<KnowledgePageStore['listPageLinks']> {
    const limit = input.limit ?? 1_000;
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Knowledge link limit must be a positive integer');
    const ids = [...new Set(input.pageIds)];
    if (ids.length === 0) return [];
    const core = await loadPagesCore();
    const rows = await this.#links(input.read, input.kinds, ids, input.direction ?? 'both');
    return rows.slice(0, Math.min(limit, core.MAX_KNOWLEDGE_PAGE_LINKS)).map(row => ({
      fromPageId: String(row.fromPageId),
      toPageId: String(row.toPageId),
      kind: row.kind === 'note' ? 'note' : 'body',
      count: Number(row.count),
    }));
  }

  async listItemLinkWindow(
    input: Parameters<KnowledgePageStore['listItemLinkWindow']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinkWindow']> {
    const { itemIds, share } = knowledgeItemLinkWindowShare(input);
    if (!this.#itemLinks || !(await this.#hasItemLinkTables())) return [];
    const { links, items, sequences } = this.#itemLinks;
    const read = input.read;
    const livePage = (alias: string, id: string) => {
      const readable = pageReadable(alias, read);
      return {
        sql: `EXISTS (SELECT 1 FROM "${T.pages}" ${alias} WHERE ${alias}.id = ${id} AND ${alias}.deletedAt IS NULL AND ${readable.sql})`,
        args: readable.args,
      };
    };
    const liveItem = (alias: string, pageCol: string, itemCol: string) => {
      const readable = itemReadable(alias, read);
      return {
        sql: `EXISTS (SELECT 1 FROM "${items}" ${alias} JOIN "${sequences}" ${alias}q ON ${alias}q.pageId = ${alias}.sequenceId WHERE ${alias}.sequenceId = ${pageCol} AND ${alias}.id = ${itemCol} AND ${alias}.deletedAt IS NULL AND ${readable.sql})`,
        args: readable.args,
      };
    };
    // The other end sorts by page, then item with the page itself first; a cursor continues after it.
    const past = (pageCol: string, itemCol: string, after: KnowledgeItemLinkEnd | undefined) =>
      after
        ? {
            sql: `(${pageCol} > ? OR (${pageCol} = ? AND ${itemCol} IS NOT NULL AND (? IS NULL OR ${itemCol} > ?)))`,
            args: [after.pageId, after.pageId, after.itemId, after.itemId],
          }
        : { sql: 'TRUE', args: [] };
    const timeline = livePage('tp', '?');
    const wanted = liveItem('ti', '?', '?');
    const result: KnowledgeItemLinkWindowItem[] = [];
    for (const itemId of itemIds) {
      const [visible] = await this.#query(this.#read, `SELECT ${timeline.sql} AND ${wanted.sql} AS ok`, [
        input.pageId,
        ...timeline.args,
        input.pageId,
        itemId,
        ...wanted.args,
      ]);
      if (!visible?.ok) continue;
      // The edge reads run as their own statements: each rechecks the item, so an edit that hides it
      // between reads returns none of its links.
      const still = {
        sql: `${timeline.sql} AND ${wanted.sql}`,
        args: [input.pageId, ...timeline.args, input.pageId, itemId, ...wanted.args],
      };
      const source = liveItem('si', 'il.sequenceId', 'il.itemId');
      const fromPage = livePage('fp', 's.pageId');
      const sinceIn = past('s.pageId', 's.itemId', input.after?.[itemId]?.in);
      const incoming = await this.#query(
        this.#read,
        `SELECT s.pageId AS pageId, s.itemId AS itemId, SUM(s.count) AS count FROM (
            SELECT l.fromPageId AS pageId, NULL AS itemId, l.count AS count
              FROM "${T.links}" l WHERE l.toPageId = ? AND l.toItemId = ?
            UNION ALL
            SELECT il.sequenceId, il.itemId, il.count
              FROM "${links}" il WHERE il.toPageId = ? AND il.toItemId = ? AND ${source.sql}
          ) s
          WHERE ${sinceIn.sql} AND ${fromPage.sql} AND ${still.sql}
          GROUP BY s.pageId, s.itemId
          ORDER BY s.pageId, s.itemId IS NOT NULL, s.itemId
          LIMIT ?`,
        [
          input.pageId,
          itemId,
          input.pageId,
          itemId,
          ...source.args,
          ...sinceIn.args,
          ...fromPage.args,
          ...still.args,
          share + 1,
        ],
      );
      const toPage = livePage('op', 'il.toPageId');
      const toItem = liveItem('oi', 'il.toPageId', 'il.toItemId');
      const sinceOut = past('il.toPageId', 'il.toItemId', input.after?.[itemId]?.out);
      const outgoing = await this.#query(
        this.#read,
        `SELECT il.toPageId AS pageId, il.toItemId AS itemId, SUM(il.count) AS count
          FROM "${links}" il
          WHERE il.sequenceId = ? AND il.itemId = ? AND il.toPageId IS NOT NULL
            AND ${sinceOut.sql} AND ${toPage.sql} AND (il.toItemId IS NULL OR ${toItem.sql})
            AND ${still.sql}
          GROUP BY il.toPageId, il.toItemId
          ORDER BY il.toPageId, il.toItemId IS NOT NULL, il.toItemId
          LIMIT ?`,
        [input.pageId, itemId, ...sinceOut.args, ...toPage.args, ...toItem.args, ...still.args, share + 1],
      );
      const self = { pageId: input.pageId, itemId };
      const end = (row: Record<string, unknown>) => ({
        pageId: String(row.pageId),
        itemId: row.itemId === null ? null : String(row.itemId),
      });
      const pageOf = (edges: KnowledgeItemLinkEdge[], side: 'from' | 'to') => {
        edges.sort((a, b) => compareKnowledgeItemLinkEnds(a[side], b[side]));
        return { edges: edges.slice(0, share), more: edges.length > share };
      };
      result.push({
        itemId,
        in: pageOf(
          incoming.map(row => ({ from: end(row), to: { ...self }, count: Number(row.count) })),
          'from',
        ),
        out: pageOf(
          outgoing.map(row => ({ from: { ...self }, to: end(row), count: Number(row.count) })),
          'to',
        ),
      });
    }
    return result;
  }

  async listItemLinksTo(
    input: Parameters<KnowledgePageStore['listItemLinksTo']>[0],
  ): ReturnType<KnowledgePageStore['listItemLinksTo']> {
    const limit = knowledgeItemLinkLimit(input.limit);
    if (!this.#itemLinks || !(await this.#hasItemLinkTables())) return { edges: [], more: false };
    const { links, items, sequences } = this.#itemLinks;
    const livePage = (alias: string, id: string) => {
      const readable = pageReadable(alias, input.read);
      return {
        sql: `EXISTS (SELECT 1 FROM "${T.pages}" ${alias} WHERE ${alias}.id = ${id} AND ${alias}.deletedAt IS NULL AND ${readable.sql})`,
        args: readable.args,
      };
    };
    const target = livePage('tp', '?');
    const timeline = livePage('fp', 'il.sequenceId');
    const item = itemReadable('si', input.read);
    // Items sort after their page's own end, so a page end continues at that page's first item.
    const past = !input.after
      ? { sql: 'TRUE', args: [] as InValue[] }
      : input.after.itemId === null
        ? { sql: 'il.sequenceId >= ?', args: [input.after.pageId] }
        : {
            sql: '(il.sequenceId > ? OR (il.sequenceId = ? AND il.itemId > ?))',
            args: [input.after.pageId, input.after.pageId, input.after.itemId],
          };
    const rows = await this.#query(
      this.#read,
      `SELECT il.sequenceId AS sequenceId, il.itemId AS itemId, SUM(il.count) AS count FROM "${links}" il
        WHERE il.toPageId = ? AND il.toItemId IS NULL AND ${past.sql} AND ${target.sql}
          AND EXISTS (SELECT 1 FROM "${items}" si JOIN "${sequences}" sq ON sq.pageId = si.sequenceId WHERE si.sequenceId = il.sequenceId AND si.id = il.itemId AND si.deletedAt IS NULL AND ${item.sql})
          AND ${timeline.sql}
        GROUP BY il.sequenceId, il.itemId
        ORDER BY il.sequenceId, il.itemId
        LIMIT ?`,
      [input.pageId, ...past.args, input.pageId, ...target.args, ...item.args, ...timeline.args, limit + 1],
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
    if (ids.length === 0) return counts;
    const readable = noteReadable('n', input.read);
    const rows = await this.#query(
      this.#read,
      `SELECT n.pageId AS pageId, COUNT(*) AS total FROM "${T.notes}" n WHERE n.pageId IN (SELECT value FROM json_each(?)) AND n.deletedAt IS NULL AND ${readable.sql} GROUP BY n.pageId`,
      [jsonList(ids), ...readable.args],
    );
    for (const row of rows) counts[String(row.pageId)] = Number(row.total);
    return counts;
  }

  async listNotesMentioning(input: {
    pageId: string;
    read: KnowledgeReadScope;
    cursor?: string;
    limit?: number;
  }): Promise<KnowledgeNoteListOutput> {
    const core = await loadPagesCore();
    const limit = limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const cursor = decodeCursor(input.cursor, 2);
    const readable = noteReadable('n', input.read);
    const args: InValue[] = [input.pageId, input.pageId, ...readable.args];
    let after = '';
    if (cursor) {
      after = ` AND (n.createdAt < ? OR (n.createdAt = ? AND n.id < ?))`;
      args.push(cursor[0]!, cursor[0]!, cursor[1]!);
    }
    args.push(limit + 1);
    const rows = await this.#query(
      this.#read,
      `SELECT n.* FROM "${T.notes}" n WHERE n.pageId <> ? AND n.deletedAt IS NULL AND EXISTS (SELECT 1 FROM "${T.mentions}" m WHERE m.noteId = n.id AND m.pageId = ?) AND ${readable.sql}${after} ORDER BY n.createdAt DESC, n.id DESC LIMIT ?`,
      args,
    );
    return this.#noteOutput(rows, limit);
  }

  async #noteOutput(rows: Row[], limit: number): Promise<KnowledgeNoteListOutput> {
    const page = rows.slice(0, limit);
    return {
      notes: await this.#hydrateNotes(this.#read, page),
      ...(rows.length > limit
        ? { nextCursor: encodeCursor([String(page[page.length - 1]!.createdAt), String(page[page.length - 1]!.id)]) }
        : {}),
    };
  }

  async #assertScopes(tx: PageExecutor, ids: string[]): Promise<void> {
    if (ids.length === 0)
      throw new KnowledgeToolInputError('KNOWLEDGE_NOTE_STAMP_REQUIRED', 'A note needs at least one stamp scope');
    const found = await this.#query(
      tx,
      `SELECT id FROM "${T.pages}" WHERE isScope = 1 AND id IN (SELECT value FROM json_each(?))`,
      [jsonList(ids)],
    );
    const known = new Set(found.map(row => String(row.id)));
    const missing = ids.find(id => !known.has(id));
    if (missing)
      throw new KnowledgeToolInputError('KNOWLEDGE_NOTE_STAMP_INVALID', `Note stamp ${missing} is not a scope page`);
  }

  async addNote(input: AddKnowledgeNoteInput): Promise<KnowledgeNote> {
    refuseNulText(input, TEXT_FIELDS['add-note']);
    await assertKnowledgeNoteTextWithinBound(input.text);
    return this.#transaction(async tx => {
      const page = await this.#livePage(tx, input.pageId);
      const stamps = [...new Set(input.stampScopeIds)];
      await this.#assertScopes(tx, stamps);
      const mentions = [...new Set(input.mentions)];
      for (const mention of mentions) await this.#livePage(tx, mention);
      const id = input.id ?? createKnowledgeUlid();
      if ((await this.#query(tx, `SELECT 1 FROM "${T.notes}" WHERE id = ?`, [id])).length > 0) {
        throw new KnowledgeConflictError(id);
      }
      const now = new Date().toISOString();
      await tx.execute({
        sql: `INSERT INTO "${T.notes}" (id, pageId, text, "when", provenance, version, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        args: [
          id,
          input.pageId,
          input.text,
          input.when ? input.when.toISOString() : null,
          JSON.stringify(input.provenance),
          now,
          now,
        ],
      });
      for (const stamp of stamps) {
        await tx.execute({ sql: `INSERT INTO "${T.stamps}" (noteId, scopeId) VALUES (?, ?)`, args: [id, stamp] });
      }
      for (const mention of mentions) {
        await tx.execute({ sql: `INSERT INTO "${T.mentions}" (noteId, pageId) VALUES (?, ?)`, args: [id, mention] });
      }
      await this.#logActivity(
        tx,
        'note-added',
        { scopeId: String(page.scopeId), pageId: input.pageId, noteId: id, provenance: input.provenance },
        now,
      );
      return (await this.#noteById(tx, id))!;
    });
  }

  async #noteWithPage(tx: PageExecutor, id: string): Promise<{ note: Row; page: Row }> {
    const note = (await this.#query(tx, `SELECT * FROM "${T.notes}" WHERE id = ?`, [id]))[0];
    if (!note) throw new KnowledgeNotFoundError('note', id);
    const page = await this.#pageRow(tx, String(note.pageId));
    if (!page) throw new KnowledgeNotFoundError('page', String(note.pageId));
    return { note, page };
  }

  async restampNote(input: {
    id: string;
    expectedVersion: number;
    stampScopeIds: string[];
    provenance: KnowledgeProvenance;
  }): Promise<KnowledgeNote> {
    refuseNulText(input, ['provenance']);
    return this.#transaction(async tx => {
      const { note, page } = await this.#noteWithPage(tx, input.id);
      if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      if (Number(note.version) !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      const stamps = [...new Set(input.stampScopeIds)];
      await this.#assertScopes(tx, stamps);
      const now = new Date().toISOString();
      await tx.execute({ sql: `DELETE FROM "${T.stamps}" WHERE noteId = ?`, args: [input.id] });
      for (const stamp of stamps) {
        await tx.execute({ sql: `INSERT INTO "${T.stamps}" (noteId, scopeId) VALUES (?, ?)`, args: [input.id, stamp] });
      }
      await tx.execute({
        sql: `UPDATE "${T.notes}" SET version = version + 1, updatedAt = ? WHERE id = ?`,
        args: [now, input.id],
      });
      await this.#logActivity(
        tx,
        'note-restamped',
        { scopeId: String(page.scopeId), pageId: String(page.id), noteId: input.id, provenance: input.provenance },
        now,
      );
      return (await this.#noteById(tx, input.id))!;
    });
  }

  async removeNote(input: { id: string; deletedBy: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote> {
    refuseNulText(input, TEXT_FIELDS['remove-note']);
    return this.#transaction(async tx => {
      const { note, page } = await this.#noteWithPage(tx, input.id);
      if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      const now = new Date().toISOString();
      await tx.execute({
        sql: `UPDATE "${T.notes}" SET deletedAt = ?, deletedBy = ?, version = version + 1, updatedAt = ? WHERE id = ?`,
        args: [now, input.deletedBy, now, input.id],
      });
      await this.#logActivity(
        tx,
        'note-removed',
        { scopeId: String(page.scopeId), pageId: String(page.id), noteId: input.id, provenance: input.provenance },
        now,
      );
      return (await this.#noteById(tx, input.id))!;
    });
  }

  async restoreNote(input: { id: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote> {
    refuseNulText(input, ['provenance']);
    return this.#transaction(async tx => {
      const { note, page } = await this.#noteWithPage(tx, input.id);
      if (!note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      const now = new Date().toISOString();
      await tx.execute({
        sql: `UPDATE "${T.notes}" SET deletedAt = NULL, deletedBy = NULL, version = version + 1, updatedAt = ? WHERE id = ?`,
        args: [now, input.id],
      });
      await this.#logActivity(
        tx,
        'note-restored',
        { scopeId: String(page.scopeId), pageId: String(page.id), noteId: input.id, provenance: input.provenance },
        now,
      );
      const restored = (await this.#noteById(tx, input.id))!;
      await this.#manifest(tx).commit({
        namespace: 'knowledgerestores',
        changes: [
          {
            key: 'restore:' + crypto.randomUUID(),
            expected: null,
            value: JSON.stringify({ id: input.id, version: restored.version }),
          },
        ],
      });
      return restored;
    });
  }

  // Search and activity

  async searchPages(input: SearchKnowledgePagesInput): Promise<KnowledgePageSearchHit[]> {
    if (input.properties !== undefined)
      (await import('@mastra/core/storage')).checkKnowledgeSearchProperties(input.properties);
    if (input.scopeIds?.length === 0) return [];
    const words = knowledgeSearchWords(input.query);
    if (!words.length && !input.properties) return [];
    const phrase = input.query.trim().toLowerCase().replace(/\s+/g, ' ');
    const limit = Math.max(1, input.limit ?? 20);
    const globs = words.map(knowledgeSearchGlobs);
    const readable = pageReadable('p', input.read);
    const noteVisible = noteReadable('n', input.read);
    let scopeFilter = input.scopeIds ? ` AND p.scopeId IN (SELECT value FROM json_each(?))` : '';
    const scopeArgs: InValue[] = input.scopeIds ? [jsonList(input.scopeIds)] : [];
    scopeFilter += pageFilter(input.properties, scopeArgs);
    const field = (column: string, word: number) => {
      const lower = `lower(COALESCE(${column}, ''))`;
      const folded = needsDottedIFold(words[word]!) ? `replace(${lower}, 'İ', 'i̇')` : lower;
      return `(${globs[word]!.map(() => `${folded} GLOB ?`).join(' OR ')})`;
    };
    const pageHas = (i: number) => `(${field('p.name', i)} OR ${field('p.description', i)} OR ${field('p.body', i)})`;
    const noteHas = (i: number) => field('n.text', i);
    const triple = globs.flatMap(patterns => [...patterns, ...patterns, ...patterns]);
    const pagesFrom = `FROM "${T.pages}" p WHERE p.deletedAt IS NULL AND p.isScope = 0 AND ${readable.sql}${scopeFilter}`;
    const notesFrom = `FROM "${T.notes}" n JOIN "${T.pages}" p ON p.id = n.pageId WHERE n.deletedAt IS NULL AND p.deletedAt IS NULL${scopeFilter} AND ${noteVisible.sql}`;

    if (!words.length) {
      const rows = await this.#query(this.#read, `SELECT p.* ${pagesFrom} ORDER BY p.name,p.id LIMIT ?`, [
        ...readable.args,
        ...scopeArgs,
        limit,
      ]);
      return rows.map(row => ({ type: 'page', page: toPage(row) }));
    }
    const single = words.length === 1;
    let weights = [1];
    if (!single) {
      // How many searchable documents (pages and notes) there are, and how many contain each word.
      const count = (has: (i: number) => string) =>
        ['COUNT(*) AS total', ...words.map((_, i) => `SUM(CASE WHEN ${has(i)} THEN 1 ELSE 0 END) AS df${i}`)].join(
          ', ',
        );
      const [pageStats] = await this.#query(this.#read, `SELECT ${count(pageHas)} ${pagesFrom}`, [
        ...triple,
        ...readable.args,
        ...scopeArgs,
      ]);
      const [noteStats] = await this.#query(this.#read, `SELECT ${count(noteHas)} ${notesFrom}`, [
        ...globs.flat(),
        ...scopeArgs,
        ...noteVisible.args,
      ]);
      const stat = (row: Row | undefined, key: string) => Number(row?.[key] ?? 0);
      weights = knowledgeSearchTermWeights(
        words.map((_, i) => stat(pageStats, `df${i}`) + stat(noteStats, `df${i}`)),
        stat(pageStats, 'total') + stat(noteStats, 'total'),
      );
    }
    const sum = (term: (i: number) => string) => words.map((_, i) => term(i)).join(' + ');
    const pageScore = single ? '1' : sum(i => `(CASE WHEN ${pageHas(i)} THEN ? ELSE 0 END)`);
    const pageScoreArgs = single
      ? []
      : globs.flatMap((patterns, i) => [...patterns, ...patterns, ...patterns, weights[i]!]);
    const pageMatched = single ? '1' : sum(i => `(CASE WHEN ${pageHas(i)} THEN 1 ELSE 0 END)`);
    // A single match is already required by the filter. If neither higher field matches, it is in the body.
    const pagePoints = single
      ? `(CASE WHEN ${field('p.name', 0)} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.name} WHEN ${field('p.description', 0)} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.description} ELSE ${KNOWLEDGE_SEARCH_WEIGHTS.body} END)`
      : sum(
          i =>
            `(CASE WHEN ${field('p.name', i)} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.name} WHEN ${field('p.description', i)} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.description} WHEN ${field('p.body', i)} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.body} ELSE 0 END)`,
        );
    const pageRows = await this.#query(
      this.#read,
      `SELECT * FROM (SELECT p.*, CASE WHEN instr(p.canonicalName, ?) > 0 THEN 0 ELSE 1 END AS searchTier, (${pageScore}) AS searchScore, (${pageMatched}) AS searchMatched, (${pagePoints}) AS searchPoints ${pagesFrom}${single ? ` AND ${pageHas(0)}` : ''}) WHERE searchMatched > 0 ORDER BY searchTier, searchScore DESC, searchMatched DESC, searchPoints DESC, updatedAt DESC, id ASC LIMIT ?`,
      single
        ? [phrase, ...globs[0]!, ...globs[0]!, ...readable.args, ...scopeArgs, ...triple, limit]
        : [phrase, ...pageScoreArgs, ...triple, ...triple, ...readable.args, ...scopeArgs, limit],
    );
    const noteScore = single ? '1' : sum(i => `(CASE WHEN ${noteHas(i)} THEN ? ELSE 0 END)`);
    const noteScoreArgs = single ? [] : globs.flatMap((patterns, i) => [...patterns, weights[i]!]);
    const noteMatched = single ? '1' : sum(i => `(CASE WHEN ${noteHas(i)} THEN 1 ELSE 0 END)`);
    const noteRows = await this.#query(
      this.#read,
      `SELECT * FROM (SELECT n.*, (${noteScore}) AS searchScore, (${noteMatched}) AS searchMatched ${notesFrom}${single ? ` AND ${noteHas(0)}` : ''}) WHERE searchMatched > 0 ORDER BY searchScore DESC, searchMatched DESC, updatedAt DESC, id ASC LIMIT ?`,
      single
        ? [...scopeArgs, ...noteVisible.args, ...globs[0]!, limit]
        : [...noteScoreArgs, ...globs.flat(), ...scopeArgs, ...noteVisible.args, limit],
    );

    const ranked: (KnowledgeSearchRank & { hit: () => Promise<KnowledgePageSearchHit | null> })[] = pageRows.map(
      row => {
        const page = toPage(row);
        return {
          tier: Number(row.searchTier),
          score: Number(row.searchScore),
          matched: Number(row.searchMatched),
          points: Number(row.searchPoints),
          updatedAt: page.updatedAt,
          type: 'page',
          id: page.id,
          hit: async () => ({ type: 'page', page }),
        };
      },
    );
    const notes = await this.#hydrateNotes(this.#read, noteRows);
    notes.forEach((note, i) => {
      const row = noteRows[i]!;
      const matched = Number(row.searchMatched);
      ranked.push({
        tier: 1,
        score: Number(row.searchScore),
        matched,
        points: matched * KNOWLEDGE_SEARCH_WEIGHTS.body,
        updatedAt: note.updatedAt,
        type: 'note',
        id: note.id,
        // The parent is read again, so check it again: a page moved out of the reader's scopes since the
        // note query must not come back with the note.
        hit: async () => {
          const [page] = await this.#query(
            this.#read,
            `SELECT p.* FROM "${T.pages}" p WHERE p.id = ? AND p.deletedAt IS NULL AND ${readable.sql}${scopeFilter}`,
            [note.pageId, ...readable.args, ...scopeArgs],
          );
          return page ? { type: 'note', note, page: toPage(page) } : null;
        },
      });
    });
    const hits: KnowledgePageSearchHit[] = [];
    for (const rank of ranked.sort(compareKnowledgeSearchHits).slice(0, limit)) {
      const hit = await rank.hit();
      if (hit) hits.push(hit);
    }
    return hits;
  }

  async listPageActivity(input: KnowledgePageActivityInput): Promise<KnowledgePageActivityPage> {
    const core = await loadPagesCore();
    const limit = limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    // Dated mode orders by (createdAt, id) and uses a two-part cursor; the undated id order and
    // one-part cursor stay as they were.
    const ascending = input.order === 'asc';
    const dated = input.since !== undefined || input.until !== undefined || input.before !== undefined || ascending;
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
    const after = ascending ? (input.after ?? input.cursor) : undefined;
    const seqAfter = after === undefined ? undefined : parseActivityPosition(after);
    const cursor = ascending ? undefined : decodeCursor(input.cursor, dated ? 2 : 1);
    const readable = pageReadable('p', input.read);
    const noteVisible = noteReadable('n', input.read);
    const args: InValue[] = [...readable.args];
    let filters = '';
    if (input.scopeId !== undefined) {
      filters += ` AND p.scopeId = ?`;
      args.push(input.scopeId);
    }
    if (input.pageId !== undefined) {
      filters += ` AND e.pageId = ?`;
      args.push(input.pageId);
    }
    if (input.folderId !== undefined) {
      // The folder and every page under it, deleted ones included, worked out once per read.
      filters += ` AND e.pageId IN (WITH RECURSIVE d(id, n) AS (SELECT ?, 0 UNION ALL SELECT c.id, d.n + 1 FROM "${T.pages}" c JOIN d ON c.parentId = d.id WHERE c.isScope = 0 AND d.n < ${MAX_FOLDER_DEPTH}) SELECT id FROM d)`;
      args.push(input.folderId);
    }
    if (input.since !== undefined) {
      filters += ` AND e.createdAt >= ?`;
      args.push(input.since.toISOString());
    }
    if (input.until !== undefined) {
      filters += ` AND e.createdAt < ?`;
      args.push(input.until.toISOString());
    }
    const position = input.before
      ? [input.before.createdAt.toISOString(), input.before.id]
      : dated
        ? cursor
        : undefined;
    if (seqAfter !== undefined) {
      // Checked in the same statement as the events. MAX(seq) only drops when the file goes back to
      // an older copy; clearAll and rebaseActivityFeed change the incarnation.
      filters += ` AND ${FEED_INCARNATION} = ? AND ? <= (SELECT COALESCE(MAX(seq), 0) FROM "${T.activity}") AND e.seq > ?`;
      args.push(seqAfter.incarnation, seqAfter.seq, seqAfter.seq);
    } else if (position) {
      filters += ` AND (e.createdAt < ? OR (e.createdAt = ? AND e.id < ?))`;
      args.push(position[0]!, position[0]!, position[1]!);
    } else if (!dated && cursor) {
      filters += ` AND e.id < ?`;
      args.push(cursor[0]!);
    }
    args.push(...noteVisible.args, limit + 1);
    const events = `SELECT e.* FROM "${T.activity}" e JOIN "${T.pages}" p ON p.id = e.pageId WHERE ${readable.sql}${filters} AND (e.noteId IS NULL OR EXISTS (SELECT 1 FROM "${T.notes}" n WHERE n.id = e.noteId AND ${noteVisible.sql})) ORDER BY ${ascending ? 'e.seq ASC' : dated ? 'e.createdAt DESC, e.id DESC' : 'e.id DESC'} LIMIT ?`;
    // Oldest first, the feed's incarnation and highest seq come back on the same statement as the
    // events, so the same read snapshot, also when no event matches.
    const all = await this.#query(
      this.#read,
      ascending
        ? `SELECT f.feedIncarnation, f.maxSeq, e.* FROM (SELECT ${FEED_INCARNATION} AS feedIncarnation, (SELECT COALESCE(MAX(seq), 0) FROM "${T.activity}") AS maxSeq) f LEFT JOIN (${events}) e ON 1 ORDER BY e.seq ASC`
        : events,
      args,
    );
    const rows = ascending ? all.filter(row => row.id != null) : all;
    if (seqAfter !== undefined && rows.length === 0) checkActivityPosition(seqAfter, all[0]);
    const feedPosition = (row: Row) => `${String(row.feedIncarnation)}:${String(row.seq)}`;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    // Oldest first with no more matches, every event up to the feed's end was checked.
    const feed = all[0];
    const scannedTo =
      ascending &&
      !(rows.length > limit) &&
      input.until === undefined &&
      feed &&
      Number(feed.maxSeq) > (seqAfter?.seq ?? 0)
        ? `${String(feed.feedIncarnation)}:${String(feed.maxSeq)}`
        : undefined;
    return {
      ...(scannedTo ? { scannedTo } : {}),
      events: page.map(row => ({
        id: String(row.id),
        action: String(row.action) as KnowledgePageActivityAction,
        scopeId: String(row.scopeId),
        pageId: String(row.pageId),
        ...(row.noteId ? { noteId: String(row.noteId) } : {}),
        provenance: provenance(row.provenance),
        createdAt: new Date(String(row.createdAt)),
        ...(ascending ? { position: feedPosition(row) } : {}),
      })),
      ...(rows.length > limit && last
        ? {
            nextCursor: ascending
              ? feedPosition(last)
              : encodeCursor(dated ? [String(last.createdAt), String(last.id)] : [String(last.id)]),
          }
        : {}),
    };
  }

  /** Rewrites the audience index rows of one pin to match `audience`. */
  async #indexAudience(tx: PageExecutor, pinId: string, audience: string[]): Promise<void> {
    await tx.execute({ sql: `DELETE FROM "${T.pinAudiences}" WHERE pinId = ?`, args: [pinId] });
    for (const entry of audience) {
      await tx.execute({
        sql: `INSERT OR IGNORE INTO "${T.pinAudiences}" (pinId, audience) VALUES (?, ?)`,
        args: [pinId, entry],
      });
    }
  }

  // Pins

  async addPinAudience(input: Parameters<KnowledgePageStore['addPinAudience']>[0]): Promise<KnowledgePin> {
    refuseNulText(input, ['audience', 'createdBy']);
    const kind = input.kind ?? 'page';
    const depth = kind === 'list' ? (input.depth ?? 1) : null;
    return this.#transaction(async tx => {
      const page = await this.#livePage(tx, input.pageId);
      const now = new Date().toISOString();
      const existing = (
        await this.#query(tx, `SELECT * FROM "${T.pins}" WHERE pageId = ? AND kind = ?`, [input.pageId, kind])
      )[0];
      if (!existing) {
        const id = createKnowledgeUlid();
        await tx.execute({
          sql: `INSERT INTO "${T.pins}" (id, pageId, kind, depth, audience, createdBy, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            id,
            input.pageId,
            kind,
            depth,
            JSON.stringify([...new Set(input.audience)]),
            input.createdBy,
            now,
            now,
          ],
        });
        await this.#indexAudience(tx, id, [...new Set(input.audience)]);
        await this.#logActivity(
          tx,
          'pin-added',
          { scopeId: String(page.scopeId), pageId: input.pageId, provenance: { author: input.createdBy } },
          now,
        );
        return toPin((await this.#query(tx, `SELECT * FROM "${T.pins}" WHERE id = ?`, [id]))[0]!);
      }
      const current = JSON.parse(String(existing.audience)) as string[];
      const merged = [...new Set([...current, ...input.audience])];
      const depthChanged = (existing.depth === null ? null : Number(existing.depth)) !== depth;
      if (merged.length !== current.length || depthChanged) {
        await tx.execute({
          sql: `UPDATE "${T.pins}" SET audience = ?, depth = ?, updatedAt = ? WHERE id = ?`,
          args: [JSON.stringify(merged), depth, now, String(existing.id)],
        });
        await this.#indexAudience(tx, String(existing.id), merged);
        await this.#logActivity(
          tx,
          'pin-added',
          { scopeId: String(page.scopeId), pageId: input.pageId, provenance: { author: input.createdBy } },
          now,
        );
      }
      return toPin((await this.#query(tx, `SELECT * FROM "${T.pins}" WHERE id = ?`, [String(existing.id)]))[0]!);
    });
  }

  async removePinAudience(input: Parameters<KnowledgePageStore['removePinAudience']>[0]): Promise<KnowledgePin | null> {
    refuseNulText(input, ['removedBy']);
    return this.#transaction(async tx => {
      const existing = (
        await this.#query(tx, `SELECT * FROM "${T.pins}" WHERE pageId = ? AND kind = ?`, [
          input.pageId,
          input.kind ?? 'page',
        ])
      )[0];
      if (!existing) return null;
      const current = JSON.parse(String(existing.audience)) as string[];
      const remove = new Set(input.audience);
      const remaining = current.filter(entry => !remove.has(entry));
      if (remaining.length === current.length) return toPin(existing);
      const page = await this.#pageRow(tx, input.pageId);
      const now = new Date().toISOString();
      if (page) {
        await this.#logActivity(
          tx,
          'pin-removed',
          { scopeId: String(page.scopeId), pageId: input.pageId, provenance: { author: input.removedBy } },
          now,
        );
      }
      if (remaining.length === 0) {
        await this.#indexAudience(tx, String(existing.id), []);
        await tx.execute({ sql: `DELETE FROM "${T.pins}" WHERE id = ?`, args: [String(existing.id)] });
        return null;
      }
      await tx.execute({
        sql: `UPDATE "${T.pins}" SET audience = ?, updatedAt = ? WHERE id = ?`,
        args: [JSON.stringify(remaining), now, String(existing.id)],
      });
      await this.#indexAudience(tx, String(existing.id), remaining);
      return toPin((await this.#query(tx, `SELECT * FROM "${T.pins}" WHERE id = ?`, [String(existing.id)]))[0]!);
    });
  }

  /** The rows {@link listPins} lists pins from, before its cursor, and their arguments. */
  #pinsFrom(input: {
    audience: string[] | 'all';
    read: KnowledgeReadScope;
    kind?: KnowledgePinKind;
    pageIds?: string[];
    excludePageIds?: string[];
    withBody?: boolean;
  }): { from: string; args: InValue[] } {
    const readable = pageReadable('p', input.read);
    const args: InValue[] = [...readable.args];
    let filters = '';
    if (input.audience !== 'all') {
      filters += ` AND pin.id IN (SELECT pa.pinId FROM json_each(?) a JOIN "${T.pinAudiences}" pa ON pa.audience = a.value)`;
      args.push(jsonList(input.audience));
    }
    if (input.kind) {
      filters += ` AND pin.kind = ?`;
      args.push(input.kind);
    }
    if (input.read !== 'all' && input.read.scopeDiscovery) {
      const { routed, legacy, published } = input.read.scopeDiscovery;
      filters += ` AND (p.isScope = 0 OR p.id IN (SELECT value FROM json_each(?)) OR p.address IN (SELECT value FROM json_each(?)) OR (p.declaration NOT IN (SELECT value FROM json_each(?)) AND p.address NOT IN (SELECT value FROM json_each(?))))`;
      args.push(jsonList(published), jsonList(legacy), jsonList(routed), jsonList(routed));
    }
    if (input.pageIds) {
      filters += ` AND pin.pageId IN (SELECT value FROM json_each(?))`;
      args.push(jsonList(input.pageIds));
    }
    if (input.excludePageIds?.length) {
      filters += ` AND (pin.kind <> 'page' OR pin.pageId NOT IN (SELECT value FROM json_each(?)))`;
      args.push(jsonList(input.excludePageIds));
    }
    if (input.withBody) {
      filters += ` AND (pin.kind <> 'page' OR (p.body IS NOT NULL AND trim(p.body, char(32, 9, 10, 11, 12, 13)) <> ''))`;
    }
    return {
      from: `FROM "${T.pins}" pin JOIN "${T.pages}" p ON p.id = pin.pageId WHERE p.deletedAt IS NULL AND ${readable.sql}${filters}`,
      args,
    };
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
    const limit = limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const { from, args } = this.#pinsFrom({ ...input, audience: input.tiers.flat() });
    // A pin ranks by the first tier one of its audience entries is in.
    const rank = `(SELECT MIN(CAST(t.key AS INTEGER)) FROM json_each(?) t, json_each(t.value) a
      JOIN "${T.pinAudiences}" pa ON pa.audience = a.value WHERE pa.pinId = pin.id)`;
    const rows = await this.#query(
      this.#read,
      `SELECT pin.*, p.name AS pageName${input.count ? ', COUNT(*) OVER () AS __total' : ''} ${from}
       ORDER BY ${rank}, pin.createdAt DESC, pin.id DESC LIMIT ?`,
      [...args, JSON.stringify(input.tiers), limit],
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
    const limit = limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const cursor = decodeCursor(input.cursor, 2);
    const { from, args } = this.#pinsFrom(input);
    let total: number | undefined;
    if (input.count) {
      total = Number((await this.#query(this.#read, `SELECT COUNT(*) AS n ${from}`, args))[0]!.n);
    }
    const pageArgs = [...args];
    let cursorFilter = '';
    if (cursor) {
      cursorFilter = ` AND (pin.createdAt < ? OR (pin.createdAt = ? AND pin.id < ?))`;
      pageArgs.push(cursor[0]!, cursor[0]!, cursor[1]!);
    }
    pageArgs.push(limit + 1);
    const rows = await this.#query(
      this.#read,
      `SELECT pin.*, p.name AS pageName ${from}${cursorFilter} ORDER BY pin.createdAt DESC, pin.id DESC LIMIT ?`,
      pageArgs,
    );
    const page = rows.slice(0, limit);
    return {
      pins: page.map(toListedPin),
      ...(rows.length > limit
        ? { nextCursor: encodeCursor([String(page[page.length - 1]!.createdAt), String(page[page.length - 1]!.id)]) }
        : {}),
      ...(total === undefined ? {} : { total }),
    };
  }
}
