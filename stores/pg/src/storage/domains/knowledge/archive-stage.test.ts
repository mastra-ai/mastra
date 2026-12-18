import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { connectionString as defaultConnectionString } from '../../test-utils';
import { KnowledgePG } from './index';

it('resumes only committed private batches after reopening a PostgreSQL pool', async () => {
  const schemaName = `stage_${randomUUID().replaceAll('-', '')}`;
  const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
  let pool = new Pool({ connectionString });
  const namespace = randomUUID();
  try {
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const store = new KnowledgePG({ pool, schemaName });
    const first = JSON.stringify({ kind: 'page', name: 'Private' });
    await store.init();
    await store.archiveStage.init();
    await store.transaction(tx => tx.archiveStage!.append(namespace, 0, first));
    await expect(
      store.transaction(async tx => {
        await tx.archiveStage!.append(namespace, 1, 'aborted');
        throw new Error('interrupted batch');
      }),
    ).rejects.toThrow('interrupted batch');
    await pool.end();
    pool = new Pool({ connectionString });
    const reopened = new KnowledgePG({ pool, schemaName });
    await reopened.init();
    await reopened.archiveStage.init();
    const read = () => reopened.transaction(tx => tx.archiveStage!.read(namespace));
    expect(await read()).toEqual([first]);
    await reopened.transaction(tx => tx.archiveStage!.append(namespace, 1, 'resumed'));
    expect((await reopened.listPages({ read: 'all', limit: 10 })).pages).toEqual([]);
    await reopened.dangerouslyClearAll();
    await reopened.dangerouslyReset();
    expect(await read()).toEqual([first, 'resumed']);
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      if ((await pool.query("SELECT to_regclass('mastra_archive_private.stage') AS journal")).rows[0].journal) {
        await pool.query('DELETE FROM mastra_archive_private.stage WHERE namespace=$1', [namespace]);
      }
    } finally {
      await pool.end();
    }
  }
}, 60000);
