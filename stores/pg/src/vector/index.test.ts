import { createVectorTestSuite } from '@internal/storage-test-utils';
import * as pg from 'pg';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

import type { PgVectorConfig } from '../shared/config';
import { buildDeleteFilterQuery } from './sql-builder';
import { PgVector } from './index';

describe('PgVector', () => {
  let vectorDB: PgVector;
  const testIndexName = 'test_vectors';
  const testIndexName2 = 'test_vectors1';
  const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';

  beforeAll(async () => {
    // Initialize PgVector
    vectorDB = new PgVector({ connectionString, id: 'pg-vector-test' });
  });

  afterAll(async () => {
    // Clean up test tables
    await vectorDB.deleteIndex({ indexName: testIndexName });
    await vectorDB.disconnect();
  });

  // Shared vector store test suite
  describe('Shared Vector Store Test Suite', () => {
    const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
    const sharedTestVectorDB = new PgVector({ connectionString, id: 'pg-shared-test' });

    createVectorTestSuite({
      vector: sharedTestVectorDB,
      createIndex: async (indexName, options) => {
        await sharedTestVectorDB.createIndex({ indexName, dimension: 1536, metric: options?.metric });
      },
      deleteIndex: async (indexName: string) => {
        await sharedTestVectorDB.deleteIndex({ indexName });
      },
      waitForIndexing: async () => {
        // PG doesn't need to wait for indexing
      },
      disconnect: async () => {
        await sharedTestVectorDB.disconnect();
      },
      // PgVector doesn't throw on malformed operator syntax (e.g., $gt with array value)
      supportsStrictOperatorValidation: false,
      supportsEmptyLogicalOperators: false,
    });
  });

  describe('Namespace isolation', () => {
    const namespaceIndex = 'test_namespace_isolation';
    const legacyIndex = 'test_namespace_legacy_migration';

    beforeAll(async () => {
      await vectorDB.createIndex({ indexName: namespaceIndex, dimension: 3 });
    });

    afterAll(async () => {
      await vectorDB.deleteIndex({ indexName: namespaceIndex });
      await vectorDB.deleteIndex({ indexName: legacyIndex });
    });

    it('isolates upsert and query results by namespace while preserving the default namespace', async () => {
      await vectorDB.upsert({
        indexName: namespaceIndex,
        vectors: [[1, 0, 0]],
        ids: ['shared-id'],
        metadata: [{ tenant: 'default' }],
      });
      await vectorDB.upsert({
        indexName: namespaceIndex,
        vectors: [[0, 1, 0]],
        ids: ['shared-id'],
        metadata: [{ tenant: 'acme' }],
        namespace: 'acme',
      });

      const defaultResults = await vectorDB.query({
        indexName: namespaceIndex,
        queryVector: [1, 0, 0],
        topK: 10,
      });
      const acmeResults = await vectorDB.query({
        indexName: namespaceIndex,
        queryVector: [0, 1, 0],
        topK: 10,
        namespace: 'acme',
      });

      expect(defaultResults).toHaveLength(1);
      expect(defaultResults[0]?.metadata).toEqual({ tenant: 'default' });
      expect(acmeResults).toHaveLength(1);
      expect(acmeResults[0]?.metadata).toEqual({ tenant: 'acme' });
    });

    it('scopes update, deleteFilter, deleteVector, and namespace-only deletion', async () => {
      await vectorDB.updateVector({
        indexName: namespaceIndex,
        id: 'shared-id',
        namespace: 'acme',
        update: { metadata: { tenant: 'acme', updated: true } },
      });
      await vectorDB.upsert({
        indexName: namespaceIndex,
        vectors: [[0, 0, 1]],
        ids: ['replacement'],
        metadata: [{ tenant: 'acme' }],
        namespace: 'acme',
        deleteFilter: { updated: true },
      });

      expect(
        await vectorDB.query({ indexName: namespaceIndex, filter: { tenant: 'default' }, namespace: 'acme' }),
      ).toHaveLength(0);
      expect(
        await vectorDB.query({ indexName: namespaceIndex, filter: { tenant: 'acme' }, namespace: 'acme' }),
      ).toHaveLength(1);

      await vectorDB.deleteVector({ indexName: namespaceIndex, id: 'replacement', namespace: 'acme' });
      expect(
        await vectorDB.query({ indexName: namespaceIndex, filter: { tenant: 'acme' }, namespace: 'acme' }),
      ).toHaveLength(0);
      expect(await vectorDB.query({ indexName: namespaceIndex, filter: { tenant: 'default' } })).toHaveLength(1);

      await vectorDB.upsert({
        indexName: namespaceIndex,
        vectors: [[0, 0, 1]],
        ids: ['namespace-delete'],
        namespace: 'acme',
      });
      await vectorDB.deleteVectors({ indexName: namespaceIndex, namespace: 'acme' });
      expect(
        await vectorDB.query({ indexName: namespaceIndex, queryVector: [0, 0, 1], namespace: 'acme' }),
      ).toHaveLength(0);
    });

    it('migrates legacy indexes into the default namespace', async () => {
      const client = await vectorDB.pool.connect();
      try {
        await client.query(`
          CREATE TABLE ${legacyIndex} (
            id SERIAL PRIMARY KEY,
            vector_id TEXT UNIQUE NOT NULL,
            embedding vector(3),
            metadata JSONB DEFAULT '{}'::jsonb
          )
        `);
        await client.query(
          `INSERT INTO ${legacyIndex} (vector_id, embedding, metadata) VALUES ($1, $2::vector, $3::jsonb)`,
          ['legacy-id', '[1,0,0]', JSON.stringify({ source: 'legacy' })],
        );
      } finally {
        client.release();
      }

      await vectorDB.createIndex({ indexName: legacyIndex, dimension: 3 });
      await vectorDB.upsert({
        indexName: legacyIndex,
        vectors: [[0, 1, 0]],
        ids: ['legacy-id'],
        namespace: 'acme',
      });

      const defaultResults = await vectorDB.query({ indexName: legacyIndex, filter: { source: 'legacy' } });
      const acmeResults = await vectorDB.query({
        indexName: legacyIndex,
        queryVector: [0, 1, 0],
        namespace: 'acme',
      });
      expect(defaultResults.map(result => result.id)).toEqual(['legacy-id']);
      expect(acmeResults.map(result => result.id)).toEqual(['legacy-id']);
    });

    describe('lazy migration without createIndex', () => {
      const lazyIndex = 'test_namespace_lazy_migration';
      let lazyVectorDB: PgVector;

      beforeEach(async () => {
        const client = await vectorDB.pool.connect();
        try {
          await client.query(`DROP TABLE IF EXISTS ${lazyIndex}`);
          await client.query(`
            CREATE TABLE ${lazyIndex} (
              id SERIAL PRIMARY KEY,
              vector_id TEXT UNIQUE NOT NULL,
              embedding vector(3),
              metadata JSONB DEFAULT '{}'::jsonb
            )
          `);
          await client.query(
            `INSERT INTO ${lazyIndex} (vector_id, embedding, metadata) VALUES ($1, $2::vector, $3::jsonb)`,
            ['legacy-id', '[1,0,0]', JSON.stringify({ source: 'legacy' })],
          );
        } finally {
          client.release();
        }
        // Fresh instance so no per-process caches from createIndex() are present.
        lazyVectorDB = new PgVector({ connectionString, id: 'pg-vector-lazy-test' });
      });

      afterEach(async () => {
        await lazyVectorDB.deleteIndex({ indexName: lazyIndex });
        await lazyVectorDB.disconnect();
      });

      const getNamespaceColumns = async () => {
        const client = await vectorDB.pool.connect();
        try {
          const result = await client.query(
            `SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND column_name = 'namespace'`,
            [lazyIndex],
          );
          return result.rows;
        } finally {
          client.release();
        }
      };

      it.each(['metadata query', 'vector query', 'upsert', 'updateVector', 'deleteVector', 'deleteVectors'])(
        'reconciles a legacy table on first %s',
        async operation => {
          if (operation === 'metadata query') {
            expect(await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } })).toHaveLength(1);
          } else if (operation === 'vector query') {
            expect(await lazyVectorDB.query({ indexName: lazyIndex, queryVector: [1, 0, 0] })).toHaveLength(1);
          } else if (operation === 'upsert') {
            await lazyVectorDB.upsert({
              indexName: lazyIndex,
              vectors: [[0, 1, 0]],
              ids: ['legacy-id'],
              namespace: 'acme',
            });
          } else if (operation === 'updateVector') {
            await lazyVectorDB.updateVector({
              indexName: lazyIndex,
              id: 'legacy-id',
              update: { metadata: { updated: true } },
            });
          } else if (operation === 'deleteVector') {
            await lazyVectorDB.deleteVector({ indexName: lazyIndex, id: 'legacy-id' });
          } else {
            await lazyVectorDB.deleteVectors({ indexName: lazyIndex, ids: ['legacy-id'] });
          }
          const rows = await vectorDB.pool.query('SELECT vector_id, namespace, metadata FROM ' + lazyIndex);
          expect(await getNamespaceColumns()).toHaveLength(1);
          expect(rows.rows).toHaveLength(operation.startsWith('delete') ? 0 : operation === 'upsert' ? 2 : 1);
          if (operation === 'updateVector') expect(rows.rows[0].metadata).toEqual({ updated: true });
          if (operation === 'upsert') expect(rows.rows.map(row => row.namespace).sort()).toEqual(['acme', 'default']);
        },
      );

      it.each(['missing', 'non-vector'])('rechecks a previously %s table after external provisioning', async state => {
        await vectorDB.pool.query('DROP TABLE ' + lazyIndex);
        if (state === 'non-vector') await vectorDB.pool.query('CREATE TABLE ' + lazyIndex + ' (id int)');
        await expect(lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } })).rejects.toThrow();
        await vectorDB.pool.query('DROP TABLE IF EXISTS ' + lazyIndex);
        await vectorDB.pool.query(
          'CREATE TABLE ' + lazyIndex + ' (vector_id text UNIQUE, embedding vector(3), metadata jsonb)',
        );
        await lazyVectorDB.upsert({ indexName: lazyIndex, vectors: [[1, 0, 0]], ids: ['new'] });
        expect((await vectorDB.pool.query('SELECT vector_id FROM ' + lazyIndex)).rows).toEqual([{ vector_id: 'new' }]);
      });

      it.each(['column only', 'legacy uniqueness', 'alternate index'])('reconciles partial state: %s', async state => {
        await vectorDB.pool.query('ALTER TABLE ' + lazyIndex + " ADD COLUMN namespace text NOT NULL DEFAULT 'default'");
        if (state !== 'column only') {
          await vectorDB.pool.query(
            'CREATE UNIQUE INDEX alternate_namespace_idx ON ' + lazyIndex + ' (vector_id, namespace)',
          );
        }
        if (state === 'alternate index') {
          await vectorDB.pool.query('ALTER TABLE ' + lazyIndex + ' DROP CONSTRAINT ' + lazyIndex + '_vector_id_key');
          await lazyVectorDB.disconnect();
          lazyVectorDB = new PgVector({ connectionString, id: 'external-schema', disableInit: true });
        }
        await lazyVectorDB.upsert({
          indexName: lazyIndex,
          vectors: [[0, 1, 0]],
          ids: ['legacy-id'],
          namespace: 'acme',
        });
        expect((await vectorDB.pool.query('SELECT namespace FROM ' + lazyIndex + ' ORDER BY namespace')).rows).toEqual([
          { namespace: 'acme' },
          { namespace: 'default' },
        ]);
      });

      it.each(['nonunique', 'wrong columns', 'partial', 'expression'])(
        'rejects a misleading %s index and retries after repair',
        async kind => {
          await vectorDB.pool.query(
            'ALTER TABLE ' + lazyIndex + " ADD COLUMN namespace text NOT NULL DEFAULT 'default'",
          );
          const definition =
            kind === 'wrong columns'
              ? '(vector_id)'
              : kind === 'expression'
                ? '(namespace, lower(vector_id))'
                : '(namespace, vector_id)';
          await vectorDB.pool.query(
            'CREATE ' +
              (kind === 'nonunique' ? '' : 'UNIQUE') +
              ' INDEX ' +
              lazyIndex +
              '_namespace_vector_id_idx ON ' +
              lazyIndex +
              ' ' +
              definition +
              (kind === 'partial' ? " WHERE namespace = 'default'" : ''),
          );
          await expect(
            lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } }),
          ).rejects.toMatchObject({ id: 'MASTRA_VECTOR_PG_ENSURE_NAMESPACE_MIGRATION_REQUIRED' });
          expect(
            (
              await vectorDB.pool.query("SELECT 1 FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'u'", [
                lazyIndex,
              ])
            ).rowCount,
          ).toBe(1);
          await vectorDB.pool.query('DROP INDEX ' + lazyIndex + '_namespace_vector_id_idx');
          expect(await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } })).toHaveLength(1);
        },
      );

      it('serializes concurrent first use across instances and createIndex with a single-connection pool', async () => {
        await lazyVectorDB.disconnect();
        lazyVectorDB = new PgVector({ connectionString, id: 'single-connection', max: 1 });
        const other = new PgVector({ connectionString, id: 'concurrent-instance', max: 1 });
        try {
          await Promise.all([
            lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } }),
            lazyVectorDB.upsert({ indexName: lazyIndex, vectors: [[0, 1, 0]], ids: ['legacy-id'], namespace: 'acme' }),
            other.createIndex({ indexName: lazyIndex, dimension: 3 }),
            other.query({ indexName: lazyIndex, queryVector: [1, 0, 0] }),
          ]);
          expect((await vectorDB.pool.query('SELECT * FROM ' + lazyIndex)).rowCount).toBe(2);
        } finally {
          await other.disconnect();
        }
      }, 10000);

      it('invalidates readiness after deletion and raw recreation', async () => {
        await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } });
        await lazyVectorDB.deleteIndex({ indexName: lazyIndex });
        await vectorDB.pool.query(
          'CREATE TABLE ' + lazyIndex + ' (vector_id text UNIQUE, embedding vector(3), metadata jsonb)',
        );
        await lazyVectorDB.upsert({ indexName: lazyIndex, vectors: [[1, 0, 0]], ids: ['recreated'] });
        expect(await getNamespaceColumns()).toHaveLength(1);
      });

      // The constructor's background cache warmup lists the tables, then reads each one's metadata.
      // Holds the listing after it returns, and the first catalog query of describeIndexMetadata()
      // on lazyIndex that `isHeldQuery` matches, after it returns.
      const tableQuery = (sql: string, params?: unknown[]) =>
        sql.includes("a.attname = 'embedding'") && params?.[0] === `"${lazyIndex}"`;
      const vectorIndexQuery = (sql: string, params?: unknown[]) =>
        sql.includes('pg_get_indexdef') && params?.[1] === `"${lazyIndex}"`;
      const startHeldWarmup = (isHeldQuery: (sql: string, params?: unknown[]) => boolean) => {
        const listing = Promise.withResolvers<void>();
        const listed = Promise.withResolvers<string[]>();
        const listIndexes = PgVector.prototype.listIndexes;
        const spy = vi.spyOn(PgVector.prototype, 'listIndexes').mockImplementationOnce(async function (this: PgVector) {
          const indexes = await listIndexes.call(this);
          listed.resolve(indexes);
          await listing.promise;
          return indexes;
        });
        let warm: PgVector;
        try {
          warm = new PgVector({ connectionString, id: 'pg-vector-warmup-race' });
        } finally {
          spy.mockRestore();
        }

        let holdDescribe = true;
        const describeRead = Promise.withResolvers<void>();
        const describe = Promise.withResolvers<void>();
        const connect = warm.pool.connect.bind(warm.pool);
        const wrapped = new WeakSet<pg.PoolClient>();
        vi.spyOn(warm.pool, 'connect').mockImplementation(async () => {
          const client = await connect();
          if (wrapped.has(client)) return client;
          wrapped.add(client);
          const query = client.query.bind(client);
          vi.spyOn(client, 'query').mockImplementation(async (...args: any[]) => {
            const result = await (query as any)(...args);
            if (holdDescribe && isHeldQuery(String(args[0]), args[1])) {
              holdDescribe = false;
              describeRead.resolve();
              await describe.promise;
            }
            return result;
          });
          return client;
        });

        return {
          warm,
          listed: listed.promise,
          describeRead: describeRead.promise,
          releaseListing: () => listing.resolve(),
          stopHoldingDescribe: () => {
            holdDescribe = false;
          },
          releaseDescribe: () => describe.resolve(),
          finish: async () => {
            listing.resolve();
            describe.resolve();
            await warm.disconnect();
          },
        };
      };

      it('upserts after deletion and raw recreation while the startup warmup is still running', async () => {
        const held = startHeldWarmup(tableQuery);
        const { warm } = held;
        try {
          expect(await held.listed).toContain(lazyIndex);
          await warm.query({ indexName: lazyIndex, filter: { source: 'legacy' } });
          await warm.deleteIndex({ indexName: lazyIndex });
          held.releaseListing();
          // Either the warmup reads the dropped table's metadata (and is held there), or it finishes.
          await Promise.race([held.describeRead, (warm as any).cacheWarmupPromise]);
          held.stopHoldingDescribe();
          await vectorDB.pool.query(
            'CREATE TABLE ' + lazyIndex + ' (vector_id text UNIQUE, embedding vector(3), metadata jsonb)',
          );
          const upsert = warm.upsert({ indexName: lazyIndex, vectors: [[1, 0, 0]], ids: ['recreated'] });
          held.releaseDescribe();
          await upsert;
          expect((await vectorDB.pool.query('SELECT vector_id, namespace FROM ' + lazyIndex)).rows).toEqual([
            { vector_id: 'recreated', namespace: 'default' },
          ]);
        } finally {
          await held.finish();
        }
      });

      it('rebuilds with the requested metric after deletion while the startup warmup is still running', async () => {
        const hnsw = { type: 'hnsw' as const };
        await lazyVectorDB.createIndex({ indexName: lazyIndex, dimension: 3, metric: 'cosine', indexConfig: hnsw });
        const held = startHeldWarmup(vectorIndexQuery);
        const { warm } = held;
        try {
          expect(await held.listed).toContain(lazyIndex);
          held.releaseListing();
          // The warmup has read the cosine index's definition and is held before caching what it saw.
          await held.describeRead;
          await warm.deleteIndex({ indexName: lazyIndex });
          await warm.createIndex({ indexName: lazyIndex, dimension: 3, metric: 'euclidean', indexConfig: hnsw });
          held.releaseDescribe();
          await (warm as any).cacheWarmupPromise;
          await warm.createIndex({ indexName: lazyIndex, dimension: 3, metric: 'cosine', indexConfig: hnsw });
          expect(await warm.describeIndex({ indexName: lazyIndex })).toMatchObject({ metric: 'cosine', type: 'hnsw' });
        } finally {
          await held.finish();
        }
      });

      it('does not repeat catalog readiness checks on a warm instance', async () => {
        await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } });
        const client = await lazyVectorDB.pool.connect();
        const query = vi.spyOn(client, 'query');
        client.release();
        try {
          await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } });
          expect(query).toHaveBeenCalled();
          expect(query.mock.calls.some(call => String(call[0]).includes('pg_attribute'))).toBe(false);
        } finally {
          query.mockRestore();
        }
      });

      it('honors environment-disabled initialization without caching failure', async () => {
        vi.stubEnv('MASTRA_DISABLE_STORAGE_INIT', 'true');
        try {
          await expect(
            lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } }),
          ).rejects.toMatchObject({ id: 'MASTRA_VECTOR_PG_ENSURE_NAMESPACE_MIGRATION_REQUIRED' });
          expect(await getNamespaceColumns()).toHaveLength(0);
        } finally {
          vi.unstubAllEnvs();
        }
        expect(await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } })).toHaveLength(1);
      });

      it('rolls back DDL permission failures and retries with the same instance', async () => {
        const role = 'namespace_lazy_restricted';
        await vectorDB.pool.query('CREATE ROLE ' + role);
        await vectorDB.pool.query('GRANT USAGE ON SCHEMA public TO ' + role);
        await vectorDB.pool.query('GRANT SELECT ON ' + lazyIndex + ' TO ' + role);
        await lazyVectorDB.disconnect();
        lazyVectorDB = new PgVector({ connectionString, id: 'restricted-lazy', max: 1 });
        const client = await lazyVectorDB.pool.connect();
        await client.query('SET ROLE ' + role);
        client.release();
        try {
          await expect(lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } })).rejects.toThrow(
            'must be owner',
          );
          expect(await getNamespaceColumns()).toHaveLength(0);
          const restored = await lazyVectorDB.pool.connect();
          try {
            await restored.query('RESET ROLE');
          } finally {
            restored.release();
          }
          expect(await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } })).toHaveLength(1);
        } finally {
          await lazyVectorDB.disconnect();
          await vectorDB.pool.query('DROP OWNED BY ' + role);
          await vectorDB.pool.query('DROP ROLE ' + role);
          lazyVectorDB = new PgVector({ connectionString, id: 'lazy-cleanup' });
        }
      });

      it('reads an externally migrated table with SELECT-only permissions and initialization disabled', async () => {
        await vectorDB.pool.query('ALTER TABLE ' + lazyIndex + " ADD COLUMN namespace text NOT NULL DEFAULT 'default'");
        await vectorDB.pool.query(
          'CREATE UNIQUE INDEX external_namespace_idx ON ' + lazyIndex + ' (namespace, vector_id)',
        );
        await vectorDB.pool.query('ALTER TABLE ' + lazyIndex + ' DROP CONSTRAINT ' + lazyIndex + '_vector_id_key');
        const role = 'namespace_lazy_reader';
        await vectorDB.pool.query('CREATE ROLE ' + role);
        await vectorDB.pool.query('GRANT USAGE ON SCHEMA public TO ' + role);
        await vectorDB.pool.query('GRANT SELECT ON ' + lazyIndex + ' TO ' + role);
        const reader = new PgVector({ connectionString, id: 'read-only-lazy', disableInit: true, max: 1 });
        try {
          const client = await reader.pool.connect();
          try {
            await client.query('SET ROLE ' + role);
          } finally {
            client.release();
          }
          expect(await reader.query({ indexName: lazyIndex, filter: { source: 'legacy' } })).toHaveLength(1);
          expect(await reader.query({ indexName: lazyIndex, queryVector: [1, 0, 0] })).toHaveLength(1);
        } finally {
          await reader.disconnect();
          await vectorDB.pool.query('DROP OWNED BY ' + role);
          await vectorDB.pool.query('DROP ROLE ' + role);
        }
      });

      it('migrates long index names without truncation collisions', async () => {
        const name = 'lazy_' + 'a'.repeat(58);
        await vectorDB.pool.query(
          'CREATE TABLE "' + name + '" (vector_id text UNIQUE, embedding vector(3), metadata jsonb)',
        );
        try {
          await lazyVectorDB.upsert({ indexName: name, vectors: [[1, 0, 0]], ids: ['id'] });
          await lazyVectorDB.upsert({ indexName: name, vectors: [[0, 1, 0]], ids: ['id'], namespace: 'acme' });
          expect((await vectorDB.pool.query('SELECT * FROM "' + name + '"')).rowCount).toBe(2);
        } finally {
          await lazyVectorDB.deleteIndex({ indexName: name });
        }
      });

      it('resolves custom-schema and search_path aliases to the same legacy table', async () => {
        const schema = 'namespace_lazy_schema';
        await vectorDB.pool.query('CREATE SCHEMA ' + schema);
        await vectorDB.pool.query(
          'CREATE TABLE ' + schema + '.' + lazyIndex + ' (vector_id text UNIQUE, embedding vector(3), metadata jsonb)',
        );
        const explicit = new PgVector({ connectionString, id: 'explicit-schema', schemaName: schema, max: 1 });
        const implicit = new PgVector({
          connectionString,
          id: 'search-path-schema',
          pgPoolOptions: { options: '-c search_path=' + schema + ',public', max: 1 },
        });
        try {
          await Promise.all([
            explicit.upsert({ indexName: lazyIndex, vectors: [[1, 0, 0]], ids: ['id'] }),
            implicit.upsert({ indexName: lazyIndex, vectors: [[0, 1, 0]], ids: ['id'], namespace: 'acme' }),
          ]);
          expect((await vectorDB.pool.query('SELECT * FROM ' + schema + '.' + lazyIndex)).rowCount).toBe(2);
          expect(await getNamespaceColumns()).toHaveLength(1);
          expect(
            (
              await vectorDB.pool.query(
                "SELECT 1 FROM pg_attribute WHERE attrelid = $1::regclass AND attname = 'namespace'",
                [lazyIndex],
              )
            ).rowCount,
          ).toBe(0);
        } finally {
          await explicit.disconnect();
          await implicit.disconnect();
          await vectorDB.pool.query('DROP SCHEMA ' + schema + ' CASCADE');
        }
      });

      it('migrates on query, upsert, and delete without createIndex', async () => {
        expect(await getNamespaceColumns()).toHaveLength(0);

        const results = await lazyVectorDB.query({ indexName: lazyIndex, queryVector: [1, 0, 0], topK: 10 });
        expect(results.map(result => result.id)).toEqual(['legacy-id']);
        expect(await getNamespaceColumns()).toHaveLength(1);

        await lazyVectorDB.upsert({
          indexName: lazyIndex,
          vectors: [[0, 1, 0]],
          ids: ['legacy-id'],
          namespace: 'acme',
        });
        expect(
          (await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } })).map(r => r.id),
        ).toEqual(['legacy-id']);
        expect(
          (await lazyVectorDB.query({ indexName: lazyIndex, queryVector: [0, 1, 0], namespace: 'acme' })).map(
            r => r.id,
          ),
        ).toEqual(['legacy-id']);

        await lazyVectorDB.deleteVector({ indexName: lazyIndex, id: 'legacy-id' });
        expect(await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } })).toHaveLength(0);
        expect(
          await lazyVectorDB.query({ indexName: lazyIndex, queryVector: [0, 1, 0], namespace: 'acme' }),
        ).toHaveLength(1);
      });

      it('migrates on updateVector and deleteVectors without createIndex', async () => {
        await lazyVectorDB.updateVector({
          indexName: lazyIndex,
          id: 'legacy-id',
          update: { metadata: { source: 'updated' } },
        });
        expect(
          (await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'updated' } })).map(r => r.id),
        ).toEqual(['legacy-id']);

        await lazyVectorDB.deleteVectors({ indexName: lazyIndex, ids: ['legacy-id'] });
        expect(await lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'updated' } })).toHaveLength(0);
      });

      it('throws a descriptive error instead of running DDL when init is disabled', async () => {
        await lazyVectorDB.disconnect();
        lazyVectorDB = new PgVector({ connectionString, id: 'pg-vector-lazy-disabled', disableInit: true });

        await expect(
          lazyVectorDB.query({ indexName: lazyIndex, queryVector: [1, 0, 0], topK: 10 }),
        ).rejects.toMatchObject({ id: 'MASTRA_VECTOR_PG_ENSURE_NAMESPACE_MIGRATION_REQUIRED' });
        expect(await getNamespaceColumns()).toHaveLength(0);

        // Migration via createIndex() on an init-enabled instance unblocks the disabled instance.
        await vectorDB.createIndex({ indexName: lazyIndex, dimension: 3 });
        const results = await lazyVectorDB.query({ indexName: lazyIndex, queryVector: [1, 0, 0], topK: 10 });
        expect(results.map(result => result.id)).toEqual(['legacy-id']);
      });

      it('re-checks after a missing table is created externally instead of caching a no-op', async () => {
        const missingIndex = 'test_namespace_lazy_missing';
        const drop = await vectorDB.pool.connect();
        try {
          await drop.query(`DROP TABLE IF EXISTS ${missingIndex}`);
        } finally {
          drop.release();
        }

        // First touch: table does not exist, so the caller's own query surfaces the error. This
        // must NOT leave a cached "ready" result that skips migration once the table appears.
        await expect(
          lazyVectorDB.query({ indexName: missingIndex, queryVector: [1, 0, 0], topK: 10 }),
        ).rejects.toBeDefined();

        // An external initializer now creates a legacy (pre-namespace) table.
        const setup = await vectorDB.pool.connect();
        try {
          await setup.query(`
            CREATE TABLE ${missingIndex} (
              id SERIAL PRIMARY KEY,
              vector_id TEXT UNIQUE NOT NULL,
              embedding vector(3),
              metadata JSONB DEFAULT '{}'::jsonb
            )
          `);
          await setup.query(
            `INSERT INTO ${missingIndex} (vector_id, embedding, metadata) VALUES ($1, $2::vector, $3::jsonb)`,
            ['legacy-id', '[1,0,0]', JSON.stringify({ source: 'legacy' })],
          );
        } finally {
          setup.release();
        }

        try {
          // Same instance must re-check and migrate now rather than reuse the earlier no-op.
          const results = await lazyVectorDB.query({ indexName: missingIndex, queryVector: [1, 0, 0], topK: 10 });
          expect(results.map(r => r.id)).toEqual(['legacy-id']);
        } finally {
          await lazyVectorDB.deleteIndex({ indexName: missingIndex });
        }
      });

      it('rejects when a same-named index cannot serve the namespace conflict target', async () => {
        // Add the namespace column plus a non-unique index that collides with the reserved name.
        // `ensureNamespaceSchema`'s `CREATE UNIQUE INDEX IF NOT EXISTS` cannot replace it, so
        // readiness must fail loudly rather than cache a state where upserts break on conflict.
        const setup = await vectorDB.pool.connect();
        try {
          await setup.query(`ALTER TABLE ${lazyIndex} ADD COLUMN namespace VARCHAR(255) NOT NULL DEFAULT 'default'`);
          await setup.query(`ALTER TABLE ${lazyIndex} DROP CONSTRAINT IF EXISTS ${lazyIndex}_vector_id_key`);
          await setup.query(`CREATE INDEX ${lazyIndex}_namespace_vector_id_idx ON ${lazyIndex} (namespace, vector_id)`);
        } finally {
          setup.release();
        }

        const operations = [
          () => lazyVectorDB.query({ indexName: lazyIndex, filter: { source: 'legacy' } }),
          () => lazyVectorDB.query({ indexName: lazyIndex, queryVector: [1, 0, 0], topK: 10 }),
          () => lazyVectorDB.upsert({ indexName: lazyIndex, vectors: [[0, 1, 0]], ids: ['legacy-id'] }),
          () => lazyVectorDB.deleteVector({ indexName: lazyIndex, id: 'legacy-id' }),
        ];

        for (const operation of operations) {
          await expect(operation()).rejects.toMatchObject({
            id: 'MASTRA_VECTOR_PG_ENSURE_NAMESPACE_MIGRATION_REQUIRED',
            category: 'USER',
            message: expect.stringContaining('Resolve conflicting index names'),
          });
        }
      });
    });

    describe('long table names (issue #23273)', () => {
      // 63 chars: the Postgres identifier limit. `${name}_namespace_vector_id_idx` would be 87 chars.
      const legacyIndexes = [39, 40, 63].map(length => 'test_ns_legacy_'.padEnd(length, 'x'));
      legacyIndexes.push(`${legacyIndexes[2]!.slice(0, -1)}y`);
      const longFreshIndex = 'test_ns_fresh_00123456789abcdef0123456789abcdef0123456789abcdef';
      const longHalfIndex = 'test_ns_half_000123456789abcdef0123456789abcdef0123456789abcdef';

      const uniqueIndexDefs = async (table: string) => {
        const client = await vectorDB.pool.connect();
        try {
          const result = await client.query<{ indexdef: string }>(
            `SELECT indexdef FROM pg_indexes
             WHERE schemaname = 'public' AND tablename = $1 AND indexdef LIKE 'CREATE UNIQUE INDEX%' AND indexdef NOT LIKE '%_pkey%'`,
            [table],
          );
          return result.rows.map(row => row.indexdef);
        } finally {
          client.release();
        }
      };

      afterAll(async () => {
        for (const indexName of [...legacyIndexes, longFreshIndex, longHalfIndex]) {
          await vectorDB.deleteIndex({ indexName });
        }
      });

      it.each(legacyIndexes)('migrates a legacy table named %s', async longLegacyIndex => {
        const client = await vectorDB.pool.connect();
        try {
          await client.query(`
            CREATE TABLE ${longLegacyIndex} (
              id SERIAL PRIMARY KEY,
              vector_id TEXT UNIQUE NOT NULL,
              embedding vector(3),
              metadata JSONB DEFAULT '{}'::jsonb
            )
          `);
        } finally {
          client.release();
        }

        await vectorDB.pool.query(`INSERT INTO ${longLegacyIndex} (vector_id, embedding) VALUES ('a', '[1,0,0]')`);
        await vectorDB.createIndex({ indexName: longLegacyIndex, dimension: 3 });
        expect(await vectorDB.query({ indexName: longLegacyIndex, queryVector: [1, 0, 0] })).toHaveLength(1);

        const defs = await uniqueIndexDefs(longLegacyIndex);
        expect(defs).toHaveLength(1);
        const indexName = defs[0]!.split(' ')[3]!;
        expect(indexName.length).toBeLessThanOrEqual(63);
        if (longLegacyIndex.length === 39) {
          expect(indexName).toBe(`${longLegacyIndex}_namespace_vector_id_idx`);
        }
        expect(defs[0]).toContain('(namespace, vector_id)');

        await vectorDB.upsert({ indexName: longLegacyIndex, vectors: [[1, 0, 0]], ids: ['a'] });
        await vectorDB.upsert({ indexName: longLegacyIndex, vectors: [[0, 1, 0]], ids: ['a'], namespace: 'acme' });
        expect(await vectorDB.query({ indexName: longLegacyIndex, queryVector: [1, 0, 0] })).toHaveLength(1);
        expect(
          await vectorDB.query({ indexName: longLegacyIndex, queryVector: [0, 1, 0], namespace: 'acme' }),
        ).toHaveLength(1);
      });

      it('migrates both legacy tables when their old 32-bit namespace hashes collide', async () => {
        // Both names hash to 6d75b957 with xxhash h32 and share the retained prefix.
        const tables = [
          'test_ns_collision_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx0000000000009nsg',
          'test_ns_collision_xxxxxxxxxxxxxxxxxxxxxxxxxxxxx000000000000bfc0',
        ];
        try {
          for (const indexName of tables) {
            await vectorDB.pool.query(`CREATE TABLE ${indexName} (
              id SERIAL PRIMARY KEY,
              vector_id TEXT UNIQUE NOT NULL,
              embedding vector(3),
              metadata JSONB DEFAULT '{}'::jsonb
            )`);
            await vectorDB.createIndex({ indexName, dimension: 3 });
            const defs = await uniqueIndexDefs(indexName);
            expect(defs).toHaveLength(1);
            expect(defs[0]).toContain('(namespace, vector_id)');
            expect(defs[0]!.split(' ')[3]!.length).toBeLessThanOrEqual(63);
            await vectorDB.upsert({ indexName, vectors: [[1, 0, 0]], ids: ['a'] });
            await vectorDB.upsert({ indexName, vectors: [[0, 1, 0]], ids: ['a'], namespace: 'acme' });
            expect(await vectorDB.query({ indexName, queryVector: [1, 0, 0] })).toHaveLength(1);
            expect(await vectorDB.query({ indexName, queryVector: [0, 1, 0], namespace: 'acme' })).toHaveLength(1);
          }
        } finally {
          for (const indexName of tables) {
            await vectorDB.deleteIndex({ indexName });
          }
        }
      });

      it('creates a fresh index whose name is at the identifier limit', async () => {
        expect(longFreshIndex).toHaveLength(63);
        await vectorDB.createIndex({ indexName: longFreshIndex, dimension: 3 });
        const reopened = new PgVector({ connectionString, id: 'pg-namespace-reopened' });
        try {
          await reopened.createIndex({ indexName: longFreshIndex, dimension: 3 });
        } finally {
          await reopened.disconnect();
        }

        const defs = await uniqueIndexDefs(longFreshIndex);
        expect(defs).toHaveLength(1);
        expect(defs[0]).toContain('(namespace, vector_id)');

        await vectorDB.upsert({ indexName: longFreshIndex, vectors: [[1, 0, 0]], ids: ['a'] });
        await vectorDB.upsert({ indexName: longFreshIndex, vectors: [[0, 1, 0]], ids: ['a'] });
        expect(await vectorDB.query({ indexName: longFreshIndex, queryVector: [0, 1, 0] })).toHaveLength(1);
      });

      it('repairs a table left half-migrated by the previous implementation', async () => {
        expect(longHalfIndex).toHaveLength(63);
        // Reproduce the broken state: namespace column added, legacy UNIQUE dropped, no new index.
        const client = await vectorDB.pool.connect();
        try {
          await client.query(`
            CREATE TABLE ${longHalfIndex} (
              id SERIAL PRIMARY KEY,
              vector_id TEXT NOT NULL,
              embedding vector(3),
              metadata JSONB DEFAULT '{}'::jsonb,
              namespace VARCHAR(255) NOT NULL DEFAULT ''
            )
          `);
        } finally {
          client.release();
        }
        await vectorDB.pool.query(`INSERT INTO ${longHalfIndex} (vector_id, embedding) VALUES ('a', '[1,0,0]')`);
        expect(await uniqueIndexDefs(longHalfIndex)).toHaveLength(0);

        await vectorDB.createIndex({ indexName: longHalfIndex, dimension: 3 });

        const defs = await uniqueIndexDefs(longHalfIndex);
        expect(defs).toHaveLength(1);
        expect(defs[0]).toContain('(namespace, vector_id)');
        await vectorDB.upsert({ indexName: longHalfIndex, vectors: [[1, 0, 0]], ids: ['a'] });
        expect(await vectorDB.query({ indexName: longHalfIndex, queryVector: [1, 0, 0] })).toHaveLength(1);
      });

      it('preserves legacy uniqueness when replacement creation fails and allows retry', async () => {
        const indexName = 'test_ns_failure'.padEnd(63, 'x');
        await vectorDB.pool.query(`
          CREATE TABLE ${indexName} (
            id SERIAL PRIMARY KEY,
            vector_id TEXT UNIQUE NOT NULL,
            embedding vector(3),
            metadata JSONB DEFAULT '{}'::jsonb
          )
        `);
        await vectorDB.pool.query(`INSERT INTO ${indexName} (vector_id, embedding) VALUES ('a', '[1,0,0]')`);
        const originalQuery = pg.Client.prototype.query;
        const querySpy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (query, ...args) {
          if (typeof query === 'string' && query.startsWith('CREATE UNIQUE INDEX') && query.includes(indexName)) {
            throw new Error('Injected namespace index failure');
          }
          return originalQuery.call(this, query, ...args);
        });
        try {
          await expect(vectorDB.createIndex({ indexName, dimension: 3 })).rejects.toThrow();
          querySpy.mockRestore();
          const legacyDefs = await uniqueIndexDefs(indexName);
          expect(legacyDefs).toHaveLength(1);
          expect(legacyDefs[0]).toContain('(vector_id)');
          await expect(vectorDB.pool.query(`INSERT INTO ${indexName} (vector_id) VALUES ('a')`)).rejects.toMatchObject({
            code: '23505',
          });
          await vectorDB.createIndex({ indexName, dimension: 3 });
          const reopened = new PgVector({ connectionString, id: 'pg-namespace-retry' });
          try {
            await reopened.createIndex({ indexName, dimension: 3 });
            await reopened.upsert({ indexName, vectors: [[0, 1, 0]], ids: ['a'], namespace: 'acme' });
          } finally {
            await reopened.disconnect();
          }
          const defs = await uniqueIndexDefs(indexName);
          expect(defs).toHaveLength(1);
          expect(defs[0]).toContain('(namespace, vector_id)');
        } finally {
          querySpy.mockRestore();
          await vectorDB.deleteIndex({ indexName });
        }
      });

      it('creates a long-named index in an explicit schema', async () => {
        const schemaName = 'test_ns_long_schema';
        const indexName = 'test_ns_schema'.padEnd(63, 'x');
        const scoped = new PgVector({ connectionString, schemaName, id: 'pg-namespace-schema' });
        try {
          await scoped.createIndex({ indexName, dimension: 3 });
          await scoped.upsert({ indexName, vectors: [[1, 0, 0]], ids: ['a'] });
          await scoped.upsert({ indexName, vectors: [[0, 1, 0]], ids: ['a'], namespace: 'acme' });
          expect(await scoped.query({ indexName, queryVector: [1, 0, 0] })).toHaveLength(1);
          const indexes = await scoped.pool.query<{ indexname: string; indexdef: string }>(
            "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexdef LIKE '%(namespace, vector_id)'",
            [schemaName, indexName],
          );
          expect(indexes.rows).toHaveLength(1);
          expect(indexes.rows[0]!.indexname.length).toBeLessThanOrEqual(63);
          expect(indexes.rows[0]!.indexdef).toContain('CREATE UNIQUE INDEX');
        } finally {
          await scoped.disconnect();
          await vectorDB.pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
        }
      });

      it('keeps the unhashed index name for short table names', async () => {
        const defs = await uniqueIndexDefs(legacyIndex);
        expect(defs).toHaveLength(1);
        expect(defs[0]).toContain(`${legacyIndex}_namespace_vector_id_idx`);
      });
    });
  });

  describe('Metadata-Only Query', () => {
    const metadataQueryIndex = 'test_metadata_only_query';

    beforeAll(async () => {
      await vectorDB.createIndex({ indexName: metadataQueryIndex, dimension: 3 });
      await vectorDB.upsert({
        indexName: metadataQueryIndex,
        vectors: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
          [1, 1, 0],
        ],
        metadata: [
          { category: 'A', priority: 1, tag: 'first' },
          { category: 'B', priority: 2, tag: 'second' },
          { category: 'A', priority: 3, tag: 'third' },
          { category: 'B', priority: 4, tag: 'fourth' },
        ],
        ids: ['v1', 'v2', 'v3', 'v4'],
      });
    });

    afterAll(async () => {
      await vectorDB.deleteIndex({ indexName: metadataQueryIndex });
    });

    it('should query by metadata filter without queryVector', async () => {
      const results = await vectorDB.query({
        indexName: metadataQueryIndex,
        filter: { category: 'A' },
        topK: 10,
      });
      expect(results).toHaveLength(2);
      expect(results.every(r => r.metadata?.category === 'A')).toBe(true);
      const ids = results.map(r => r.id).sort();
      expect(ids).toEqual(['v1', 'v3']);
    });

    it('should return score 0 for metadata-only queries', async () => {
      const results = await vectorDB.query({
        indexName: metadataQueryIndex,
        filter: { category: 'B' },
      });
      expect(results).toHaveLength(2);
      expect(results.every(r => r.score === 0)).toBe(true);
    });

    it('should respect topK for metadata-only queries', async () => {
      const results = await vectorDB.query({
        indexName: metadataQueryIndex,
        filter: { category: 'A' },
        topK: 1,
      });
      expect(results).toHaveLength(1);
    });

    it('should include vector when requested in metadata-only query', async () => {
      const results = await vectorDB.query({
        indexName: metadataQueryIndex,
        filter: { category: 'B', priority: 2 },
        includeVector: true,
      });
      expect(results).toHaveLength(1);
      expect(results[0]!.id).toBe('v2');
      expect(results[0]!.vector).toBeDefined();
      expect(results[0]!.vector).toEqual([0, 1, 0]);
    });

    it('should support complex filters in metadata-only queries', async () => {
      const results = await vectorDB.query({
        indexName: metadataQueryIndex,
        filter: { $and: [{ category: 'A' }, { priority: { $gte: 3 } }] },
      });
      expect(results).toHaveLength(1);
      expect(results[0]!.id).toBe('v3');
    });

    it('should return empty array when filter matches nothing', async () => {
      const results = await vectorDB.query({
        indexName: metadataQueryIndex,
        filter: { category: 'nonexistent' },
      });
      expect(results).toHaveLength(0);
    });

    it('should throw when neither queryVector nor filter is provided', async () => {
      await expect(vectorDB.query({ indexName: metadataQueryIndex } as any)).rejects.toThrow(
        'Either queryVector or filter must be provided',
      );
    });

    it('should throw when queryVector is undefined and filter is empty', async () => {
      await expect(vectorDB.query({ indexName: metadataQueryIndex, filter: {} })).rejects.toThrow(
        'Either queryVector or filter must be provided',
      );
    });

    it('should still work with both queryVector and filter (similarity search)', async () => {
      const results = await vectorDB.query({
        indexName: metadataQueryIndex,
        queryVector: [1, 0, 0],
        filter: { category: 'A' },
        topK: 10,
      });
      expect(results).toHaveLength(2);
      expect(results.every(r => r.metadata?.category === 'A')).toBe(true);
      // v1=[1,0,0] has cosine similarity 1.0 with queryVector [1,0,0]
      expect(results[0]!.score).toBeCloseTo(1, 5);
    });
  });

  describe('PgVector Specific Tests', () => {
    describe('Public Fields Access', () => {
      let testDB: PgVector;
      beforeAll(async () => {
        testDB = new PgVector({ connectionString, id: 'pg-vector-public-fields-test' });
      });
      afterAll(async () => {
        try {
          await testDB.disconnect();
        } catch {}
      });
      it('should expose pool field as public', () => {
        expect(testDB.pool).toBeDefined();
        expect(typeof testDB.pool).toBe('object');
        expect(testDB.pool.connect).toBeDefined();
        expect(typeof testDB.pool.connect).toBe('function');
        expect(testDB.pool).toBeInstanceOf(pg.Pool);
      });

      it('pool provides a working client connection', async () => {
        const pool = testDB.pool;
        const client = await pool.connect();
        expect(typeof client.query).toBe('function');
        expect(typeof client.release).toBe('function');
        client.release();
      });

      it('should allow direct database connections via public pool field', async () => {
        const client = await testDB.pool.connect();
        try {
          const result = await client.query('SELECT 1 as test');
          expect(result.rows[0].test).toBe(1);
        } finally {
          client.release();
        }
      });

      it('should provide access to pool configuration via public pool field', () => {
        expect(testDB.pool.options).toBeDefined();
        // The connection string is parsed into discrete fields (host/port/database)
        // by the shared pool-config helper rather than forwarded verbatim, so an
        // explicit `ssl` option can win over the URL's sslmode. See issue #17307.
        expect(testDB.pool.options.connectionString).toBeUndefined();
        expect(testDB.pool.options.host).toBeDefined();
        expect(testDB.pool.options.database).toBeDefined();
        expect(testDB.pool.options.max).toBeDefined();
        expect(testDB.pool.options.idleTimeoutMillis).toBeDefined();
      });

      it('should allow pool monitoring via public pool field', () => {
        expect(testDB.pool.totalCount).toBeDefined();
        expect(testDB.pool.idleCount).toBeDefined();
        expect(testDB.pool.waitingCount).toBeDefined();
        expect(typeof testDB.pool.totalCount).toBe('number');
        expect(typeof testDB.pool.idleCount).toBe('number');
        expect(typeof testDB.pool.waitingCount).toBe('number');
      });

      it('should allow executing raw SQL via public pool field', async () => {
        const client = await testDB.pool.connect();
        try {
          // Test a simple vector-related query
          const result = await client.query('SELECT version()');
          expect(result.rows[0].version).toBeDefined();
          expect(typeof result.rows[0].version).toBe('string');
        } finally {
          client.release();
        }
      });

      it('should maintain proper connection lifecycle via public pool field', async () => {
        const initialIdleCount = testDB.pool.idleCount;
        const initialTotalCount = testDB.pool.totalCount;

        const client = await testDB.pool.connect();

        // After connecting, total count should be >= initial, idle count should be less
        expect(testDB.pool.totalCount).toBeGreaterThanOrEqual(initialTotalCount);
        expect(testDB.pool.idleCount).toBeLessThanOrEqual(initialIdleCount);

        client.release();

        // After releasing, idle count should return to at least initial value
        expect(testDB.pool.idleCount).toBeGreaterThanOrEqual(initialIdleCount);
      });

      it('allows performing a transaction', async () => {
        const client = await testDB.pool.connect();
        try {
          await client.query('BEGIN');
          const { rows } = await client.query('SELECT 2 as value');
          expect(rows[0].value).toBe(2);
          await client.query('COMMIT');
        } finally {
          client.release();
        }
      });
      it('releases client on query error', async () => {
        const client = await testDB.pool.connect();
        try {
          await expect(client.query('SELECT * FROM not_a_real_table')).rejects.toThrow();
        } finally {
          client.release();
        }
      });

      it('can use getPool() to query metadata for filter options (user scenario)', async () => {
        // Insert vectors with metadata
        await testDB.createIndex({ indexName: 'filter_test', dimension: 2 });
        await testDB.upsert({
          indexName: 'filter_test',
          vectors: [
            [0.1, 0.2],
            [0.3, 0.4],
            [0.5, 0.6],
          ],
          metadata: [
            { category: 'A', color: 'red' },
            { category: 'B', color: 'blue' },
            { category: 'A', color: 'green' },
          ],
          ids: ['id1', 'id2', 'id3'],
        });
        // Use the pool to query unique categories
        const { tableName } = testDB['getTableName']('filter_test');
        const res = await testDB.pool.query(
          `SELECT DISTINCT metadata->>'category' AS category FROM ${tableName} ORDER BY category`,
        );
        expect(res.rows.map(r => r.category).sort()).toEqual(['A', 'B']);
        // Clean up
        await testDB.deleteIndex({ indexName: 'filter_test' });
      });

      it('should throw error when pool is used after disconnect', async () => {
        await testDB.disconnect();
        await expect(testDB.pool.connect()).rejects.toThrow();
      });
    });
    // Index Management Tests
    describe('Index Management', () => {
      describe('createIndex', () => {
        afterAll(async () => {
          await vectorDB.deleteIndex({ indexName: testIndexName2 });
        });

        it('should create a new vector table with specified dimensions', async () => {
          await vectorDB.createIndex({ indexName: testIndexName, dimension: 3 });
          const stats = await vectorDB.describeIndex({ indexName: testIndexName });
          expect(stats?.dimension).toBe(3);
          expect(stats?.count).toBe(0);
        });

        it('should create index with specified metric', async () => {
          await vectorDB.createIndex({ indexName: testIndexName2, dimension: 3, metric: 'euclidean' });
          const stats = await vectorDB.describeIndex({ indexName: testIndexName2 });
          expect(stats.metric).toBe('euclidean');
        });

        it('should throw error if dimension is invalid', async () => {
          await expect(vectorDB.createIndex({ indexName: 'testIndexNameFail', dimension: 0 })).rejects.toThrow();
        });

        it('should create index with flat type', async () => {
          // Clean up from previous test since they share the same index name
          try {
            await vectorDB.deleteIndex({ indexName: testIndexName2 });
          } catch {}

          await vectorDB.createIndex({
            indexName: testIndexName2,
            dimension: 3,
            metric: 'cosine',
            indexConfig: { type: 'flat' },
          });
          const stats = await vectorDB.describeIndex({ indexName: testIndexName2 });
          expect(stats.type).toBe('flat');
        });

        it('should create index with hnsw type', async () => {
          await vectorDB.createIndex({
            indexName: testIndexName2,
            dimension: 3,
            metric: 'cosine',
            indexConfig: { type: 'hnsw', hnsw: { m: 16, efConstruction: 64 } }, // Any reasonable values work
          });
          const stats = await vectorDB.describeIndex({ indexName: testIndexName2 });
          expect(stats.type).toBe('hnsw');
          expect(stats.config.m).toBe(16);
        });

        it('should create index with ivfflat type and lists', async () => {
          await vectorDB.createIndex({
            indexName: testIndexName2,
            dimension: 3,
            metric: 'cosine',
            indexConfig: { type: 'ivfflat', ivf: { lists: 100 } },
          });
          const stats = await vectorDB.describeIndex({ indexName: testIndexName2 });
          expect(stats.type).toBe('ivfflat');
          expect(stats.config.lists).toBe(100);
        });

        it('should create btree indexes on specified metadata fields', async () => {
          const metadataIdxTestIndex = 'test_metadata_idx';
          try {
            await vectorDB.deleteIndex({ indexName: metadataIdxTestIndex });
          } catch {}

          await vectorDB.createIndex({
            indexName: metadataIdxTestIndex,
            dimension: 3,
            metadataIndexes: ['thread_id', 'resource_id'],
          });

          // Verify the metadata indexes were created (index names use _md_{hash}_idx pattern)
          const client = await vectorDB.pool.connect();
          try {
            const result = await client.query(
              `SELECT indexname FROM pg_indexes WHERE tablename = $1 AND indexname LIKE '%_md_%_idx'`,
              [metadataIdxTestIndex],
            );
            const indexNames = result.rows.map((r: { indexname: string }) => r.indexname);
            expect(indexNames).toHaveLength(2);
            // Index names are deterministic hashes: test_metadata_idx_md_{hash}_idx
            expect(indexNames).toContain(`${metadataIdxTestIndex}_md_57d95f6b_idx`);
            expect(indexNames).toContain(`${metadataIdxTestIndex}_md_5a823b81_idx`);
          } finally {
            client.release();
            await vectorDB.deleteIndex({ indexName: metadataIdxTestIndex });
          }
        });

        it('serves a repeat createIndex with metadataIndexes from the cache (#33453)', async () => {
          const indexName = 'test_metadata_idx_cache';
          try {
            await vectorDB.deleteIndex({ indexName });
          } catch {}

          const options = { indexName, dimension: 3, metadataIndexes: ['thread_id'] };
          await vectorDB.createIndex(options);

          // A new instance (like after a restart) finds the index already built.
          const restarted = new PgVector({ connectionString, id: 'pg-metadata-idx-cache' });
          try {
            await (restarted as any).cacheWarmupPromise;
            await restarted.createIndex(options);
            const connect = vi.spyOn(restarted.pool, 'connect');
            await restarted.createIndex(options);
            expect(connect).not.toHaveBeenCalled();
          } finally {
            await restarted.disconnect();
            await vectorDB.deleteIndex({ indexName });
          }
        });

        it('keeps a finished createIndex cache entry when warmup lands afterwards', async () => {
          const indexName = 'test_warmup_after_create';
          try {
            await vectorDB.deleteIndex({ indexName });
          } catch {}

          const options = { indexName, dimension: 3, metadataIndexes: ['thread_id'] };
          await vectorDB.createIndex(options);

          const restarted = new PgVector({ connectionString, id: 'pg-warmup-after-create' });
          // Hold warmup's metadata read until the request below has cached its key.
          let releaseWarmup!: () => void;
          const warmupGate = new Promise<void>(resolve => (releaseWarmup = resolve));
          const getIndexMetadata = restarted.getIndexMetadata.bind(restarted);
          vi.spyOn(restarted, 'getIndexMetadata').mockImplementation(async args => {
            // Hold only the target index's warmup read.
            if (args.indexName === indexName) await warmupGate;
            return getIndexMetadata(args);
          });
          try {
            await restarted.createIndex(options);
            releaseWarmup();
            await (restarted as any).cacheWarmupPromise;
            const connect = vi.spyOn(restarted.pool, 'connect');
            await restarted.createIndex(options);
            expect(connect).not.toHaveBeenCalled();
          } finally {
            releaseWarmup();
            await restarted.disconnect();
            await vectorDB.deleteIndex({ indexName });
          }
        });

        it('rebuilds for an explicit IVFFlat after an omitted-type call kept HNSW', async () => {
          const indexName = 'test_omitted_then_ivfflat';
          try {
            await vectorDB.deleteIndex({ indexName });
          } catch {}
          try {
            await vectorDB.createIndex({ indexName, dimension: 3, indexConfig: { type: 'hnsw' } });
            await vectorDB.createIndex({ indexName, dimension: 3 });
            expect((await vectorDB.describeIndex({ indexName })).type).toBe('hnsw');

            await vectorDB.createIndex({ indexName, dimension: 3, indexConfig: { type: 'ivfflat' } });
            expect((await vectorDB.describeIndex({ indexName })).type).toBe('ivfflat');
          } finally {
            await vectorDB.deleteIndex({ indexName });
          }
        });

        it('applies changed HNSW params on a repeat createIndex', async () => {
          const indexName = 'test_hnsw_params_change';
          try {
            await vectorDB.deleteIndex({ indexName });
          } catch {}
          try {
            await vectorDB.createIndex({ indexName, dimension: 3, indexConfig: { type: 'hnsw', hnsw: { m: 16 } } });
            await vectorDB.createIndex({
              indexName,
              dimension: 3,
              indexConfig: { type: 'hnsw', hnsw: { m: 32, efConstruction: 64 } },
            });
            expect((await vectorDB.describeIndex({ indexName })).config.m).toBe(32);
          } finally {
            await vectorDB.deleteIndex({ indexName });
          }
        });

        it('reapplies a cached createIndex config after a standalone buildIndex changed it', async () => {
          const indexName = 'test_build_after_create';
          try {
            await vectorDB.deleteIndex({ indexName });
          } catch {}
          const options = {
            indexName,
            dimension: 3,
            metadataIndexes: ['thread_id'],
            indexConfig: { type: 'hnsw' as const, hnsw: { m: 16, efConstruction: 64 } },
          };
          try {
            await vectorDB.createIndex(options);
            await vectorDB.createIndex(options);
            await vectorDB.buildIndex({
              indexName,
              indexConfig: { type: 'hnsw', hnsw: { m: 32, efConstruction: 64 } },
            });
            expect((await vectorDB.describeIndex({ indexName })).config.m).toBe(32);

            await vectorDB.createIndex(options);
            expect((await vectorDB.describeIndex({ indexName })).config.m).toBe(16);
          } finally {
            await vectorDB.deleteIndex({ indexName });
          }
        });
      });

      describe('Index Recreation Logic', () => {
        const testRecreateIndex = 'test_recreate_index';

        beforeEach(async () => {
          // Clean up any existing index
          try {
            await vectorDB.deleteIndex({ indexName: testRecreateIndex });
          } catch {}
        });

        afterAll(async () => {
          try {
            await vectorDB.deleteIndex({ indexName: testRecreateIndex });
          } catch {}
        });

        it('should not recreate index if configuration matches', async () => {
          // Create index first time
          await vectorDB.createIndex({
            indexName: testRecreateIndex,
            dimension: 128,
            metric: 'cosine',
            indexConfig: {
              type: 'ivfflat',
              ivf: { lists: 100 },
            },
          });

          // Get initial stats
          const stats1 = await vectorDB.describeIndex({ indexName: testRecreateIndex });
          expect(stats1.type).toBe('ivfflat');
          expect(stats1.config.lists).toBe(100);

          // Try to create again with same config - should not recreate
          await vectorDB.createIndex({
            indexName: testRecreateIndex,
            dimension: 128,
            metric: 'cosine',
            indexConfig: {
              type: 'ivfflat',
              ivf: { lists: 100 },
            },
          });

          // Verify index wasn't recreated (config should be identical)
          const stats2 = await vectorDB.describeIndex({ indexName: testRecreateIndex });
          expect(stats2.type).toBe('ivfflat');
          expect(stats2.config.lists).toBe(100);
          expect(stats2.metric).toBe('cosine');
        });

        it('should recreate index if configuration changes', async () => {
          // Create index with initial config
          await vectorDB.createIndex({
            indexName: testRecreateIndex,
            dimension: 64,
            metric: 'cosine',
            indexConfig: {
              type: 'ivfflat',
              ivf: { lists: 50 },
            },
          });

          // Verify initial configuration
          const stats1 = await vectorDB.describeIndex({ indexName: testRecreateIndex });
          expect(stats1.type).toBe('ivfflat');
          expect(stats1.config.lists).toBe(50);

          // Build again with different config - should recreate
          // We need to use buildIndex to trigger the setupIndex logic
          await vectorDB.buildIndex({
            indexName: testRecreateIndex,
            metric: 'cosine',
            indexConfig: {
              type: 'ivfflat',
              ivf: { lists: 200 },
            },
          });

          // Verify configuration changed
          const stats2 = await vectorDB.describeIndex({ indexName: testRecreateIndex });
          expect(stats2.type).toBe('ivfflat');
          expect(stats2.config.lists).toBe(200);
        });

        it('should preserve existing index when no config provided', async () => {
          // Create HNSW index with specific config
          await vectorDB.createIndex({
            indexName: testRecreateIndex,
            dimension: 512,
            metric: 'dotproduct',
            indexConfig: {
              type: 'hnsw',
              hnsw: { m: 32, efConstruction: 128 },
            },
          });

          const stats1 = await vectorDB.describeIndex({ indexName: testRecreateIndex });
          expect(stats1.type).toBe('hnsw');
          expect(stats1.config.m).toBe(32);
          expect(stats1.metric).toBe('dotproduct');

          // Call create again WITHOUT indexConfig - should preserve HNSW
          await vectorDB.createIndex({
            indexName: testRecreateIndex,
            dimension: 512,
            metric: 'dotproduct',
          });

          // Verify index was NOT recreated - still HNSW
          const stats2 = await vectorDB.describeIndex({ indexName: testRecreateIndex });
          expect(stats2.type).toBe('hnsw');
          expect(stats2.config.m).toBe(32);
          expect(stats2.metric).toBe('dotproduct');
        });

        it('should handle switching from ivfflat to hnsw', async () => {
          // Create with ivfflat
          await vectorDB.createIndex({
            indexName: testRecreateIndex,
            dimension: 256,
            metric: 'euclidean',
            indexConfig: {
              type: 'ivfflat',
              ivf: { lists: 100 },
            },
          });

          const stats1 = await vectorDB.describeIndex({ indexName: testRecreateIndex });
          expect(stats1.type).toBe('ivfflat');

          // Switch to hnsw
          await vectorDB.createIndex({
            indexName: testRecreateIndex,
            dimension: 256,
            metric: 'euclidean',
            indexConfig: {
              type: 'hnsw',
              hnsw: { m: 16, efConstruction: 64 },
            },
          });

          const stats2 = await vectorDB.describeIndex({ indexName: testRecreateIndex });
          expect(stats2.type).toBe('hnsw');
          expect(stats2.config.m).toBe(16);
          expect(stats2.config.efConstruction).toBe(64);
        });

        it('should create ivfflat index when no index exists and config is empty', async () => {
          const testNewIndex = 'test_no_index_empty_config';

          // Create without any config - should default to ivfflat
          await vectorDB.createIndex({
            indexName: testNewIndex,
            dimension: 128,
            metric: 'cosine',
          });

          const stats = await vectorDB.describeIndex({ indexName: testNewIndex });
          expect(stats.type).toBe('ivfflat');

          // Cleanup
          await vectorDB.deleteIndex({ indexName: testNewIndex });
        });

        it('should stay flat when explicitly requested', async () => {
          const testFlatIndex = 'test_explicit_flat';

          // Create with explicit flat config
          await vectorDB.createIndex({
            indexName: testFlatIndex,
            dimension: 64,
            metric: 'cosine',
            indexConfig: { type: 'flat' },
          });

          // Try to create again with empty config - should stay flat since that's what exists
          await vectorDB.createIndex({
            indexName: testFlatIndex,
            dimension: 64,
            metric: 'cosine',
            indexConfig: { type: 'flat' },
          });

          const stats = await vectorDB.describeIndex({ indexName: testFlatIndex });
          expect(stats.type).toBe('flat');

          // Cleanup
          await vectorDB.deleteIndex({ indexName: testFlatIndex });
        });

        it('should recreate index when only metric changes', async () => {
          const testMetricChange = 'test_metric_change';

          // Create with cosine metric
          await vectorDB.createIndex({
            indexName: testMetricChange,
            dimension: 128,
            metric: 'cosine',
            indexConfig: { type: 'ivfflat' },
          });

          const stats1 = await vectorDB.describeIndex({ indexName: testMetricChange });
          expect(stats1.metric).toBe('cosine');

          // Recreate with dotproduct metric - should trigger recreation
          await vectorDB.createIndex({
            indexName: testMetricChange,
            dimension: 128,
            metric: 'dotproduct',
            indexConfig: { type: 'ivfflat' },
          });

          const stats2 = await vectorDB.describeIndex({ indexName: testMetricChange });
          expect(stats2.metric).toBe('dotproduct');

          // Cleanup
          await vectorDB.deleteIndex({ indexName: testMetricChange });
        });

        it('should recreate index when HNSW parameters change', async () => {
          const testHnswParams = 'test_hnsw_param_change';

          // Create HNSW with initial parameters
          await vectorDB.createIndex({
            indexName: testHnswParams,
            dimension: 128,
            metric: 'cosine',
            indexConfig: {
              type: 'hnsw',
              hnsw: { m: 16, efConstruction: 64 },
            },
          });

          // Add a test vector to ensure index is built
          const testVector = new Array(128).fill(0).map((_, i) => i / 128);
          await vectorDB.upsert({
            indexName: testHnswParams,
            vectors: [testVector],
          });

          const stats1 = await vectorDB.describeIndex({ indexName: testHnswParams });
          expect(stats1.type).toBe('hnsw');
          expect(stats1.config.m).toBe(16);

          // Use buildIndex instead of createIndex to avoid issues with table recreation
          await vectorDB.buildIndex({
            indexName: testHnswParams,
            metric: 'cosine',
            indexConfig: {
              type: 'hnsw',
              hnsw: { m: 32, efConstruction: 64 },
            },
          });

          const stats2 = await vectorDB.describeIndex({ indexName: testHnswParams });
          expect(stats2.type).toBe('hnsw');
          expect(stats2.config.m).toBe(32);
          expect(stats2.config.efConstruction).toBe(64);

          // Cleanup
          await vectorDB.deleteIndex({ indexName: testHnswParams });
        });

        it('should handle dimension properly when using buildIndex', async () => {
          // Create index
          await vectorDB.createIndex({
            indexName: testRecreateIndex,
            dimension: 384,
            metric: 'cosine',
          });

          // Build the index (which calls setupIndex internally)
          await vectorDB.buildIndex({
            indexName: testRecreateIndex,
            metric: 'cosine',
            indexConfig: { type: 'ivfflat' },
          });

          // Verify it maintains correct dimension
          const stats = await vectorDB.describeIndex({ indexName: testRecreateIndex });
          expect(stats.dimension).toBe(384);
        });
      });

      describe('listIndexes', () => {
        const indexName = 'test_query_3';
        beforeAll(async () => {
          await vectorDB.createIndex({ indexName, dimension: 3 });
        });

        afterAll(async () => {
          await vectorDB.deleteIndex({ indexName });
        });

        it('should list all vector tables', async () => {
          const indexes = await vectorDB.listIndexes();
          expect(indexes).toContain(indexName);
        });

        it('should not return created index in list if it is deleted', async () => {
          await vectorDB.deleteIndex({ indexName });
          const indexes = await vectorDB.listIndexes();
          expect(indexes).not.toContain(indexName);
        });
      });

      describe('listIndexes with external vector tables (Issue #6691)', () => {
        const mastraIndexName = 'mastra_managed_table';
        const externalTableName = 'dam_embedding_collections';
        let client: pg.PoolClient;

        beforeAll(async () => {
          // Get a client to create an external table
          client = await vectorDB.pool.connect();

          // Create an external table with vector column that is NOT managed by PgVector
          // This simulates a real-world scenario where other applications use pgvector
          await client.query(`
          CREATE TABLE IF NOT EXISTS ${externalTableName} (
            id SERIAL PRIMARY KEY,
            name TEXT,
            centroid_embedding vector(1536),
            created_at TIMESTAMP DEFAULT NOW()
          )
        `);

          // Create a Mastra-managed index
          await vectorDB.createIndex({
            indexName: mastraIndexName,
            dimension: 128,
          });
        });

        afterAll(async () => {
          // Clean up
          try {
            await vectorDB.deleteIndex({ indexName: mastraIndexName });
          } catch {
            // Ignore if already deleted
          }

          try {
            await client.query(`DROP TABLE IF EXISTS ${externalTableName}`);
          } catch {
            // Ignore errors
          }

          client.release();
        });

        it('should handle initialization when external vector tables exist', async () => {
          // This test verifies the fix for issue #6691
          // When PgVector is initialized, it should only discover Mastra-managed tables
          // and ignore external tables with vector columns

          // Create a new PgVector instance to trigger initialization
          const newVectorDB = new PgVector({ connectionString, id: 'pg-vector-external-tables-test' });

          // Give initialization time to complete
          await new Promise(resolve => setTimeout(resolve, 500));

          // The initialization should not throw errors even with external tables present
          const indexes = await newVectorDB.listIndexes();

          // FIXED: Now correctly returns only Mastra-managed tables
          expect(indexes).toContain(mastraIndexName);
          expect(indexes).not.toContain(externalTableName); // Fixed!

          // Describing the external table should fail since it's not managed by Mastra
          await expect(async () => {
            await newVectorDB.describeIndex({ indexName: externalTableName });
          }).rejects.toThrow();

          // But describing the Mastra table should work
          const mastraTableInfo = await newVectorDB.describeIndex({ indexName: mastraIndexName });
          expect(mastraTableInfo.dimension).toBe(128);

          await newVectorDB.disconnect();
        });

        it('should only return Mastra-managed tables from listIndexes', async () => {
          // This test verifies listIndexes only returns tables with the exact Mastra structure
          const indexes = await vectorDB.listIndexes();

          // Should include Mastra-managed tables
          expect(indexes).toContain(mastraIndexName);

          // Should NOT include external tables - FIXED!
          expect(indexes).not.toContain(externalTableName);
        });
      });

      describe('describeIndex', () => {
        const indexName = 'test_query_4';
        beforeAll(async () => {
          await vectorDB.createIndex({ indexName, dimension: 3 });
        });

        afterAll(async () => {
          await vectorDB.deleteIndex({ indexName });
        });

        it('should return correct index stats', async () => {
          await vectorDB.createIndex({ indexName, dimension: 3, metric: 'cosine' });
          const vectors = [
            [1, 2, 3],
            [4, 5, 6],
          ];
          await vectorDB.upsert({ indexName, vectors });

          const stats = await vectorDB.describeIndex({ indexName });
          expect(stats).toEqual({
            type: 'ivfflat',
            config: {
              lists: 100,
            },
            dimension: 3,
            count: 2,
            metric: 'cosine',
            vectorType: 'vector',
          });
        });

        it('should report the current row count, not a cached one', async () => {
          const before = await vectorDB.describeIndex({ indexName });
          await vectorDB.upsert({ indexName, vectors: [[7, 8, 9]] });

          const after = await vectorDB.describeIndex({ indexName });
          expect(after.count).toBe(before.count + 1);
        });

        it('should throw error for non-existent index', async () => {
          await expect(vectorDB.describeIndex({ indexName: 'non_existent' })).rejects.toThrow();
        });
      });

      describe('buildIndex', () => {
        const indexName = 'test_build_index';
        beforeAll(async () => {
          await vectorDB.createIndex({ indexName, dimension: 3 });
        });

        afterAll(async () => {
          await vectorDB.deleteIndex({ indexName });
        });

        it('should build index with specified metric and config', async () => {
          await vectorDB.buildIndex({
            indexName,
            metric: 'cosine',
            indexConfig: { type: 'hnsw', hnsw: { m: 16, efConstruction: 64 } },
          });

          const stats = await vectorDB.describeIndex({ indexName });
          expect(stats.type).toBe('hnsw');
          expect(stats.metric).toBe('cosine');
          expect(stats.config.m).toBe(16);
        });

        it('should build ivfflat index with specified lists', async () => {
          await vectorDB.buildIndex({
            indexName,
            metric: 'euclidean',
            indexConfig: { type: 'ivfflat', ivf: { lists: 100 } },
          });

          const stats = await vectorDB.describeIndex({ indexName });
          expect(stats.type).toBe('ivfflat');
          expect(stats.metric).toBe('euclidean');
          expect(stats.config.lists).toBe(100);
        });
      });
    });
    describe('Search Parameters', () => {
      const indexName = 'test_search_params';
      const vectors = [
        [1, 0, 0], // Query vector will be closest to this
        [0.8, 0.2, 0], // Second closest
        [0, 1, 0], // Third (much further)
      ];

      describe('HNSW Parameters', () => {
        beforeAll(async () => {
          await vectorDB.createIndex({
            indexName,
            dimension: 3,
            metric: 'cosine',
            indexConfig: {
              type: 'hnsw',
              hnsw: { m: 16, efConstruction: 64 },
            },
          });
          await vectorDB.upsert({
            indexName,
            vectors,
          });
        });

        afterAll(async () => {
          await vectorDB.deleteIndex({ indexName });
        });

        it('should use default ef value', async () => {
          const results = await vectorDB.query({
            indexName,
            queryVector: [1, 0, 0],
            topK: 2,
          });
          expect(results).toHaveLength(2);
          expect(results[0]?.score).toBeCloseTo(1, 5);
          expect(results[1]?.score).toBeGreaterThan(0.9); // Second vector should be close
        });

        it('should respect custom ef value', async () => {
          const results = await vectorDB.query({
            indexName,
            queryVector: [1, 0, 0],
            topK: 2,
            ef: 100,
          });
          expect(results).toHaveLength(2);
          expect(results[0]?.score).toBeCloseTo(1, 5);
          expect(results[1]?.score).toBeGreaterThan(0.9);
        });

        it('should place ORDER BY and LIMIT inside CTE when querying without filters', async () => {
          const queries: string[] = [];
          const origConnect = vectorDB.pool.connect.bind(vectorDB.pool);
          const connectSpy = vi.spyOn(vectorDB.pool, 'connect').mockImplementation(async () => {
            const client = await origConnect();
            const origQuery = client.query.bind(client);
            client.query = ((...args: any[]) => {
              if (typeof args[0] === 'string') {
                queries.push(args[0]);
              }
              return (origQuery as any)(...args);
            }) as any;
            return client;
          });

          try {
            await vectorDB.query({
              indexName,
              queryVector: [1, 0, 0],
              topK: 2,
            });

            const cteQuery = queries.find(q => q.includes('vector_scores'));
            expect(cteQuery).toBeDefined();

            const cteMatch = cteQuery!.match(/WITH\s+vector_scores\s+AS\s*\(([\s\S]*?)\)\s*SELECT/i);
            expect(cteMatch).toBeTruthy();
            const cteBody = cteMatch![1]!;
            expect(cteBody).toContain('ORDER BY');
            expect(cteBody).toContain('LIMIT');
          } finally {
            connectSpy.mockRestore();
          }
        });

        it('should return all rows above minScore when topK is larger than matching rows', async () => {
          // 3 vectors exist: [1,0,0] (score~1.0), [0.8,0.2,0] (score~0.97), [0,1,0] (score~0.0)
          // With topK=3 and minScore=0.5, exactly 2 rows should pass the score filter
          const results = await vectorDB.query({
            indexName,
            queryVector: [1, 0, 0],
            topK: 3,
            minScore: 0.5,
          });
          expect(results).toHaveLength(2);
          expect(results.every(r => r.score > 0.5)).toBe(true);
        });

        // Reproduce the SET LOCAL bug
        it('should verify that ef_search parameter is actually being set (reproduces SET LOCAL bug)', async () => {
          const client = await vectorDB.pool.connect();
          try {
            // Test current behavior: SET LOCAL without transaction should have no effect
            await client.query('SET LOCAL hnsw.ef_search = 500');

            // Check if the parameter was actually set
            const result = await client.query('SHOW hnsw.ef_search');
            const currentValue = result.rows[0]['hnsw.ef_search'];

            // The value should still be the default (not 500)
            expect(parseInt(currentValue)).not.toBe(500);

            // Now test with proper transaction
            await client.query('BEGIN');
            await client.query('SET LOCAL hnsw.ef_search = 500');

            const resultInTransaction = await client.query('SHOW hnsw.ef_search');
            const valueInTransaction = resultInTransaction.rows[0]['hnsw.ef_search'];

            // This should work because we're in a transaction
            expect(parseInt(valueInTransaction)).toBe(500);

            await client.query('ROLLBACK');

            // After rollback, should return to default
            const resultAfterRollback = await client.query('SHOW hnsw.ef_search');
            const valueAfterRollback = resultAfterRollback.rows[0]['hnsw.ef_search'];
            expect(parseInt(valueAfterRollback)).not.toBe(500);
          } finally {
            client.release();
          }
        });

        // Verify the fix works - ef parameter is properly applied in query method
        it('should properly apply ef parameter using transactions (verifies fix)', async () => {
          const client = await vectorDB.pool.connect();
          const queryCommands: string[] = [];

          // Spy on the client query method to capture all SQL commands
          const originalClientQuery = client.query;
          const clientQuerySpy = vi.fn().mockImplementation((query, ...args) => {
            if (typeof query === 'string') {
              queryCommands.push(query);
            }
            return originalClientQuery.call(client, query, ...args);
          });
          client.query = clientQuerySpy;

          try {
            // Manually release the client so query() can get a fresh one
            client.release();

            await vectorDB.query({
              indexName,
              queryVector: [1, 0, 0],
              topK: 2,
              ef: 128,
            });

            const testClient = await vectorDB.pool.connect();
            try {
              // Test that SET LOCAL works within a transaction
              await testClient.query('BEGIN');
              await testClient.query('SET LOCAL hnsw.ef_search = 256');

              const result = await testClient.query('SHOW hnsw.ef_search');
              const value = result.rows[0]['hnsw.ef_search'];
              expect(parseInt(value)).toBe(256);

              await testClient.query('ROLLBACK');

              // After rollback, should revert
              const resultAfter = await testClient.query('SHOW hnsw.ef_search');
              const valueAfter = resultAfter.rows[0]['hnsw.ef_search'];
              expect(parseInt(valueAfter)).not.toBe(256);
            } finally {
              testClient.release();
            }
          } finally {
            // Restore original function if client is still connected
            if (client.query === clientQuerySpy) {
              client.query = originalClientQuery;
            }
            clientQuerySpy.mockRestore();
          }
        });
      });

      describe('IVF Parameters', () => {
        beforeAll(async () => {
          await vectorDB.createIndex({
            indexName,
            dimension: 3,
            metric: 'cosine',
            indexConfig: {
              type: 'ivfflat',
              ivf: { lists: 2 }, // Small number for test data
            },
          });
          await vectorDB.upsert({
            indexName,
            vectors,
          });
        });

        afterAll(async () => {
          await vectorDB.deleteIndex({ indexName });
        });

        it('should use default probe value', async () => {
          const results = await vectorDB.query({
            indexName,
            queryVector: [1, 0, 0],
            topK: 2,
          });
          expect(results).toHaveLength(2);
          expect(results[0]?.score).toBeCloseTo(1, 5);
          expect(results[1]?.score).toBeGreaterThan(0.9);
        });

        it('should respect custom probe value', async () => {
          const results = await vectorDB.query({
            indexName,
            queryVector: [1, 0, 0],
            topK: 2,
            probes: 2,
          });
          expect(results).toHaveLength(2);
          expect(results[0]?.score).toBeCloseTo(1, 5);
          expect(results[1]?.score).toBeGreaterThan(0.9);
        });

        it('should place ORDER BY and LIMIT outside CTE for IVFFlat queries', async () => {
          const queries: string[] = [];
          const origConnect = vectorDB.pool.connect.bind(vectorDB.pool);
          const connectSpy = vi.spyOn(vectorDB.pool, 'connect').mockImplementation(async () => {
            const client = await origConnect();
            const origQuery = client.query.bind(client);
            client.query = ((...args: any[]) => {
              if (typeof args[0] === 'string') {
                queries.push(args[0]);
              }
              return (origQuery as any)(...args);
            }) as any;
            return client;
          });

          try {
            await vectorDB.query({
              indexName,
              queryVector: [1, 0, 0],
              topK: 2,
            });

            const cteQuery = queries.find(q => q.includes('vector_scores'));
            expect(cteQuery).toBeDefined();

            const cteMatch = cteQuery!.match(/WITH\s+vector_scores\s+AS\s*\(([\s\S]*?)\)\s*SELECT/i);
            expect(cteMatch).toBeTruthy();
            const cteBody = cteMatch![1]!;
            // IVFFlat always uses slow path (ORDER BY/LIMIT outside CTE) because
            // default probes=1 can miss vectors in other clusters
            expect(cteBody).not.toContain('ORDER BY');
            expect(cteBody).not.toContain('LIMIT');
          } finally {
            connectSpy.mockRestore();
          }
        });
      });
    });

    describe('Concurrent Operations', () => {
      it('should handle concurrent index creation attempts', async () => {
        const indexName = 'concurrent_test_index';
        const dimension = 384;

        // Create multiple promises trying to create the same index
        const promises = Array(5)
          .fill(null)
          .map(() => vectorDB.createIndex({ indexName, dimension }));

        // All should resolve without error - subsequent attempts should be no-ops
        await expect(Promise.all(promises)).resolves.not.toThrow();

        // Verify only one index was actually created
        const stats = await vectorDB.describeIndex({ indexName });
        expect(stats.dimension).toBe(dimension);

        await vectorDB.deleteIndex({ indexName });
      });

      it('should handle concurrent buildIndex attempts', async () => {
        const indexName = 'concurrent_build_test';
        await vectorDB.createIndex({ indexName, dimension: 384 });

        const promises = Array(5)
          .fill(null)
          .map(() =>
            vectorDB.buildIndex({
              indexName,
              metric: 'cosine',
              indexConfig: { type: 'ivfflat', ivf: { lists: 100 } },
            }),
          );

        await expect(Promise.all(promises)).resolves.not.toThrow();

        const stats = await vectorDB.describeIndex({ indexName });
        expect(stats.type).toBe('ivfflat');

        await vectorDB.deleteIndex({ indexName });
      });

      it('should handle concurrent index recreation with different configs', async () => {
        const indexName = 'concurrent_recreate_test';

        // Create initial index
        await vectorDB.createIndex({
          indexName,
          dimension: 128,
          metric: 'cosine',
          indexConfig: { type: 'ivfflat' },
        });

        // Attempt concurrent recreations with different configs
        const configs = [
          { type: 'hnsw' as const, hnsw: { m: 16, efConstruction: 64 } },
          { type: 'hnsw' as const, hnsw: { m: 32, efConstruction: 128 } },
          { type: 'ivfflat' as const, ivf: { lists: 50 } },
          { type: 'hnsw' as const, hnsw: { m: 8, efConstruction: 32 } },
        ];

        const promises = configs.map(config =>
          vectorDB.buildIndex({
            indexName,
            metric: 'cosine',
            indexConfig: config,
          }),
        );

        // All should complete without error (mutex prevents race conditions)
        await expect(Promise.all(promises)).resolves.not.toThrow();

        // One of the configs should have won
        const stats = await vectorDB.describeIndex({ indexName });
        expect(['hnsw', 'ivfflat']).toContain(stats.type);

        await vectorDB.deleteIndex({ indexName });
      });
    });

    // Tests for halfvec type support (Issue #10999)
    // Note: halfvec requires pgvector >= 0.7.0
    describe('PgVector halfvec Type Support', () => {
      const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
      let halfvecVectorDB: PgVector;
      let halfvecSupported = false;

      beforeAll(async () => {
        halfvecVectorDB = new PgVector({
          connectionString,
          id: 'pg-vector-halfvec-test',
        });

        // Check if halfvec is supported (pgvector >= 0.7.0)
        const client = await halfvecVectorDB.pool.connect();
        try {
          const result = await client.query(`
        SELECT extversion FROM pg_extension WHERE extname = 'vector'
      `);
          if (result.rows.length > 0) {
            const version = result.rows[0].extversion;
            const [major, minor] = version.split('.').map(Number);
            // halfvec was introduced in pgvector 0.7.0
            halfvecSupported = major > 0 || (major === 0 && minor >= 7);
          }
        } catch {
          // If we can't check, assume not supported
          halfvecSupported = false;
        } finally {
          client.release();
        }
      });

      afterAll(async () => {
        await halfvecVectorDB.disconnect();
      });

      describe('halfvec type for large dimensions', () => {
        const testIndexName = 'test_halfvec_index';

        afterEach(async () => {
          try {
            await halfvecVectorDB.deleteIndex({ indexName: testIndexName });
          } catch {
            // Ignore if doesn't exist
          }
        });

        it('should create index with halfvec type for large dimensions (>2000)', async () => {
          if (!halfvecSupported) {
            console.log('Skipping test: halfvec requires pgvector >= 0.7.0');
            return;
          }

          // pgvector recommends halfvec for dimensions > 2000
          // halfvec uses 2 bytes per dimension vs 4 bytes for vector
          const largeDimension = 3072; // Common for text-embedding-3-large

          await halfvecVectorDB.createIndex({
            indexName: testIndexName,
            dimension: largeDimension,
            metric: 'cosine',
            vectorType: 'halfvec',
          });

          const stats = await halfvecVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats.dimension).toBe(largeDimension);
          expect(stats.vectorType).toBe('halfvec');
        });

        it('should upsert and query vectors using halfvec type', async () => {
          if (!halfvecSupported) {
            console.log('Skipping test: halfvec requires pgvector >= 0.7.0');
            return;
          }

          const largeDimension = 3072;

          await halfvecVectorDB.createIndex({
            indexName: testIndexName,
            dimension: largeDimension,
            metric: 'cosine',
            vectorType: 'halfvec',
          });

          // Create a test vector with large dimension
          const testVector = new Array(largeDimension).fill(0).map((_, i) => i / largeDimension);

          const ids = await halfvecVectorDB.upsert({
            indexName: testIndexName,
            vectors: [testVector],
            metadata: [{ test: 'halfvec' }],
          });

          expect(ids).toHaveLength(1);

          // Query the vector
          const results = await halfvecVectorDB.query({
            indexName: testIndexName,
            queryVector: testVector,
            topK: 1,
          });

          expect(results).toHaveLength(1);
          expect(results[0]?.metadata?.test).toBe('halfvec');
          expect(results[0]?.score).toBeCloseTo(1, 3);
        });

        it('should support halfvec with HNSW index', async () => {
          if (!halfvecSupported) {
            console.log('Skipping test: halfvec requires pgvector >= 0.7.0');
            return;
          }

          const largeDimension = 3072;

          await halfvecVectorDB.createIndex({
            indexName: testIndexName,
            dimension: largeDimension,
            metric: 'cosine',
            indexConfig: {
              type: 'hnsw',
              hnsw: { m: 16, efConstruction: 64 },
            },
            vectorType: 'halfvec',
          });

          const stats = await halfvecVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats.type).toBe('hnsw');
          expect(stats.vectorType).toBe('halfvec');
          expect(stats.dimension).toBe(largeDimension);
        });

        it('should support halfvec with IVFFlat index', async () => {
          if (!halfvecSupported) {
            console.log('Skipping test: halfvec requires pgvector >= 0.7.0');
            return;
          }

          const largeDimension = 3072;

          // First create index with some vectors (IVFFlat requires data for training)
          await halfvecVectorDB.createIndex({
            indexName: testIndexName,
            dimension: largeDimension,
            metric: 'cosine',
            vectorType: 'halfvec',
            buildIndex: false, // Don't build index yet
          });

          // Insert some test vectors for IVFFlat training
          const testVectors = Array.from({ length: 100 }, (_, i) =>
            Array.from({ length: largeDimension }, (_, j) => (i + j) / (largeDimension * 100)),
          );

          await halfvecVectorDB.upsert({
            indexName: testIndexName,
            vectors: testVectors,
            metadata: testVectors.map((_, i) => ({ index: i })),
          });

          // Now build the IVFFlat index
          await halfvecVectorDB.buildIndex({
            indexName: testIndexName,
            metric: 'cosine',
            indexConfig: {
              type: 'ivfflat',
              ivf: { lists: 10 },
            },
          });

          const stats = await halfvecVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats.type).toBe('ivfflat');
          expect(stats.vectorType).toBe('halfvec');
          expect(stats.dimension).toBe(largeDimension);
        });

        it('should default to vector type when vectorType is not specified', async () => {
          const smallDimension = 384;

          await halfvecVectorDB.createIndex({
            indexName: testIndexName,
            dimension: smallDimension,
            metric: 'cosine',
          });

          // Verify the table was created with vector type (not halfvec)
          const client = await halfvecVectorDB.pool.connect();
          try {
            const result = await client.query(
              `
          SELECT data_type, udt_name
          FROM information_schema.columns 
          WHERE table_name = $1 AND column_name = 'embedding'
        `,
              [testIndexName],
            );

            expect(result.rows[0]?.udt_name).toBe('vector');

            // Also verify vectorType is returned as 'vector' from describeIndex
            const stats = await halfvecVectorDB.describeIndex({ indexName: testIndexName });
            expect(stats.vectorType).toBe('vector');
          } finally {
            client.release();
          }
        });

        it('should verify halfvec column type in database', async () => {
          if (!halfvecSupported) {
            console.log('Skipping test: halfvec requires pgvector >= 0.7.0');
            return;
          }

          const largeDimension = 3072;

          await halfvecVectorDB.createIndex({
            indexName: testIndexName,
            dimension: largeDimension,
            metric: 'cosine',
            vectorType: 'halfvec',
          });

          // Verify the table was created with halfvec type
          const client = await halfvecVectorDB.pool.connect();
          try {
            const result = await client.query(
              `
          SELECT data_type, udt_name
          FROM information_schema.columns 
          WHERE table_name = $1 AND column_name = 'embedding'
        `,
              [testIndexName],
            );

            expect(result.rows[0]?.udt_name).toBe('halfvec');
          } finally {
            client.release();
          }
        });

        it('should throw helpful error when halfvec requested but not supported', async () => {
          if (halfvecSupported) {
            // If halfvec is supported, we can't test the error case
            // Instead, verify that createIndex works (already covered by other tests)
            console.log('Skipping test: halfvec is supported in this environment');
            return;
          }

          // When halfvec is not supported, createIndex should throw a helpful error
          await expect(
            halfvecVectorDB.createIndex({
              indexName: testIndexName,
              dimension: 3072,
              metric: 'cosine',
              vectorType: 'halfvec',
            }),
          ).rejects.toThrow(/halfvec type requires pgvector >= 0\.7\.0/);
        });
      });
    });

    // Tests for bit vector type support (Issue #11035)
    // Note: bit requires pgvector >= 0.7.0
    describe('PgVector bit Type Support', () => {
      const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
      let bitVectorDB: PgVector;
      let bitSupported = false;

      beforeAll(async () => {
        bitVectorDB = new PgVector({
          connectionString,
          id: 'pg-vector-bit-test',
        });

        // Check if bit vector type is supported (pgvector >= 0.7.0)
        const client = await bitVectorDB.pool.connect();
        try {
          const result = await client.query(`
            SELECT extversion FROM pg_extension WHERE extname = 'vector'
          `);
          if (result.rows.length > 0) {
            const version = result.rows[0].extversion;
            const [major, minor] = version.split('.').map(Number);
            // bit type was introduced in pgvector 0.7.0
            bitSupported = major > 0 || (major === 0 && minor >= 7);
          }
        } catch {
          bitSupported = false;
        } finally {
          client.release();
        }
      });

      afterAll(async () => {
        await bitVectorDB.disconnect();
      });

      describe('bit type for binary vectors', () => {
        const testIndexName = 'test_bit_index';

        afterEach(async () => {
          try {
            await bitVectorDB.deleteIndex({ indexName: testIndexName });
          } catch {
            // Ignore if doesn't exist
          }
        });

        it('should accept bit as a valid vectorType', async () => {
          if (!bitSupported) {
            console.log('Skipping test: bit requires pgvector >= 0.7.0');
            return;
          }

          await bitVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 64,
            metric: 'cosine',
            vectorType: 'bit',
          });

          const stats = await bitVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats.vectorType).toBe('bit');
          expect(stats.dimension).toBe(64);
        });

        it('should create bit index with HNSW and hamming distance', async () => {
          if (!bitSupported) {
            console.log('Skipping test: bit requires pgvector >= 0.7.0');
            return;
          }

          await bitVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 128,
            metric: 'hamming',
            indexConfig: {
              type: 'hnsw',
              hnsw: { m: 16, efConstruction: 64 },
            },
            vectorType: 'bit',
          });

          const stats = await bitVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats.type).toBe('hnsw');
          expect(stats.vectorType).toBe('bit');
        });

        it('should verify bit column type in database', async () => {
          if (!bitSupported) {
            console.log('Skipping test: bit requires pgvector >= 0.7.0');
            return;
          }

          await bitVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 64,
            metric: 'cosine',
            vectorType: 'bit',
          });

          const client = await bitVectorDB.pool.connect();
          try {
            const result = await client.query(
              `
              SELECT data_type, udt_name
              FROM information_schema.columns
              WHERE table_name = $1 AND column_name = 'embedding'
            `,
              [testIndexName],
            );

            expect(result.rows[0]?.udt_name).toBe('bit');
          } finally {
            client.release();
          }
        });

        it('should be discoverable by listIndexes', async () => {
          if (!bitSupported) {
            console.log('Skipping test: bit requires pgvector >= 0.7.0');
            return;
          }

          await bitVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 64,
            metric: 'cosine',
            vectorType: 'bit',
          });

          const indexes = await bitVectorDB.listIndexes();
          expect(indexes).toContain(testIndexName);
        });

        it('returns bit arrays from a metadata-only query with includeVector', async () => {
          if (!bitSupported) return;

          await bitVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 4,
            metric: 'cosine',
            vectorType: 'bit',
          });
          await bitVectorDB.upsert({
            indexName: testIndexName,
            vectors: [
              [1, 0, 1, 0],
              [0, 1, 0, 1],
            ],
            metadata: [
              { label: 'lead-one', kind: 'bits' },
              { label: 'lead-zero', kind: 'bits' },
            ],
          });

          const results = await bitVectorDB.query({
            indexName: testIndexName,
            filter: { kind: 'bits' },
            includeVector: true,
          });
          const byLabel = Object.fromEntries(results.map(r => [r.metadata?.label, r.vector]));

          expect(byLabel).toEqual({ 'lead-one': [1, 0, 1, 0], 'lead-zero': [0, 1, 0, 1] });
        });

        it('should upsert and query bit vectors', async () => {
          if (!bitSupported) {
            console.log('Skipping test: bit requires pgvector >= 0.7.0');
            return;
          }

          await bitVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 8,
            metric: 'cosine',
            indexConfig: { type: 'hnsw', hnsw: { m: 16, efConstruction: 64 } },
            vectorType: 'bit',
          });

          // Binary vectors: 8 bits each
          const ids = await bitVectorDB.upsert({
            indexName: testIndexName,
            vectors: [
              [1, 1, 1, 1, 0, 0, 0, 0], // 11110000
              [1, 1, 0, 0, 0, 0, 0, 0], // 11000000
              [0, 0, 0, 0, 0, 0, 0, 0], // 00000000
            ],
            metadata: [{ label: 'a' }, { label: 'b' }, { label: 'c' }],
          });

          expect(ids).toHaveLength(3);

          // Query with a vector close to the first one
          const results = await bitVectorDB.query({
            indexName: testIndexName,
            queryVector: [1, 1, 1, 1, 0, 0, 0, 0],
            topK: 3,
          });

          expect(results.length).toBeGreaterThan(0);
          // The exact match should score highest (hamming distance = 0 → score = 1)
          expect(results[0]?.metadata?.label).toBe('a');
          expect(results[0]?.score).toBeCloseTo(1, 3);
        });

        it('should return bit vector when includeVector is true', async () => {
          if (!bitSupported) {
            console.log('Skipping test: bit requires pgvector >= 0.7.0');
            return;
          }

          await bitVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 4,
            metric: 'cosine',
            indexConfig: { type: 'hnsw', hnsw: { m: 16, efConstruction: 64 } },
            vectorType: 'bit',
          });

          await bitVectorDB.upsert({
            indexName: testIndexName,
            vectors: [[1, 0, 1, 0]],
            metadata: [{ test: true }],
          });

          const results = await bitVectorDB.query({
            indexName: testIndexName,
            queryVector: [1, 0, 1, 0],
            topK: 1,
            includeVector: true,
          });

          expect(results[0]?.vector).toEqual([1, 0, 1, 0]);
        });
      });
    });

    // Tests for sparsevec type support (Issue #11035)
    // Note: sparsevec requires pgvector >= 0.7.0
    describe('PgVector sparsevec Type Support', () => {
      const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
      let sparseVectorDB: PgVector;
      let sparsevecSupported = false;

      beforeAll(async () => {
        sparseVectorDB = new PgVector({
          connectionString,
          id: 'pg-vector-sparsevec-test',
        });

        // Check if sparsevec type is supported (pgvector >= 0.7.0)
        const client = await sparseVectorDB.pool.connect();
        try {
          const result = await client.query(`
            SELECT extversion FROM pg_extension WHERE extname = 'vector'
          `);
          if (result.rows.length > 0) {
            const version = result.rows[0].extversion;
            const [major, minor] = version.split('.').map(Number);
            // sparsevec was introduced in pgvector 0.7.0
            sparsevecSupported = major > 0 || (major === 0 && minor >= 7);
          }
        } catch {
          sparsevecSupported = false;
        } finally {
          client.release();
        }
      });

      afterAll(async () => {
        await sparseVectorDB.disconnect();
      });

      describe('sparsevec type for sparse embeddings', () => {
        const testIndexName = 'test_sparsevec_index';

        afterEach(async () => {
          try {
            await sparseVectorDB.deleteIndex({ indexName: testIndexName });
          } catch {
            // Ignore if doesn't exist
          }
        });

        it('should accept sparsevec as a valid vectorType', async () => {
          if (!sparsevecSupported) {
            console.log('Skipping test: sparsevec requires pgvector >= 0.7.0');
            return;
          }

          await sparseVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 100,
            metric: 'cosine',
            vectorType: 'sparsevec',
          });

          const stats = await sparseVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats.vectorType).toBe('sparsevec');
          expect(stats.dimension).toBe(100);
        });

        it('should create sparsevec index with HNSW', async () => {
          if (!sparsevecSupported) {
            console.log('Skipping test: sparsevec requires pgvector >= 0.7.0');
            return;
          }

          await sparseVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 100,
            metric: 'cosine',
            indexConfig: {
              type: 'hnsw',
              hnsw: { m: 16, efConstruction: 64 },
            },
            vectorType: 'sparsevec',
          });

          const stats = await sparseVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats.type).toBe('hnsw');
          expect(stats.vectorType).toBe('sparsevec');
        });

        it('should verify sparsevec column type in database', async () => {
          if (!sparsevecSupported) {
            console.log('Skipping test: sparsevec requires pgvector >= 0.7.0');
            return;
          }

          await sparseVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 100,
            metric: 'cosine',
            vectorType: 'sparsevec',
          });

          const client = await sparseVectorDB.pool.connect();
          try {
            const result = await client.query(
              `
              SELECT data_type, udt_name
              FROM information_schema.columns
              WHERE table_name = $1 AND column_name = 'embedding'
            `,
              [testIndexName],
            );

            expect(result.rows[0]?.udt_name).toBe('sparsevec');
          } finally {
            client.release();
          }
        });

        it('should be discoverable by listIndexes', async () => {
          if (!sparsevecSupported) {
            console.log('Skipping test: sparsevec requires pgvector >= 0.7.0');
            return;
          }

          await sparseVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 100,
            metric: 'cosine',
            vectorType: 'sparsevec',
          });

          const indexes = await sparseVectorDB.listIndexes();
          expect(indexes).toContain(testIndexName);
        });

        it('returns dense vectors from a metadata-only query with includeVector', async () => {
          if (!sparsevecSupported) return;

          await sparseVectorDB.createIndex({ indexName: testIndexName, dimension: 4, vectorType: 'sparsevec' });
          await sparseVectorDB.upsert({
            indexName: testIndexName,
            vectors: [[0.5, 0, 0.25, 0]],
            metadata: [{ label: 'a' }],
          });

          const results = await sparseVectorDB.query({
            indexName: testIndexName,
            filter: { label: 'a' },
            includeVector: true,
          });

          expect(results[0]?.vector).toEqual([0.5, 0, 0.25, 0]);
        });

        it('should upsert and query sparsevec vectors', async () => {
          if (!sparsevecSupported) {
            console.log('Skipping test: sparsevec requires pgvector >= 0.7.0');
            return;
          }

          await sparseVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 10,
            metric: 'cosine',
            indexConfig: { type: 'hnsw', hnsw: { m: 16, efConstruction: 64 } },
            vectorType: 'sparsevec',
          });

          // Sparse vectors: mostly zeros with a few non-zero values
          const ids = await sparseVectorDB.upsert({
            indexName: testIndexName,
            vectors: [
              [0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0.3], // sparse: indices 1 and 10
              [0, 0, 0.8, 0, 0, 0, 0, 0, 0, 0], // sparse: index 3
              [0, 0, 0, 0, 0, 0, 0, 0, 0, 0.1], // sparse: index 10
            ],
            metadata: [{ label: 'a' }, { label: 'b' }, { label: 'c' }],
          });

          expect(ids).toHaveLength(3);

          // Query with a vector similar to the first one
          const results = await sparseVectorDB.query({
            indexName: testIndexName,
            queryVector: [0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0.3],
            topK: 3,
          });

          expect(results.length).toBeGreaterThan(0);
          // The exact match should score highest
          expect(results[0]?.metadata?.label).toBe('a');
          expect(results[0]?.score).toBeCloseTo(1, 3);
        });

        it('should return sparsevec vector when includeVector is true', async () => {
          if (!sparsevecSupported) {
            console.log('Skipping test: sparsevec requires pgvector >= 0.7.0');
            return;
          }

          await sparseVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 5,
            metric: 'cosine',
            indexConfig: { type: 'hnsw', hnsw: { m: 16, efConstruction: 64 } },
            vectorType: 'sparsevec',
          });

          await sparseVectorDB.upsert({
            indexName: testIndexName,
            vectors: [[0.5, 0, 0.2, 0, 0]],
            metadata: [{ test: true }],
          });

          const results = await sparseVectorDB.query({
            indexName: testIndexName,
            queryVector: [0.5, 0, 0.2, 0, 0],
            topK: 1,
            includeVector: true,
          });

          expect(results[0]?.vector).toEqual([0.5, 0, 0.2, 0, 0]);
        });

        it('should default to HNSW index when no config provided', async () => {
          if (!sparsevecSupported) {
            console.log('Skipping test: sparsevec requires pgvector >= 0.7.0');
            return;
          }

          // No indexConfig — should auto-default to HNSW (not IVFFlat)
          await sparseVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 10,
            metric: 'cosine',
            vectorType: 'sparsevec',
          });

          const stats = await sparseVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats.type).toBe('hnsw');
          expect(stats.vectorType).toBe('sparsevec');
        });

        it('should reject IVFFlat index for sparsevec', async () => {
          if (!sparsevecSupported) {
            console.log('Skipping test: sparsevec requires pgvector >= 0.7.0');
            return;
          }

          await expect(
            sparseVectorDB.createIndex({
              indexName: testIndexName,
              dimension: 10,
              metric: 'cosine',
              indexConfig: { type: 'ivfflat' },
              vectorType: 'sparsevec',
            }),
          ).rejects.toThrow(/IVFFlat indexes do not support sparsevec/);
        });
      });
    });

    // Tests for operator class generation for new types (Issue #11035)
    describe('getVectorOps for bit and sparsevec types', () => {
      const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
      let db: PgVector;

      beforeAll(async () => {
        db = new PgVector({
          connectionString,
          id: 'pg-vector-ops-test',
        });
      });

      afterAll(async () => {
        await db.disconnect();
      });

      // --- operatorClass ---
      it('should return bit_hamming_ops for bit type with cosine metric', () => {
        expect(db['getVectorOps']('bit', 'cosine').operatorClass).toBe('bit_hamming_ops');
      });

      it('should return bit_jaccard_ops for bit type with jaccard metric', () => {
        expect(db['getVectorOps']('bit', 'jaccard').operatorClass).toBe('bit_jaccard_ops');
      });

      it('should return bit_hamming_ops for bit type with hamming metric', () => {
        expect(db['getVectorOps']('bit', 'hamming').operatorClass).toBe('bit_hamming_ops');
      });

      it('should return correct operator class for sparsevec types', () => {
        expect(db['getVectorOps']('sparsevec', 'cosine').operatorClass).toBe('sparsevec_cosine_ops');
        expect(db['getVectorOps']('sparsevec', 'euclidean').operatorClass).toBe('sparsevec_l2_ops');
        expect(db['getVectorOps']('sparsevec', 'dotproduct').operatorClass).toBe('sparsevec_ip_ops');
      });

      it('should return correct operator class for vector type', () => {
        expect(db['getVectorOps']('vector', 'cosine').operatorClass).toBe('vector_cosine_ops');
        expect(db['getVectorOps']('vector', 'euclidean').operatorClass).toBe('vector_l2_ops');
        expect(db['getVectorOps']('vector', 'dotproduct').operatorClass).toBe('vector_ip_ops');
      });

      it('should return correct operator class for halfvec type', () => {
        expect(db['getVectorOps']('halfvec', 'cosine').operatorClass).toBe('halfvec_cosine_ops');
        expect(db['getVectorOps']('halfvec', 'euclidean').operatorClass).toBe('halfvec_l2_ops');
        expect(db['getVectorOps']('halfvec', 'dotproduct').operatorClass).toBe('halfvec_ip_ops');
      });

      // --- distanceOperator ---
      it('should return hamming operator for bit type with standard metrics', () => {
        expect(db['getVectorOps']('bit', 'cosine').distanceOperator).toBe('<~>');
        expect(db['getVectorOps']('bit', 'euclidean').distanceOperator).toBe('<~>');
        expect(db['getVectorOps']('bit', 'dotproduct').distanceOperator).toBe('<~>');
      });

      it('should return jaccard operator for bit type with jaccard metric', () => {
        expect(db['getVectorOps']('bit', 'jaccard').distanceOperator).toBe('<%>');
      });

      it('should return hamming operator for bit type with hamming metric', () => {
        expect(db['getVectorOps']('bit', 'hamming').distanceOperator).toBe('<~>');
      });

      it('should return correct distance operators for sparsevec', () => {
        expect(db['getVectorOps']('sparsevec', 'cosine').distanceOperator).toBe('<=>');
        expect(db['getVectorOps']('sparsevec', 'euclidean').distanceOperator).toBe('<->');
        expect(db['getVectorOps']('sparsevec', 'dotproduct').distanceOperator).toBe('<#>');
      });

      it('should return standard operators for vector/halfvec types', () => {
        expect(db['getVectorOps']('vector', 'cosine').distanceOperator).toBe('<=>');
        expect(db['getVectorOps']('vector', 'euclidean').distanceOperator).toBe('<->');
        expect(db['getVectorOps']('vector', 'dotproduct').distanceOperator).toBe('<#>');
        expect(db['getVectorOps']('halfvec', 'cosine').distanceOperator).toBe('<=>');
      });

      // --- formatVector ---
      it('should format bit vectors as binary string', () => {
        expect(db['getVectorOps']('bit', 'cosine').formatVector([1, 0, 1, 1, 0])).toBe('10110');
        expect(db['getVectorOps']('bit', 'cosine').formatVector([0, 0, 0, 0])).toBe('0000');
        expect(db['getVectorOps']('bit', 'cosine').formatVector([1, 1, 1, 1])).toBe('1111');
      });

      it('should format sparsevec as sparse representation', () => {
        expect(db['getVectorOps']('sparsevec', 'cosine').formatVector([0.5, 0, 0.2, 0, 0])).toBe('{1:0.5,3:0.2}/5');
      });

      it('should handle all-zero sparsevec', () => {
        expect(db['getVectorOps']('sparsevec', 'cosine').formatVector([0, 0, 0])).toBe('{}/3');
      });

      it('should use provided dimension for sparsevec', () => {
        expect(db['getVectorOps']('sparsevec', 'cosine').formatVector([0.5, 0, 0.2], 100)).toBe('{1:0.5,3:0.2}/100');
      });

      it('should format vector/halfvec as JSON array', () => {
        expect(db['getVectorOps']('vector', 'cosine').formatVector([1, 2, 3])).toBe('[1,2,3]');
        expect(db['getVectorOps']('halfvec', 'cosine').formatVector([1.5, 2.5])).toBe('[1.5,2.5]');
      });

      // --- parseEmbedding ---
      it('should parse bit embedding from binary string', () => {
        expect(db['getVectorOps']('bit', 'cosine').parseEmbedding('10110')).toEqual([1, 0, 1, 1, 0]);
        expect(db['getVectorOps']('bit', 'cosine').parseEmbedding('0000')).toEqual([0, 0, 0, 0]);
      });

      it('should parse sparsevec embedding', () => {
        expect(db['getVectorOps']('sparsevec', 'cosine').parseEmbedding('{1:0.5,3:0.2}/5')).toEqual([
          0.5, 0, 0.2, 0, 0,
        ]);
      });

      it('should parse empty sparsevec', () => {
        expect(db['getVectorOps']('sparsevec', 'cosine').parseEmbedding('{}/3')).toEqual([0, 0, 0]);
      });

      it('should parse vector/halfvec as JSON', () => {
        expect(db['getVectorOps']('vector', 'cosine').parseEmbedding('[1,2,3]')).toEqual([1, 2, 3]);
        expect(db['getVectorOps']('halfvec', 'cosine').parseEmbedding('[1.5,2.5]')).toEqual([1.5, 2.5]);
      });

      // --- scoreExpr ---
      it('should generate jaccard score expression for bit type', () => {
        expect(db['getVectorOps']('bit', 'jaccard').scoreExpr('distance')).toBe('1 - (distance)');
      });

      it('should generate hamming score expression for bit type', () => {
        expect(db['getVectorOps']('bit', 'hamming').scoreExpr('distance')).toBe(
          '1 - ((distance)::float / bit_length(embedding))',
        );
      });

      it('should generate hamming score expression for bit type with cosine metric fallback', () => {
        // cosine on bit still uses hamming score normalization
        expect(db['getVectorOps']('bit', 'cosine').scoreExpr('distance')).toBe(
          '1 - ((distance)::float / bit_length(embedding))',
        );
      });
    });

    // Tests for validation logic (Issue #11035)
    describe('Validation for bit and sparsevec constraints', () => {
      const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
      let validationDB: PgVector;

      beforeAll(async () => {
        validationDB = new PgVector({
          connectionString,
          id: 'pg-vector-validation-test',
        });
      });

      afterAll(async () => {
        await validationDB.disconnect();
      });

      it('should reject bit vectors exceeding 64,000 dimensions', async () => {
        await expect(
          validationDB.createIndex({
            indexName: 'test_bit_dim_limit',
            dimension: 65000,
            metric: 'cosine',
            vectorType: 'bit',
          }),
        ).rejects.toThrow('bit vectors support up to 64,000 dimensions for indexes');
      });

      it('should reject hamming metric with non-bit vectorType', async () => {
        await expect(
          validationDB.createIndex({
            indexName: 'test_hamming_vector',
            dimension: 3,
            metric: 'hamming',
            vectorType: 'vector',
          }),
        ).rejects.toThrow("hamming metric is only valid with vectorType 'bit'");
      });

      it('should reject jaccard metric with non-bit vectorType', async () => {
        await expect(
          validationDB.createIndex({
            indexName: 'test_jaccard_vector',
            dimension: 3,
            metric: 'jaccard',
            vectorType: 'vector',
          }),
        ).rejects.toThrow("jaccard metric is only valid with vectorType 'bit'");
      });

      it('should reject IVFFlat with bit + jaccard', async () => {
        await expect(
          validationDB.createIndex({
            indexName: 'test_bit_jaccard_ivfflat',
            dimension: 64,
            metric: 'jaccard',
            vectorType: 'bit',
            indexConfig: { type: 'ivfflat' },
          }),
        ).rejects.toThrow('IVFFlat indexes do not support Jaccard distance for bit vectors');
      });

      it('should normalize bit metric to hamming when not explicitly set', async () => {
        // When vectorType is 'bit' and metric is 'cosine' (the default), it should
        // be normalized to 'hamming'. We verify this by checking that createIndex
        // does NOT throw 'hamming metric is only valid with vectorType bit' —
        // which would only happen if 'cosine' leaked through as-is to a non-bit path.
        // Instead it may throw a pgvector version error, which is fine.
        try {
          await validationDB.createIndex({
            indexName: 'test_bit_default_metric',
            dimension: 64,
            vectorType: 'bit',
            // metric not specified — defaults to 'cosine', should be normalized to 'hamming'
          });
          const stats = await validationDB.describeIndex({ indexName: 'test_bit_default_metric' });
          expect(stats.metric).toBe('hamming');
          await validationDB.deleteIndex({ indexName: 'test_bit_default_metric' });
        } catch (error: any) {
          // Acceptable errors: pgvector version or connection errors, but NOT metric validation
          expect(error.message).not.toContain('cosine metric is only valid');
          expect(error.message).not.toContain('hamming metric is only valid');
        }
      });

      it('should allow bit vectors within dimension limit', async () => {
        // This should not throw a dimension validation error
        // (may throw a pgvector version error if < 0.7.0, which is fine)
        try {
          await validationDB.createIndex({
            indexName: 'test_bit_valid_dim',
            dimension: 64,
            metric: 'hamming',
            vectorType: 'bit',
          });
          // Clean up if it succeeded
          await validationDB.deleteIndex({ indexName: 'test_bit_valid_dim' });
        } catch (error: any) {
          // Should not be a dimension error
          expect(error.message).not.toContain('64,000 dimensions');
        }
      });
    });

    describe('Schema Support', () => {
      const customSchema = 'mastraTest';
      let vectorDB: PgVector;
      let customSchemaVectorDB: PgVector;

      beforeAll(async () => {
        // Initialize default vectorDB first
        vectorDB = new PgVector({ connectionString, id: 'pg-vector-custom-schema-default' });

        // Create schema using the default vectorDB connection
        const client = await vectorDB['pool'].connect();
        try {
          await client.query(`CREATE SCHEMA IF NOT EXISTS ${customSchema}`);
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }

        // Create another schema
        const anotherSchema = 'another_schema';
        const anotherSchemaClient = await vectorDB['pool'].connect();
        try {
          await anotherSchemaClient.query(`CREATE SCHEMA IF NOT EXISTS ${anotherSchema}`);
          await anotherSchemaClient.query('COMMIT');
        } catch (e) {
          await anotherSchemaClient.query('ROLLBACK');
          throw e;
        } finally {
          anotherSchemaClient.release();
        }

        // Now create the custom schema vectorDB instance
        customSchemaVectorDB = new PgVector({
          connectionString,
          schemaName: customSchema,
          id: 'pg-vector-custom-schema-test',
        });
      });

      afterAll(async () => {
        // Clean up test tables and schema
        try {
          await customSchemaVectorDB.deleteIndex({ indexName: 'schema_test_vectors' });
        } catch {
          // Ignore errors if index doesn't exist
        }

        // Drop schemas using the default vectorDB connection
        const client = await vectorDB['pool'].connect();
        try {
          await client.query(`DROP SCHEMA IF EXISTS ${customSchema} CASCADE`);
          await client.query(`DROP SCHEMA IF EXISTS another_schema CASCADE`);
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }

        // Disconnect in reverse order
        await customSchemaVectorDB.disconnect();
        await vectorDB.disconnect();
      });

      describe('Schema Operations', () => {
        const testIndexName = 'schema_test_vectors';

        beforeEach(async () => {
          // Clean up any existing indexes
          try {
            await customSchemaVectorDB.deleteIndex({ indexName: testIndexName });
          } catch {
            // Ignore if doesn't exist
          }
          try {
            await vectorDB.deleteIndex({ indexName: testIndexName });
          } catch {
            // Ignore if doesn't exist
          }
        });

        afterEach(async () => {
          // Clean up indexes after each test
          try {
            await customSchemaVectorDB.deleteIndex({ indexName: testIndexName });
          } catch {
            // Ignore if doesn't exist
          }
          try {
            await vectorDB.deleteIndex({ indexName: testIndexName });
          } catch {
            // Ignore if doesn't exist
          }

          // Ensure vector extension is back in public schema for other tests
          const client = await vectorDB.pool.connect();
          try {
            const result = await client.query(`
            SELECT n.nspname as schema_name
            FROM pg_extension e
            JOIN pg_namespace n ON e.extnamespace = n.oid
            WHERE e.extname = 'vector'
          `);

            if (result.rows.length > 0 && result.rows[0].schema_name !== 'public') {
              // Extension is not in public, move it back
              await client.query(`DROP EXTENSION IF EXISTS vector CASCADE`);
              await client.query(`CREATE EXTENSION vector`);
            }
          } catch {
            // Ignore errors, extension might not exist
          } finally {
            client.release();
          }
        });

        it('should create and query index in custom schema', async () => {
          // Create index in custom schema
          await customSchemaVectorDB.createIndex({ indexName: testIndexName, dimension: 3 });

          // Insert test vectors
          const vectors = [
            [1, 2, 3],
            [4, 5, 6],
          ];
          const metadata = [{ test: 'custom_schema_1' }, { test: 'custom_schema_2' }];
          await customSchemaVectorDB.upsert({ indexName: testIndexName, vectors, metadata });

          // Query and verify results
          const results = await customSchemaVectorDB.query({
            indexName: testIndexName,
            queryVector: [1, 2, 3],
            topK: 2,
          });
          expect(results).toHaveLength(2);
          expect(results[0]?.metadata?.test).toMatch(/custom_schema_/);

          // Verify table exists in correct schema
          const client = await customSchemaVectorDB['pool'].connect();
          try {
            const res = await client.query(
              `
            SELECT EXISTS (
              SELECT FROM information_schema.tables 
              WHERE table_schema = $1 
              AND table_name = $2
            )`,
              [customSchema, testIndexName],
            );
            expect(res.rows[0].exists).toBe(true);
          } finally {
            client.release();
          }
        });

        it('should describe index in custom schema', async () => {
          // Create index in custom schema
          await customSchemaVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 3,
            metric: 'dotproduct',
            indexConfig: { type: 'hnsw' },
          });
          // Insert a vector
          await customSchemaVectorDB.upsert({ indexName: testIndexName, vectors: [[1, 2, 3]] });
          // Describe the index
          const stats = await customSchemaVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats).toMatchObject({
            dimension: 3,
            metric: 'dotproduct',
            type: 'hnsw',
            count: 1,
          });
        });

        it('should allow same index name in different schemas', async () => {
          // Create same index name in both schemas
          await vectorDB.createIndex({ indexName: testIndexName, dimension: 3 });
          await customSchemaVectorDB.createIndex({ indexName: testIndexName, dimension: 3 });

          // Insert different test data in each schema
          await vectorDB.upsert({
            indexName: testIndexName,
            vectors: [[1, 2, 3]],
            metadata: [{ test: 'default_schema' }],
          });

          await customSchemaVectorDB.upsert({
            indexName: testIndexName,
            vectors: [[1, 2, 3]],
            metadata: [{ test: 'custom_schema' }],
          });

          // Query both schemas and verify different results
          const defaultResults = await vectorDB.query({
            indexName: testIndexName,
            queryVector: [1, 2, 3],
            topK: 1,
          });
          const customResults = await customSchemaVectorDB.query({
            indexName: testIndexName,
            queryVector: [1, 2, 3],
            topK: 1,
          });

          expect(defaultResults[0]?.metadata?.test).toBe('default_schema');
          expect(customResults[0]?.metadata?.test).toBe('custom_schema');
        });

        it('should maintain schema separation for all operations', async () => {
          // Create index in custom schema
          await customSchemaVectorDB.createIndex({ indexName: testIndexName, dimension: 3 });

          // Test index operations
          const stats = await customSchemaVectorDB.describeIndex({ indexName: testIndexName });
          expect(stats.dimension).toBe(3);

          // Test list operation
          const indexes = await customSchemaVectorDB.listIndexes();
          expect(indexes).toContain(testIndexName);

          // Test update operation
          const vectors = [[7, 8, 9]];
          const metadata = [{ test: 'updated_in_custom_schema' }];
          const [id] = await customSchemaVectorDB.upsert({
            indexName: testIndexName,
            vectors,
            metadata,
          });

          // Test delete operation
          await customSchemaVectorDB.deleteVector({ indexName: testIndexName, id: id! });

          // Verify deletion
          const results = await customSchemaVectorDB.query({
            indexName: testIndexName,
            queryVector: [7, 8, 9],
            topK: 1,
          });
          expect(results).toHaveLength(0);
        });

        it('should handle vector extension in public schema with custom table schema', async () => {
          // Ensure vector extension is in public schema
          const client = await vectorDB.pool.connect();
          await client.query(`CREATE SCHEMA IF NOT EXISTS ${customSchema}`);
          client.release();

          // This should not throw "type vector does not exist"
          await customSchemaVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 3,
          });

          // Verify it works with some data
          const testVectors = [
            [1, 2, 3],
            [4, 5, 6],
          ];
          const ids = await customSchemaVectorDB.upsert({
            indexName: testIndexName,
            vectors: testVectors,
          });

          expect(ids).toHaveLength(2);

          const results = await customSchemaVectorDB.query({
            indexName: testIndexName,
            queryVector: [1, 2, 3],
            topK: 1,
          });

          expect(results).toHaveLength(1);
          expect(results[0].score).toBeGreaterThan(0.99);
        });

        it('should handle vector extension in the same custom schema', async () => {
          const client = await vectorDB.pool.connect();

          // Create custom schema and install vector extension there
          await client.query(`CREATE SCHEMA IF NOT EXISTS ${customSchema}`);
          await client.query(`DROP EXTENSION IF EXISTS vector CASCADE`);
          await client.query(`CREATE EXTENSION vector SCHEMA ${customSchema}`);
          client.release();

          // Create a new PgVector instance to detect the new extension location
          const localSchemaVectorDB = new PgVector({
            connectionString,
            schemaName: customSchema,
            id: 'pg-vector-extension-same-schema-test',
          });

          try {
            // Should work with extension in same schema
            await localSchemaVectorDB.createIndex({
              indexName: testIndexName,
              dimension: 3,
            });

            const testVectors = [[7, 8, 9]];
            const ids = await localSchemaVectorDB.upsert({
              indexName: testIndexName,
              vectors: testVectors,
            });

            expect(ids).toHaveLength(1);
          } finally {
            // Clean up the local instance
            await localSchemaVectorDB.disconnect();
          }

          // Clean up - reinstall in public for other tests
          const cleanupClient = await vectorDB.pool.connect();
          await cleanupClient.query(`DROP EXTENSION IF EXISTS vector CASCADE`);
          await cleanupClient.query(`CREATE EXTENSION IF NOT EXISTS vector`);
          cleanupClient.release();
        });

        it('should handle vector extension in a different schema than tables', async () => {
          const client = await vectorDB.pool.connect();

          // Create two schemas
          await client.query(`CREATE SCHEMA IF NOT EXISTS another_schema`);
          await client.query(`CREATE SCHEMA IF NOT EXISTS ${customSchema}`);

          // Install vector extension in another_schema
          await client.query(`DROP EXTENSION IF EXISTS vector CASCADE`);
          await client.query(`CREATE EXTENSION vector SCHEMA another_schema`);
          client.release();

          // Create a new PgVector instance to detect the new extension location
          const localSchemaVectorDB = new PgVector({
            connectionString,
            schemaName: customSchema,
            id: 'pg-vector-extension-different-schema-test',
          });

          try {
            // Should detect and use vector extension from another_schema
            await localSchemaVectorDB.createIndex({
              indexName: testIndexName,
              dimension: 3,
            });

            const testVectors = [[10, 11, 12]];
            const ids = await localSchemaVectorDB.upsert({
              indexName: testIndexName,
              vectors: testVectors,
            });

            expect(ids).toHaveLength(1);
          } finally {
            // Clean up the local instance
            await localSchemaVectorDB.disconnect();
          }

          // Clean up - reinstall in public for other tests
          const cleanupClient = await vectorDB.pool.connect();
          await cleanupClient.query(`DROP EXTENSION IF EXISTS vector CASCADE`);
          await cleanupClient.query(`CREATE EXTENSION IF NOT EXISTS vector`);
          cleanupClient.release();
        });

        it('should detect existing vector extension without trying to reinstall', async () => {
          const client = await vectorDB.pool.connect();

          // Ensure vector is installed in public
          await client.query(`DROP EXTENSION IF EXISTS vector CASCADE`);
          await client.query(`CREATE EXTENSION IF NOT EXISTS vector`);
          await client.query(`CREATE SCHEMA IF NOT EXISTS ${customSchema}`);

          // Verify extension exists
          const result = await client.query(`
          SELECT EXISTS (
            SELECT 1 FROM pg_extension WHERE extname = 'vector'
          ) as exists
        `);
          expect(result.rows[0].exists).toBe(true);

          client.release();

          // Create index should work without errors since extension exists
          await customSchemaVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 3,
          });

          // Verify the index was created successfully
          const indexes = await customSchemaVectorDB.listIndexes();
          expect(indexes).toContain(testIndexName);
        });

        it('should handle update operations with custom schema and qualified vector type', async () => {
          const client = await vectorDB.pool.connect();
          await client.query(`CREATE SCHEMA IF NOT EXISTS ${customSchema}`);
          client.release();

          await customSchemaVectorDB.createIndex({
            indexName: testIndexName,
            dimension: 3,
          });

          // Insert initial vector
          const [id] = await customSchemaVectorDB.upsert({
            indexName: testIndexName,
            vectors: [[1, 2, 3]],
            metadata: [{ original: true }],
          });

          // Update the vector
          await customSchemaVectorDB.updateVector({
            indexName: testIndexName,
            id,
            update: {
              vector: [4, 5, 6],
              metadata: { updated: true },
            },
          });

          // Query and verify update
          const results = await customSchemaVectorDB.query({
            indexName: testIndexName,
            queryVector: [4, 5, 6],
            topK: 1,
            includeVector: true,
          });

          expect(results[0].id).toBe(id);
          expect(results[0].vector).toEqual([4, 5, 6]);
          expect(results[0].metadata).toEqual({ updated: true });
        });
      });
    });

    describe('Permission Handling', () => {
      const schemaRestrictedUser = 'mastra_schema_restricted';
      const vectorRestrictedUser = 'mastra_vector_restricted';
      const restrictedPassword = 'test123';
      const testSchema = 'test_schema';

      const getConnectionString = (username: string) =>
        connectionString.replace(/(postgresql:\/\/)[^:]+:[^@]+@/, `$1${username}:${restrictedPassword}@`);

      beforeAll(async () => {
        // First ensure the test schema doesn't exist from previous runs
        const adminClient = await new pg.Pool({ connectionString }).connect();
        try {
          await adminClient.query('BEGIN');

          // Drop the test schema if it exists from previous runs
          await adminClient.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE`);

          // Create schema restricted user with minimal permissions
          await adminClient.query(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${schemaRestrictedUser}') THEN
              CREATE USER ${schemaRestrictedUser} WITH PASSWORD '${restrictedPassword}' NOCREATEDB;
            END IF;
          END
          $$;
        `);

          // Grant only connect and usage to schema restricted user
          await adminClient.query(`
          REVOKE ALL ON DATABASE ${connectionString.split('/').pop()} FROM ${schemaRestrictedUser};
          GRANT CONNECT ON DATABASE ${connectionString.split('/').pop()} TO ${schemaRestrictedUser};
          REVOKE ALL ON SCHEMA public FROM ${schemaRestrictedUser};
          GRANT USAGE ON SCHEMA public TO ${schemaRestrictedUser};
        `);

          // Create vector restricted user with table creation permissions
          await adminClient.query(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${vectorRestrictedUser}') THEN
              CREATE USER ${vectorRestrictedUser} WITH PASSWORD '${restrictedPassword}' NOCREATEDB;
            END IF;
          END
          $$;
        `);

          // Grant connect, usage, and create to vector restricted user
          await adminClient.query(`
          REVOKE ALL ON DATABASE ${connectionString.split('/').pop()} FROM ${vectorRestrictedUser};
          GRANT CONNECT ON DATABASE ${connectionString.split('/').pop()} TO ${vectorRestrictedUser};
          REVOKE ALL ON SCHEMA public FROM ${vectorRestrictedUser};
          GRANT USAGE, CREATE ON SCHEMA public TO ${vectorRestrictedUser};
        `);

          await adminClient.query('COMMIT');
        } catch (e) {
          await adminClient.query('ROLLBACK');
          throw e;
        } finally {
          adminClient.release();
        }
      });

      afterAll(async () => {
        // Clean up test users and any objects they own
        const adminClient = await new pg.Pool({ connectionString }).connect();
        try {
          await adminClient.query('BEGIN');

          // Helper function to drop user and their objects
          const dropUser = async username => {
            // First revoke all possible privileges and reassign objects
            await adminClient.query(
              `
            -- Handle object ownership (CASCADE is critical here)
            REASSIGN OWNED BY ${username} TO postgres;
            DROP OWNED BY ${username} CASCADE;

            -- Finally drop the user
            DROP ROLE ${username};
            `,
            );
          };

          // Drop both users
          await dropUser(vectorRestrictedUser);
          await dropUser(schemaRestrictedUser);

          await adminClient.query('COMMIT');
        } catch (e) {
          await adminClient.query('ROLLBACK');
          throw e;
        } finally {
          adminClient.release();
        }
      });

      describe('Schema Creation', () => {
        beforeEach(async () => {
          // Ensure schema doesn't exist before each test
          const adminClient = await new pg.Pool({ connectionString }).connect();
          try {
            await adminClient.query('BEGIN');
            await adminClient.query(`DROP SCHEMA IF EXISTS ${testSchema} CASCADE`);
            await adminClient.query('COMMIT');
          } catch (e) {
            await adminClient.query('ROLLBACK');
            throw e;
          } finally {
            adminClient.release();
          }
        });

        it('should fail when user lacks CREATE privilege', async () => {
          const restrictedDB = new PgVector({
            connectionString: getConnectionString(schemaRestrictedUser),
            schemaName: testSchema,
            id: 'pg-vector-schema-restricted-test',
          });

          // Test schema creation directly by accessing private method
          await expect(async () => {
            const client = await restrictedDB['pool'].connect();
            try {
              await restrictedDB['setupSchema'](client);
            } finally {
              client.release();
            }
          }).rejects.toThrow(
            `Unable to create schema "${testSchema}". This requires CREATE privilege on the database.`,
          );

          // Verify schema was not created
          const adminClient = await new pg.Pool({ connectionString }).connect();
          try {
            const res = await adminClient.query(
              `SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1)`,
              [testSchema],
            );
            expect(res.rows[0].exists).toBe(false);
          } finally {
            adminClient.release();
          }

          await restrictedDB.disconnect();
        });

        it('should fail with schema creation error when creating index', async () => {
          const restrictedDB = new PgVector({
            connectionString: getConnectionString(schemaRestrictedUser),
            schemaName: testSchema,
            id: 'pg-vector-schema-restricted-create-index-test',
          });

          // This should fail with the schema creation error
          await expect(async () => {
            await restrictedDB.createIndex({ indexName: 'test', dimension: 3 });
          }).rejects.toThrow(
            `Unable to create schema "${testSchema}". This requires CREATE privilege on the database.`,
          );

          // Verify schema was not created
          const adminClient = await new pg.Pool({ connectionString }).connect();
          try {
            const res = await adminClient.query(
              `SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1)`,
              [testSchema],
            );
            expect(res.rows[0].exists).toBe(false);
          } finally {
            adminClient.release();
          }

          await restrictedDB.disconnect();
        });
      });

      describe('Vector Extension', () => {
        beforeEach(async () => {
          // Create test table and grant necessary permissions
          const adminClient = await new pg.Pool({ connectionString }).connect();
          try {
            await adminClient.query('BEGIN');

            // First install vector extension
            await adminClient.query('CREATE EXTENSION IF NOT EXISTS vector');

            // Drop existing table if any
            await adminClient.query('DROP TABLE IF EXISTS test CASCADE');

            // Create test table as admin
            await adminClient.query('CREATE TABLE IF NOT EXISTS test (id SERIAL PRIMARY KEY, embedding vector(3))');

            // Grant ALL permissions including index creation
            await adminClient.query(`
            GRANT ALL ON TABLE test TO ${vectorRestrictedUser};
            GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${vectorRestrictedUser};
            ALTER TABLE test OWNER TO ${vectorRestrictedUser};
          `);

            await adminClient.query('COMMIT');
          } catch (e) {
            await adminClient.query('ROLLBACK');
            throw e;
          } finally {
            adminClient.release();
          }
        });

        afterEach(async () => {
          // Clean up test table
          const adminClient = await new pg.Pool({ connectionString }).connect();
          try {
            await adminClient.query('BEGIN');
            await adminClient.query('DROP TABLE IF EXISTS test CASCADE');
            await adminClient.query('COMMIT');
          } catch (e) {
            await adminClient.query('ROLLBACK');
            throw e;
          } finally {
            adminClient.release();
          }
        });

        it('should handle lack of superuser privileges gracefully', async () => {
          // First ensure vector extension is not installed
          const adminClient = await new pg.Pool({ connectionString }).connect();
          try {
            await adminClient.query('DROP EXTENSION IF EXISTS vector CASCADE');
          } finally {
            adminClient.release();
          }

          const restrictedDB = new PgVector({
            connectionString: getConnectionString(vectorRestrictedUser),
            id: 'pg-vector-no-superuser-test',
          });

          try {
            const warnSpy = vi.spyOn(restrictedDB['logger'], 'warn');

            // Try to create index which will trigger vector extension installation attempt
            await expect(restrictedDB.createIndex({ indexName: 'test', dimension: 3 })).rejects.toThrow();

            expect(warnSpy).toHaveBeenCalledWith(
              expect.stringContaining('Could not install vector extension. This requires superuser privileges'),
              expect.objectContaining({ error: expect.any(Error) }),
            );

            warnSpy.mockRestore();
          } finally {
            // Ensure we wait for any pending operations before disconnecting
            await new Promise(resolve => setTimeout(resolve, 100));
            await restrictedDB.disconnect();
          }
        });

        it('should continue if vector extension is already installed', async () => {
          const restrictedDB = new PgVector({
            connectionString: getConnectionString(vectorRestrictedUser),
            id: 'pg-vector-extension-already-installed-test',
          });

          try {
            const infoSpy = vi.spyOn(restrictedDB['logger'], 'info');

            await restrictedDB.createIndex({ indexName: 'test', dimension: 3 });

            // The new code logs that it found the extension in a schema
            expect(infoSpy).toHaveBeenCalledWith(
              expect.stringMatching(/Vector extension (already installed|found) in schema:/),
            );

            infoSpy.mockRestore();
          } finally {
            // Ensure we wait for any pending operations before disconnecting
            await new Promise(resolve => setTimeout(resolve, 100));
            await restrictedDB.disconnect();
          }
        });
      });
    });
  });

  // --- Validation tests ---
  describe('Validation', () => {
    const customSchema = 'custom_schema';
    const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
    describe('Connection String Config', () => {
      it('throws if connectionString is empty', () => {
        expect(() => new PgVector({ id: 'test-vector', connectionString: '' })).toThrow(
          /connectionString must be provided and cannot be empty/,
        );
      });
      it('does not throw on non-empty connection string', () => {
        expect(() => new PgVector({ connectionString, id: 'pg-vector-validation-test' })).not.toThrow();
      });
    });

    describe('TCP Host Config', () => {
      const validConfig = {
        id: 'test-vector',
        host: 'localhost',
        port: 5434,
        database: 'mastra',
        user: 'postgres',
        password: 'postgres',
      };

      it('throws if host is missing or empty', () => {
        expect(() => new PgVector({ ...validConfig, host: '' })).toThrow(/host must be provided and cannot be empty/);
        const { host, ...rest } = validConfig;
        expect(() => new PgVector(rest as any)).toThrow(/invalid config/);
      });

      it('throws if database is missing or empty', () => {
        expect(() => new PgVector({ ...validConfig, database: '' })).toThrow(
          /database must be provided and cannot be empty/,
        );
        const { database, ...rest } = validConfig;
        expect(() => new PgVector(rest as any)).toThrow(/invalid config/);
      });

      it('throws if user is missing or empty', () => {
        expect(() => new PgVector({ ...validConfig, user: '' })).toThrow(/user must be provided and cannot be empty/);
        const { user, ...rest } = validConfig;
        expect(() => new PgVector(rest as any)).toThrow(/invalid config/);
      });

      it('throws if password is missing or empty', () => {
        expect(() => new PgVector({ ...validConfig, password: '' })).toThrow(
          /password must be provided and cannot be empty/,
        );
        const { password, ...rest } = validConfig;
        expect(() => new PgVector(rest as any)).toThrow(/invalid config/);
      });

      it('does not throw on valid host config', () => {
        expect(() => new PgVector({ ...validConfig, id: 'pg-vector-host-config-validation-test' })).not.toThrow();
      });
    });

    describe('Cloud SQL Connector Config', () => {
      it('accepts config with stream property (Cloud SQL connector)', () => {
        const connectorConfig = {
          user: 'test-user',
          database: 'test-db',
          ssl: { rejectUnauthorized: false },
          stream: () => ({}),
          id: 'pg-vector-cloud-sql-connector-test',
        };
        expect(() => new PgVector(connectorConfig as any)).not.toThrow();
      });

      it('accepts config with password function (IAM auth)', () => {
        const iamConfig = {
          user: 'test-user',
          database: 'test-db',
          host: 'localhost',
          port: 5432,
          password: () => Promise.resolve('dynamic-token'),
          ssl: { rejectUnauthorized: false },
          id: 'pg-vector-iam-auth-test',
        };
        expect(() => new PgVector(iamConfig as any)).not.toThrow();
      });

      it('accepts generic pg ClientConfig', () => {
        const clientConfig = {
          user: 'test-user',
          database: 'test-db',
          application_name: 'test-app',
          ssl: { rejectUnauthorized: false },
          stream: () => ({}),
          id: 'pg-vector-client-config-test',
        };
        expect(() => new PgVector(clientConfig as any)).not.toThrow();
      });
    });

    describe('SSL Configuration', () => {
      it('accepts connectionString with ssl: true', () => {
        expect(() => new PgVector({ connectionString, ssl: true, id: 'pg-vector-ssl-true-test' })).not.toThrow();
      });

      it('accepts connectionString with ssl object', () => {
        expect(
          () =>
            new PgVector({
              connectionString,
              ssl: { rejectUnauthorized: false },
              id: 'pg-vector-ssl-object-test',
            }),
        ).not.toThrow();
      });

      it('accepts host config with ssl: true', () => {
        const config = {
          host: 'localhost',
          port: 5434,
          database: 'mastra',
          user: 'postgres',
          password: 'postgres',
          ssl: true,
          id: 'pg-vector-host-ssl-true-test',
        };
        expect(() => new PgVector(config)).not.toThrow();
      });

      it('accepts host config with ssl object', () => {
        const config = {
          host: 'localhost',
          port: 5434,
          database: 'mastra',
          user: 'postgres',
          password: 'postgres',
          ssl: { rejectUnauthorized: false },
          id: 'pg-vector-host-ssl-object-test',
        };
        expect(() => new PgVector(config)).not.toThrow();
      });
    });

    describe('Pool Options', () => {
      it('accepts pgPoolOptions with connectionString', () => {
        const config = {
          connectionString,
          pgPoolOptions: {
            max: 30,
            idleTimeoutMillis: 60000,
            connectionTimeoutMillis: 5000,
          },
          id: 'pg-vector-pool-options-connection-string-test',
        };
        expect(() => new PgVector(config)).not.toThrow();
      });

      it('accepts pgPoolOptions with host config', () => {
        const config = {
          host: 'localhost',
          port: 5434,
          database: 'mastra',
          user: 'postgres',
          password: 'postgres',
          pgPoolOptions: {
            max: 30,
            idleTimeoutMillis: 60000,
          },
          id: 'pg-vector-pool-options-host-config-test',
        };
        expect(() => new PgVector(config)).not.toThrow();
      });

      it('accepts max and idleTimeoutMillis directly', () => {
        const config = {
          connectionString,
          max: 30,
          idleTimeoutMillis: 60000,
          id: 'pg-vector-pool-options-direct-test',
        };
        expect(() => new PgVector(config)).not.toThrow();
      });
    });

    describe('PoolConfig Custom Options', () => {
      it('should apply custom values to properties with default values', async () => {
        const db = new PgVector({
          connectionString,
          pgPoolOptions: {
            max: 5,
            idleTimeoutMillis: 10000,
            connectionTimeoutMillis: 1000,
          },
          id: 'pg-vector-pool-custom-values-test',
        });

        expect(db['pool'].options.max).toBe(5);
        expect(db['pool'].options.idleTimeoutMillis).toBe(10000);
        expect(db['pool'].options.connectionTimeoutMillis).toBe(1000);
      });

      it('should pass properties with no default values', async () => {
        const db = new PgVector({
          connectionString,
          pgPoolOptions: {
            ssl: false,
          },
          id: 'pg-vector-pool-no-defaults-test',
        });

        expect(db['pool'].options.ssl).toBe(false);
      });
      it('should keep default values when custom values are added', async () => {
        const db = new PgVector({
          connectionString,
          pgPoolOptions: {
            ssl: false,
          },
          id: 'pg-vector-pool-keep-defaults-test',
        });

        expect(db['pool'].options.max).toBe(20);
        expect(db['pool'].options.idleTimeoutMillis).toBe(30000);
        expect(db['pool'].options.connectionTimeoutMillis).toBe(2000);
        expect(db['pool'].options.ssl).toBe(false);
      });
    });

    describe('Schema Configuration', () => {
      it('accepts schemaName with connectionString', () => {
        expect(
          () =>
            new PgVector({
              connectionString,
              schemaName: 'custom_schema',
              id: 'pg-vector-schema-connection-string-test',
            }),
        ).not.toThrow();
      });

      it('accepts schemaName with host config', () => {
        const config = {
          host: 'localhost',
          port: 5434,
          database: 'mastra',
          user: 'postgres',
          password: 'postgres',
          schemaName: 'custom_schema',
          id: 'pg-vector-schema-host-config-test',
        };
        expect(() => new PgVector(config)).not.toThrow();
      });
    });

    describe('Invalid Config', () => {
      it('throws on invalid config (missing required fields)', () => {
        expect(() => new PgVector({ user: 'test' } as any)).toThrow(/id must be provided and cannot be empty/);
      });

      it('throws on completely empty config', () => {
        expect(() => new PgVector({} as any)).toThrow(/id must be provided and cannot be empty/);
      });
    });

    describe('PgVectorConfig Support', () => {
      it('should accept PgVectorConfig with connectionString', () => {
        const config: PgVectorConfig = {
          connectionString,
          schemaName: customSchema,
          max: 10,
          idleTimeoutMillis: 15000,
          id: 'pg-vector-config-connection-string-test',
        };
        const db = new PgVector(config);
        expect(db).toBeInstanceOf(PgVector);
      });

      it('should accept PgVectorConfig with individual connection parameters', () => {
        const config: PgVectorConfig = {
          host: 'localhost',
          port: 5434,
          database: 'mastra',
          user: 'postgres',
          password: 'postgres',
          schemaName: customSchema,
          max: 15,
          idleTimeoutMillis: 20000,
          id: 'pg-vector-config-individual-params-test',
        };
        const db = new PgVector(config);
        expect(db).toBeInstanceOf(PgVector);
      });

      it('should accept PgVectorConfig with SSL configuration', () => {
        const config: PgVectorConfig = {
          host: 'localhost',
          port: 5434,
          database: 'mastra',
          user: 'postgres',
          password: 'postgres',
          ssl: true,
          schemaName: customSchema,
          id: 'pg-vector-config-ssl-test',
        };
        const db = new PgVector(config);
        expect(db).toBeInstanceOf(PgVector);
      });

      it('should maintain backward compatibility with legacy config', () => {
        const legacyConfig = {
          connectionString,
          schemaName: customSchema,
          pgPoolOptions: {
            max: 5,
            idleTimeoutMillis: 10000,
          },
          id: 'pg-vector-legacy-config-test',
        };
        const db = new PgVector(legacyConfig);
        expect(db).toBeInstanceOf(PgVector);
      });

      it('should work with PgVectorConfig for actual database operations', async () => {
        const config: PgVectorConfig = {
          connectionString,
          schemaName: customSchema,
          max: 5,
          idleTimeoutMillis: 10000,
          id: 'pg-vector-config-db-ops-test',
        };
        const db = new PgVector(config);

        try {
          // Test basic operations
          await db.createIndex({
            indexName: 'postgres_config_test',
            dimension: 3,
            metric: 'cosine',
          });

          await db.upsert({
            indexName: 'postgres_config_test',
            vectors: [[1, 2, 3]],
            metadata: [{ test: 'postgres_config' }],
          });

          const results = await db.query({
            indexName: 'postgres_config_test',
            queryVector: [1, 2, 3],
            topK: 1,
          });

          expect(results).toHaveLength(1);
          expect(results[0].metadata).toEqual({ test: 'postgres_config' });

          await db.deleteIndex({ indexName: 'postgres_config_test' });
        } finally {
          await db.disconnect();
        }
      });
    });
  });

  // Batched multi-row upsert (Issue #17393)
  describe('Batched upsert', () => {
    const batchIndexName = 'test_batched_upsert';
    const dimension = 8;

    const makeVector = (seed: number) =>
      Array.from({ length: dimension }, (_, i) => (i === 0 ? 1 : i === 1 ? seed / 128 : 0));

    beforeEach(async () => {
      await vectorDB.createIndex({ indexName: batchIndexName, dimension });
    });

    afterEach(async () => {
      await vectorDB.deleteIndex({ indexName: batchIndexName });
    });

    it('should insert a multi-vector batch in a single statement and preserve id order', async () => {
      const count = 100;
      const vectors = Array.from({ length: count }, (_, i) => makeVector(i));
      const metadata = Array.from({ length: count }, (_, i) => ({ idx: i }));
      const ids = Array.from({ length: count }, (_, i) => `batch-${i}`);

      const executed: string[] = [];
      const patched: Array<{ client: any; originalQuery: any }> = [];
      const originalConnect = vectorDB.pool.connect.bind(vectorDB.pool);
      const connectSpy = vi.spyOn(vectorDB.pool, 'connect').mockImplementation(async () => {
        const client: any = await originalConnect();
        // Metadata and data queries can reuse the same pooled client on separate checkouts.
        if (patched.some(entry => entry.client === client)) return client;
        const originalQuery = client.query.bind(client);
        patched.push({ client, originalQuery });
        client.query = (...args: any[]) => {
          if (typeof args[0] === 'string') executed.push(args[0]);
          return originalQuery(...args);
        };
        return client;
      });

      let returnedIds: string[];
      try {
        returnedIds = await vectorDB.upsert({ indexName: batchIndexName, vectors, metadata, ids });
      } finally {
        connectSpy.mockRestore();
        for (const { client, originalQuery } of patched) {
          client.query = originalQuery;
        }
      }

      expect(returnedIds).toEqual(ids);
      expect(executed.filter(sql => sql.includes('INSERT INTO'))).toHaveLength(1);

      const results = await vectorDB.query({
        indexName: batchIndexName,
        queryVector: makeVector(3),
        topK: 1,
        includeVector: true,
      });
      expect(results[0]?.id).toBe('batch-3');
      expect(results[0]?.metadata).toEqual({ idx: 3 });
      expect(results[0]?.vector).toEqual(makeVector(3));
    });

    it('should default metadata to an empty object for batched vectors', async () => {
      const ids = await vectorDB.upsert({
        indexName: batchIndexName,
        vectors: [makeVector(0), makeVector(1)],
      });

      expect(ids).toHaveLength(2);

      const results = await vectorDB.query({ indexName: batchIndexName, queryVector: makeVector(1), topK: 1 });
      expect(results[0]?.metadata).toEqual({});
    });

    it('should update existing rows when a batch conflicts with stored ids', async () => {
      await vectorDB.upsert({
        indexName: batchIndexName,
        vectors: [makeVector(0), makeVector(1)],
        metadata: [{ v: 'old' }, { v: 'old' }],
        ids: ['a', 'b'],
      });

      await vectorDB.upsert({
        indexName: batchIndexName,
        vectors: [makeVector(2), makeVector(3)],
        metadata: [{ v: 'new' }, { v: 'new' }],
        ids: ['a', 'b'],
      });

      const results = await vectorDB.query({
        indexName: batchIndexName,
        queryVector: makeVector(2),
        topK: 2,
        includeVector: true,
      });
      expect(results).toHaveLength(2);
      expect(results.every(r => r.metadata?.v === 'new')).toBe(true);
      expect(results[0]?.id).toBe('a');
      expect(results[0]?.vector).toEqual(makeVector(2));
    });

    it('should keep last-write-wins semantics for duplicate ids within one call', async () => {
      const ids = await vectorDB.upsert({
        indexName: batchIndexName,
        vectors: [makeVector(0), makeVector(1)],
        metadata: [{ v: 'first' }, { v: 'second' }],
        ids: ['dup', 'dup'],
      });

      expect(ids).toEqual(['dup', 'dup']);

      const results = await vectorDB.query({
        indexName: batchIndexName,
        queryVector: makeVector(1),
        topK: 5,
        includeVector: true,
      });
      expect(results).toHaveLength(1);
      expect(results[0]?.metadata).toEqual({ v: 'second' });
      expect(results[0]?.vector).toEqual(makeVector(1));
    });

    it('should delete matching vectors and insert the batch atomically with deleteFilter', async () => {
      await vectorDB.upsert({
        indexName: batchIndexName,
        vectors: [makeVector(0), makeVector(1)],
        metadata: [{ doc: 'old' }, { doc: 'keep' }],
        ids: ['old-1', 'keep-1'],
      });

      await vectorDB.upsert({
        indexName: batchIndexName,
        vectors: [makeVector(2), makeVector(3)],
        metadata: [{ doc: 'new' }, { doc: 'new' }],
        ids: ['new-1', 'new-2'],
        deleteFilter: { doc: 'old' },
      });

      const results = await vectorDB.query({ indexName: batchIndexName, queryVector: makeVector(2), topK: 10 });
      expect(results.map(r => r.id).sort()).toEqual(['keep-1', 'new-1', 'new-2']);
    });

    it('should roll back the whole batch when one vector has the wrong dimension', async () => {
      await expect(
        vectorDB.upsert({
          indexName: batchIndexName,
          vectors: [makeVector(0), [1, 2, 3]],
          ids: ['good', 'bad'],
        }),
      ).rejects.toThrow(/dimension/i);

      const results = await vectorDB.query({ indexName: batchIndexName, queryVector: makeVector(0), topK: 10 });
      expect(results).toHaveLength(0);
    });
  });

  describe('PgVector JSON filter type safety', () => {
    // Regression coverage for https://github.com/mastra-ai/mastra/issues/31809.
    //
    // Scalar metadata filters used to be compared as text (`metadata->>'key'`), so the
    // JSON scalars `false`, `true`, `0` and `1` collided with the strings `'false'`,
    // `'true'`, `'0'` and `'1'`, and an explicit JSON `null` was indistinguishable from
    // a missing key. Each test seeds a dedicated index because the mutation cases are
    // destructive.
    type JsonFilter = NonNullable<Parameters<PgVector['query']>[0]['filter']>;

    const seedRows: Array<{ id: string; metadata: Record<string, any> }> = [
      { id: 'bool-false', metadata: { value: false } },
      { id: 'bool-true', metadata: { value: true } },
      { id: 'num-zero', metadata: { value: 0 } },
      { id: 'num-one', metadata: { value: 1 } },
      { id: 'str-false', metadata: { value: 'false' } },
      { id: 'str-true', metadata: { value: 'true' } },
      { id: 'str-zero', metadata: { value: '0' } },
      { id: 'str-one', metadata: { value: '1' } },
      { id: 'explicit-null', metadata: { value: null } },
      { id: 'absent-key', metadata: { other: 'x' } },
      { id: 'arr-mixed', metadata: { tags: [false, 0, 'false'] } },
      { id: 'arr-strings', metadata: { tags: ['true', '1', '0'] } },
      { id: 'arr-bools', metadata: { tags: [true] } },
      {
        id: 'obj-array',
        metadata: {
          items: [
            { score: 0, label: false },
            { score: 1, label: true },
          ],
        },
      },
      { id: 'obj-array-str', metadata: { items: [{ score: '0' }] } },
    ];

    let indexCounter = 0;
    const createdIndexes: string[] = [];

    const seedIndex = async (options: { metadataIndexes?: string[] } = {}) => {
      const indexName = `test_json_filter_types_${indexCounter++}`;
      createdIndexes.push(indexName);
      await vectorDB.createIndex({ indexName, dimension: 3, metadataIndexes: options.metadataIndexes });
      await vectorDB.upsert({
        indexName,
        vectors: seedRows.map(() => [1, 0, 0]),
        ids: seedRows.map(row => row.id),
        metadata: seedRows.map(row => row.metadata),
      });
      return indexName;
    };

    const queryIds = async (indexName: string, filter: JsonFilter) => {
      const results = await vectorDB.query({ indexName, filter, topK: 100 });
      return results.map(result => result.id).sort();
    };

    afterEach(async () => {
      while (createdIndexes.length > 0) {
        await vectorDB.deleteIndex({ indexName: createdIndexes.pop()! });
      }
    });

    it('matches JSON scalars without stringifying them (shorthand and $eq)', async () => {
      const indexName = await seedIndex();

      await expect(queryIds(indexName, { value: false })).resolves.toEqual(['bool-false']);
      await expect(queryIds(indexName, { value: true })).resolves.toEqual(['bool-true']);
      await expect(queryIds(indexName, { value: 0 })).resolves.toEqual(['num-zero']);
      await expect(queryIds(indexName, { value: 1 })).resolves.toEqual(['num-one']);
      await expect(queryIds(indexName, { value: 'false' })).resolves.toEqual(['str-false']);
      await expect(queryIds(indexName, { value: 'true' })).resolves.toEqual(['str-true']);
      await expect(queryIds(indexName, { value: '0' })).resolves.toEqual(['str-zero']);
      await expect(queryIds(indexName, { value: '1' })).resolves.toEqual(['str-one']);

      await expect(queryIds(indexName, { value: { $eq: false } })).resolves.toEqual(['bool-false']);
      await expect(queryIds(indexName, { value: { $eq: 0 } })).resolves.toEqual(['num-zero']);
      await expect(queryIds(indexName, { value: { $eq: 'false' } })).resolves.toEqual(['str-false']);
    });

    it('distinguishes an explicit JSON null from a missing key', async () => {
      const indexName = await seedIndex();

      await expect(queryIds(indexName, { value: null })).resolves.toEqual(['explicit-null']);
      await expect(queryIds(indexName, { value: { $eq: null } })).resolves.toEqual(['explicit-null']);
      // `$ne: null` keeps every present, non-null value and drops the missing key.
      await expect(queryIds(indexName, { value: { $ne: null } })).resolves.toEqual([
        'bool-false',
        'bool-true',
        'num-one',
        'num-zero',
        'str-false',
        'str-one',
        'str-true',
        'str-zero',
      ]);
    });

    it('keeps differently typed present values for $ne', async () => {
      const indexName = await seedIndex();

      // Only the boolean false row is dropped: 'false', 0 and 1 are different JSON types.
      await expect(queryIds(indexName, { value: { $ne: false } })).resolves.toEqual([
        'bool-true',
        'num-one',
        'num-zero',
        'str-false',
        'str-one',
        'str-true',
        'str-zero',
      ]);
      await expect(queryIds(indexName, { value: { $ne: 'false' } })).resolves.toEqual([
        'bool-false',
        'bool-true',
        'num-one',
        'num-zero',
        'str-one',
        'str-true',
        'str-zero',
      ]);
      await expect(queryIds(indexName, { value: { $ne: 0 } })).resolves.toEqual([
        'bool-false',
        'bool-true',
        'num-one',
        'str-false',
        'str-one',
        'str-true',
        'str-zero',
      ]);
    });

    it('distinguishes types inside mixed $in / $nin operand lists', async () => {
      const indexName = await seedIndex();

      await expect(queryIds(indexName, { value: { $in: [false, 0, 'false'] } })).resolves.toEqual([
        'bool-false',
        'num-zero',
        'str-false',
      ]);
      await expect(queryIds(indexName, { value: { $in: [null] } })).resolves.toEqual(['explicit-null']);
      await expect(queryIds(indexName, { value: { $nin: [false, 0, 'false'] } })).resolves.toEqual([
        'bool-true',
        'num-one',
        'str-one',
        'str-true',
        'str-zero',
      ]);
      await expect(queryIds(indexName, { value: { $nin: [null] } })).resolves.toEqual([
        'bool-false',
        'bool-true',
        'num-one',
        'num-zero',
        'str-false',
        'str-one',
        'str-true',
        'str-zero',
      ]);
      // Empty lists: `$in` matches nothing, `$nin` matches every present non-null value.
      await expect(queryIds(indexName, { value: { $in: [] } })).resolves.toEqual([]);
      await expect(queryIds(indexName, { value: { $nin: [] } })).resolves.toEqual([
        'bool-false',
        'bool-true',
        'num-one',
        'num-zero',
        'str-false',
        'str-one',
        'str-true',
        'str-zero',
      ]);
    });

    it('applies typed $in / $nin to stored array elements', async () => {
      const indexName = await seedIndex();

      await expect(queryIds(indexName, { tags: { $in: [false] } })).resolves.toEqual(['arr-mixed']);
      await expect(queryIds(indexName, { tags: { $in: [true] } })).resolves.toEqual(['arr-bools']);
      await expect(queryIds(indexName, { tags: { $in: ['true'] } })).resolves.toEqual(['arr-strings']);
      await expect(queryIds(indexName, { tags: { $nin: [false] } })).resolves.toEqual(['arr-bools', 'arr-strings']);
    });

    it('keeps types distinct inside $elemMatch for scalar and object elements', async () => {
      const indexName = await seedIndex();

      await expect(queryIds(indexName, { tags: { $elemMatch: { $eq: false } } })).resolves.toEqual(['arr-mixed']);
      await expect(queryIds(indexName, { tags: { $elemMatch: { $eq: 'false' } } })).resolves.toEqual(['arr-mixed']);
      await expect(queryIds(indexName, { items: { $elemMatch: { score: 0 } } })).resolves.toEqual(['obj-array']);
      await expect(queryIds(indexName, { items: { $elemMatch: { score: '0' } } })).resolves.toEqual(['obj-array-str']);
      await expect(queryIds(indexName, { items: { $elemMatch: { label: false } } })).resolves.toEqual(['obj-array']);
      await expect(queryIds(indexName, { items: { $elemMatch: { label: true } } })).resolves.toEqual(['obj-array']);
    });

    it('compares array values with exact deep equality', async () => {
      const indexName = await seedIndex();

      await expect(queryIds(indexName, { tags: { $eq: [false, 0, 'false'] } })).resolves.toEqual(['arr-mixed']);
      await expect(queryIds(indexName, { tags: { $eq: [false, 'false'] } })).resolves.toEqual([]);
    });

    it('keeps numeric ranges ignoring booleans and numeric-looking strings', async () => {
      const indexName = await seedIndex();

      await expect(queryIds(indexName, { value: { $gte: 0, $lte: 1 } })).resolves.toEqual(['num-one', 'num-zero']);
      await expect(queryIds(indexName, { value: { $gt: 1 } })).resolves.toEqual([]);
    });

    it('updates only the intended typed rows with updateVector({ filter })', async () => {
      const indexName = await seedIndex();

      await vectorDB.updateVector({
        indexName,
        filter: { value: false },
        update: { metadata: { value: false, updated: true } },
      });

      await expect(queryIds(indexName, { updated: true })).resolves.toEqual(['bool-false']);
      await expect(queryIds(indexName, { value: 'false' })).resolves.toEqual(['str-false']);
    });

    it('deletes only the intended typed rows with deleteVectors({ filter })', async () => {
      const indexName = await seedIndex();

      await vectorDB.deleteVectors({ indexName, filter: { value: 0 } });

      await expect(queryIds(indexName, { value: { $gte: 0, $lte: 1 } })).resolves.toEqual(['num-one']);
      await expect(queryIds(indexName, { value: '0' })).resolves.toEqual(['str-zero']);
      await expect(queryIds(indexName, { value: false })).resolves.toEqual(['bool-false']);
    });

    it('removes only the intended typed rows with upsert({ deleteFilter })', async () => {
      const indexName = await seedIndex();

      await vectorDB.upsert({
        indexName,
        vectors: [[1, 1, 1]],
        ids: ['replacement'],
        metadata: [{ replacement: true }],
        deleteFilter: { value: 'false' },
      });

      await expect(queryIds(indexName, { value: 'false' })).resolves.toEqual([]);
      await expect(queryIds(indexName, { value: false })).resolves.toEqual(['bool-false']);
      await expect(queryIds(indexName, { replacement: true })).resolves.toEqual(['replacement']);
    });

    it('keeps ordinary string filters working with a metadata index', async () => {
      const indexName = await seedIndex({ metadataIndexes: ['value'] });

      await expect(queryIds(indexName, { value: 'true' })).resolves.toEqual(['str-true']);
      await expect(queryIds(indexName, { value: { $in: ['0', '1'] } })).resolves.toEqual(['str-one', 'str-zero']);
      await expect(queryIds(indexName, { other: 'x' })).resolves.toEqual(['absent-key']);
    });

    it('keeps boolean equality filters index-usable through the metadata index', async () => {
      const indexName = await seedIndex({ metadataIndexes: ['value'] });

      // The boolean predicate compares `metadata->>'value'` behind a
      // `jsonb_typeof` guard, which is the exact expression the metadata index is
      // built on, so the planner can still serve it. `enable_seqscan = off` forces
      // the choice on this tiny table.
      const client = await vectorDB.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        const plan = await client.query(
          `EXPLAIN SELECT vector_id FROM ${indexName} WHERE (jsonb_typeof(metadata->'value') = 'boolean' AND metadata->>'value' = 'false')`,
        );
        const planText = plan.rows.map(row => row['QUERY PLAN']).join('\n');
        expect(planText).toMatch(/Index (Only )?Scan|Bitmap Index Scan/);
        expect(planText).toContain('_md_');
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('keeps the emitted boolean $in / $nin membership on the metadata-index expression', async () => {
      const indexName = await seedIndex({ metadataIndexes: ['value'] });

      // Emitted-SQL regression: boolean operands must compare through the
      // type-guarded text membership — `jsonb_typeof(...) = 'boolean' AND
      // metadata->>'value' = ANY($n::text[])`, the expression the metadata index is
      // built on — instead of a `jsonb[]` ANY, which the B-tree index cannot serve.
      const booleanIn = buildDeleteFilterQuery({ value: { $in: [false, true] } });
      expect(booleanIn.sql).toContain(
        `jsonb_typeof(metadata->'value') = 'boolean' AND metadata->>'value' = ANY($1::text[])`,
      );
      expect(booleanIn.sql).not.toContain('::jsonb[]');
      expect(booleanIn.values).toEqual([['false', 'true']]);

      const mixedIn = buildDeleteFilterQuery({ value: { $in: [false, 0, 'false'] } });
      expect(mixedIn.sql).toContain(
        `jsonb_typeof(metadata->'value') = 'boolean' AND metadata->>'value' = ANY($2::text[])`,
      );
      expect(mixedIn.sql).toContain(`metadata->'value' = ANY($3::jsonb[])`);
      expect(mixedIn.values).toEqual([['false'], ['false'], [0]]);

      const booleanNin = buildDeleteFilterQuery({ value: { $nin: [false] } });
      expect(booleanNin.sql).toContain(
        `jsonb_typeof(metadata->'value') = 'boolean' AND metadata->>'value' = ANY($1::text[])`,
      );
      expect(booleanNin.sql).not.toContain('::jsonb[]');

      const client = await vectorDB.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');

        // Planner, on the emitted predicate itself: the boolean membership is planned
        // as the metadata-index expression (`metadata->>'value'`), not as `jsonb ANY`.
        const fullPlan = await client.query(
          `EXPLAIN SELECT vector_id FROM ${indexName} WHERE ${booleanIn.sql.trim().replace(/^WHERE\s+/i, '')}`,
          booleanIn.values,
        );
        const fullPlanText = fullPlan.rows.map(row => row['QUERY PLAN']).join('\n');
        expect(fullPlanText).toContain(`(metadata ->> 'value'::text) = ANY`);

        // `$in` also matches elements of a stored array, so the emitted predicate is a
        // `CASE` whose `THEN` arm runs a `jsonb_array_elements` subquery — a disjunction
        // the planner cannot turn into an index condition (the same shape the base
        // emitted, so this is not a regression). The `ELSE` arm, which is what runs for
        // scalar metadata, is exactly the metadata-index expression; taking it verbatim
        // out of the emitted SQL and explaining it shows the index serves the emitted
        // membership clause.
        const scalarArm = booleanIn.sql.match(/ELSE\s+([\s\S]*?)\s+END/)?.[1];
        expect(scalarArm).toBeDefined();
        const scalarPlan = await client.query(
          `EXPLAIN SELECT vector_id FROM ${indexName} WHERE ${scalarArm}`,
          booleanIn.values,
        );
        const scalarPlanText = scalarPlan.rows.map(row => row['QUERY PLAN']).join('\n');
        expect(scalarPlanText).toMatch(/Index (Only )?Scan|Bitmap Index Scan/);
        expect(scalarPlanText).toContain('_md_');
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('compares numbers by numeric value, not by their JSON text form', async () => {
      const indexName = await seedIndex();
      // `1.0` and `1` are the same JSON number, and JS serializes both to `1`, so the
      // scaled form is written directly to prove the comparison is numeric rather
      // than a text comparison of `metadata->>'value'`.
      await vectorDB.pool.query(
        `UPDATE ${indexName} SET metadata = metadata || '{"value": 1.0}'::jsonb WHERE vector_id = 'num-one'`,
      );
      const stored = await vectorDB.pool.query(
        `SELECT metadata->>'value' AS value FROM ${indexName} WHERE vector_id = 'num-one'`,
      );
      expect(stored.rows[0].value).toBe('1.0');

      await expect(queryIds(indexName, { value: 1 })).resolves.toEqual(['num-one']);
      await expect(queryIds(indexName, { value: { $eq: 1 } })).resolves.toEqual(['num-one']);
      await expect(queryIds(indexName, { value: { $in: [1] } })).resolves.toEqual(['num-one']);
      await expect(queryIds(indexName, { value: { $ne: 1 } })).resolves.toEqual([
        'bool-false',
        'bool-true',
        'num-zero',
        'str-false',
        'str-one',
        'str-true',
        'str-zero',
      ]);
      await expect(queryIds(indexName, { value: { $nin: [1] } })).resolves.toEqual([
        'bool-false',
        'bool-true',
        'num-zero',
        'str-false',
        'str-one',
        'str-true',
        'str-zero',
      ]);
    });

    it('does not exceed the Postgres bind-parameter limit for a large $in list', async () => {
      const indexName = await seedIndex();
      // One bind parameter per operand used to blow past Postgres' 65535 limit for
      // lists this size; the operands must collapse into a bounded number of array
      // parameters regardless of how they are typed.
      const operands: Array<string | number | boolean> = Array.from({ length: 70_000 }, (_, i) =>
        i % 3 === 0 ? `missing-${i}` : i % 3 === 1 ? i + 1000 : false,
      );

      await expect(queryIds(indexName, { value: { $in: operands } })).resolves.toEqual(['bool-false']);
    });

    it('does not exceed the Postgres bind-parameter limit for a large $nin list', async () => {
      const indexName = await seedIndex();
      // Same limit as `$in`, but through the negated path, which wraps the membership
      // predicate in the present/non-null guard.
      const operands: Array<string | number | boolean> = Array.from({ length: 70_000 }, (_, i) =>
        i % 3 === 0 ? `missing-${i}` : i % 3 === 1 ? i + 1000 : true,
      );

      await expect(queryIds(indexName, { value: { $nin: operands } })).resolves.toEqual([
        'bool-false',
        'num-one',
        'num-zero',
        'str-false',
        'str-one',
        'str-true',
        'str-zero',
      ]);
    });

    it('compares numbers by numeric value inside $elemMatch', async () => {
      const indexName = await seedIndex();
      // Like the top-level numeric case: the stored `1.0` must still be found by a
      // filter of `1` when the comparison happens on an array element.
      await vectorDB.pool.query(
        `UPDATE ${indexName} SET metadata = metadata || '{"scores": [1.0]}'::jsonb WHERE vector_id = 'num-one'`,
      );

      await expect(queryIds(indexName, { scores: { $elemMatch: { $in: [1] } } })).resolves.toEqual(['num-one']);
      await expect(queryIds(indexName, { scores: { $elemMatch: { $eq: 1 } } })).resolves.toEqual(['num-one']);
      await expect(queryIds(indexName, { scores: { $elemMatch: { $ne: 2 } } })).resolves.toEqual(['num-one']);
    });
  });
});
