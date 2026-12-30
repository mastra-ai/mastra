import {
  INDEX_MANIFEST,
  checkIndexRequest,
  commitIndexBatch,
  indexRecords,
  orderIndexRecords,
  createKnowledgePagesCoreLoader,
  createKnowledgeInputErrorClass,
  knowledgePageKeyProblem,
  compareKnowledgeSearchHits,
  KNOWLEDGE_SEARCH_WEIGHTS,
  knowledgeSearchTermWeights,
  knowledgeSearchWords,
  KnowledgeInvalidCursorError,
  knowledgeItemLinkLimit,
  checkPageRecordPlacement,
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
  KnowledgeListedPin,
  KnowledgeNote,
  KnowledgeNoteListOutput,
  KnowledgePage,
  KnowledgePageActivityAction,
  KnowledgePageActivityEvent,
  KnowledgePageActivityInput,
  KnowledgePageBodyLink,
  KnowledgePageLinkCounts,
  KnowledgePageLinkEdge,
  KnowledgePageLinkKind,
  KnowledgePageListOutput,
  KnowledgePageSearchHit,
  KnowledgePageStore,
  KnowledgePin,
  KnowledgePinKind,
  KnowledgeProvenance,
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

const KnowledgeToolInputError = createKnowledgeInputErrorClass(MastraError);
const loadPagesCore = createKnowledgePagesCoreLoader(coreFeatures, () => import('@mastra/core/storage'));
const assertKnowledgePageDescriptionWithinBound = async (description: string | undefined) =>
  (await loadPagesCore()).assertKnowledgePageDescriptionWithinBound(description);
const assertKnowledgeNoteTextWithinBound = async (text: string) =>
  (await loadPagesCore()).assertKnowledgeNoteTextWithinBound(text);

export type InValue = string | number | null;

/** Runs one statement and returns its rows. */
export interface PageExecutor {
  execute(statement: { sql: string; args?: InValue[] }): Promise<{ rows: unknown[] }>;
}

/** Runs `operation` in one write transaction. */
export type PageTransaction = <T>(operation: (tx: PageExecutor) => Promise<T>) => Promise<T>;

export const KNOWLEDGE_PAGE_TABLES = {
  pages: '`mastra_knowledge_pages`',
  notes: '`mastra_knowledge_notes`',
  stamps: '`mastra_knowledge_note_stamps`',
  mentions: '`mastra_knowledge_mentions`',
  pins: '`mastra_knowledge_pins`',
  pinAudiences: '`mastra_knowledge_pin_audiences`',
  activity: '`mastra_knowledge_activity`',
  routes: '`mastra_knowledge_page_routes`',
  links: '`mastra_knowledge_page_links`',
} as const;

const T = KNOWLEDGE_PAGE_TABLES;

const KEY = '`key`';
const WHEN = '`when`';
const BIN = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_bin';
const JV = `(SELECT jv.v FROM JSON_TABLE(?, '$[*]' COLUMNS (v VARCHAR(512) ${BIN} PATH '$')) jv)`;

/** Live sibling keys are unique per parent; NULL for deleted pages and pages without a key. */
const LIVE_KEY_COLUMN = `VARCHAR(768) ${BIN} AS (IF(deletedAt IS NULL AND \`key\` IS NOT NULL, CONCAT(parentId, '#', \`key\`), NULL)) STORED`;

const MISSING_PAGE_INDEX = `SELECT 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'mastra_knowledge_pages' AND index_name = ?)`;

export const pageRecordProbe = `SELECT 1 FROM ${T.pages} WHERE pageRecord IS NOT NULL LIMIT 1`;

/** Upgrades for Knowledge databases created by an earlier alpha build; `needed` returns a row when `apply` must run. */
export const KNOWLEDGE_PAGE_UPGRADES: ReadonlyArray<{ needed: string; args: string[]; apply: string[] }> = [
  {
    // Pins from before pin kinds: one pin per page. They stay page pins; a page then holds one pin per kind.
    needed: `SELECT 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'mastra_knowledge_pins' AND column_name = 'kind')`,
    args: [],
    apply: [
      "ALTER TABLE `mastra_knowledge_pins` ADD COLUMN kind VARCHAR(16) NOT NULL DEFAULT 'page', ADD COLUMN depth INT NULL, DROP INDEX idx_kpins_page, ADD UNIQUE KEY idx_kpins_page_kind (pageId, kind)",
    ],
  },
  {
    // Earlier alpha builds keyed liveKey on scopeId, which refuses sibling keys under different parents.
    needed: `SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'mastra_knowledge_pages' AND column_name = 'liveKey' AND generation_expression LIKE '%scopeId%'`,
    args: [],
    apply: [
      `ALTER TABLE \`mastra_knowledge_pages\` DROP INDEX idx_kpages_live_key, DROP COLUMN liveKey, ADD COLUMN liveKey ${LIVE_KEY_COLUMN}, ADD UNIQUE KEY idx_kpages_live_key (liveKey)`,
    ],
  },
  {
    // The first alpha pin index sized audience for 255 characters; scope addresses go to 512.
    needed: `SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'mastra_knowledge_pin_audiences' AND column_name = 'audience' AND character_maximum_length < 512`,
    args: [],
    apply: [`ALTER TABLE \`mastra_knowledge_pin_audiences\` MODIFY audience VARCHAR(512) ${BIN} NOT NULL`],
  },
  {
    // Page times arrived after the first schema-4 alpha.
    needed: `SELECT 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'mastra_knowledge_pages' AND column_name = 'occurredAt')`,
    args: [],
    apply: ['ALTER TABLE `mastra_knowledge_pages` ADD COLUMN occurredAt VARCHAR(32) NULL'],
  },
  {
    needed: `SELECT 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'mastra_knowledge_pages' AND column_name = 'pageRecord')`,
    args: [],
    apply: ['ALTER TABLE `mastra_knowledge_pages` ADD COLUMN pageRecord LONGTEXT NULL'],
  },
  {
    needed: `SELECT 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'mastra_knowledge_notes' AND column_name = 'noteRecord')`,
    args: [],
    apply: ['ALTER TABLE `mastra_knowledge_notes` ADD COLUMN noteRecord LONGTEXT NULL'],
  },
  {
    needed: MISSING_PAGE_INDEX,
    args: ['idx_kpages_record'],
    apply: ['ALTER TABLE `mastra_knowledge_pages` ADD KEY idx_kpages_record (pageRecord(1))'],
  },
  {
    needed: MISSING_PAGE_INDEX,
    args: ['idx_kpages_path'],
    apply: ['ALTER TABLE `mastra_knowledge_pages` ADD KEY idx_kpages_path (path(255))'],
  },
  {
    needed: MISSING_PAGE_INDEX,
    args: ['idx_kpages_declaration_parent'],
    apply: ['ALTER TABLE `mastra_knowledge_pages` ADD KEY idx_kpages_declaration_parent (declaration, parentId)'],
  },
  {
    // Pins created before the audience index existed.
    needed: `SELECT 1 FROM DUAL WHERE EXISTS (SELECT 1 FROM mastra_knowledge_pins pin, JSON_TABLE(pin.audience, '$[*]' COLUMNS (v VARCHAR(512) ${BIN} PATH '$')) jv WHERE NOT EXISTS (SELECT 1 FROM mastra_knowledge_pin_audiences pa WHERE pa.pinId = pin.id AND pa.audience = jv.v))`,
    args: [],
    apply: [
      `INSERT IGNORE INTO mastra_knowledge_pin_audiences (audience, pinId) SELECT jv.v, pin.id FROM mastra_knowledge_pins pin, JSON_TABLE(pin.audience, '$[*]' COLUMNS (v VARCHAR(512) ${BIN} PATH '$')) jv`,
    ],
  },
];

/** DDL for the schema-4 page tables, in creation order. Every statement is idempotent. */
export const KNOWLEDGE_PAGE_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS \`mastra_knowledge_access_state\` (
    id VARCHAR(64) ${BIN} NOT NULL PRIMARY KEY,
    schemaVersion INT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${INDEX_MANIFEST} (
      ns VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      record_key VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      payload LONGTEXT ${BIN} NOT NULL,
      revision VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      PRIMARY KEY(ns,record_key)
    ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS ${T.pages} (
    id VARCHAR(255) ${BIN} NOT NULL PRIMARY KEY,
    scopeId VARCHAR(255) ${BIN} NOT NULL,
    isScope TINYINT NOT NULL,
    address VARCHAR(512) ${BIN} NULL,
    declaration VARCHAR(255) ${BIN} NULL,
    \`key\` VARCHAR(255) ${BIN} NULL,
    parentId VARCHAR(255) ${BIN} NULL,
    position VARCHAR(255) ${BIN} NOT NULL,
    path VARCHAR(2048) ${BIN} NOT NULL,
    depth INT NOT NULL,
    name VARCHAR(512) ${BIN} NOT NULL,
    canonicalName VARCHAR(512) ${BIN} NOT NULL,
    description TEXT NULL,
    body LONGTEXT NULL,
    version INT NOT NULL,
    mergedInto VARCHAR(255) ${BIN} NULL,
    createdBy TEXT NOT NULL,
    updatedBy TEXT NOT NULL,
    createdAt VARCHAR(32) NOT NULL,
    updatedAt VARCHAR(32) NOT NULL,
    deletedAt VARCHAR(32) NULL,
    deletedBy VARCHAR(255) NULL,
    pageRecord LONGTEXT NULL,
    occurredAt VARCHAR(32) NULL,
    liveKey ${LIVE_KEY_COLUMN},
    UNIQUE KEY idx_kpages_address (address),
    UNIQUE KEY idx_kpages_live_key (liveKey),
    KEY idx_kpages_scope (scopeId),
    KEY idx_kpages_parent (parentId, position, id),
    KEY idx_kpages_record (pageRecord(1)),
    KEY idx_kpages_path (path(255)),
    KEY idx_kpages_declaration_parent (declaration, parentId),
    KEY idx_kpages_canonical (canonicalName(255))
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.notes} (
    id VARCHAR(255) ${BIN} NOT NULL PRIMARY KEY,
    pageId VARCHAR(255) ${BIN} NOT NULL,
    text LONGTEXT NOT NULL,
    \`when\` VARCHAR(32) NULL,
    provenance TEXT NOT NULL,
    version INT NOT NULL,
    createdAt VARCHAR(32) NOT NULL,
    updatedAt VARCHAR(32) NOT NULL,
    deletedAt VARCHAR(32) NULL,
    deletedBy VARCHAR(255) NULL,
    noteRecord LONGTEXT NULL,
    KEY idx_knotes_page (pageId, createdAt, id)
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.stamps} (
    noteId VARCHAR(255) ${BIN} NOT NULL,
    scopeId VARCHAR(255) ${BIN} NOT NULL,
    PRIMARY KEY (noteId, scopeId),
    KEY idx_kstamps_scope (scopeId)
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.mentions} (
    noteId VARCHAR(255) ${BIN} NOT NULL,
    pageId VARCHAR(255) ${BIN} NOT NULL,
    PRIMARY KEY (noteId, pageId),
    KEY idx_kmentions_page (pageId)
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.pins} (
    id VARCHAR(255) ${BIN} NOT NULL PRIMARY KEY,
    pageId VARCHAR(255) ${BIN} NOT NULL,
    kind VARCHAR(16) NOT NULL DEFAULT 'page',
    depth INT NULL,
    audience JSON NOT NULL,
    createdBy VARCHAR(255) NOT NULL,
    createdAt VARCHAR(32) NOT NULL,
    updatedAt VARCHAR(32) NOT NULL,
    UNIQUE KEY idx_kpins_page_kind (pageId, kind)
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.pinAudiences} (
    audience VARCHAR(512) ${BIN} NOT NULL,
    pinId VARCHAR(255) ${BIN} NOT NULL,
    PRIMARY KEY (audience, pinId),
    KEY idx_kpin_audiences_pin (pinId)
  )`,
  // Body links arrived after schema 4 shipped: additive and idempotent, no version bump. `ref` is capped at
  // 512 characters so the primary key stays under InnoDB's 3,072-byte limit.
  `CREATE TABLE IF NOT EXISTS ${T.routes} (id VARCHAR(191) BINARY PRIMARY KEY, source_id VARCHAR(191) BINARY NOT NULL, target_id VARCHAR(191) BINARY NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${T.links} (
    fromPageId VARCHAR(255) ${BIN} NOT NULL,
    ref VARCHAR(512) ${BIN} NOT NULL,
    toPageId VARCHAR(255) ${BIN} NULL,
    linkCount INT NOT NULL,
    PRIMARY KEY (fromPageId, ref),
    KEY idx_klinks_to_ref (toPageId, ref)
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.activity} (
    id VARCHAR(255) ${BIN} NOT NULL PRIMARY KEY,
    action VARCHAR(64) NOT NULL,
    scopeId VARCHAR(255) ${BIN} NOT NULL,
    pageId VARCHAR(255) ${BIN} NOT NULL,
    noteId VARCHAR(255) ${BIN} NULL,
    provenance TEXT NOT NULL,
    createdAt VARCHAR(32) NOT NULL,
    KEY idx_kactivity_page (pageId, id)
  )`,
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

/**
 * Property text can hold half of a surrogate pair, which MySQL's JSON parser refuses. Both sides of a
 * comparison write that escape as U+0001 and the code. U+0001 itself becomes U+0001 and `0001`, so
 * different texts stay different. An escape follows an even number of backslashes: after an odd one,
 * `ud800` is ordinary text.
 */
const COMPARED_ESCAPE = String.raw`(?<!\\)((?:\\\\)*)\\u(0001|d[89a-f][0-9a-f]{2})`;

function pageFilter(properties: SearchKnowledgePagesInput['properties'], args: InValue[]) {
  if (!properties) return '';
  const json = JSON.stringify(properties).replace(new RegExp(COMPARED_ESCAPE, 'g'), '$1\\u0001$2');
  args.push(json, COMPARED_ESCAPE, '$1\\\\u0001$2', json);
  return ` AND NOT EXISTS (SELECT 1 FROM JSON_TABLE(JSON_KEYS(?), '$[*]' COLUMNS (k TEXT PATH '$')) f
    WHERE NOT (JSON_EXTRACT(REGEXP_REPLACE(p.pageRecord, ?, ?, 1, 0, 'c'), CONCAT('$.properties.', JSON_QUOTE(f.k))) <=> JSON_EXTRACT(?, CONCAT('$.', JSON_QUOTE(f.k)))))`;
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
    ...(row.deletedAt ? { deletedAt: new Date(String(row.deletedAt)) } : {}),
    ...(row.deletedBy ? { deletedBy: String(row.deletedBy) } : {}),
    ...(row.occurredAt ? { occurredAt: new Date(String(row.occurredAt)) } : {}),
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
    ...(row.depth == null ? {} : { depth: Number(row.depth) }),
    audience: parseJsonList(row.audience),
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

function isRetryableRace(error: unknown): boolean {
  for (let current = error; current && typeof current === 'object'; current = (current as { cause?: unknown }).cause) {
    const { code, errno } = current as { code?: unknown; errno?: unknown };
    if (code === 'ER_DUP_ENTRY' || errno === 1062 || code === 'ER_LOCK_DEADLOCK' || errno === 1213) return true;
  }
  return false;
}

function isLiveKeyClash(error: unknown): boolean {
  for (let current = error; current && typeof current === 'object'; current = (current as { cause?: unknown }).cause) {
    const { code, errno, message } = current as { code?: unknown; errno?: unknown; message?: unknown };
    if ((code === 'ER_DUP_ENTRY' || errno === 1062) && String(message).includes('idx_kpages_live_key')) return true;
  }
  return false;
}

function escapeLike(value: string): string {
  return value.replace(/[=%_]/g, match => `=${match}`);
}

interface Fragment {
  sql: string;
  args: InValue[];
}

/**
 * A string above every string that starts with `prefix`, comparing by code point (which is how
 * `utf8mb4_bin` orders). `column >= prefix AND column < bound` is an exact, case-sensitive prefix
 * match that an index range scan can serve, where `LEFT(column, CHAR_LENGTH(prefix)) = prefix`
 * cannot. When the last code point cannot be raised (an empty prefix, or one made only of
 * U+10FFFF), the bound is the prefix plus more U+10FFFF than an address column can hold (512).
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
  return prefix + '\u{10FFFF}'.repeat(600);
}

/**
 * `utf8mb4_bin` is PAD SPACE: a value compares as if padded with spaces, so `p:a\t` sorts below `p:a`.
 * Starting the range at the prefix plus U+0000 keeps every value that begins with the prefix, whatever
 * code point follows. (Values equal to the prefix plus trailing spaces still match, as they always have.)
 */
function prefixLowerBound(prefix: string): string {
  return prefix + '\u0000';
}

/** `column` starts with `prefix`, as an index-friendly range. */
function prefixRange(column: string, prefix: string): Fragment {
  return { sql: `(${column} >= ? AND ${column} < ?)`, args: [prefixLowerBound(prefix), prefixUpperBound(prefix)] };
}

/**
 * The readable scope page ids as a subquery. The caller's addresses, prefixes and children go in as
 * JSON arrays so a large read scope never hits a bind-parameter limit. Each kind is its own index
 * lookup (address equality, address range for a prefix, `(declaration, parentId)` for children),
 * unioned, so the cost follows the caller's reach rather than the number of scopes in the store.
 */
function readableScopes(read: KnowledgeReadScope): Fragment {
  if (read === 'all') return { sql: `SELECT id FROM ${T.pages} WHERE isScope = 1`, args: [] };
  const parts: string[] = [];
  const args: InValue[] = [];
  if (read.addresses.length > 0) {
    parts.push(`SELECT id FROM ${T.pages} WHERE isScope = 1 AND address IN ${JV}`);
    args.push(JSON.stringify(read.addresses));
  }
  if (read.prefixes.length > 0) {
    parts.push(
      `SELECT sp.id FROM JSON_TABLE(?, '$[*]' COLUMNS (d VARCHAR(255) ${BIN} PATH '$.declaration', lo VARCHAR(512) ${BIN} PATH '$.lo', hi VARCHAR(1200) ${BIN} PATH '$.hi')) j STRAIGHT_JOIN ${T.pages} sp USE INDEX (idx_kpages_address) ON sp.address >= j.lo AND sp.address < j.hi AND sp.isScope = 1 AND sp.declaration = j.d`,
    );
    args.push(
      JSON.stringify(
        read.prefixes.map(entry => ({
          declaration: entry.declaration,
          lo: prefixLowerBound(entry.prefix),
          hi: prefixUpperBound(entry.prefix),
        })),
      ),
    );
  }
  if (read.children.length > 0) {
    parts.push(
      `SELECT sp.id FROM JSON_TABLE(?, '$[*]' COLUMNS (d VARCHAR(255) ${BIN} PATH '$.declaration', pid VARCHAR(255) ${BIN} PATH '$.parentId' NULL ON EMPTY)) j STRAIGHT_JOIN ${T.pages} sp ON sp.isScope = 1 AND sp.declaration = j.d AND sp.parentId <=> j.pid`,
    );
    args.push(JSON.stringify(read.children));
  }
  if (parts.length === 0) return { sql: `SELECT id FROM ${T.pages} WHERE 0`, args: [] };
  return { sql: parts.join(' UNION '), args };
}

/**
 * `FROM` clause that reads the readable scopes first and then each one's pages through `idx_kpages_scope`.
 * MySQL otherwise tends to scan every page in the store and test its scope, which touches other
 * tenants' rows. The `alias` pages are in readable scopes; add the page filters in `WHERE`.
 */
function pagesInReadableScopes(alias: string, read: KnowledgeReadScope): Fragment {
  const scopes = readableScopes(read);
  const visible = read !== 'all' && read.visiblePageIds;
  return {
    sql: `FROM (${scopes.sql}) rs STRAIGHT_JOIN ${T.pages} ${alias} FORCE INDEX (idx_kpages_scope) ON ${alias}.scopeId = rs.id${visible ? ` AND ${alias}.id IN ${JV}` : ''}`,
    args: visible ? [...scopes.args, jsonList(visible)] : scopes.args,
  };
}

/** `alias.scopeId` is readable. */
function pageReadable(alias: string, read: KnowledgeReadScope): Fragment {
  const scopes = readableScopes(read);
  const visible = read !== 'all' && read.visiblePageIds;
  return {
    sql: `${alias}.scopeId IN (SELECT rs.id FROM (${scopes.sql}) rs)${visible ? ` AND (${alias}.isScope = 1 OR ${alias}.id IN ${JV})` : ''}`,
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
    sql: `EXISTS (SELECT 1 FROM ${T.pages} vp WHERE vp.id = ${alias}.pageId AND ${parent.sql})
      AND EXISTS (SELECT 1 FROM ${T.stamps} vs WHERE vs.noteId = ${alias}.id AND vs.scopeId IN (${scopes.sql}))
      AND NOT EXISTS (SELECT 1 FROM ${T.mentions} vm JOIN ${T.pages} vmp ON vmp.id = vm.pageId WHERE vm.noteId = ${alias}.id AND NOT (${mentioned.sql}))`,
    args: [...parent.args, ...scopes.args, ...mentioned.args],
  };
}

function jsonList(values: string[]): string {
  return JSON.stringify(values);
}

export class MySQLKnowledgePages implements KnowledgePageStore {
  readonly #read: PageExecutor;
  readonly #transaction: PageTransaction;

  constructor(config: { read: PageExecutor; transaction: PageTransaction }) {
    this.#read = config.read;
    this.#transaction = config.transaction;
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
            ON DUPLICATE KEY UPDATE payload=VALUES(payload), revision=VALUES(revision)`,
            records.flatMap(row => [namespace, row.key, row.value, row.version]),
          );
        };
        return commitIndexBatch(input, {
          lock: () => put([{ key: '', value: '', version: '' }]),
          read: keys => read({ namespace, keys }),
          put,
          async remove(keys) {
            // Looks up each key. A long IN list can scan the table and lock other namespaces' rows.
            await run(
              `DELETE m FROM JSON_TABLE(?, '$[*]' COLUMNS (record_key VARCHAR(256) CHARACTER SET ascii COLLATE ascii_bin PATH '$')) k
              STRAIGHT_JOIN ${table} m ON m.ns=? AND m.record_key=k.record_key`,
              [JSON.stringify(keys), namespace],
            );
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
  /** Deletes every row from the page tables (scopes, pages, notes, pins, activity). */
  async clearAll(alsoClear: string[] = []): Promise<void> {
    await this.#transaction(async tx => {
      for (const table of [
        ...alsoClear,
        INDEX_MANIFEST,
        T.activity,
        T.pinAudiences,
        T.pins,
        T.mentions,
        T.stamps,
        T.notes,
        T.routes,
        T.links,
        T.pages,
      ]) {
        await tx.execute({ sql: `DELETE FROM ${table}`, args: [] });
      }
    });
  }

  async #query(executor: PageExecutor, sql: string, args: InValue[] = []): Promise<Row[]> {
    const result = await executor.execute({ sql, args });
    return result.rows as unknown as Row[];
  }

  async #pageRow(executor: PageExecutor, id: string, lock = false): Promise<Row | undefined> {
    return (await this.#query(executor, `SELECT * FROM ${T.pages} WHERE id = ?${lock ? ' FOR UPDATE' : ''}`, [id]))[0];
  }

  // Versioned writes need a current read that holds the row until commit, not the transaction snapshot.
  async #livePage(executor: PageExecutor, id: string, lock = false): Promise<Row> {
    const row = await this.#pageRow(executor, id, lock);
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
      sql: `INSERT INTO ${T.activity} (id, action, scopeId, pageId, noteId, provenance, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)`,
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
      `SELECT position FROM ${T.pages} WHERE parentId <=> ? AND isScope = ? AND deletedAt IS NULL ORDER BY position DESC, id DESC LIMIT 1`,
      [parentId, scopesOnly ? 1 : 0],
    );
    return rows[0] ? String(rows[0].position) : undefined;
  }

  // Scopes

  async materializeScope(input: MaterializeKnowledgeScopeInput): Promise<MaterializeKnowledgeScopeResult> {
    // Two racing materializations can both pass their existence checks and then collide on a unique
    // index (scope address or live sibling key) or deadlock on its gap locks. The loser's transaction rolls back; running it again
    // sees the winner's committed rows and treats them as already there. Retrying at once lets the same writers
    // deadlock again, so each retry waits a random, growing delay first.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#materializeScopeOnce(input);
      } catch (error) {
        if (attempt >= 5 || !isRetryableRace(error)) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.random() * 10 * 2 ** attempt));
      }
    }
  }

  async #materializeScopeOnce(input: MaterializeKnowledgeScopeInput): Promise<MaterializeKnowledgeScopeResult> {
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
          await this.#query(tx, `SELECT * FROM ${T.pages} WHERE isScope = 1 AND address = ? FOR UPDATE`, [spec.address])
        )[0];
        if (existing) return { row: existing, created: false };
        if (parentId !== null) await this.#livePage(tx, parentId);
        const id = createKnowledgeUlid();
        const position = core.knowledgePositionBetween(await this.#lastPosition(tx, parentId, true));
        const who = JSON.stringify(input.provenance);
        await tx.execute({
          sql: `INSERT INTO ${T.pages} (id, scopeId, isScope, address, declaration, parentId, position, path, depth, name, canonicalName, description, version, createdBy, updatedBy, createdAt, updatedAt) VALUES (?, ?, 1, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1, ?, ?, ?, ?)`,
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
          sql: `UPDATE ${T.pages} SET parentId = ?, position = ?, version = version + 1, updatedAt = ? WHERE id = ? AND parentId IS NULL`,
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
              `SELECT id FROM ${T.pages} WHERE parentId = ? AND isScope = 0 AND ${KEY} = ? AND deletedAt IS NULL`,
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
      `SELECT declaration, COUNT(*) AS scopes FROM ${T.pages} WHERE isScope = 1 AND deletedAt IS NULL AND declaration IS NOT NULL GROUP BY declaration ORDER BY declaration`,
    );
    return rows.map(row => ({ declaration: String(row.declaration), scopes: Number(row.scopes) }));
  }

  async renameScopeDeclaration(input: {
    from: string;
    to: string;
    check: (scopes: KnowledgeScopeDeclarationRename[]) => void;
  }): Promise<number> {
    return this.#transaction(async tx => {
      const within = prefixRange('declaration', `${input.from}/`);
      const rows = await this.#query(
        tx,
        `SELECT id, address, declaration FROM ${T.pages} WHERE isScope = 1 AND deletedAt IS NULL AND (declaration = ? OR ${within.sql}) FOR UPDATE`,
        [input.from, ...within.args],
      );
      // Collations may pad or fold; keep only exact, case-sensitive matches.
      const affected = rows
        .map(row => ({ id: String(row.id), address: String(row.address), from: String(row.declaration) }))
        .filter(row => row.from === input.from || row.from.startsWith(`${input.from}/`))
        .map(row => ({ ...row, to: input.to + row.from.slice(input.from.length) }));
      input.check(affected.map(({ address, from, to }) => ({ address, from, to })));
      for (const row of affected) {
        await tx.execute({ sql: `UPDATE ${T.pages} SET declaration = ? WHERE id = ?`, args: [row.to, row.id] });
      }
      return affected.length;
    });
  }

  async getScopesByAddress(addresses: string[]): Promise<KnowledgePage[]> {
    if (addresses.length === 0) return [];
    const rows = await this.#query(this.#read, `SELECT * FROM ${T.pages} WHERE isScope = 1 AND address IN ${JV}`, [
      jsonList(addresses),
    ]);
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
      const readable = pageReadable('p', input.read);
      filter = ` AND ${readable.sql}`;
      args.push(...readable.args);
    }
    let after = '';
    if (cursor) {
      after = ` AND (p.position > ? OR (p.position = ? AND p.id > ?))`;
      args.push(cursor[0]!, cursor[0]!, cursor[1]!);
    }
    args.push(limit + 1);
    const rows = await this.#query(
      this.#read,
      `SELECT p.* FROM ${T.pages} p WHERE p.isScope = 1 AND p.parentId <=> ?${filter}${after} ORDER BY p.position, p.id LIMIT ?`,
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
    const rows = await this.#query(this.#read, `SELECT p.* FROM ${T.pages} p WHERE p.id = ? AND ${readable.sql}`, [
      input.id,
      ...readable.args,
    ]);
    return rows[0] ? toPage(rows[0]) : null;
  }

  async getPages(input: { ids: string[]; read: KnowledgeReadScope }): Promise<KnowledgePage[]> {
    const ids = [...new Set(input.ids)];
    if (ids.length === 0) return [];
    const readable = pageReadable('p', input.read);
    const rows = await this.#query(
      this.#read,
      `SELECT p.* FROM ${T.pages} p WHERE p.deletedAt IS NULL AND p.id IN ${JV} AND ${readable.sql}`,
      [jsonList(ids), ...readable.args],
    );
    return rows.map(toPage);
  }

  async getPageByPath(input: {
    scopeId: string;
    path: string[];
    read: KnowledgeReadScope;
  }): Promise<KnowledgePage | null> {
    const readable = pageReadable('p', input.read);
    let parentId = input.scopeId;
    let row: Row | undefined;
    for (const key of input.path) {
      row = (
        await this.#query(
          this.#read,
          `SELECT p.* FROM ${T.pages} p WHERE p.parentId = ? AND p.isScope = 0 AND p.${KEY} = ? AND p.deletedAt IS NULL AND ${readable.sql}`,
          [parentId, key, ...readable.args],
        )
      )[0];
      if (!row) return null;
      parentId = String(row.id);
    }
    return row ? toPage(row) : null;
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
      scope += ` AND (p.isScope = 0 OR p.id IN ${JV} OR p.address IN ${JV} OR (p.declaration NOT IN ${JV} AND p.address NOT IN ${JV}))`;
      args.push(jsonList(published), jsonList(legacy), jsonList(routed), jsonList(routed));
    }
    if (input.scopeId !== undefined) {
      scope += ` AND p.scopeId = ?`;
      args.push(input.scopeId);
    }
    args.push(limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT));
    const rows = await this.#query(
      this.#read,
      `SELECT p.* FROM ${T.pages} p WHERE p.canonicalName = ? AND p.deletedAt IS NULL AND ${readable.sql}${scope} ORDER BY p.createdAt DESC, p.id DESC LIMIT ?`,
      args,
    );
    return rows.map(toPage);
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
      `SELECT p.* FROM ${T.pages} p WHERE p.parentId = ? AND p.isScope = 0 AND p.deletedAt IS NULL AND ${readable.sql}${after} ORDER BY p.position, p.id LIMIT ?`,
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
    const readable = pagesInReadableScopes('p', input.read);
    const args: InValue[] = [...readable.args];
    let filters = pageFilter(input.properties, args);
    if (input.scopeId !== undefined) {
      filters += ` AND p.scopeId = ?`;
      args.push(input.scopeId);
    }
    if (input.namePrefix) {
      const prefix = core.canonicalKnowledgeName(input.namePrefix);
      filters += ` AND LEFT(p.canonicalName, CHAR_LENGTH(?)) = ?`;
      args.push(prefix, prefix);
    }
    if (cursor) {
      filters += ` AND (p.name > ? OR (p.name = ? AND p.id > ?))`;
      args.push(cursor[0]!, cursor[0]!, cursor[1]!);
    }
    args.push(limit + 1);
    const rows = await this.#query(
      this.#read,
      `SELECT p.* ${readable.sql} WHERE p.isScope = 0 AND p.deletedAt IS NULL${filters} ORDER BY p.name, p.id LIMIT ?`,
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
    if (depth > core.MAX_KNOWLEDGE_PAGE_DEPTH) throw new core.KnowledgePageDepthError(input.parentId);
    const id = input.id ?? createKnowledgeUlid();
    if (await this.#pageRow(tx, id)) throw new KnowledgeConflictError(id);
    if (input.key !== undefined) {
      const problem = knowledgePageKeyProblem(input.key);
      if (problem) throw new KnowledgeToolInputError('KNOWLEDGE_PAGE_KEY_INVALID', problem);
      const clash = await this.#query(
        tx,
        `SELECT id FROM ${T.pages} WHERE parentId = ? AND isScope = 0 AND ${KEY} = ? AND deletedAt IS NULL`,
        [String(parent.id), input.key],
      );
      if (clash.length > 0) throw new core.KnowledgePageKeyConflictError(input.key, String(parent.id));
    }
    const position =
      input.position ?? core.knowledgePositionBetween(await this.#lastPosition(tx, String(parent.id), false));
    const now = new Date().toISOString();
    const who = JSON.stringify(input.provenance);
    await tx.execute({
      sql: `INSERT INTO ${T.pages} (id, scopeId, isScope, ${KEY}, parentId, position, path, depth, name, canonicalName, description, body${input.record ? ', pageRecord' : ''}, version, createdBy, updatedBy, createdAt, updatedAt, occurredAt) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?,  ?${input.record ? ', ?' : ''}, 1, ?, ?, ?, ?, ?)`,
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
        input.occurredAt?.toISOString() ?? null,
      ],
    });
    await this.#logActivity(tx, 'page-created', { scopeId, pageId: id, provenance: input.provenance }, now);
    return toPage((await this.#pageRow(tx, id))!);
  }

  async createPage(input: CreateKnowledgePageInput): Promise<KnowledgePage> {
    await assertKnowledgePageDescriptionWithinBound(input.description);
    try {
      return await this.#transaction(tx => this.#insertPage(tx, input));
    } catch (error) {
      // A concurrent create of the same key passes the clash check too; the live-key index stops it.
      if (input.key !== undefined && isLiveKeyClash(error)) {
        const core = await loadPagesCore();
        throw new core.KnowledgePageKeyConflictError(input.key, input.parentId);
      }
      throw error;
    }
  }

  async updatePage(input: UpdateKnowledgePageInput): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    await assertKnowledgePageDescriptionWithinBound(input.description);
    return this.#transaction(async tx => {
      const row = await this.#livePage(tx, input.id, true);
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
      const occurredAt =
        input.occurredAt === undefined ? (row.occurredAt ?? null) : (input.occurredAt?.toISOString() ?? null);
      await tx.execute({
        sql: `UPDATE ${T.pages} SET name = ?, canonicalName = ?, description = ?, body = ?, ${input.record ? 'pageRecord = ?, ' : ''}occurredAt = ?, version = version + 1, updatedBy = ?, updatedAt = ? WHERE id = ?`,
        args: [
          name,
          core.canonicalKnowledgeName(name),
          description as InValue,
          body as InValue,
          ...(input.record ? [JSON.stringify(input.record)] : []),
          occurredAt as InValue,
          JSON.stringify(input.provenance),
          now,
          input.id,
        ],
      });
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
    options: { position?: string; countLimitId: string; skipRootCount?: boolean },
  ): Promise<{ moved: number; scopeId: string }> {
    const core = await loadPagesCore();
    const isScopeParent = Number(parent.isScope) === 1;
    const newScopeId = isScopeParent ? String(parent.id) : String(parent.scopeId);
    const newDepth = isScopeParent ? 1 : Number(parent.depth) + 1;
    const oldPath = String(root.path);
    const within = prefixRange('path', oldPath);
    const subtree = await this.#query(
      tx,
      `SELECT id, ${KEY}, depth, deletedAt FROM ${T.pages} WHERE ${within.sql}`,
      within.args,
    );
    const live = subtree.filter(row => !row.deletedAt);
    if (live.length > core.MAX_KNOWLEDGE_MOVE_PAGES)
      throw new core.KnowledgeMoveTooLargeError(options.countLimitId, live.length);
    const shift = newDepth - Number(root.depth);
    const deepest = Math.max(...live.map(row => Number(row.depth)));
    if (deepest + shift > core.MAX_KNOWLEDGE_PAGE_DEPTH) throw new core.KnowledgePageDepthError(String(root.id));
    if (!root.deletedAt && root.key !== null) {
      const clash = await this.#query(
        tx,
        `SELECT id FROM ${T.pages} WHERE parentId = ? AND isScope = 0 AND ${KEY} = ? AND deletedAt IS NULL AND id <> ?`,
        [String(parent.id), String(root.key), String(root.id)],
      );
      if (clash.length > 0) throw new core.KnowledgePageKeyConflictError(String(root.key), String(parent.id));
    }
    const newPath = `${String(parent.path)}${String(root.id)}/`;
    const position =
      options.position ?? core.knowledgePositionBetween(await this.#lastPosition(tx, String(parent.id), false));
    await tx.execute({
      sql: `UPDATE ${T.pages} SET path = CONCAT(?, SUBSTRING(path, CHAR_LENGTH(?) + 1)), depth = depth + ?, scopeId = ? WHERE ${within.sql}`,
      args: [newPath, oldPath, shift, newScopeId, ...within.args],
    });
    await tx.execute({
      sql: `UPDATE ${T.pages} SET parentId = ?, position = ? WHERE id = ?`,
      args: [String(parent.id), position, String(root.id)],
    });
    return { moved: live.length, scopeId: newScopeId };
  }

  async #checkGuard(tx: PageExecutor, guard: MoveKnowledgePageInput['guard'], root?: Row) {
    if (!guard) return;
    for (const expected of guard.rows) {
      const [current] = await this.#query(
        tx,
        `SELECT version, parentId, scopeId FROM ${T.pages} WHERE id = ? AND deletedAt IS NULL FOR UPDATE`,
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
        `SELECT id FROM ${T.pages} WHERE ${within.sql} AND deletedAt IS NULL AND isScope = 0 FOR UPDATE`,
        within.args,
      );
      if (live.length !== guard.descendants + 1) throw new KnowledgeConflictError(String(root.id));
    }
  }

  movePage(input: MoveKnowledgePageInput): Promise<KnowledgePage> {
    return this.#transaction(async tx => {
      const row = await this.#livePage(tx, input.id, true);
      await this.#checkGuard(tx, input.guard, row);
      if (Number(row.isScope) === 1)
        throw new KnowledgeToolInputError('KNOWLEDGE_SCOPE_PAGE_FIXED', `Cannot move ${input.id}: it is a scope page`);
      if (Number(row.version) !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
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
      });
      await tx.execute({
        sql: `UPDATE ${T.pages} SET version = version + 1, updatedBy = ?, updatedAt = ? WHERE id = ?`,
        args: [JSON.stringify(input.provenance), now, input.id],
      });
      await this.#logActivity(tx, 'page-moved', { scopeId, pageId: input.id, provenance: input.provenance }, now);
      return toPage((await this.#pageRow(tx, input.id))!);
    });
  }

  async mergePages(input: MergeKnowledgePagesInput): Promise<KnowledgePage> {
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
        `SELECT COUNT(*) AS n FROM ${T.pages} WHERE ${within.sql} AND id <> ? AND deletedAt IS NULL`,
        [...within.args, input.sourceId],
      );
      if (Number(carried[0]!.n) > core.MAX_KNOWLEDGE_MOVE_PAGES) {
        throw new core.KnowledgeMoveTooLargeError(input.sourceId, Number(carried[0]!.n));
      }
      const now = new Date().toISOString();
      // The source goes first so its own key never clashes with a child that takes the same parent.
      await tx.execute({
        sql: `UPDATE ${T.pages} SET deletedAt = ?, deletedBy = ?, mergedInto = ?, scopeId = ?, version = version + 1, updatedBy = ?, updatedAt = ? WHERE id = ?`,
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
      const children = await this.#query(tx, `SELECT * FROM ${T.pages} WHERE parentId = ? AND isScope = 0`, [
        input.sourceId,
      ]);
      for (const child of children) {
        await this.#rehome(tx, child, target, {
          position: String(child.position),
          countLimitId: input.sourceId,
        });
      }
      await tx.execute({
        sql: `UPDATE ${T.notes} SET pageId = ? WHERE pageId = ?`,
        args: [input.targetId, input.sourceId],
      });
      await tx.execute({
        sql: `UPDATE IGNORE ${T.mentions} SET pageId = ? WHERE pageId = ?`,
        args: [input.targetId, input.sourceId],
      });
      await tx.execute({ sql: `DELETE FROM ${T.mentions} WHERE pageId = ?`, args: [input.sourceId] });
      const pins = await this.#query(tx, `SELECT * FROM ${T.pins} WHERE pageId IN (?, ?)`, [
        input.sourceId,
        input.targetId,
      ]);
      for (const sourcePin of pins.filter(pin => String(pin.pageId) === input.sourceId)) {
        const targetPin = pins.find(pin => String(pin.pageId) === input.targetId && pin.kind === sourcePin.kind);
        const audience = parseJsonList(sourcePin.audience);
        if (targetPin) {
          const merged = [...new Set([...parseJsonList(targetPin.audience), ...audience])];
          await tx.execute({
            sql: `UPDATE ${T.pins} SET audience = ?, updatedAt = ? WHERE id = ?`,
            args: [JSON.stringify(merged), now, String(targetPin.id)],
          });
          await this.#indexAudience(tx, String(targetPin.id), merged);
          await this.#indexAudience(tx, String(sourcePin.id), []);
          await tx.execute({ sql: `DELETE FROM ${T.pins} WHERE id = ?`, args: [String(sourcePin.id)] });
        } else {
          await tx.execute({
            sql: `UPDATE ${T.pins} SET pageId = ?, updatedAt = ? WHERE id = ?`,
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

  async deletePage(input: Parameters<KnowledgePageStore['deletePage']>[0]): Promise<KnowledgePage> {
    const core = await loadPagesCore();
    return this.#transaction(async tx => {
      await this.#checkGuard(tx, input.guard);
      const row = await this.#livePage(tx, input.id, true);
      if (Number(row.isScope) === 1)
        throw new KnowledgeToolInputError(
          'KNOWLEDGE_SCOPE_PAGE_FIXED',
          `Cannot delete ${input.id}: it is a scope page`,
        );
      if (Number(row.version) !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      const children = await this.#query(
        tx,
        `SELECT 1 FROM ${T.pages} WHERE parentId = ? AND deletedAt IS NULL LIMIT 1`,
        [input.id],
      );
      if (children.length > 0) throw new core.KnowledgePageHasChildrenError(input.id);
      const now = new Date().toISOString();
      await tx.execute({
        sql: `UPDATE ${T.pages} SET deletedAt = ?, deletedBy = ?, version = version + 1, updatedBy = ?, updatedAt = ? WHERE id = ?`,
        args: [now, input.deletedBy, JSON.stringify({ author: input.deletedBy }), now, input.id],
      });
      await tx.execute({
        sql: `DELETE FROM ${T.pinAudiences} WHERE pinId IN (SELECT id FROM ${T.pins} WHERE pageId = ?)`,
        args: [input.id],
      });
      await tx.execute({ sql: `DELETE FROM ${T.pins} WHERE pageId = ?`, args: [input.id] });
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
      `SELECT noteId, scopeId FROM ${T.stamps} WHERE noteId IN ${JV} ORDER BY scopeId`,
      [ids],
    );
    const mentions = await this.#query(
      executor,
      `SELECT noteId, pageId FROM ${T.mentions} WHERE noteId IN ${JV} ORDER BY pageId`,
      [ids],
    );
    return rows.map(row =>
      toNote(
        row,
        stamps.filter(stamp => String(stamp.noteId) === String(row.id)).map(stamp => String(stamp.scopeId)),
        mentions.filter(mention => String(mention.noteId) === String(row.id)).map(mention => String(mention.pageId)),
      ),
    );
  }

  async #noteById(executor: PageExecutor, id: string): Promise<KnowledgeNote | null> {
    const rows = await this.#query(executor, `SELECT * FROM ${T.notes} WHERE id = ?`, [id]);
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
      `SELECT n.* FROM ${T.notes} n WHERE n.id = ?${input.includeDeleted ? '' : ' AND n.deletedAt IS NULL'} AND ${readable.sql}`,
      [input.id, ...readable.args],
    );
    return (await this.#hydrateNotes(this.#read, rows))[0] ?? null;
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
      `SELECT n.* FROM ${T.notes} n WHERE n.pageId = ?${input.includeDeleted ? '' : ' AND n.deletedAt IS NULL'} AND ${readable.sql}${after} ORDER BY n.createdAt, n.id LIMIT ?`,
      args,
    );
    return this.#noteOutput(rows, limit);
  }

  async countChildScopes(input: { parentIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.parentIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (ids.length === 0) return counts;
    const readable = pageReadable('p', input.read);
    const rows = await this.#query(
      this.#read,
      `SELECT p.parentId AS parentId, COUNT(*) AS total FROM ${T.pages} p WHERE p.parentId IN ${JV} AND p.isScope = 1 AND ${readable.sql} GROUP BY p.parentId`,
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
      `SELECT p.parentId AS parentId, COUNT(*) AS total FROM ${T.pages} p WHERE p.parentId IN ${JV} AND p.isScope = 0 AND p.deletedAt IS NULL AND ${readable.sql} GROUP BY p.parentId`,
      [jsonList(ids), ...readable.args],
    );
    for (const row of rows) counts[String(row.parentId)] = Number(row.total);
    return counts;
  }

  readonly routes: NonNullable<KnowledgePageStore['routes']> = {
    publish: async edge => {
      await this.#transaction(async tx => {
        await tx.execute({
          sql: `INSERT INTO ${T.routes} (id,source_id,target_id) VALUES (?,?,?)`,
          args: [edge.id, edge.sourceId, edge.targetId],
        });
      });
    },
    remove: async id => {
      await this.#transaction(async tx => {
        await tx.execute({ sql: `DELETE FROM ${T.routes} WHERE id = ?`, args: [id] });
      });
    },
    list: async () =>
      (await this.#query(this.#read, `SELECT id,source_id,target_id FROM ${T.routes}`)).map(row => ({
        id: String(row.id),
        sourceId: String(row.source_id),
        targetId: String(row.target_id),
      })),
  };

  async replacePageBodyLinks(input: { pageId: string; links: KnowledgePageBodyLink[] }): Promise<void> {
    await this.#transaction(async tx => {
      await tx.execute({ sql: `DELETE FROM ${T.links} WHERE fromPageId = ?`, args: [input.pageId] });
      if (input.links.length === 0) return;
      await tx.execute({
        sql: `INSERT INTO ${T.links} (fromPageId, ref, toPageId, linkCount) VALUES ${input.links.map(() => '(?, ?, ?, ?)').join(', ')}`,
        args: input.links.flatMap(link => [input.pageId, link.ref, link.toPageId, link.count]),
      });
    });
  }

  async listPageBodyLinkSources(input: { refs?: string[]; toPageIds?: string[] }): Promise<string[]> {
    const refs = [...new Set(input.refs ?? [])];
    const targets = [...new Set(input.toPageIds ?? [])];
    const parts: string[] = [];
    const args: InValue[] = [];
    if (refs.length) {
      parts.push(`(toPageId IS NULL AND ref IN ${JV})`);
      args.push(jsonList(refs));
    }
    if (targets.length) {
      parts.push(`toPageId IN ${JV}`);
      args.push(jsonList(targets));
    }
    if (!parts.length) return [];
    const rows = await this.#query(
      this.#read,
      `SELECT DISTINCT fromPageId FROM ${T.links} WHERE ${parts.join(' OR ')}`,
      args,
    );
    return rows.map(row => String(row.fromPageId));
  }

  async listPageBodyLinkSourcesByRef(input: { refs: string[]; toPageIds: string[] }): Promise<string[]> {
    const refs = [...new Set(input.refs)];
    const targets = [...new Set(input.toPageIds)];
    if (!refs.length || !targets.length) return [];
    const rows = await this.#query(
      this.#read,
      `SELECT DISTINCT fromPageId FROM ${T.links} WHERE toPageId IN ${JV} AND ref IN ${JV}`,
      [jsonList(targets), jsonList(refs)],
    );
    return rows.map(row => String(row.fromPageId));
  }

  /**
   * Every resolved link touching `ids` whose both ends are live and readable, one row per
   * (from, to, kind); no self-links. Note links go through the same visible-note rule as listNotes.
   */
  #visibleLinkEdges(
    ids: string[],
    read: KnowledgeReadScope,
    direction: 'in' | 'out' | 'both',
    kinds: KnowledgePageLinkKind[] | undefined,
  ): Fragment {
    const wanted = new Set(kinds ?? ['body', 'note']);
    const idList = jsonList(ids);
    const touch = (from: string, to: string): Fragment =>
      direction === 'out'
        ? { sql: `${from} IN ${JV}`, args: [idList] }
        : direction === 'in'
          ? { sql: `${to} IN ${JV}`, args: [idList] }
          : { sql: `(${from} IN ${JV} OR ${to} IN ${JV})`, args: [idList, idList] };
    const branches: string[] = [];
    const args: InValue[] = [];
    if (wanted.has('body')) {
      const fromReadable = pageReadable('fp', read);
      const toReadable = pageReadable('tp', read);
      const t = touch('l.fromPageId', 'l.toPageId');
      branches.push(`SELECT l.fromPageId AS fromPageId, l.toPageId AS toPageId, 'body' AS kind, CAST(SUM(l.linkCount) AS SIGNED) AS cnt
        FROM ${T.links} l
        JOIN ${T.pages} fp ON fp.id = l.fromPageId AND fp.deletedAt IS NULL AND ${fromReadable.sql}
        JOIN ${T.pages} tp ON tp.id = l.toPageId AND tp.deletedAt IS NULL AND ${toReadable.sql}
        WHERE l.toPageId IS NOT NULL AND l.fromPageId <> l.toPageId AND ${t.sql}
        GROUP BY l.fromPageId, l.toPageId`);
      args.push(...fromReadable.args, ...toReadable.args, ...t.args);
    }
    if (wanted.has('note')) {
      const visible = noteReadable('n', read);
      const toReadable = pageReadable('tp', read);
      const t = touch('vn.pageId', 'mn.pageId');
      branches.push(`SELECT vn.pageId AS fromPageId, mn.pageId AS toPageId, 'note' AS kind, CAST(COUNT(*) AS SIGNED) AS cnt
        FROM (SELECT n.id AS id, n.pageId AS pageId FROM ${T.notes} n
          JOIN ${T.pages} np ON np.id = n.pageId AND np.deletedAt IS NULL
          WHERE n.deletedAt IS NULL AND (n.pageId IN ${JV} OR n.id IN (SELECT mm.noteId FROM ${T.mentions} mm WHERE mm.pageId IN ${JV}))
            AND ${visible.sql}) vn
        JOIN ${T.mentions} mn ON mn.noteId = vn.id
        JOIN ${T.pages} tp ON tp.id = mn.pageId AND tp.deletedAt IS NULL AND ${toReadable.sql}
        WHERE mn.pageId <> vn.pageId AND ${t.sql}
        GROUP BY vn.pageId, mn.pageId`);
      args.push(idList, idList, ...visible.args, ...toReadable.args, ...t.args);
    }
    return {
      sql: branches.length
        ? branches.join(' UNION ALL ')
        : `SELECT NULL AS fromPageId, NULL AS toPageId, NULL AS kind, NULL AS cnt FROM DUAL WHERE FALSE`,
      args,
    };
  }

  async countPageLinks(input: {
    pageIds: string[];
    read: KnowledgeReadScope;
    kinds?: KnowledgePageLinkKind[];
  }): Promise<Record<string, KnowledgePageLinkCounts>> {
    const ids = [...new Set(input.pageIds)];
    const counts: Record<string, KnowledgePageLinkCounts> = Object.fromEntries(ids.map(id => [id, { in: 0, out: 0 }]));
    if (ids.length === 0) return counts;
    const edges = this.#visibleLinkEdges(ids, input.read, 'both', input.kinds);
    const idList = jsonList(ids);
    const rows = await this.#query(
      this.#read,
      `WITH e AS (${edges.sql})
       SELECT r.id AS id, CAST(SUM(r.o) AS SIGNED) AS outCount, CAST(SUM(r.i) AS SIGNED) AS inCount FROM (
         SELECT fromPageId AS id, COUNT(DISTINCT toPageId) AS o, 0 AS i FROM e WHERE fromPageId IN ${JV} GROUP BY fromPageId
         UNION ALL
         SELECT toPageId AS id, 0 AS o, COUNT(DISTINCT fromPageId) AS i FROM e WHERE toPageId IN ${JV} GROUP BY toPageId
       ) r GROUP BY r.id`,
      [...edges.args, idList, idList],
    );
    for (const row of rows) counts[String(row.id)] = { in: Number(row.inCount), out: Number(row.outCount) };
    return counts;
  }

  // This store keeps no sequences, so no link can name a timeline item.
  async listItemLinkWindow(input: {
    pageId: string;
    itemIds: string[];
    read: KnowledgeReadScope;
    limit?: number;
  }): Promise<never[]> {
    knowledgeItemLinkLimit(input.limit);
    return [];
  }

  // No sequences here either, so no item links a page.
  async listItemLinksTo(input: {
    pageId: string;
    read: KnowledgeReadScope;
    limit?: number;
  }): Promise<{ edges: never[]; more: false }> {
    knowledgeItemLinkLimit(input.limit);
    return { edges: [], more: false };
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
    if (ids.length === 0) return [];
    const edges = this.#visibleLinkEdges(ids, input.read, input.direction ?? 'both', input.kinds);
    const rows = await this.#query(
      this.#read,
      `SELECT * FROM (${edges.sql}) e ORDER BY fromPageId, toPageId, (kind = 'note') LIMIT ${Math.min(limit, core.MAX_KNOWLEDGE_PAGE_LINKS)}`,
      edges.args,
    );
    return rows.map(row => ({
      fromPageId: String(row.fromPageId),
      toPageId: String(row.toPageId),
      kind: String(row.kind) as KnowledgePageLinkKind,
      count: Number(row.cnt),
    }));
  }

  async countNotes(input: { pageIds: string[]; read: KnowledgeReadScope }): Promise<Record<string, number>> {
    const ids = [...new Set(input.pageIds)];
    const counts: Record<string, number> = Object.fromEntries(ids.map(id => [id, 0]));
    if (ids.length === 0) return counts;
    const readable = noteReadable('n', input.read);
    const rows = await this.#query(
      this.#read,
      `SELECT n.pageId AS pageId, COUNT(*) AS total FROM ${T.notes} n WHERE n.pageId IN ${JV} AND n.deletedAt IS NULL AND ${readable.sql} GROUP BY n.pageId`,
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
      `SELECT n.* FROM ${T.notes} n WHERE n.pageId <> ? AND n.deletedAt IS NULL AND EXISTS (SELECT 1 FROM ${T.mentions} m WHERE m.noteId = n.id AND m.pageId = ?) AND ${readable.sql}${after} ORDER BY n.createdAt DESC, n.id DESC LIMIT ?`,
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
    const found = await this.#query(tx, `SELECT id FROM ${T.pages} WHERE isScope = 1 AND id IN ${JV}`, [jsonList(ids)]);
    const known = new Set(found.map(row => String(row.id)));
    const missing = ids.find(id => !known.has(id));
    if (missing)
      throw new KnowledgeToolInputError('KNOWLEDGE_NOTE_STAMP_INVALID', `Note stamp ${missing} is not a scope page`);
  }

  async addNote(input: AddKnowledgeNoteInput): Promise<KnowledgeNote> {
    await assertKnowledgeNoteTextWithinBound(input.text);
    return this.#transaction(async tx => {
      const page = await this.#livePage(tx, input.pageId);
      const stamps = [...new Set(input.stampScopeIds)];
      await this.#assertScopes(tx, stamps);
      const mentions = [...new Set(input.mentions)];
      for (const mention of mentions) await this.#livePage(tx, mention);
      const id = input.id ?? createKnowledgeUlid();
      if ((await this.#query(tx, `SELECT 1 FROM ${T.notes} WHERE id = ?`, [id])).length > 0) {
        throw new KnowledgeConflictError(id);
      }
      const now = new Date().toISOString();
      await tx.execute({
        sql: `INSERT INTO ${T.notes} (id, pageId, text, ${WHEN}, provenance, version, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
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
        await tx.execute({ sql: `INSERT INTO ${T.stamps} (noteId, scopeId) VALUES (?, ?)`, args: [id, stamp] });
      }
      for (const mention of mentions) {
        await tx.execute({ sql: `INSERT INTO ${T.mentions} (noteId, pageId) VALUES (?, ?)`, args: [id, mention] });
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
    const note = (await this.#query(tx, `SELECT * FROM ${T.notes} WHERE id = ?`, [id]))[0];
    if (!note) throw new KnowledgeNotFoundError('note', id);
    const page = await this.#pageRow(tx, String(note.pageId));
    if (!page) throw new KnowledgeNotFoundError('page', String(note.pageId));
    return { note, page };
  }

  restampNote(input: {
    id: string;
    expectedVersion: number;
    stampScopeIds: string[];
    provenance: KnowledgeProvenance;
  }): Promise<KnowledgeNote> {
    return this.#transaction(async tx => {
      const { note, page } = await this.#noteWithPage(tx, input.id);
      if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      if (Number(note.version) !== input.expectedVersion) throw new KnowledgeConflictError(input.id);
      const stamps = [...new Set(input.stampScopeIds)];
      await this.#assertScopes(tx, stamps);
      const now = new Date().toISOString();
      await tx.execute({ sql: `DELETE FROM ${T.stamps} WHERE noteId = ?`, args: [input.id] });
      for (const stamp of stamps) {
        await tx.execute({ sql: `INSERT INTO ${T.stamps} (noteId, scopeId) VALUES (?, ?)`, args: [input.id, stamp] });
      }
      await tx.execute({
        sql: `UPDATE ${T.notes} SET version = version + 1, updatedAt = ? WHERE id = ?`,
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

  removeNote(input: { id: string; deletedBy: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote> {
    return this.#transaction(async tx => {
      const { note, page } = await this.#noteWithPage(tx, input.id);
      if (note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      const now = new Date().toISOString();
      await tx.execute({
        sql: `UPDATE ${T.notes} SET deletedAt = ?, deletedBy = ?, version = version + 1, updatedAt = ? WHERE id = ?`,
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

  restoreNote(input: { id: string; provenance: KnowledgeProvenance }): Promise<KnowledgeNote> {
    return this.#transaction(async tx => {
      const { note, page } = await this.#noteWithPage(tx, input.id);
      if (!note.deletedAt) throw new KnowledgeNotFoundError('note', input.id);
      const now = new Date().toISOString();
      await tx.execute({
        sql: `UPDATE ${T.notes} SET deletedAt = NULL, deletedBy = NULL, version = version + 1, updatedAt = ? WHERE id = ?`,
        args: [now, input.id],
      });
      await this.#logActivity(
        tx,
        'note-restored',
        { scopeId: String(page.scopeId), pageId: String(page.id), noteId: input.id, provenance: input.provenance },
        now,
      );
      await this.#manifest(tx).commit({
        namespace: 'knowledgerestores',
        changes: [
          {
            key: 'restore:' + crypto.randomUUID(),
            expected: null,
            value: JSON.stringify({ id: input.id, version: Number(note.version) + 1 }),
          },
        ],
      });
      return (await this.#noteById(tx, input.id))!;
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
    const likes = words.map(word => `%${escapeLike(word)}%`);
    const readable = pagesInReadableScopes('p', input.read);
    const noteVisible = noteReadable('n', input.read);
    let scopeFilter = input.scopeIds ? ` AND p.scopeId IN ${JV}` : '';
    const scopeArgs: InValue[] = input.scopeIds ? [jsonList(input.scopeIds)] : [];
    scopeFilter += pageFilter(input.properties, scopeArgs);
    const field = (column: string) => `LOWER(COALESCE(${column}, '')) LIKE ? ESCAPE '='`;
    const pageHas = () => `(${field('p.name')} OR ${field('p.description')} OR ${field('p.body')})`;
    const noteHas = () => `LOWER(n.text) LIKE ? ESCAPE '='`;
    const triple = likes.flatMap(like => [like, like, like]);
    const pagesFrom = `${readable.sql} WHERE p.deletedAt IS NULL AND p.isScope = 0${scopeFilter}`;
    const notesFrom = `FROM ${T.notes} n JOIN ${T.pages} p ON p.id = n.pageId WHERE n.deletedAt IS NULL AND p.deletedAt IS NULL${scopeFilter} AND ${noteVisible.sql}`;

    if (!words.length) {
      const rows = await this.#query(this.#read, `SELECT p.* ${pagesFrom} ORDER BY p.name,p.id LIMIT ?`, [
        ...readable.args,
        ...scopeArgs,
        limit,
      ]);
      return rows.map(row => ({ type: 'page', page: toPage(row) }));
    }
    // How many searchable documents (pages and notes) there are, and how many contain each word.
    const count = (has: () => string) =>
      ['COUNT(*) AS total', ...words.map((_, i) => `SUM(CASE WHEN ${has()} THEN 1 ELSE 0 END) AS df${i}`)].join(', ');
    const [pageStats] = await this.#query(this.#read, `SELECT ${count(pageHas)} ${pagesFrom}`, [
      ...triple,
      ...readable.args,
      ...scopeArgs,
    ]);
    const [noteStats] = await this.#query(this.#read, `SELECT ${count(noteHas)} ${notesFrom}`, [
      ...likes,
      ...scopeArgs,
      ...noteVisible.args,
    ]);
    const stat = (row: Row | undefined, key: string) => Number(row?.[key] ?? 0);
    const weights = knowledgeSearchTermWeights(
      words.map((_, i) => stat(pageStats, `df${i}`) + stat(noteStats, `df${i}`)),
      stat(pageStats, 'total') + stat(noteStats, 'total'),
    );

    const sum = (term: (i: number) => string) => words.map((_, i) => term(i)).join(' + ');
    const pageScore = sum(() => `(CASE WHEN ${pageHas()} THEN ? ELSE 0 END)`);
    const pageScoreArgs = likes.flatMap((like, i) => [like, like, like, weights[i]!]);
    const pageMatched = sum(() => `(CASE WHEN ${pageHas()} THEN 1 ELSE 0 END)`);
    const pagePoints = sum(
      () =>
        `(CASE WHEN ${field('p.name')} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.name} WHEN ${field('p.description')} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.description} WHEN ${field('p.body')} THEN ${KNOWLEDGE_SEARCH_WEIGHTS.body} ELSE 0 END)`,
    );
    const pageRows = await this.#query(
      this.#read,
      `SELECT * FROM (SELECT p.*, CASE WHEN LOCATE(?, p.canonicalName) > 0 THEN 0 ELSE 1 END AS searchTier, (${pageScore}) AS searchScore, (${pageMatched}) AS searchMatched, (${pagePoints}) AS searchPoints ${pagesFrom}) ranked WHERE searchMatched > 0 ORDER BY searchTier, searchScore DESC, searchMatched DESC, searchPoints DESC, updatedAt DESC, id ASC LIMIT ?`,
      [phrase, ...pageScoreArgs, ...triple, ...triple, ...readable.args, ...scopeArgs, limit],
    );
    const noteScore = sum(() => `(CASE WHEN ${noteHas()} THEN ? ELSE 0 END)`);
    const noteScoreArgs = likes.flatMap((like, i) => [like, weights[i]!]);
    const noteMatched = sum(() => `(CASE WHEN ${noteHas()} THEN 1 ELSE 0 END)`);
    const noteRows = await this.#query(
      this.#read,
      `SELECT * FROM (SELECT n.*, (${noteScore}) AS searchScore, (${noteMatched}) AS searchMatched ${notesFrom}) ranked WHERE searchMatched > 0 ORDER BY searchScore DESC, searchMatched DESC, updatedAt DESC, id ASC LIMIT ?`,
      [...noteScoreArgs, ...likes, ...scopeArgs, ...noteVisible.args, limit],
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
      const matched = Number(noteRows[i]!.searchMatched);
      ranked.push({
        tier: 1,
        score: Number(noteRows[i]!.searchScore),
        matched,
        points: matched * KNOWLEDGE_SEARCH_WEIGHTS.body,
        updatedAt: note.updatedAt,
        type: 'note',
        id: note.id,
        hit: async () => {
          // The parent is read again, so check it again: a page moved out of the reader's scopes since
          // the note query must not come back with the note.
          const [page] = await this.#query(
            this.#read,
            `SELECT p.* ${readable.sql} WHERE p.id = ? AND p.deletedAt IS NULL${scopeFilter}`,
            [...readable.args, note.pageId, ...scopeArgs],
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

  async listPageActivity(
    input: KnowledgePageActivityInput,
  ): Promise<{ events: KnowledgePageActivityEvent[]; nextCursor?: string }> {
    // This store doesn't report supportsActivityAscending: refuse rather than answer newest first.
    if (input.order === 'asc' || input.after !== undefined || input.folderId !== undefined) {
      throw new RangeError('This Knowledge store does not support oldest-first activity (supportsActivityAscending)');
    }
    const core = await loadPagesCore();
    const limit = limitOf(input.limit, core.MAX_KNOWLEDGE_PAGE_LIST_LIMIT);
    const cursor = decodeCursor(input.cursor, 1);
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
    if (cursor) {
      filters += ` AND e.id < ?`;
      args.push(cursor[0]!);
    }
    args.push(...noteVisible.args, limit + 1);
    const rows = await this.#query(
      this.#read,
      `SELECT e.* FROM ${T.activity} e JOIN ${T.pages} p ON p.id = e.pageId WHERE ${readable.sql}${filters} AND (e.noteId IS NULL OR EXISTS (SELECT 1 FROM ${T.notes} n WHERE n.id = e.noteId AND ${noteVisible.sql})) ORDER BY e.id DESC LIMIT ?`,
      args,
    );
    const page = rows.slice(0, limit);
    return {
      events: page.map(row => ({
        id: String(row.id),
        action: String(row.action) as KnowledgePageActivityAction,
        scopeId: String(row.scopeId),
        pageId: String(row.pageId),
        ...(row.noteId ? { noteId: String(row.noteId) } : {}),
        provenance: provenance(row.provenance),
        createdAt: new Date(String(row.createdAt)),
      })),
      ...(rows.length > limit ? { nextCursor: encodeCursor([String(page[page.length - 1]!.id)]) } : {}),
    };
  }

  /** Rewrites the audience index rows of one pin to match `audience`. */
  async #indexAudience(tx: PageExecutor, pinId: string, audience: string[]): Promise<void> {
    await tx.execute({ sql: `DELETE FROM ${T.pinAudiences} WHERE pinId = ?`, args: [pinId] });
    for (const entry of audience) {
      await tx.execute({
        sql: `INSERT IGNORE INTO ${T.pinAudiences} (audience, pinId) VALUES (?, ?)`,
        args: [entry, pinId],
      });
    }
  }

  // Pins

  addPinAudience(input: Parameters<KnowledgePageStore['addPinAudience']>[0]): Promise<KnowledgePin> {
    const kind = input.kind ?? 'page';
    const depth = kind === 'list' ? (input.depth ?? 1) : null;
    return this.#transaction(async tx => {
      const page = await this.#livePage(tx, input.pageId);
      const now = new Date().toISOString();
      const existing = (
        await this.#query(tx, `SELECT * FROM ${T.pins} WHERE pageId = ? AND kind = ?`, [input.pageId, kind])
      )[0];
      if (!existing) {
        const id = createKnowledgeUlid();
        await tx.execute({
          sql: `INSERT INTO ${T.pins} (id, pageId, kind, depth, audience, createdBy, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
        return toPin((await this.#query(tx, `SELECT * FROM ${T.pins} WHERE id = ?`, [id]))[0]!);
      }
      const current = parseJsonList(existing.audience);
      const merged = [...new Set([...current, ...input.audience])];
      const depthChanged = (existing.depth == null ? null : Number(existing.depth)) !== depth;
      if (merged.length !== current.length || depthChanged) {
        await tx.execute({
          sql: `UPDATE ${T.pins} SET audience = ?, depth = ?, updatedAt = ? WHERE id = ?`,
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
      return toPin((await this.#query(tx, `SELECT * FROM ${T.pins} WHERE id = ?`, [String(existing.id)]))[0]!);
    });
  }

  removePinAudience(input: Parameters<KnowledgePageStore['removePinAudience']>[0]): Promise<KnowledgePin | null> {
    return this.#transaction(async tx => {
      const existing = (
        await this.#query(tx, `SELECT * FROM ${T.pins} WHERE pageId = ? AND kind = ?`, [
          input.pageId,
          input.kind ?? 'page',
        ])
      )[0];
      if (!existing) return null;
      const current = parseJsonList(existing.audience);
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
        await tx.execute({ sql: `DELETE FROM ${T.pins} WHERE id = ?`, args: [String(existing.id)] });
        return null;
      }
      await tx.execute({
        sql: `UPDATE ${T.pins} SET audience = ?, updatedAt = ? WHERE id = ?`,
        args: [JSON.stringify(remaining), now, String(existing.id)],
      });
      await this.#indexAudience(tx, String(existing.id), remaining);
      return toPin((await this.#query(tx, `SELECT * FROM ${T.pins} WHERE id = ?`, [String(existing.id)]))[0]!);
    });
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
    const readable = pageReadable('p', input.read);
    const args: InValue[] = [...readable.args];
    let filters = '';
    if (input.audience !== 'all') {
      filters += ` AND pin.id IN (SELECT pa.pinId FROM (SELECT jv.v FROM JSON_TABLE(?, '$[*]' COLUMNS (v VARCHAR(512) ${BIN} PATH '$')) jv) aud STRAIGHT_JOIN ${T.pinAudiences} pa ON pa.audience = aud.v)`;
      args.push(jsonList(input.audience));
    }
    if (input.kind) {
      filters += ` AND pin.kind = ?`;
      args.push(input.kind);
    }
    if (input.read !== 'all' && input.read.scopeDiscovery) {
      const { routed, legacy, published } = input.read.scopeDiscovery;
      filters += ` AND (p.isScope = 0 OR p.id IN ${JV} OR p.address IN ${JV} OR (p.declaration NOT IN ${JV} AND p.address NOT IN ${JV}))`;
      args.push(jsonList(published), jsonList(legacy), jsonList(routed), jsonList(routed));
    }
    if (input.pageIds) {
      filters += ` AND pin.pageId IN ${JV}`;
      args.push(jsonList(input.pageIds));
    }
    // Page exclusions and the body check concern page pins; a listing pin stands for the tree below.
    if (input.excludePageIds?.length) {
      filters += ` AND (pin.kind <> 'page' OR pin.pageId NOT IN ${JV})`;
      args.push(jsonList(input.excludePageIds));
    }
    if (input.withBody) {
      filters += ` AND (pin.kind <> 'page' OR REGEXP_LIKE(p.body, '[^[:space:]]'))`;
    }
    const from = `FROM ${T.pins} pin JOIN ${T.pages} p ON p.id = pin.pageId WHERE p.deletedAt IS NULL AND ${readable.sql}${filters}`;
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

/** mysql2 returns JSON columns already parsed; accept the raw string form too. */
function parseJsonList(value: unknown): string[] {
  return (typeof value === 'string' ? JSON.parse(value) : value) as string[];
}
