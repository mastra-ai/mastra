import { TABLE_SCHEMAS, TABLE_THREADS } from '@mastra/core/storage';
import sql from 'mssql';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../test-database';
import { MssqlDB } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('MSSQL schemaName setup', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;

  beforeAll(async () => {
    db = await createTestDatabase('schema_setup');
  });

  afterAll(async () => {
    await db?.drop();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Every storage domain checks for the schema and creates it on its own, all at the same time.
  it.each(['first_schema', 'second_schema', 'third_schema'])('creates the new schema %s', async schemaName => {
    const store = db.openStore({ schemaName });
    await store.init();

    const result = await store.pool
      .request()
      .input('schemaName', schemaName)
      .query(
        'SELECT COUNT(DISTINCT TABLE_NAME) AS tables FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = @schemaName',
      );
    expect(result.recordset[0].tables).toBeGreaterThan(0);
  });

  // A pool whose CREATE SCHEMA fails with the given error; every other query succeeds.
  function dbWhereCreateSchemaFails(schemaName: string, failure: Error) {
    const pool = new sql.ConnectionPool({ server: 'localhost', user: 'sa', password: 'unused' });
    const queries: string[] = [];
    vi.spyOn(pool, 'request').mockImplementation(() => {
      const request = new sql.Request(pool);
      request.query = vi.fn(async (query: string) => {
        queries.push(query);
        if (query.startsWith('CREATE SCHEMA')) throw failure;
        return { recordsets: [], recordset: [], output: {}, rowsAffected: [0] };
      }) as unknown as sql.Request['query'];
      return request;
    });
    return { mssqlDb: new MssqlDB({ pool, schemaName }), queries };
  }

  const exists = () => Object.assign(new Error('There is already an object named ...'), { number: 2714 });

  it.each([
    ['as error 2714', exists()],
    [
      'as error 2759 after error 2714',
      Object.assign(new Error('CREATE SCHEMA failed due to previous errors.'), {
        number: 2759,
        precedingErrors: [exists()],
      }),
    ],
  ])('creates the table when another domain created the schema first, reported %s', async (_, failure) => {
    const { mssqlDb, queries } = dbWhereCreateSchemaFails('raced_schema', failure);

    await mssqlDb.createTable({ tableName: TABLE_THREADS, schema: TABLE_SCHEMAS[TABLE_THREADS] });

    expect(queries.some(query => query.includes('CREATE TABLE'))).toBe(true);
  });

  it('still reports an error that is not a lost race, with its cause', async () => {
    const denied = Object.assign(new Error('CREATE SCHEMA failed due to previous errors.'), {
      number: 2759,
      precedingErrors: [Object.assign(new Error('Permission denied.'), { number: 262 })],
    });
    const { mssqlDb } = dbWhereCreateSchemaFails('denied_schema', denied);

    await expect(
      mssqlDb.createTable({ tableName: TABLE_THREADS, schema: TABLE_SCHEMAS[TABLE_THREADS] }),
    ).rejects.toMatchObject({
      cause: { message: expect.stringContaining('Unable to create schema "denied_schema"'), cause: denied },
    });
  });
});
