import type * as Mysql2Promise from 'mysql2/promise';
import { createPool } from 'mysql2/promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { MySQLStore } from './index';

const poolInstances: Array<{
  connection: {
    release: Mock;
    query: Mock;
    execute: Mock;
    beginTransaction: Mock;
    commit: Mock;
    rollback: Mock;
  };
  pool: {
    getConnection: Mock;
    execute: Mock;
    query: Mock;
    end: Mock;
  };
  release: Mock;
}> = [];

vi.mock('mysql2/promise', async () => {
  const actual = await vi.importActual<typeof Mysql2Promise>('mysql2/promise');
  return {
    ...actual,
    createPool: vi.fn(() => {
      const release = vi.fn();
      const connection = {
        release,
        query: vi.fn().mockResolvedValue([[{ count: 0 }]]),
        execute: vi.fn().mockResolvedValue([[]]),
        beginTransaction: vi.fn().mockResolvedValue(undefined),
        commit: vi.fn().mockResolvedValue(undefined),
        rollback: vi.fn().mockResolvedValue(undefined),
      };
      const pool = {
        getConnection: vi.fn().mockResolvedValue(connection),
        execute: vi.fn().mockResolvedValue([[]]),
        query: vi.fn().mockResolvedValue([[]]),
        end: vi.fn().mockResolvedValue(undefined),
      };
      poolInstances.push({ pool, connection, release });
      return pool as unknown as typeof actual.createPool extends (...args: any) => infer R ? R : never;
    }),
  };
});

describe('MySQLStore configuration', () => {
  beforeEach(() => {
    poolInstances.length = 0;
    const maybeMock = createPool as unknown as { mockClear?: () => void };
    maybeMock.mockClear?.();
  });

  it('initializes a pool from a connection string', async () => {
    const store = new MySQLStore({
      connectionString: 'mysql://user:pass@localhost:3306/mastra?queueLimit=2',
      database: 'mastra',
      max: 5,
    });

    expect(createPool).toHaveBeenCalledWith({
      host: 'localhost',
      port: 3306,
      user: 'user',
      password: 'pass',
      database: 'mastra',
      connectionLimit: 5,
      waitForConnections: true,
      queueLimit: 2,
      dateStrings: true,
      allowPublicKeyRetrieval: false,
    });

    expect(poolInstances).toHaveLength(1);
    expect(poolInstances[0].pool.execute).not.toHaveBeenCalled();

    // Avoid unhandled promise rejections in later tests
    await store.close();
  });

  it('passes host-based options to mysql2', async () => {
    const store = new MySQLStore({
      host: '127.0.0.1',
      port: 4406,
      user: 'user',
      password: 'pw',
      database: 'db',
      max: 7,
      waitForConnections: false,
      queueLimit: 3,
    });

    expect(createPool).toHaveBeenCalledWith(
      expect.objectContaining({
        host: '127.0.0.1',
        port: 4406,
        user: 'user',
        password: 'pw',
        database: 'db',
        connectionLimit: 7,
        waitForConnections: false,
        queueLimit: 3,
        dateStrings: true,
        allowPublicKeyRetrieval: false,
      }),
    );

    await store.close();
  });

  it('allows host-based configuration without password', async () => {
    const store = new MySQLStore({
      host: 'localhost',
      user: 'root',
      database: 'db',
    });

    expect(createPool).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'localhost',
        user: 'root',
        database: 'db',
      }),
    );

    const { pool } = poolInstances[poolInstances.length - 1];
    expect(pool.execute).not.toHaveBeenCalled();

    await store.close();
  });

  it('acquires and releases a connection during init', async () => {
    const store = new MySQLStore({ host: 'localhost', user: 'user', password: 'pw', database: 'db' });
    await store.init();

    expect(poolInstances).toHaveLength(1);
    const { pool, release } = poolInstances[0];
    expect(pool.getConnection).toHaveBeenCalled();
    expect(release).toHaveBeenCalled();

    await store.close();
  });

  it('closes the underlying pool', async () => {
    const store = new MySQLStore({ host: 'localhost', user: 'user', password: 'pw', database: 'db' });
    await store.close();

    const { pool } = poolInstances[0];
    expect(pool.end).toHaveBeenCalled();
  });

  it('only forwards ssl when truthy', async () => {
    const store = new MySQLStore({
      host: 'localhost',
      user: 'user',
      password: 'pw',
      database: 'db',
      ssl: false,
    });

    expect(createPool).toHaveBeenLastCalledWith(expect.not.objectContaining({ ssl: expect.anything() }));

    await store.close();
  });

  it('enables ssl for a connection string when ssl is true', async () => {
    const store = new MySQLStore({
      connectionString: 'mysql://user:pass@localhost:3306/mastra',
      ssl: true,
    });

    expect(createPool).toHaveBeenLastCalledWith(expect.objectContaining({ ssl: {} }));

    await store.close();
  });

  it('leaves ssl unset for a connection string when ssl is false', async () => {
    const store = new MySQLStore({
      connectionString: 'mysql://user:pass@localhost:3306/mastra?ssl=true',
      ssl: false,
    });

    expect(createPool).toHaveBeenLastCalledWith(expect.not.objectContaining({ ssl: expect.anything() }));

    await store.close();
  });

  it('forwards allowPublicKeyRetrieval when the caller opts in', async () => {
    const hostStore = new MySQLStore({
      host: 'localhost',
      user: 'user',
      password: 'pw',
      database: 'db',
      allowPublicKeyRetrieval: true,
    });
    expect(createPool).toHaveBeenLastCalledWith(expect.objectContaining({ allowPublicKeyRetrieval: true }));
    await hostStore.close();

    const connectionStringStore = new MySQLStore({
      connectionString: 'mysql://user:pass@localhost:3306/db',
      allowPublicKeyRetrieval: true,
    });
    expect(createPool).toHaveBeenLastCalledWith(expect.objectContaining({ allowPublicKeyRetrieval: true }));
    await connectionStringStore.close();
  });

  it('releases connection when table already exists', async () => {
    // Create store first so that poolInstances gets populated
    const store = new MySQLStore({ host: 'localhost', user: 'user', password: 'pw', database: 'db' });

    // Mock that the table already exists
    const { pool, connection, release } = poolInstances[poolInstances.length - 1];
    connection.query = vi.fn().mockResolvedValue([[{ count: 1 }]]); // table exists

    await store.init();

    expect(pool.getConnection).toHaveBeenCalled();
    expect(release).toHaveBeenCalled(); // Connection should be released even when table exists

    await store.close();
  });

  it('uses a non-undefined database bind when connection string omits database', async () => {
    const store = new MySQLStore({ connectionString: 'mysql://user:pass@localhost:3306' });
    const { connection } = poolInstances[poolInstances.length - 1];

    connection.query = vi.fn().mockImplementation(async (_sql: string, args: unknown[] = []) => {
      if (args.some(value => value === undefined)) {
        throw new TypeError('Bind parameters must not contain undefined');
      }
      return [[{ count: 1 }]];
    });

    await expect(store.init()).resolves.toBeUndefined();
    for (const [, args] of connection.query.mock.calls) {
      if (Array.isArray(args)) {
        expect(args).not.toContain(undefined);
      }
    }

    await store.close();
  });
});

