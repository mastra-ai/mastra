import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { it } from 'vitest';
import { verifyPersistedCapture } from '../../../../../../packages/core/src/knowledge/__tests__/archive-fixtures';
import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

it('verifies signed references and exclusions after reopening a Knowledge schema', async () => {
  const schemaName = `archive_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
  const open = () => new PostgresStore({ id: 'archive', pool, schemaName });
  try {
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    try {
      const initial = open();
      await verifyPersistedCapture(initial, async () => {
        await initial.close();
        return open();
      });
    } finally {
      await pool.query(`DROP SCHEMA ${schemaName} CASCADE`);
    }
  } finally {
    await pool.end();
  }
}, 60000);
