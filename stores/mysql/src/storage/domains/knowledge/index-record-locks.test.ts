import { INDEX_MANIFEST } from '@internal/core/knowledge-compat';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { expect, it, vi } from 'vitest';
import { StoreOperationsMySQL } from '../operations';
import { MySQLKnowledgePages } from './pages';
import type { PageExecutor } from './pages';
import { useDisposableDatabase } from './test-database';
import { KnowledgeMySQL } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const { database, pool } = await useDisposableDatabase('knowledge_index_locks');

const namespaces = ['a'.repeat(64), 'b'.repeat(64)];
const keys = Array.from({ length: 100 }, (_, i) => `hit:krev${'0'.repeat(36)}:${String(i).padStart(64, '0')}`);

const executor = (client: Pool | PoolConnection): PageExecutor => ({
  async execute({ sql, args = [] }) {
    const [rows] = await client.query(sql, args);
    return { rows: Array.isArray(rows) ? rows : [] };
  },
});

it('deletes most of the index records in two namespaces at once', async () => {
  await new KnowledgeMySQL({ pool, operations: new StoreOperationsMySQL({ pool, database }) }).init();
  for (const ns of namespaces)
    await pool.query(`INSERT INTO ${INDEX_MANIFEST} (ns,record_key,payload,revision) VALUES ?`, [
      ['', 'active', 'state:x', ...keys].map(key => [ns, key, 'v'.repeat(200), 'r']),
    ]);
  await pool.query(`ANALYZE TABLE ${INDEX_MANIFEST}`);

  // Both transactions hold their own namespace's lock row before either one deletes.
  let waiting = 0;
  let release = () => {};
  const bothReady = new Promise<void>(resolve => (release = resolve));
  const store = new MySQLKnowledgePages({
    read: executor(pool),
    async transaction(operation) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const tx = executor(connection);
        const result = await operation({
          async execute(statement) {
            if (statement.sql.startsWith('DELETE')) {
              if (++waiting === namespaces.length) release();
              await bothReady;
            }
            return tx.execute(statement);
          },
        });
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    },
  });

  const results = await Promise.allSettled(
    namespaces.map(namespace =>
      store.commitIndexRecords({
        namespace,
        changes: keys.map(key => ({ key, expected: 'r', value: null })),
      }),
    ),
  );

  expect(results).toEqual(namespaces.map(() => ({ status: 'fulfilled', value: true })));
  const [left] = await pool.query(`SELECT ns, record_key FROM ${INDEX_MANIFEST} ORDER BY ns, record_key`);
  expect(left).toEqual(namespaces.flatMap(ns => ['', 'active', 'state:x'].map(key => ({ ns, record_key: key }))));
});