describe('MySQL dataset item mapping', () => {
  beforeEach(() => {
    poolInstances.length = 0;
    const maybeMock = createPool as unknown as { mockClear?: () => void };
    maybeMock.mockClear?.();
  });

  it('preserves falsy JSON scalar ground-truth values', async () => {
    const store = new MySQLStore({ host: 'localhost', user: 'user', password: 'pw', database: 'db' });
    const datasets = (await store.getStore('datasets'))!;
    const { pool } = poolInstances[poolInstances.length - 1];
    const rows = [false, 0, ''].map((groundTruth, index) => ({
      id: `i${index}`,
      datasetId: 'd1',
      datasetVersion: 1,
      externalId: null,
      organizationId: null,
      projectId: null,
      validTo: null,
      isDeleted: 0,
      input: { prompt: index },
      groundTruth,
      expectedTrajectory: null,
      toolMocks: null,
      unmockedToolPolicy: null,
      scorerIds: null,
      requestContext: null,
      metadata: null,
      source: null,
      createdAt: '2026-09-04 12:00:00',
      updatedAt: '2026-09-04 12:00:00',
    }));
    pool.execute.mockResolvedValueOnce([rows]).mockResolvedValueOnce([rows]);

    const items = await datasets.getItemsByVersion({ datasetId: 'd1', version: 1 });
    const history = await datasets.getItemHistory('i0');

    expect(items.map(item => item.groundTruth)).toEqual([false, 0, '']);
    expect(history.map(item => item.groundTruth)).toEqual([false, 0, '']);

    await store.close();
  });
});

