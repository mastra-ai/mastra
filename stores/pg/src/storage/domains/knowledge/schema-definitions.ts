import { TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS } from '@internal/core/knowledge-compat';
import type { KnowledgePropertySchema } from '@mastra/core/storage';

import type { DbClient } from '../../client';
import { runKnowledgeSetup, schemaLockKey } from './setup';

const table = (schemaName?: string) => `${schemaName ? `"${schemaName}".` : ''}"${TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS}"`;

export function pgKnowledgeSchemaDefinitionsDDL(schemaName?: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table(schemaName)} (
      "name" text COLLATE "C" NOT NULL,
      "fingerprint" text COLLATE "C" NOT NULL,
      "definition" text NOT NULL,
      "savedAt" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("name", "fingerprint")
    )`;
}

/** Rows are only added, never changed. The table may be missing: startup doesn't add it to an existing database. */
export class PgKnowledgeSchemaDefinitions {
  constructor(
    private readonly client: DbClient,
    private readonly schemaName?: string,
  ) {}

  /**
   * Whether the table is there and the connected role can use it; a table another role added grants it
   * nothing. Asked first because a failed query would abort the caller's transaction.
   */
  async #usable(): Promise<boolean> {
    const { rows } = await this.client.query(
      `SELECT coalesce(bool_and(has_table_privilege(to_regclass($1), privilege)), false) AS usable FROM unnest(ARRAY['SELECT', 'INSERT', 'DELETE']) AS privilege`,
      [table(this.schemaName)],
    );
    return rows[0]!.usable === true;
  }

  async save(input: { name: string; fingerprint: string; definition: KnowledgePropertySchema }): Promise<boolean> {
    if (!(await this.#usable())) return false;
    // Inside a caller's transaction this is a savepoint, so a failure undoes only this insert.
    await this.client.tx(tx =>
      tx.query(
        `INSERT INTO ${table(this.schemaName)} ("name", "fingerprint", "definition") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [input.name, input.fingerprint, JSON.stringify(input.definition)],
      ),
    );
    return true;
  }

  async get(input: { name: string; fingerprint: string }): Promise<KnowledgePropertySchema | null> {
    if (!(await this.#usable())) return null;
    const { rows } = await this.client.query(
      `SELECT "definition" FROM ${table(this.schemaName)} WHERE "name" = $1 AND "fingerprint" = $2`,
      [input.name, input.fingerprint],
    );
    return rows[0] ? JSON.parse(String(rows[0].definition)) : null;
  }

  async list(input: { name: string }): Promise<{ fingerprint: string; definition: KnowledgePropertySchema }[]> {
    if (!(await this.#usable())) return [];
    const { rows } = await this.client.query(
      `SELECT "fingerprint", "definition" FROM ${table(this.schemaName)} WHERE "name" = $1`,
      [input.name],
    );
    return rows.map(row => ({ fingerprint: String(row.fingerprint), definition: JSON.parse(String(row.definition)) }));
  }

  async clear(): Promise<void> {
    if (await this.#usable()) await this.client.query(`DELETE FROM ${table(this.schemaName)}`);
  }
}

export async function createPgKnowledgeSchemaDefinitions(client: DbClient, schemaName?: string, timeoutMs?: number) {
  await runKnowledgeSetup(client, timeoutMs, async (tx, ddl) => {
    await tx.query(`SELECT pg_advisory_xact_lock(${schemaLockKey})`, ['mastra-knowledge-schema', schemaName ?? null]);
    await ddl(pgKnowledgeSchemaDefinitionsDDL(schemaName));
  });
}
