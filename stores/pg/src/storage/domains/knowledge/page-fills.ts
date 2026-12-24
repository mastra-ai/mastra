import { createHash } from 'node:crypto';
import type { TxClient } from '../../client';

type Queryable = Pick<TxClient, 'one' | 'any'>;

/**
 * Pages an importer saved before their text: one row per page, from the save until its text arrives.
 * Separate from the other importer tables because an existing database gets it only through
 * `KnowledgePG.migrateKnowledgePageFills()`, never because a store opened.
 */
export const PG_KNOWLEDGE_PAGE_FILLS_TABLE = 'mastra_knowledge_importer_page_fills';
const TABLE = PG_KNOWLEDGE_PAGE_FILLS_TABLE;

const COLUMNS = ['page_id', 'owner', 'binding_id', 'source_id', 'token', 'body_hash', 'state'];
/** Every index, and whether it is unique. */
const INDEXES = { [`${TABLE}_pkey`]: true, [`${TABLE}_waiting`]: true, [`${TABLE}_reported`]: false };

export const pgKnowledgePageFillsTable = (schemaName?: string) =>
  schemaName ? `"${schemaName}"."${TABLE}"` : `"${TABLE}"`;

export function pgKnowledgePageFillsDDL(schemaName?: string): string[] {
  const table = pgKnowledgePageFillsTable(schemaName);
  return [
    // No foreign keys: creating one would wait for every open save of the table it points at.
    `CREATE TABLE IF NOT EXISTS ${table} (
      page_id text PRIMARY KEY,
      owner text NOT NULL,
      binding_id text NOT NULL,
      source_id text NOT NULL,
      token text NOT NULL,
      body_hash text NOT NULL,
      state text NOT NULL
    )`,
    // One waiting page for each source item. Its earlier pages can still have rows in another state.
    `CREATE UNIQUE INDEX IF NOT EXISTS ${TABLE}_waiting ON ${table} (owner, binding_id, source_id COLLATE "C") WHERE state = 'waiting'`,
    `CREATE INDEX IF NOT EXISTS ${TABLE}_reported ON ${table} (owner, binding_id, source_id COLLATE "C") WHERE state = 'edited'`,
  ];
}

export interface PageFillsLayout {
  exists: boolean;
  missingColumns: string[];
  missingIndexes: string[];
}

export async function inspectPgKnowledgePageFills(db: Queryable, schemaName?: string): Promise<PageFillsLayout> {
  const table = pgKnowledgePageFillsTable(schemaName);
  const columns = await db.any(
    `SELECT attname FROM pg_attribute WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped`,
    [table],
  );
  const indexes = await db.any(
    `SELECT c.relname, i.indisunique FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = to_regclass($1) AND i.indisvalid`,
    [table],
  );
  return {
    exists: columns.length > 0,
    missingColumns: COLUMNS.filter(column => !columns.some(row => row.attname === column)),
    missingIndexes: Object.entries(INDEXES)
      .filter(([name, unique]) => !indexes.some(row => row.relname === name && row.indisunique === unique))
      .map(([name]) => name),
  };
}

/**
 * Whether the table is there with every column and the connected role can use it: exported SQL run by
 * another role grants it nothing.
 */
export async function canUsePgKnowledgePageFills(db: Queryable, schemaName?: string): Promise<boolean> {
  const row = await db.one(
    `SELECT (SELECT bool_and(has_table_privilege(to_regclass($1)::oid, privilege)) FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS privilege)
       AND (SELECT count(*) FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = ANY ($2::text[]) AND NOT attisdropped) = cardinality($2::text[]) AS usable`,
    [pgKnowledgePageFillsTable(schemaName), COLUMNS],
  );
  return row.usable === true;
}

/** Fingerprint of a page's stored text; no text and empty text are the same. */
export const bodyHash = (body: unknown) =>
  createHash('sha256')
    .update(typeof body === 'string' ? body : '')
    .digest('hex');

export const PAGE_FILLS_UNAVAILABLE =
  "This database can't save imported pages before their text. KnowledgePG.verifyPageFills() says what to run.";
