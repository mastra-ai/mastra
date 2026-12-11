import type { CollectionSchema, FactoryStorage } from '@mastra/core/storage';

/**
 * Whether a collection can be registered without changing the store. Registering runs the
 * adapter's additive DDL, which adds missing columns or indexes, drops stale NOT NULLs, widens
 * integer columns, and on LibSQL can rebuild the table. Read-only modes register a collection only
 * once its live shape already matches the declared one, so that DDL has nothing to change. Apply
 * also registers a collection whose only differences are missing columns or indexes (`additive`),
 * since adding them is the expand step a release needs; it never relaxes or rebuilds a table.
 */
export type CollectionCheck =
  | { state: 'ready' }
  | { state: 'missing' }
  | { state: 'additive'; additions: string[] }
  | { state: 'drift'; problems: string[] }
  | { state: 'unverifiable'; reason: string };

/** Matches the adapters: only plain identifiers are columns they created and may relax. */
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface LiveColumn {
  name: string;
  notNull: boolean;
  primaryKey: boolean;
  /** Postgres `data_type`; unset on LibSQL, whose integer columns already hold 64 bits. */
  dataType?: string;
}

interface LiveIndex {
  unique: boolean;
  columns: string[];
  /** Whether the index has a WHERE clause; unknown (undefined) where the backend doesn't say. */
  partial?: boolean;
}

interface LiveShape {
  columns: LiveColumn[];
  indexes: Map<string, LiveIndex>;
}

export interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface LibSQLExecutable {
  execute(sql: string): Promise<{ rows: Record<string, unknown>[] }>;
}

async function readPostgresShape(pool: PgQueryable, table: string): Promise<LiveShape> {
  const { rows: columns } = await pool.query(
    `SELECT c.column_name, c.is_nullable, c.data_type,
            EXISTS (
              SELECT 1 FROM information_schema.table_constraints tc
              JOIN information_schema.key_column_usage k
                ON k.constraint_schema = tc.constraint_schema AND k.constraint_name = tc.constraint_name
              WHERE tc.table_schema = c.table_schema AND tc.table_name = c.table_name
                AND tc.constraint_type = 'PRIMARY KEY' AND k.column_name = c.column_name
            ) AS is_primary
       FROM information_schema.columns c
      WHERE c.table_schema = current_schema() AND c.table_name = $1`,
    [table],
  );
  const { rows: indexes } = await pool.query(
    `SELECT ic.relname AS name, ix.indisunique AS is_unique, ix.indpred IS NOT NULL AS is_partial,
            ARRAY(
              SELECT a.attname::text FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, n)
              JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
              ORDER BY k.n
            ) AS columns
       FROM pg_index ix
       JOIN pg_class ic ON ic.oid = ix.indexrelid
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_namespace ns ON ns.oid = t.relnamespace
      WHERE ns.nspname = current_schema() AND t.relname = $1`,
    [table],
  );
  return {
    columns: columns.map(row => ({
      name: String(row.column_name),
      notNull: row.is_nullable === 'NO',
      primaryKey: row.is_primary === true,
      dataType: String(row.data_type),
    })),
    indexes: new Map(
      indexes.map(row => [
        String(row.name),
        {
          unique: row.is_unique === true,
          partial: row.is_partial === true,
          columns: (row.columns as unknown[]).map(String),
        },
      ]),
    ),
  };
}

async function readLibSQLShape(client: LibSQLExecutable, table: string): Promise<LiveShape> {
  // The table name was checked against IDENTIFIER_RE by the caller, so quoting it is safe.
  const info = await client.execute(`PRAGMA table_info("${table}")`);
  const list = await client.execute(`PRAGMA index_list("${table}")`);
  const indexes = new Map<string, LiveIndex>();
  for (const row of list.rows) {
    const name = String(row.name);
    // Index names come from the catalog; quote them like the table name for the PRAGMA.
    const info = await client.execute(`PRAGMA index_info("${name.replaceAll('"', '""')}")`);
    indexes.set(name, {
      unique: Number(row.unique) === 1,
      partial: Number(row.partial) === 1,
      columns: [...info.rows].sort((a, b) => Number(a.seqno) - Number(b.seqno)).map(info => String(info.name)),
    });
  }
  return {
    columns: info.rows.map(row => ({
      name: String(row.name),
      notNull: Number(row.notnull) === 1,
      primaryKey: Number(row.pk) > 0,
    })),
    indexes,
  };
}

