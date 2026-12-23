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
