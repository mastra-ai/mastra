import type { RunFence } from '@mastra/core/storage';
import { matchesRunFence, RunFenceConflictError } from '@mastra/core/storage';
import type sql from 'mssql';

/** What both the pool and a transaction offer for issuing statements. */
export type Queryable = { request(): sql.Request };

/**
 * Epoch milliseconds on the database clock. SQL Server evaluates
 * `SYSUTCDATETIME()` once when a statement starts, so a statement that waits
 * on a lock compares against the time it started. That error only makes an
 * existing lease look longer and a new lease shorter.
 */
export const DB_NOW_MS = `DATEDIFF_BIG(MILLISECOND, '1970-01-01', SYSUTCDATETIME())`;

const ERR_DEADLOCK_VICTIM = 1205;
const ERR_UNIQUE_INDEX = 2601;
const ERR_PRIMARY_KEY = 2627;
const MAX_ATTEMPTS = 10;

/**
 * The check half of a fenced write; call it first inside the write's
 * transaction. `HOLDLOCK` keeps the shared lock on the claim row until commit,
 * even on databases with read-committed snapshot on, so a claim that updates
 * the row waits for the write to finish, and every later write sees the new
 * claim.
 */
export async function assertRunFence(
  q: Queryable,
  claimsTable: string,
  fence: RunFence,
  operation: string,
): Promise<void> {
  const result = await q
    .request()
    .input('runId', fence.runId)
    .query(`SELECT [generation], [ownerId] FROM ${claimsTable} WITH (HOLDLOCK) WHERE [runId] = @runId`);
  const row = result.recordset[0];
  const current = row ? { generation: Number(row.generation), ownerId: String(row.ownerId) } : null;
  if (!matchesRunFence(current, fence)) {
    throw new RunFenceConflictError(fence, operation);
  }
}

/**
 * Runs `fn` in a READ COMMITTED transaction. `fn` runs again when the transaction lost a write race
 * (see `retryWriteRace`), so it must not have effects outside the transaction. Databases with
 * read-committed snapshot on read row versions, so a read that decides a write needs a lock hint.
 */
export function inTransaction<T>(
  pool: sql.ConnectionPool,
  fn: (transaction: sql.Transaction) => Promise<T>,
): Promise<T> {
  return retryWriteRace(async () => {
    const transaction = pool.transaction();
    await transaction.begin();
    try {
      const result = await fn(transaction);
      await transaction.commit();
      return result;
    } catch (error) {
      // The server has already rolled back a deadlock victim's transaction.
      await transaction.rollback().catch(() => {});
      throw error;
    }
  });
}

/**
 * Runs `write` directly when it carries no fence, or in a transaction behind
 * the fence check when it does.
 */
export function withRunFence<T>(
  pool: sql.ConnectionPool,
  claimsTable: string,
  fence: RunFence | undefined,
  operation: string,
  write: (q: Queryable) => Promise<T>,
): Promise<T> {
  if (!fence) return write(pool);
  return inTransaction(pool, async transaction => {
    await assertRunFence(transaction, claimsTable, fence, operation);
    return write(transaction);
  });
}

/** Whether `error`, or the driver error it wraps, is a duplicate key. */
export function isDuplicateKeyError(error: unknown): boolean {
  const number = sqlErrorNumber(error);
  return number === ERR_PRIMARY_KEY || number === ERR_UNIQUE_INDEX;
}

/** The SQL Server error number of `error`, or of the driver error it wraps. */
export function sqlErrorNumber(error: unknown): number | undefined {
  const { number, cause } = (error ?? {}) as { number?: number; cause?: unknown };
  return number ?? (cause as { number?: number } | undefined)?.number;
}

/**
 * Runs `write` again when it lost a race: a deadlock victim, or a duplicate key because another
 * writer inserted the same row first. `write` must be a whole statement or transaction, since a
 * deadlock victim's transaction has already ended. A read can be a deadlock victim too.
 */
export async function retryWriteRace<T>(write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      const retryable = sqlErrorNumber(error) === ERR_DEADLOCK_VICTIM || isDuplicateKeyError(error);
      if (attempt >= MAX_ATTEMPTS || !retryable) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(100, 5 * 2 ** attempt)));
  }
}
