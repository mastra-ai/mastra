import type { SqliteClient, SqliteResultSet, SqliteStatement } from './client';

type Executor = Pick<SqliteClient, 'execute'>;

const create = /^CREATE (?:UNIQUE )?(TABLE|INDEX|TRIGGER) IF NOT EXISTS (?:"(\w+)"|(\w+))(?=\s)/;
const dropIndex = /^DROP INDEX IF EXISTS (\w+)$/;
const unchanged: SqliteResultSet = { columns: [], columnTypes: [], rows: [], rowsAffected: 0 };

/**
 * Walk the actual setup, skipping only known no-ops. An unknown write, missing object or
 * failed inspection sends the caller through the full setup again under the writer lock.
 */
export async function setupIsCurrent(
  read: Executor,
  setup: (tx: Executor) => Promise<void>,
  missingRows: ReadonlyMap<string, string>,
): Promise<boolean> {
  try {
    const { rows } = await read.execute('SELECT type, name FROM sqlite_master');
    const objects = new Set(rows.map(row => `${row.type}:${row.name}`.toLowerCase()));
    await setup({
      async execute(statement) {
        const sql = (typeof statement === 'string' ? statement : statement.sql).trim();
        if (sql.startsWith('SELECT ')) return read.execute(statement);
        const match = create.exec(sql);
        if (match && objects.has(`${match[1]}:${match[2] ?? match[3]}`.toLowerCase())) return unchanged;
        const retired = dropIndex.exec(sql)?.[1];
        if (retired && !objects.has(`index:${retired.toLowerCase()}`)) return unchanged;
        const check = missingRows.get(sql);
        if (check && !(await read.execute(check)).rows.length) return unchanged;
        throw new Error('Schema setup requires a write');
      },
    });
    return true;
  } catch {
    // The normal transaction handles retries and reports any persistent error.
    return false;
  }
}

// Keep the original idempotent batch atomic if any index needs work. Another
// connection may complete the same setup between the read and the write.
export async function ensureIndexes(client: SqliteClient, statements: SqliteStatement[]): Promise<void> {
  const current = await setupIsCurrent(
    client,
    async tx => {
      for (const statement of statements) await tx.execute(statement);
    },
    new Map(),
  );
  if (!current) await client.batch(statements, 'write');
}
