import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';
import { KnowledgePG } from './index';

it('keeps an archive snapshot stable across a concurrent page commit', async () => {
  const schemaName = `archive_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
  const store = new KnowledgePG({ pool, schemaName });
  try {
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    await store.init();
    const provenance = { author: 'host' };
    const { scope } = await store.materializeScope({
      address: 'org:one',
      declaration: 'org:$id',
      name: 'One',
      provenance,
    });
    const query = { read: 'all' as const, limit: 10 };
    await store.archiveSnapshot(
      async tx => {
        expect((await tx.listPages(query)).pages).toHaveLength(0);
        await store.createPage({ parentId: scope.id, name: 'Later', provenance });
        expect((await tx.listPages(query)).pages).toHaveLength(0);
      },
      { deadlineAt: Date.now() + 30000 },
    );
    expect((await store.listPages(query)).pages).toHaveLength(1);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.end();
  }
}, 60000);
