import {
  inspectKnowledgePagesSchema,
  KNOWLEDGE_PAGES_SCHEMA_VERSION,
  KNOWLEDGE_RESETTABLE_TABLE_NAMES,
  knowledgeDefinitionSetupWarning,
  TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS,
  knowledgePagesResetMessage,
  legacyKnowledgeTablesToDrop,
} from '@internal/core/knowledge-compat';
import type { KnowledgePagesSchemaInspection } from '@internal/core/knowledge-compat';

import { TransactionClient } from '../../client';
import type { DbClient, TxClient } from '../../client';
import { PG_KNOWLEDGE_PAGES_TABLES, pgKnowledgePagesDDL } from './pages';
import { pgKnowledgeSchemaDefinitionsDDL } from './schema-definitions';
import { missingStatements, runKnowledgeSetup, schemaLockKey } from './setup';

type Queryable = Pick<DbClient, 'query'> | Pick<TxClient, 'query'>;

const qualify = (schemaName: string | undefined, table: string) =>
  schemaName ? `"${schemaName}"."${table}"` : `"${table}"`;

/** Thrown when existing Knowledge tables can't be used as schema 4 without a reset. */
export class PgKnowledgeResetRequiredError extends Error {
  readonly inspection: Extract<KnowledgePagesSchemaInspection, { status: 'incompatible-reset-required' }>;

  constructor(inspection: Extract<KnowledgePagesSchemaInspection, { status: 'incompatible-reset-required' }>) {
    super(knowledgePagesResetMessage(inspection.reason));
    this.name = 'KnowledgeSchemaResetRequiredError';
    this.inspection = inspection;
  }
}

/** Looks at every `mastra_knowledge_*` table and the version row without changing anything. */
export async function inspectPgKnowledgePagesSchema(
  db: Queryable,
  schemaName?: string,
): Promise<KnowledgePagesSchemaInspection> {
  return inspectKnowledgePagesSchema(await pgKnowledgeSnapshot(db, schemaName));
}

export function pgKnowledgeStateInsert(schemaName?: string): string {
  return `INSERT INTO ${qualify(schemaName, PG_KNOWLEDGE_PAGES_TABLES.state)} ("id","schemaVersion") VALUES ('knowledge', ${KNOWLEDGE_PAGES_SCHEMA_VERSION}) ON CONFLICT ("id") DO NOTHING`;
}

/** Creates the schema-4 tables, refusing (with the reset message) over anything older. */
export async function initPgKnowledgePagesSchema(
  client: DbClient,
  schemaName?: string,
  timeoutMs?: number,
  warn?: (message: string) => void,
  outer?: TxClient,
): Promise<void> {
  await setupPages(client, schemaName, timeoutMs, 'init', warn, outer);
}

async function setupPages(
  client: DbClient,
  schemaName: string | undefined,
  timeoutMs: number | undefined,
  mode: 'init' | 'reset',
  warn?: (message: string) => void,
  outer?: TxClient,
) {
  await runKnowledgeSetup(client, timeoutMs, async (tx, ddl) => {
    await tx.query(`SELECT pg_advisory_xact_lock(${schemaLockKey})`, ['mastra-knowledge-schema', schemaName ?? null]);
    if (mode === 'reset') {
      const tables = [...KNOWLEDGE_RESETTABLE_TABLE_NAMES, PG_KNOWLEDGE_PAGES_TABLES.links]
        .map(table => qualify(schemaName, table))
        .join(', ');
      await ddl(`DROP TABLE IF EXISTS ${tables} CASCADE`);
    }
    // Knowledge before schema 4 was experimental and is not migrated: drop its tables, rows included.
    const drop = legacyKnowledgeTablesToDrop(await pgKnowledgeSnapshot(tx, schemaName));
    if (drop.length > 0) {
      await ddl(`DROP TABLE IF EXISTS ${drop.map(table => qualify(schemaName, table)).join(', ')} CASCADE`);
    }
    const inspection = await inspectPgKnowledgePagesSchema(tx, schemaName);
    if (inspection.status === 'incompatible-reset-required') throw new PgKnowledgeResetRequiredError(inspection);
    const existing = await pgKnowledgeSnapshot(tx, schemaName);
    const statements = pgKnowledgePagesDDL(schemaName, !existing.tableNames.includes(PG_KNOWLEDGE_PAGES_TABLES.links));
    const definitions = pgKnowledgeSchemaDefinitionsDDL(schemaName);
    if (!existing.tableNames.includes(TABLE_KNOWLEDGE_SCHEMA_DEFINITIONS)) statements.push(definitions);
    for (const statement of await missingStatements(tx, schemaName, statements)) {
      if (statement !== definitions || !existing.tableNames.includes(PG_KNOWLEDGE_PAGES_TABLES.pages) || !warn) {
        await ddl(statement);
        continue;
      }
      const { rows } = await tx.query(
        `SELECT has_schema_privilege(COALESCE($1, current_schema()), 'CREATE') AS allowed`,
        [schemaName ?? null],
      );
      let cause: unknown = 'The role has no CREATE privilege on the schema';
      if (rows[0]?.allowed) {
        // TransactionClient remembers failed statements until commit unless its own savepoint handles them.
        const transaction = outer ?? tx;
        if (transaction instanceof TransactionClient) {
          try {
            await transaction.savepoint('knowledge_definitions', () => ddl(statement));
            continue;
          } catch (error) {
            cause = error;
          }
        } else {
          await ddl(statement);
          continue;
        }
      }
      warn(
        knowledgeDefinitionSetupWarning(cause, `the SQL from KnowledgePG.getSchemaDefinitionsExportDDL(schemaName)`),
      );
    }
    await ddl(pgKnowledgeStateInsert(schemaName));
  });
}

/**
 * Every `mastra_knowledge_*` table and the schema-4 version, if any. The state table is read as
 * whole rows because schema 2 used the same name with a different shape, and a failed query would
 * abort the init transaction.
 */
async function pgKnowledgeSnapshot(
  db: Queryable,
  schemaName?: string,
): Promise<{ tableNames: string[]; schemaVersion?: number }> {
  const tables = await db.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = COALESCE($1, current_schema()) AND table_name LIKE 'mastra\\_knowledge\\_%'`,
    [schemaName ?? null],
  );
  const tableNames = tables.rows.map(row => String(row.table_name));
  if (!tableNames.includes(PG_KNOWLEDGE_PAGES_TABLES.state)) return { tableNames };
  const state = await db.query(
    `SELECT to_jsonb(s) AS row FROM ${qualify(schemaName, PG_KNOWLEDGE_PAGES_TABLES.state)} s`,
  );
  const row = state.rows.map(r => r.row as Record<string, unknown>).find(r => r.id === 'knowledge');
  return { tableNames, schemaVersion: typeof row?.schemaVersion === 'number' ? row.schemaVersion : undefined };
}

/** Drops exactly the Knowledge tables (never Memory's) and recreates schema 4. */
export async function resetPgKnowledgePagesSchema(
  client: DbClient,
  schemaName?: string,
  timeoutMs?: number,
): Promise<void> {
  await setupPages(client, schemaName, timeoutMs, 'reset');
}
