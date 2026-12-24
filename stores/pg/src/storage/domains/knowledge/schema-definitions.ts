import { TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS } from '@internal/core/knowledge-compat';
import type { KnowledgePropertySchema } from '@mastra/core/storage';

import type { DbClient, TxClient } from '../../client';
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
    private readonly client: DbClient | TxClient,
    private readonly schemaName?: string,
  ) {}

  /** Asked first because a query on a missing table would abort the caller's transaction. */
  async exists(): Promise<boolean> {
    const { rows } = await this.client.query('SELECT to_regclass($1) IS NOT NULL AS found', [table(this.schemaName)]);
    return rows[0]!.found === true;
  }

  async save(input: { name: string; fingerprint: string; definition: KnowledgePropertySchema }): Promise<boolean> {
    if (!(await this.exists())) return false;
    await this.client.query(
      `INSERT INTO ${table(this.schemaName)} ("name", "fingerprint", "definition") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [input.name, input.fingerprint, JSON.stringify(input.definition)],
    );
    return true;
  }

  async get(input: { name: string; fingerprint: string }): Promise<KnowledgePropertySchema | null> {
    if (!(await this.exists())) return null;
    const { rows } = await this.client.query(
      `SELECT "definition" FROM ${table(this.schemaName)} WHERE "name" = $1 AND "fingerprint" = $2`,
      [input.name, input.fingerprint],
    );
    return rows[0] ? JSON.parse(String(rows[0].definition)) : null;
  }

  async clear(): Promise<void> {
    if (await this.exists()) await this.client.query(`TRUNCATE ${table(this.schemaName)}`);
  }
}

export async function createPgKnowledgeSchemaDefinitions(client: DbClient, schemaName?: string, timeoutMs?: number) {
  await runKnowledgeSetup(client, timeoutMs, async (tx, ddl) => {
    await tx.query(`SELECT pg_advisory_xact_lock(${schemaLockKey})`, ['mastra-knowledge-schema', schemaName ?? null]);
    await ddl(pgKnowledgeSchemaDefinitionsDDL(schemaName));
  });
}
