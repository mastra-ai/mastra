import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, describe } from 'vitest';
import { restoreContract } from '../../../../../../packages/core/src/knowledge/__tests__/restore-contract';
import { KnowledgePG } from './index';

describe('protected ordinary deletion groups in PostgreSQL', () => {
  const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? process.env.DB_URL });
  let schemaName: string;
  afterAll(() => pool.end());
  afterEach(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  });

  restoreContract(
    async () => {
      schemaName = `restore_${randomUUID().replaceAll('-', '')}`;
      await pool.query(`CREATE SCHEMA "${schemaName}"`);
      return new KnowledgePG({ pool, schemaName });
    },
    async run => {
      // A competing purge must try the same fence from another session.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS held', [schemaName]);
        if (!rows[0].held) throw new Error('restore in progress');
        return await run();
      } finally {
        try {
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
      }
    },
  );
});
