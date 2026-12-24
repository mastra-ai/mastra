import { createHash } from 'node:crypto';
import type { SqliteInValue as InValue, SqliteResultSet as ResultSet } from '../../db/client';

interface Executor {
  execute(statement: string | { sql: string; args?: InValue[] }): Promise<ResultSet>;
}

/**
 * Pages an importer saved before their text: one row per page, from the save until its text arrives.
 * Separate from the other importer tables because an existing database gets it only through
 * `KnowledgeLibSQL.migrateKnowledgePageFills()`, never because a store opened.
 */
export const LIBSQL_KNOWLEDGE_PAGE_FILLS_TABLE = 'mastra_knowledge_importer_page_fills';
const TABLE = LIBSQL_KNOWLEDGE_PAGE_FILLS_TABLE;

const COLUMNS = ['pageId', 'owner', 'bindingId', 'sourceId', 'token', 'bodyHash', 'state'];
/** Every index, and whether it is unique. */
const INDEXES = { idx_kimp_page_fills_waiting: true, idx_kimp_page_fills_reported: false };

export const KNOWLEDGE_PAGE_FILLS_DDL = [
  `CREATE TABLE IF NOT EXISTS "${TABLE}" (
    pageId TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL,
    bindingId TEXT NOT NULL,
    sourceId TEXT NOT NULL,
    token TEXT NOT NULL,
    bodyHash TEXT NOT NULL,
    state TEXT NOT NULL
  )`,
  // One waiting page for each source item. Its earlier pages can still have rows in another state.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_kimp_page_fills_waiting ON "${TABLE}" (owner, bindingId, sourceId) WHERE state = 'waiting'`,
  `CREATE INDEX IF NOT EXISTS idx_kimp_page_fills_reported ON "${TABLE}" (owner, bindingId, sourceId) WHERE state = 'edited'`,
];

export interface PageFillsLayout {
  exists: boolean;
  missingColumns: string[];
  missingIndexes: string[];
}

export async function inspectKnowledgePageFills(db: Executor): Promise<PageFillsLayout> {
  const columns = await db.execute(`SELECT name, pk FROM pragma_table_info('${TABLE}')`);
  const indexes = await db.execute(`SELECT name, "unique" AS isUnique FROM pragma_index_list('${TABLE}')`);
  const primaryKey = columns.rows.some(row => row.name === 'pageId' && Number(row.pk) === 1);
  return {
    exists: columns.rows.length > 0,
    missingColumns: COLUMNS.filter(column => !columns.rows.some(row => row.name === column)),
    missingIndexes: [
      ...(primaryKey ? [] : ['primary key']),
      ...Object.entries(INDEXES)
        .filter(
          ([name, unique]) => !indexes.rows.some(row => row.name === name && Boolean(Number(row.isUnique)) === unique),
        )
        .map(([name]) => name),
    ],
  };
}

/** Whether the table is there with every column. */
export async function hasKnowledgePageFills(db: Executor): Promise<boolean> {
  const found = await db.execute(`SELECT name FROM pragma_table_info('${TABLE}')`);
  return COLUMNS.every(column => found.rows.some(row => String(row.name) === column));
}

/** Fingerprint of a page's stored text; no text and empty text are the same. */
export const bodyHash = (body: unknown) =>
  createHash('sha256')
    .update(typeof body === 'string' ? body : '')
    .digest('hex');

export const PAGE_FILLS_UNAVAILABLE =
  "This database can't save imported pages before their text. KnowledgeLibSQL.verifyPageFills() says what to run.";
