import { createHash } from 'node:crypto';
import type { TxClient } from '../../client';

type Queryable = Pick<TxClient, 'one' | 'any'>;

/**
 * Pages an importer saved before their text: one row per page, from the save until its text arrives.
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
  canCreate: boolean;
  allowed: boolean;
  missingColumns: string[];
  missingIndexes: string[];
}

/** Check layout and privileges together, without querying or locking the table's rows. */
export async function inspectPgKnowledgePageFills(db: Queryable, schemaName?: string): Promise<PageFillsLayout> {
  const row = await db.one(
    `SELECT t IS NOT NULL AS present, has_schema_privilege(COALESCE($2, current_schema()), 'CREATE') AS create_allowed,
       (SELECT bool_and(has_table_privilege(t::oid, privilege)) FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS privilege) AS allowed,
       ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid=t AND attnum>0 AND NOT attisdropped AND atttypid='text'::regtype AND attnotnull) AS columns,
       ARRAY(SELECT c.relname::text FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=t AND i.indisvalid AND i.indisunique) AS unique_indexes,
       ARRAY(SELECT c.relname::text FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=t AND i.indisvalid AND NOT i.indisunique) AS indexes
     FROM (SELECT to_regclass($1) AS t) AS relation`,
    [pgKnowledgePageFillsTable(schemaName), schemaName ?? null],
  );
  return {
    exists: row.present,
    canCreate: row.create_allowed,
    allowed: row.allowed === true,
    missingColumns: COLUMNS.filter(column => !row.columns.includes(column)),
    missingIndexes: Object.entries(INDEXES)
      .filter(([name, unique]) => !(unique ? row.unique_indexes : row.indexes).includes(name))
      .map(([name]) => name),
  };
}

export async function canUsePgKnowledgePageFills(db: Queryable, schemaName?: string): Promise<boolean> {
  const layout = await inspectPgKnowledgePageFills(db, schemaName);
  return layout.allowed && !layout.missingColumns.length && !layout.missingIndexes.length;
}

/** Fingerprint of a page's stored text; no text and empty text are the same. */
export const bodyHash = (body: unknown) =>
  createHash('sha256')
    .update(typeof body === 'string' ? body : '')
    .digest('hex');

export const PAGE_FILLS_UNAVAILABLE =
  "This database can't save imported pages before their text. KnowledgePG.verifyPageFills() says what to run.";