describe('MySQLStore tool mocks rejection', () => {
  beforeEach(() => {
    poolInstances.length = 0;
    const maybeMock = createPool as unknown as { mockClear?: () => void };
    maybeMock.mockClear?.();
  });

  const newStore = () => new MySQLStore({ host: 'localhost', user: 'user', password: 'pw', database: 'db' });

  it('rejects _doAddItem carrying tool mocks before touching the DB', async () => {
    const store = newStore();
    const datasets = (await store.getStore('datasets')) as any;
    const { pool } = poolInstances[poolInstances.length - 1];

    await expect(
      datasets._doAddItem({
        datasetId: 'd1',
        input: { q: 'hi' },
        toolMocks: [{ toolName: 'getWeather', args: { city: 'Seattle' }, output: { temp: 52 } }],
      }),
    ).rejects.toThrow(/Tool mocks are not supported on the MySQL storage adapter/);

    // Guard runs before any connection is acquired.
    expect(pool.getConnection).not.toHaveBeenCalled();

    await store.close();
  });

  it('rejects _doUpdateItem and _doBatchInsertItems carrying tool mocks', async () => {
    const store = newStore();
    const datasets = (await store.getStore('datasets')) as any;

    await expect(
      datasets._doUpdateItem({
        id: 'i1',
        datasetId: 'd1',
        toolMocks: [{ toolName: 't', args: { a: 1 }, output: 'x' }],
      }),
    ).rejects.toThrow(/Tool mocks are not supported on the MySQL storage adapter/);

    await expect(
      datasets._doBatchInsertItems({
        datasetId: 'd1',
        items: [{ input: 'ok' }, { input: 'bad', toolMocks: [{ toolName: 't', args: {}, output: 1 }] }],
      }),
    ).rejects.toThrow(/Tool mocks are not supported on the MySQL storage adapter/);

    await store.close();
  });

  it('rejects addExperimentResult carrying a tool mock report', async () => {
    const store = newStore();
    const experiments = (await store.getStore('experiments')) as any;

    await expect(
      experiments.addExperimentResult({
        experimentId: 'e1',
        itemId: 'i1',
        toolMockReport: { served: [], unconsumed: [], liveCalls: [] },
      }),
    ).rejects.toThrow(/Tool mock reports are not supported on the MySQL storage adapter/);

    await store.close();
  });

  it('creates the effective experiment-result natural key without rewriting existing rows', async () => {
    const store = newStore();
    const { pool } = poolInstances[poolInstances.length - 1];

    await store.init();

    const statements = pool.execute.mock.calls.map(([sql]) => String(sql));
    expect(statements.some(sql => /^\s*(DELETE|UPDATE)\s/i.test(sql))).toBe(false);
    expect(
      statements.some(sql =>
        sql.includes(
          'CREATE UNIQUE INDEX `idx_experiment_results_exp_item_attempt` ON `mastra_experiment_results` (`experimentId`(191), `itemId`(191), ((COALESCE(`attempt`, 0))))',
        ),
      ),
    ).toBe(true);

    await store.close();
  });

  it('fails without deleting rows when legacy experiment results violate the natural key', async () => {
    const store = newStore();
    const { pool } = poolInstances[poolInstances.length - 1];
    const duplicateError = Object.assign(new Error('Duplicate entry'), { errno: 1062, code: 'ER_DUP_ENTRY' });
    pool.execute.mockImplementation(async sql => {
      if (String(sql).includes('CREATE UNIQUE INDEX `idx_experiment_results_exp_item_attempt`')) {
        throw duplicateError;
      }
      return [[]];
    });

    await expect(store.init()).rejects.toMatchObject({
      id: 'MYSQL_STORE_INIT_FAILED',
      cause: {
        id: 'MYSQL_EXPERIMENT_RESULT_NATURAL_KEY_MIGRATION_REQUIRED',
        cause: duplicateError,
      },
    });
    const statements = pool.execute.mock.calls.map(([sql]) => String(sql));
    expect(statements.some(sql => /^\s*(DELETE|UPDATE)\s/i.test(sql))).toBe(false);

    await store.close();
  });

  it('accepts concurrent creation of the experiment-result natural key', async () => {
    const store = newStore();
    const { pool } = poolInstances[poolInstances.length - 1];
    const duplicateIndexError = Object.assign(new Error('Duplicate key name'), {
      errno: 1061,
      code: 'ER_DUP_KEYNAME',
    });
    pool.execute.mockImplementation(async sql => {
      if (String(sql).includes('CREATE UNIQUE INDEX `idx_experiment_results_exp_item_attempt`')) {
        throw duplicateIndexError;
      }
      return [[]];
    });

    await expect(store.init()).resolves.toBeUndefined();

    await store.close();
  });

  it('preserves unexpected experiment-result index creation failures', async () => {
    const store = newStore();
    const { pool } = poolInstances[poolInstances.length - 1];
    const permissionError = Object.assign(new Error('CREATE command denied'), {
      errno: 1142,
      code: 'ER_TABLEACCESS_DENIED_ERROR',
    });
    pool.execute.mockImplementation(async sql => {
      if (String(sql).includes('CREATE UNIQUE INDEX `idx_experiment_results_exp_item_attempt`')) {
        throw permissionError;
      }
      return [[]];
    });

    await expect(store.init()).rejects.toMatchObject({
      id: 'MYSQL_STORE_INIT_FAILED',
      cause: permissionError,
    });

    await store.close();
  });

  it('atomically upserts experiment results by experiment, item, and effective attempt', async () => {
    const store = newStore();
    const experiments = (await store.getStore('experiments')) as any;
    const { connection } = poolInstances[poolInstances.length - 1];
    const now = new Date();
    connection.execute
      .mockResolvedValueOnce([[{ datasetId: null }]])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([
        [
          {
            id: 'existing-result',
            experimentId: 'e1',
            itemId: 'i1',
            itemDatasetVersion: 1,
            organizationId: null,
            projectId: null,
            input: JSON.stringify({ patient: 'Alice' }),
            output: JSON.stringify({ diagnosis: 'updated' }),
            groundTruth: null,
            metadata: null,
            error: null,
            startedAt: now,
            completedAt: now,
            retryCount: 0,
            attempt: 0,
            traceId: null,
            status: null,
            tags: null,
            comment: null,
            createdAt: now,
          },
        ],
      ]);

    const result = await experiments.upsertExperimentResult({
      experimentId: 'e1',
      itemId: 'i1',
      itemDatasetVersion: 1,
      input: { patient: 'Alice' },
      output: { diagnosis: 'updated' },
      groundTruth: null,
      error: null,
      startedAt: now,
      completedAt: now,
      retryCount: 0,
    });

    expect(connection.execute.mock.calls[1]?.[0]).toContain('ON DUPLICATE KEY UPDATE');
    expect(connection.execute.mock.calls[2]?.[0]).toContain('AND `attempt` = ?');
    expect(connection.execute.mock.calls[2]?.[1]).toEqual(['e1', 'i1', 0]);
    expect(result.id).toBe('existing-result');
    expect(connection.commit).toHaveBeenCalledOnce();

    await store.close();
  });

  it('preserves the transaction error when the purge barrier rollback fails', async () => {
    const store = newStore();
    const experiments = (await store.getStore('experiments')) as any;
    const { connection } = poolInstances[poolInstances.length - 1];
    const transactionError = new Error('insert failed');
    const rollbackError = new Error('rollback failed');
    connection.execute.mockResolvedValueOnce([[]]).mockRejectedValueOnce(transactionError);
    connection.rollback.mockRejectedValueOnce(rollbackError);

    let thrown: unknown;
    try {
      await experiments.addExperimentResult({
        experimentId: 'e1',
        itemId: 'i1',
        itemDatasetVersion: 1,
        input: null,
        output: null,
        groundTruth: null,
        error: null,
        startedAt: new Date(),
        completedAt: new Date(),
        retryCount: 0,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({
      cause: expect.objectContaining({
        message: 'Transaction and rollback both failed',
        errors: [transactionError, rollbackError],
      }),
    });
    expect(connection.release).toHaveBeenCalledOnce();

    await store.close();
  });

  it('clears user content from linked experiment results during purge', async () => {
    const store = newStore();
    const datasets = (await store.getStore('datasets')) as any;
    const { pool, connection } = poolInstances[poolInstances.length - 1];
    pool.execute.mockResolvedValueOnce([[{ c: 2 }]]);
    connection.execute
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[{ id: 'i1' }]])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[]]);

    await datasets._doPurgeItem({ id: 'i1', datasetId: 'd1' });

    const resultUpdate = connection.execute.mock.calls.find(([sql]) =>
      String(sql).includes('UPDATE `mastra_experiment_results`'),
    );
    expect(resultUpdate?.[0]).toContain('`error` = NULL');
    expect(resultUpdate?.[0]).toContain('`toolMockReport` = NULL');
    expect(resultUpdate?.[0]).toContain('`tags` = NULL');
    expect(resultUpdate?.[0]).toContain('`comment` = NULL');
    expect(resultUpdate?.[1]).toEqual(expect.arrayContaining(['i1', 'd1']));
    expect(connection.commit).toHaveBeenCalledOnce();

    await store.close();
  });

  it('does not reject mock-free dataset items at the guard', async () => {
    const store = newStore();
    const datasets = (await store.getStore('datasets')) as any;

    // No toolMocks → guard passes; the call proceeds to DB access (stubbed),
    // so it must NOT throw the tool-mock error. (It may reject later for other
    // reasons in the stubbed DB, which is fine — we only assert the guard.)
    let guardError: unknown;
    try {
      await datasets._doAddItem({ datasetId: 'd1', input: { q: 'hi' } });
    } catch (err) {
      guardError = err;
    }
    expect(String(guardError ?? '')).not.toMatch(/Tool mocks are not supported/);

    await store.close();
  });
});