/** What registering `schema` over this live table would change, split into additions and everything else. */
function driftOf(
  schema: CollectionSchema,
  live: LiveShape,
  storedName: (name: string) => string = name => name,
): { additions: string[]; problems: string[] } {
  const additions: string[] = [];
  const problems: string[] = [];
  const byName = new Map(live.columns.map(column => [column.name, column]));
  for (const [name, spec] of Object.entries(schema.columns)) {
    const column = byName.get(name);
    if (!column) {
      additions.push(`column ${name} is missing`);
      continue;
    }
    const keyColumn = spec.type === 'uuid-pk' || spec.primaryKey === true;
    if (!keyColumn && spec.nullable === true && column.notNull) problems.push(`column ${name} is still NOT NULL`);
    if (spec.type === 'bigint' && column.dataType === 'integer') problems.push(`column ${name} is still integer`);
  }
  for (const column of live.columns) {
    if (column.name in schema.columns || !IDENTIFIER_RE.test(column.name)) continue;
    if (column.notNull && !column.primaryKey) problems.push(`undeclared column ${column.name} is NOT NULL`);
  }
  const declared = [
    ...(schema.uniqueIndexes ?? []).map(index => ({
      ...index,
      unique: true,
      partial: Boolean(index.whereNotNull || index.whereNull),
    })),
    ...(schema.indexes ?? []).map(index => ({ ...index, unique: false, partial: false })),
  ];
  const declaredNames = new Map<string, string>();
  for (const index of declared) {
    const stored = storedName(index.name);
    const clash = declaredNames.get(stored);
    if (clash !== undefined) {
      // The database keeps one index under the shared name, so one of the two can never exist.
      problems.push(`indexes ${clash} and ${index.name} share the stored name ${stored}`);
      continue;
    }
    declaredNames.set(stored, index.name);
    const existing = live.indexes.get(stored);
    if (!existing) {
      additions.push(`index ${index.name} is missing`);
      continue;
    }
    // Registering never replaces an index of the same name, so a different one would stay.
    const sameColumns =
      existing.columns.length === index.columns.length &&
      existing.columns.every((column, position) => column === index.columns[position]);
    if (!sameColumns || existing.unique !== index.unique || existing.partial !== index.partial) {
      problems.push(`index ${index.name} differs from its declaration`);
    }
  }
  return { additions, problems };
}

/** Postgres keeps the first 63 bytes of an identifier (NAMEDATALEN - 1), so look indexes up by that. */
function postgresIdentifier(name: string): string {
  const bytes = Buffer.from(name, 'utf8');
  if (bytes.length <= 63) return name;
  let end = 63;
  // Don't cut a multi-byte character in half; Postgres backs off to a character boundary too.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

/** Reads a collection's live shape and says whether registering it would change the store. */
export async function checkCollection(storage: FactoryStorage, schema: CollectionSchema): Promise<CollectionCheck> {
  if (!storage.collectionExists) {
    return { state: 'unverifiable', reason: 'this storage backend cannot report which tables exist' };
  }
  if (!IDENTIFIER_RE.test(schema.name)) {
    return { state: 'unverifiable', reason: `${schema.name} is not a plain table name` };
  }
  if (!(await storage.collectionExists(schema.name))) return { state: 'missing' };
  const database = storage.authDatabase?.();
  let live: LiveShape;
  if (database?.dialect === 'postgres') {
    live = await readPostgresShape(database.pool as PgQueryable, schema.name);
  } else if (database?.dialect === 'libsql') {
    live = await readLibSQLShape(database.client as LibSQLExecutable, schema.name);
  } else {
    return { state: 'unverifiable', reason: 'this storage backend cannot list the columns of a table' };
  }
  const { additions, problems } = driftOf(
    schema,
    live,
    database.dialect === 'postgres' ? postgresIdentifier : undefined,
  );
  if (problems.length > 0) return { state: 'drift', problems: [...problems, ...additions] };
  return additions.length === 0 ? { state: 'ready' } : { state: 'additive', additions };
}

/** Registers a collection only when that changes nothing in the store. */
export async function registerIfUnchanged(storage: FactoryStorage, schema: CollectionSchema): Promise<CollectionCheck> {
  const check = await checkCollection(storage, schema);
  if (check.state === 'ready') await storage.ensureCollections([schema]);
  return check;
}

/**
 * Registers a collection for apply: one that matches, or whose only differences are missing
 * columns or indexes, which registering adds. Anything else is returned unregistered. A missing
 * collection is left to the schema migration that creates it.
 */
export async function registerAdditively(storage: FactoryStorage, schema: CollectionSchema): Promise<CollectionCheck> {
  const check = await checkCollection(storage, schema);
  if (check.state !== 'ready' && check.state !== 'additive') return check;
  await storage.ensureCollections([schema]);
  if (check.state === 'ready') return check;
  // A backend that skips DDL (Postgres `disableInit`) registers without adding anything: look again.
  return checkCollection(storage, schema);
}

/** A one-line reason a collection cannot be read without changing the store. */
export function describeCheck(collection: string, check: Exclude<CollectionCheck, { state: 'ready' }>): string {
  switch (check.state) {
    case 'missing':
      return `${collection} does not exist`;
    case 'additive':
      return `${collection} needs ${check.additions.join('; ')}`;
    case 'drift':
      return `${collection} differs from its declared schema (${check.problems.join('; ')})`;
    case 'unverifiable':
      return `${collection} cannot be checked: ${check.reason}`;
  }
}
