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
const INDEXES = {
  [`${TABLE}_pkey`]: true,
  [`${TABLE}_source`]: true,
  [`${TABLE}_waiting`]: false,
  [`${TABLE}_reported`]: false,
};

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
    // A page whose text will never arrive keeps its row, and must not stop its source being saved again.
    `CREATE UNIQUE INDEX IF NOT EXISTS ${TABLE}_source ON ${table} (owner, binding_id, source_id COLLATE "C") WHERE state <> 'unavailable'`,
    `CREATE INDEX IF NOT EXISTS ${TABLE}_waiting ON ${table} (owner, binding_id, source_id COLLATE "C") WHERE state = 'waiting'`,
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

/** Whether the connected role can use the table: exported SQL run by another role grants it nothing. */
export async function canUsePgKnowledgePageFills(db: Queryable, schemaName?: string): Promise<boolean> {
  const row = await db.one(
    `SELECT bool_and(has_table_privilege($1, privilege)) AS allowed FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS privilege`,
    [pgKnowledgePageFillsTable(schemaName)],
  );
  return row.allowed;
}
