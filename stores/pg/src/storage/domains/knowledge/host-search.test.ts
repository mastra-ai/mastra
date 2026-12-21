import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach } from 'vitest';
import { createHostSearchTests } from '../../../../../../packages/core/src/knowledge/__tests__/host-search-fixtures';
import { PostgresStore } from '../../index';
import { connectionString } from '../../test-utils';

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? connectionString });
let schemaName: string;
afterEach(async () => {
  if (schemaName) await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
});
afterAll(async () => pool.end());
createHostSearchTests(() => {
  schemaName = `host_search_${randomUUID().replaceAll('-', '')}`;
  return new PostgresStore({ id: 'host-search', pool, schemaName });
});
