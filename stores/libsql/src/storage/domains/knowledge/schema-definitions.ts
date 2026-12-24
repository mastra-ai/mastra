import { TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS } from '@internal/core/knowledge-compat';
import type { KnowledgePropertySchema } from '@mastra/core/storage';

interface Executor {
  execute(statement: { sql: string; args: (string | number | null)[] }): Promise<{ rows: Record<string, unknown>[] }>;
}

export const KNOWLEDGE_SCHEMA_DEFINITIONS_DDL = `CREATE TABLE IF NOT EXISTS "${TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS}" (
  name TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  definition TEXT NOT NULL,
  savedAt TEXT NOT NULL,
  PRIMARY KEY (name, fingerprint)
)`;

/** Rows are only added, never changed. The table may be missing: startup doesn't add it to an existing database. */
export class LibSQLKnowledgeSchemaDefinitions {
  constructor(private readonly db: Executor) {}

  async #exists(): Promise<boolean> {
    const { rows } = await this.db.execute({
      sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
      args: [TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS],
    });
    return rows.length > 0;
  }

  async save(input: { name: string; fingerprint: string; definition: KnowledgePropertySchema }): Promise<boolean> {
    if (!(await this.#exists())) return false;
    await this.db.execute({
      sql: `INSERT OR IGNORE INTO ${TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS} (name, fingerprint, definition, savedAt) VALUES (?, ?, ?, ?)`,
      args: [input.name, input.fingerprint, JSON.stringify(input.definition), new Date().toISOString()],
    });
    return true;
  }

  async get(input: { name: string; fingerprint: string }): Promise<KnowledgePropertySchema | null> {
    if (!(await this.#exists())) return null;
    const { rows } = await this.db.execute({
      sql: `SELECT definition FROM ${TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS} WHERE name = ? AND fingerprint = ?`,
      args: [input.name, input.fingerprint],
    });
    return rows[0] ? JSON.parse(String(rows[0].definition)) : null;
  }

  async list(input: { name: string }): Promise<{ fingerprint: string; definition: KnowledgePropertySchema }[]> {
    if (!(await this.#exists())) return [];
    const { rows } = await this.db.execute({
      sql: `SELECT fingerprint, definition FROM ${TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS} WHERE name = ?`,
      args: [input.name],
    });
    return rows.map(row => ({ fingerprint: String(row.fingerprint), definition: JSON.parse(String(row.definition)) }));
  }

  async clear(): Promise<void> {
    if (await this.#exists()) {
      await this.db.execute({ sql: `DELETE FROM ${TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS}`, args: [] });
    }
  }
}
