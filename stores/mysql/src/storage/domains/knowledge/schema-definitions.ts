import { TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS } from '@internal/core/knowledge-compat';
import type { KnowledgePropertySchema } from '@mastra/core/storage';

interface Executor {
  execute(statement: { sql: string; args: (string | number | null)[] }): Promise<{ rows: Record<string, unknown>[] }>;
}

export const KNOWLEDGE_SCHEMA_DEFINITIONS_DDL = `CREATE TABLE IF NOT EXISTS \`${TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS}\` (
  name VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  fingerprint VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  definition LONGTEXT CHARACTER SET utf8mb4 NOT NULL,
  savedAt BIGINT NOT NULL,
  PRIMARY KEY (name, fingerprint)
)`;

/** Rows are only added, never changed. The table may be missing: the app may not have permission to create it. */
export class MySQLKnowledgeSchemaDefinitions {
  constructor(private readonly db: Executor) {}

  async #exists(): Promise<boolean> {
    const { rows } = await this.db.execute({
      sql: 'SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
      args: [TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS],
    });
    return rows.length > 0;
  }

  async save(input: { name: string; fingerprint: string; definition: KnowledgePropertySchema }): Promise<boolean> {
    if (!(await this.#exists())) return false;
    try {
      await this.db.execute({
        sql: `INSERT INTO ${TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS} (name, fingerprint, definition, savedAt) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE name = name`,
        args: [input.name, input.fingerprint, JSON.stringify(input.definition), Date.now()],
      });
    } catch (error) {
      if (isAccessDenied(error)) return false;
      throw error;
    }
    return true;
  }

  async get(input: { name: string; fingerprint: string }): Promise<KnowledgePropertySchema | null> {
    if (!(await this.#exists())) return null;
    try {
      const { rows } = await this.db.execute({
        sql: `SELECT definition FROM ${TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS} WHERE name = ? AND fingerprint = ?`,
        args: [input.name, input.fingerprint],
      });
      return rows[0] ? JSON.parse(String(rows[0].definition)) : null;
    } catch (error) {
      if (isAccessDenied(error)) return null;
      throw error;
    }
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

function isAccessDenied(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ER_TABLEACCESS_DENIED_ERROR';
}
