import { TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS } from '@internal/core/knowledge-compat';
import type { KnowledgePropertySchema } from '@mastra/core/storage';

import type { DbClient } from '../../client';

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

/** Rows are only added, never changed. */
export class PgKnowledgeSchemaDefinitions {
  constructor(
    private readonly client: DbClient,
    private readonly schemaName?: string,
  ) {}

  #importLocked = false;

  get importLocked() {
    return this.#importLocked;
  }

  async lockForImport(): Promise<void> {
    await this.client.query(`LOCK TABLE ${table(this.schemaName)} IN SHARE ROW EXCLUSIVE MODE`);
    this.#importLocked = true;
  }

  async save(input: { name: string; fingerprint: string; definition: KnowledgePropertySchema }): Promise<void> {
    const sql = `INSERT INTO ${table(this.schemaName)} ("name", "fingerprint", "definition") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`;
    const values = [input.name, input.fingerprint, JSON.stringify(input.definition)];
    // A flush rolls back as a whole. Other callers can catch a failed insert at a savepoint.
    if (this.#importLocked) await this.client.query(sql, values);
    else await this.client.tx(tx => tx.query(sql, values));
  }

  async get(input: { name: string; fingerprint: string }): Promise<KnowledgePropertySchema | null> {
    const { rows } = await this.client.query(
      `SELECT "definition" FROM ${table(this.schemaName)} WHERE "name" = $1 AND "fingerprint" = $2`,
      [input.name, input.fingerprint],
    );
    return rows[0] ? JSON.parse(String(rows[0].definition)) : null;
  }

  async list(input: { name: string }): Promise<{ fingerprint: string; definition: KnowledgePropertySchema }[]> {
    return listPgSchemaDefinitions(this.client, this.schemaName, input.name);
  }

  get clearTable(): string {
    return table(this.schemaName);
  }
}

export async function listPgSchemaDefinitions(
  client: Pick<DbClient, 'query'>,
  schemaName: string | undefined,
  name: string,
): Promise<{ fingerprint: string; definition: KnowledgePropertySchema }[]> {
  const { rows } = await client.query(
    `SELECT "fingerprint", "definition" FROM ${table(schemaName)} WHERE "name" = $1`,
    [name],
  );
  return rows.map(row => ({ fingerprint: String(row.fingerprint), definition: JSON.parse(String(row.definition)) }));
}
