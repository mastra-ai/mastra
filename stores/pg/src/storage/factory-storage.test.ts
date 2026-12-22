import { describeFactoryStorageContract } from '@internal/storage-test-utils';
import type { CollectionSchema } from '@mastra/core/storage';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { PgFactoryStorage } from './factory-storage';
import { connectionString } from './test-utils';

describeFactoryStorageContract('pg', async () => {
  const storage = new PgFactoryStorage({ connectionString });
  return { storage, close: () => storage.close() };
});

describe('PgFactoryStorage capabilities', () => {
  it('starts serializable transactions without advisory locks', async () => {
    const storage = new PgFactoryStorage({ connectionString });
    const release = vi.fn();
    const query = vi.fn().mockResolvedValue(undefined);
    const pool = storage.authDatabase().pool;
    const connect = vi.spyOn(pool, 'connect').mockResolvedValue({ query, release } as never);

    try {
      await storage.withTransaction(async () => 'result', { isolationLevel: 'serializable' });
      expect(query).toHaveBeenNthCalledWith(1, 'BEGIN ISOLATION LEVEL SERIALIZABLE');
      expect(query).toHaveBeenNthCalledWith(2, 'COMMIT');
      expect(query.mock.calls.flat().join(' ')).not.toContain('pg_advisory');
    } finally {
      connect.mockRestore();
      await storage.close();
    }
  });

  it.each(['one instance is', 'separate instances are'])(
    'creates a collection once when %s asked for it concurrently',
    async mode => {
      const storages = Array.from(
        { length: mode === 'one instance is' ? 1 : 6 },
        () => new PgFactoryStorage({ connectionString }),
      );
      const pool = storages[0]!.authDatabase().pool;
      const tables = Array.from({ length: 10 }, (_, round) => `concurrent_init_${round}`);
      const drop = () => pool.query(`DROP TABLE IF EXISTS ${tables.join(', ')}`);

      try {
        await drop();
        for (const table of tables) {
          const schema: CollectionSchema = {
            name: table,
            columns: { id: { type: 'uuid-pk' }, org_id: { type: 'text' }, name: { type: 'text' } },
            uniqueIndexes: [{ name: `${table}_name_idx`, columns: ['org_id', 'name'] }],
            indexes: [{ name: `${table}_org_idx`, columns: ['org_id'] }],
          };
          await Promise.all(
            Array.from({ length: 6 }, (_, i) => storages[i % storages.length]!.ensureCollections([schema])),
          );
          const { rows } = await pool.query('SELECT indexname FROM pg_indexes WHERE tablename = $1 ORDER BY 1', [
            table,
          ]);
          expect(rows.map(row => row.indexname)).toEqual([`${table}_name_idx`, `${table}_org_idx`, `${table}_pkey`]);
        }
      } finally {
        await drop();
        await Promise.all(storages.map(storage => storage.close()));
      }
    },
  );

  it('retries serializable transactions after serialization failures', async () => {
    const storage = new PgFactoryStorage({ connectionString });
    const serializationFailure = Object.assign(new Error('serialization failure'), { code: '40001' });
    const firstRelease = vi.fn();
    const secondRelease = vi.fn();
    const firstQuery = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(serializationFailure)
      .mockResolvedValueOnce(undefined);
    const secondQuery = vi.fn().mockResolvedValue(undefined);
    const pool = storage.authDatabase().pool;
    const connect = vi
      .spyOn(pool, 'connect')
      .mockResolvedValueOnce({ query: firstQuery, release: firstRelease } as never)
      .mockResolvedValueOnce({ query: secondQuery, release: secondRelease } as never);
    const fn = vi.fn().mockResolvedValue('result');

    try {
      await expect(storage.withTransaction(fn, { isolationLevel: 'serializable' })).resolves.toBe('result');
      expect(fn).toHaveBeenCalledTimes(2);
      expect(firstQuery).toHaveBeenNthCalledWith(3, 'ROLLBACK');
      expect(secondQuery).toHaveBeenNthCalledWith(1, 'BEGIN ISOLATION LEVEL SERIALIZABLE');
      expect(secondQuery).toHaveBeenNthCalledWith(2, 'COMMIT');
    } finally {
      connect.mockRestore();
      await storage.close();
    }
  });

  it('destroys the client when rollback fails', async () => {
    const storage = new PgFactoryStorage({ connectionString });
    const rollbackError = new Error('rollback failed');
    const release = vi.fn();
    const query = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('commit failed'))
      .mockRejectedValueOnce(rollbackError);
    const pool = storage.authDatabase().pool;
    const connect = vi.spyOn(pool, 'connect').mockResolvedValue({ query, release } as never);

    try {
      await expect(storage.withTransaction(async () => 'result')).rejects.toThrow(
        'Factory transaction and rollback both failed',
      );
      expect(release).toHaveBeenCalledWith(rollbackError);
    } finally {
      connect.mockRestore();
      await storage.close();
    }
  });

  it('destroys the updateAtomic client if its rollback fails', async () => {
    const storage = new PgFactoryStorage({ connectionString });
    const primary = new Error('select failed');
    const rollbackError = new Error('rollback failed');
    const release = vi.fn();
    const query = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(primary)
      .mockRejectedValueOnce(rollbackError);
    const pool = storage.authDatabase().pool;

    try {
      await storage.ensureCollections([{ name: 'atomic_rollback_test', columns: { id: { type: 'uuid-pk' } } }]);
      const connect = vi.spyOn(pool, 'connect').mockResolvedValue({ query, release } as never);
      try {
        const failure = await storage.ops
          .updateAtomic('atomic_rollback_test', {}, async row => row)
          .catch(error => error);
        expect(failure).toBeInstanceOf(AggregateError);
        expect(failure.errors).toEqual([primary, rollbackError]);
        expect(query).toHaveBeenNthCalledWith(3, 'ROLLBACK');
        expect(release).toHaveBeenCalledWith(rollbackError);
      } finally {
        connect.mockRestore();
      }
    } finally {
      await storage.close();
    }
  });

  it.each(['withTransaction', 'updateAtomic'] as const)(
    'destroys the %s client when BEGIN rejects without running the operation',
    async path => {
      const storage = new PgFactoryStorage({ connectionString });
      const beginError = new Error('BEGIN timed out after reaching PostgreSQL');
      const release = vi.fn();
      const query = vi.fn().mockRejectedValueOnce(beginError);
      const pool = storage.authDatabase().pool;
      try {
        if (path === 'updateAtomic') {
          await storage.ensureCollections([{ name: 'atomic_begin_test', columns: { id: { type: 'uuid-pk' } } }]);
        }
        const connect = vi.spyOn(pool, 'connect').mockResolvedValue({ query, release } as never);
        try {
          const callback = vi.fn(async () => ({}));
          if (path === 'withTransaction') {
            await expect(storage.withTransaction(callback)).rejects.toBe(beginError);
          } else {
            await expect(storage.ops.updateAtomic('atomic_begin_test', {}, callback)).rejects.toBe(beginError);
          }
          expect(callback).not.toHaveBeenCalled();
          expect(query).toHaveBeenCalledTimes(1);
          expect(release).toHaveBeenCalledWith(beginError);
        } finally {
          connect.mockRestore();
        }
      } finally {
        await storage.close();
      }
    },
  );

  it('authDatabase exposes the shared pool tagged as postgres', () => {
    const storage = new PgFactoryStorage({ connectionString });
    const db = storage.authDatabase();
    expect(db.dialect).toBe('postgres');
    expect(db).toHaveProperty('pool');
    void storage.close();
  });

  // A `json` column may hold any JSON value, not just an object. Encrypted
  // secrets are stored as an opaque envelope string, which node-pg reads back
  // as a JS string; a second JSON.parse on that value used to throw and take
  // the whole row down with it.
  it('round-trips every JSON value type through a json column', async () => {
    const storage = new PgFactoryStorage({ connectionString });
    const table = 'json_value_roundtrip';

    try {
      await storage.ensureCollections([
        {
          name: table,
          columns: { id: { type: 'uuid-pk' }, label: { type: 'text' }, data: { type: 'json' } },
        },
      ]);
      await storage.ops.deleteMany(table, {});
      const cases: Array<[string, unknown]> = [
        ['string', 'mastra:factory-secret:v1:eyJrZXlJZCI6InYxIn0'],
        ['object', { type: 'api_key', key: 'sk-123' }],
        ['array', [1, 2, 3]],
        ['number', 42],
        ['boolean', true],
      ];

      for (const [label, data] of cases) {
        const inserted = await storage.ops.insertOne(table, { label, data });
        expect(inserted.data, `insertOne returned the wrong value for ${label}`).toEqual(data);

        const found = await storage.ops.findOne<{ data: unknown }>(table, { label });
        expect(found?.data, `findOne returned the wrong value for ${label}`).toEqual(data);
      }
    } finally {
      await storage.ops.deleteMany(table, {}).catch(() => {});
      await storage.close();
    }
  });

  it('widens an integer column to bigint on a table created before the schema changed', async () => {
    const storage = new PgFactoryStorage({ connectionString });
    const pool = new Pool({ connectionString });
    const table = 'bigint_widening';
    const epochMs = 1_780_000_000_000;
    const columnsAs = (type: 'integer' | 'bigint') => ({ id: { type: 'uuid-pk' as const }, stamp: { type } });

    try {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      await storage.ensureCollections([{ name: table, columns: columnsAs('integer') }]);
      await storage.ensureCollections([{ name: table, columns: columnsAs('bigint') }]);

      const inserted = await storage.ops.insertOne(table, { stamp: epochMs });
      expect(inserted.stamp).toBe(epochMs);
      const found = await storage.ops.findOne<{ stamp: number }>(table, { stamp: epochMs });
      expect(found?.stamp).toBe(epochMs);
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`).catch(() => {});
      await pool.end();
      await storage.close();
    }
  });

  it('registers collections without touching the database when init is disabled', async () => {
    const pool = new Pool({ connectionString });
    const storage = new PgFactoryStorage({ connectionString, disableInit: true });
    const table = 'disable_init_registration';
    const schema = { name: table, columns: { id: { type: 'uuid-pk' as const }, label: { type: 'text' as const } } };

    try {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      const query = vi.spyOn(storage.authDatabase().pool as Pool, 'query');
      await storage.ensureCollections([schema]);
      expect(query).not.toHaveBeenCalled();
      query.mockRestore();
      expect(await storage.collectionExists(table)).toBe(false);

      // Created elsewhere (e.g. at deploy); the registered schema then serves reads and writes.
      const migrator = new PgFactoryStorage({ connectionString });
      await migrator.ensureCollections([schema]);
      await migrator.close();
      const inserted = await storage.ops.insertOne<{ id: string; label: string }>(table, { label: 'kept' });
      expect(await storage.ops.findOne(table, { id: inserted.id })).toMatchObject({ label: 'kept' });
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`).catch(() => {});
      await pool.end();
      await storage.close();
    }
  });

  it('uses the schema as validated, even if the caller changes it during or after setup', async () => {
    const pool = new Pool({ connectionString });
    const storage = new PgFactoryStorage({ connectionString });
    const table = 'validated_snapshot';
    const schema: CollectionSchema = {
      name: table,
      columns: { id: { type: 'uuid-pk' }, label: { type: 'text' } },
      indexes: [{ name: 'validated_snapshot_label', columns: ['label'] }],
    };
    const injected = 'x" ON "pg_class';
    const storagePool = storage.authDatabase().pool as Pool;
    const query = storagePool.query.bind(storagePool);
    const sent: string[] = [];
    const spy = vi.spyOn(storagePool, 'query').mockImplementation(((text: string, values?: unknown[]) => {
      // Change the declared schema once setup is underway, after it was validated.
      schema.indexes![0]!.name = injected;
      schema.columns['bad-column'] = { type: 'text' };
      sent.push(text);
      return query(text, values);
    }) as never);

    try {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      await storage.ensureCollections([schema]);
      spy.mockRestore();
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.join('\n')).not.toContain(injected);
      expect(sent.join('\n')).not.toContain('bad-column');

      const { rows } = await pool.query(`SELECT indexname FROM pg_indexes WHERE tablename = $1`, [table]);
      expect(rows.map(row => row.indexname)).toContain('validated_snapshot_label');
      const inserted = await storage.ops.insertOne<{ id: string; label: string }>(table, { label: 'kept' });
      expect(await storage.ops.findOne(table, { id: inserted.id })).toEqual({ id: inserted.id, label: 'kept' });
    } finally {
      spy.mockRestore();
      await pool.query(`DROP TABLE IF EXISTS "${table}"`).catch(() => {});
      await pool.end();
      await storage.close();
    }
  });

  it.each([
    ['init is disabled', true],
    ['init runs', false],
  ])('registers a schema whose fields are class getters when %s', async (_, disableInit) => {
    const table = 'getter_backed_schema';
    class GetterSchema implements CollectionSchema {
      get name() {
        return table;
      }
      get columns(): CollectionSchema['columns'] {
        return { id: { type: 'uuid-pk' }, label: { type: 'text' } };
      }
      get indexes() {
        return [{ name: 'getter_backed_schema_label', columns: ['label'] }];
      }
    }
    const pool = new Pool({ connectionString });
    const storage = new PgFactoryStorage({ connectionString, disableInit });

    try {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      if (disableInit) {
        const migrator = new PgFactoryStorage({ connectionString });
        await migrator.ensureCollections([new GetterSchema()]);
        await migrator.close();
      }
      await storage.ensureCollections([new GetterSchema()]);

      const { rows } = await pool.query(`SELECT indexname FROM pg_indexes WHERE tablename = $1`, [table]);
      expect(rows.map(row => row.indexname)).toContain('getter_backed_schema_label');
      const inserted = await storage.ops.insertOne<{ id: string; label: string }>(table, { label: 'kept' });
      expect(await storage.ops.findOne(table, { id: inserted.id })).toEqual({ id: inserted.id, label: 'kept' });
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`).catch(() => {});
      await pool.end();
      await storage.close();
    }
  });

  it('creates a declared column whose name is __proto__', async () => {
    const table = 'proto_column_schema';
    // JSON.parse makes `__proto__` an own key, as a schema loaded from JSON would have it.
    const columns = JSON.parse('{"id":{"type":"uuid-pk"},"__proto__":{"type":"text","nullable":true}}');
    const pool = new Pool({ connectionString });
    const storage = new PgFactoryStorage({ connectionString });

    try {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`);
      await storage.ensureCollections([{ name: table, columns }]);

      const { rows } = await pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY column_name`,
        [table],
      );
      expect(rows.map(row => row.column_name)).toEqual(['__proto__', 'id']);
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${table}"`).catch(() => {});
      await pool.end();
      await storage.close();
    }
  });

  it.each([
    ['init is disabled', true],
    ['init runs', false],
  ])('rejects invalid identifiers before issuing any SQL when %s', async (_, disableInit) => {
    const storage = new PgFactoryStorage({ connectionString, disableInit });
    const id = { type: 'uuid-pk' as const };
    const label = { type: 'text' as const };
    const invalid: Array<[CollectionSchema, RegExp]> = [
      [{ name: 'bad name', columns: { id } }, /invalid collection identifier/],
      [{ name: 'no_pk', columns: { label } }, /exactly one primary key/],
      [{ name: 'bad_column', columns: { id, 'a-b': label } }, /invalid column identifier/],
      [
        { name: 'bad_index', columns: { id, label }, indexes: [{ name: 'a-b', columns: ['label'] }] },
        /invalid index identifier/,
      ],
      [
        { name: 'bad_index_column', columns: { id, label }, indexes: [{ name: 'ok_idx', columns: ['a-b'] }] },
        /invalid column identifier/,
      ],
      [
        { name: 'bad_unique', columns: { id, label }, uniqueIndexes: [{ name: 'a-b', columns: ['label'] }] },
        /invalid index identifier/,
      ],
      [
        {
          name: 'bad_where_not_null',
          columns: { id, label },
          uniqueIndexes: [{ name: 'ok_unique', columns: ['label'], whereNotNull: 'a-b' }],
        },
        /invalid column identifier/,
      ],
      [
        {
          name: 'bad_where_null',
          columns: { id, label },
          uniqueIndexes: [{ name: 'ok_unique', columns: ['label'], whereNull: 'a-b' }],
        },
        /invalid column identifier/,
      ],
    ];
    const query = vi.spyOn(storage.authDatabase().pool as Pool, 'query');
    try {
      for (const [schema, error] of invalid) {
        await expect(storage.ensureCollections([schema])).rejects.toThrow(error);
      }
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
      await storage.close();
    }
  });
});
