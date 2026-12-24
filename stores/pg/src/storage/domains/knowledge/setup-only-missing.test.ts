import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_setup_only_missing_${process.pid}`;

beforeEach(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

const open = (id: string) =>
  new Knowledge({
    storage: new PostgresStore({ id, pool, schemaName, knowledgeSetupLockTimeoutMs: 300 }),
    scopes: knowledgeMemoryScopes(),
  }).getStorage();

/** Every column, index and constraint, whatever order they were added in. */
async function layout() {
  const { rows } = await pool.query(
    `SELECT t.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull || ' ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '') AS part
       FROM pg_attribute a JOIN pg_class t ON t.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = t.oid AND d.adnum = a.attnum
       WHERE t.relnamespace = $1::regnamespace AND t.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
     UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname = $2
     UNION ALL SELECT conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = $1::regnamespace
     ORDER BY 1`,
    [`"${schemaName}"`, schemaName],
  );
  return rows.map(row => row.part as string);
}

it.each([true, false])(
  'opens during uncommitted writes to every Knowledge table (definitions present: %s)',
  async present => {
    await open('first');
    const before = await layout();
    if (!present) await pool.query(`DROP TABLE "${schemaName}".mastra_knowledge_schema_definitions`);
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      const { rows } = await writer.query(
        `SELECT string_agg(format('%I.%I', schemaname, tablename), ', ') AS tables FROM pg_tables WHERE schemaname = $1 AND tablename LIKE 'mastra_knowledge_%'`,
        [schemaName],
      );
      // The lock every insert, update and delete holds until it commits.
      await writer.query(`LOCK TABLE ${rows[0].tables} IN ROW EXCLUSIVE MODE`);
      for (const table of rows[0].tables.split(', ')) await writer.query(`DELETE FROM ${table} WHERE false`);
      await Promise.all([open('second'), open('third')]);
      await writer.query('COMMIT');
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
    expect(await layout()).toEqual(before);
  },
);

it('still adds what an older database is missing and removes what it no longer uses', async () => {
  await open('first');
  const current = await layout();
  await pool.query(`
    SET search_path TO "${schemaName}";
    DROP INDEX mastra_knowledge_pages_parent_idx;
    DROP INDEX mastra_knowledge_pages_parent_key_uq;
    CREATE UNIQUE INDEX mastra_knowledge_pages_key_uq ON mastra_knowledge_pages ("scopeId", "key");
    ALTER TABLE mastra_knowledge_pages DROP COLUMN "occurredAt";
    ALTER TABLE mastra_knowledge_pins DROP COLUMN "depth";
    ALTER TABLE mastra_knowledge_pins ADD CONSTRAINT "mastra_knowledge_pins_pageId_key" UNIQUE ("pageId");
    DROP INDEX mastra_knowledge_sequence_items_type;
    ALTER TABLE mastra_knowledge_importer_nodes DROP COLUMN fingerprint;
    DROP INDEX mastra_knowledge_importer_nodes_unsettled;
    RESET search_path;
  `);
  expect(await layout()).not.toEqual(current);
  await open('second');
  expect(await layout()).toEqual(current);
});
