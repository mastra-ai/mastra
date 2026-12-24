import type { DbClient, TxClient } from '../../client';

// A search_path migration and an explicitly qualified opener must lock the same schema.
export const schemaLockKey = `hashtext($1::text || ':' || coalesce($2::text, current_schema()::text, ''))`;

export class PgKnowledgeSetupLockTimeoutError extends Error {
  constructor(
    readonly table: string,
    readonly attempts: number,
    cause: unknown,
  ) {
    super(`Knowledge setup could not acquire a lock on ${table} after ${attempts} attempts.`, { cause });
    this.name = 'PgKnowledgeSetupLockTimeoutError';
  }
}

/** Retry the transaction, never a statement inside the aborted transaction. */
export async function runKnowledgeSetup<T>(
  client: DbClient,
  timeoutMs = 2000,
  setup: (tx: TxClient, ddl: (statement: string) => Promise<void>) => Promise<T>,
): Promise<T> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError('knowledgeSetupLockTimeoutMs must be an integer between 1 and 2147483647');
  }
  for (let attempt = 1; ; attempt++) {
    let statement: string | undefined;
    try {
      return await client.tx(async tx => {
        await tx.query(`SET LOCAL lock_timeout = ${timeoutMs}`);
        return setup(tx, async sql => {
          statement = sql;
          await tx.query(sql);
          statement = undefined;
        });
      });
    } catch (error) {
      if (
        !error ||
        typeof error !== 'object' ||
        !('code' in error) ||
        (error.code !== '55P03' && error.code !== '40P01')
      )
        throw error;
      if (attempt === 3) {
        // PostgreSQL omits the relation name on lock_timeout. Use only our generated DDL.
        const target =
          statement?.match(
            /(?:TABLE(?: IF (?:NOT )?EXISTS)?|ON|INTO|UPDATE)\s+(?:"[^"]+"\.)?"?(mastra_knowledge_\w+)/i,
          )?.[1] ?? 'Knowledge schema';
        throw new PgKnowledgeSetupLockTimeoutError(target, attempt, error);
      }
      await new Promise(resolve => setTimeout(resolve, 50 * attempt));
    }
  }
}

// Even CREATE TABLE IF NOT EXISTS checks the schema's CREATE privilege before skipping a table.
const TABLE = /^CREATE TABLE IF NOT EXISTS (?:"[^"]+"\.)?"?(\w+)"? /;
const INDEX = /^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "?(\w+)"? ON /;
const COLUMN = /^ALTER TABLE (?:"[^"]+"\.)?"?(\w+)"? ADD COLUMN IF NOT EXISTS "?(\w+)"? /;
const CONSTRAINT = /^ALTER TABLE (?:"[^"]+"\.)?"?(\w+)"? DROP CONSTRAINT IF EXISTS "(\w+)"$/;

/**
 * Leaves out the statements that would change nothing. PostgreSQL locks the table before it looks at
 * `IF [NOT] EXISTS`, so on a set-up database they would still wait for every open write and read.
 * Call it under the setup's advisory lock. A statement it doesn't recognize is kept.
 */
export async function missingStatements(
  tx: TxClient,
  schemaName: string | undefined,
  statements: string[],
): Promise<string[]> {
  const { rows } = await tx.query(
    `SELECT c.relname AS name, c.relkind = 'r' AS "isTable",
        ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid = c.oid AND attnum > 0 AND NOT attisdropped) AS columns,
        ARRAY(SELECT conname::text FROM pg_constraint WHERE conrelid = c.oid) AS constraints
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = COALESCE($1, current_schema()) AND starts_with(c.relname, 'mastra_knowledge_')`,
    [schemaName ?? null],
  );
  const relations = new Set(rows.map(row => row.name as string));
  const tables = new Map(
    rows
      .filter(row => row.isTable)
      .map(row => [row.name as string, row as { columns: string[]; constraints: string[] }]),
  );
  return statements.filter(statement => {
    const created = TABLE.exec(statement);
    if (created) return !tables.has(created[1]!);
    const index = INDEX.exec(statement);
    if (index) return !relations.has(index[1]!);
    const column = COLUMN.exec(statement);
    if (column) return !tables.get(column[1]!)?.columns.includes(column[2]!);
    const constraint = CONSTRAINT.exec(statement);
    if (constraint) {
      // A table created by these statements can start with the constraint they then drop.
      const table = tables.get(constraint[1]!);
      return !table || table.constraints.includes(constraint[2]!);
    }
    return true;
  });
}
