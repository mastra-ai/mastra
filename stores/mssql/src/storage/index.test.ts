import {
  createTestSuite,
  createClientAcceptanceTests,
  createConfigValidationTests,
  createDomainDirectTests,
  createStoreIndexTests,
  createDomainIndexTests,
} from '@internal/storage-test-utils';
import { TABLE_THREADS } from '@mastra/core/storage';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { MemoryMSSQL } from './domains/memory';
import { ScoresMSSQL } from './domains/scores';
import { WorkflowsMSSQL } from './domains/workflows';
import { MSSQLStore } from './index';
import type { MSSQLConfig } from './index';

const TEST_CONFIG: MSSQLConfig = {
  id: process.env.MSSQL_STORE_ID || 'test-mssql-store',
  server: process.env.MSSQL_HOST || 'localhost',
  port: Number(process.env.MSSQL_PORT) || 1433,
  database: process.env.MSSQL_DB || 'master',
  user: process.env.MSSQL_USER || 'sa',
  password: process.env.MSSQL_PASSWORD || 'Your_password123',
};

const CONNECTION_STRING = `Server=${(TEST_CONFIG as any).server},${(TEST_CONFIG as any).port};Database=${(TEST_CONFIG as any).database};User Id=${(TEST_CONFIG as any).user};Password=${(TEST_CONFIG as any).password};Encrypt=true;TrustServerCertificate=true`;

// Helper to create a pre-configured pool for tests
const createTestPool = () =>
  new sql.ConnectionPool({
    server: (TEST_CONFIG as any).server,
    port: (TEST_CONFIG as any).port,
    database: (TEST_CONFIG as any).database,
    user: (TEST_CONFIG as any).user,
    password: (TEST_CONFIG as any).password,
    options: { encrypt: true, trustServerCertificate: true },
  });

// Domain connection config (reusable)
const DOMAIN_CONFIG = {
  server: (TEST_CONFIG as any).server,
  port: (TEST_CONFIG as any).port,
  database: (TEST_CONFIG as any).database,
  user: (TEST_CONFIG as any).user,
  password: (TEST_CONFIG as any).password,
  options: { encrypt: true, trustServerCertificate: true },
};

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Needs a live SQL Server and ENABLE_TESTS=true; `pnpm test` starts the database.
if (process.env.ENABLE_TESTS === 'true') {
  const peerStorage = new MSSQLStore({ ...TEST_CONFIG, id: 'mssql-peer' });
  afterAll(() => peerStorage.close());
  createTestSuite(
    new MSSQLStore(TEST_CONFIG),
    { deterministicScorePagination: true, saveMessagesReturnsStoredDate: true },
    { peerStorage },
  );

  // Pre-configured client (pool) acceptance tests
  createClientAcceptanceTests({
    storeName: 'MSSQLStore',
    expectedStoreName: 'MSSQLStore',
    createStoreWithClient: () =>
      new MSSQLStore({
        id: 'mssql-pool-test',
        pool: createTestPool(),
      }),
  });

  // A domain used on its own does not connect the pool it is given; only MSSQLStore does.
  const connectedPool = createTestPool();
  beforeAll(async () => {
    await connectedPool.connect();
  });
  afterAll(async () => {
    await connectedPool.close();
  });

  // Domain-level pre-configured client tests (using pool directly)
  createDomainDirectTests({
    storeName: 'MSSQL',
    createMemoryDomain: () => new MemoryMSSQL({ pool: connectedPool }),
    createWorkflowsDomain: () => new WorkflowsMSSQL({ pool: connectedPool }),
    createScoresDomain: () => new ScoresMSSQL({ pool: connectedPool }),
  });

  // MSSQL-specific: schemaName option for domains
  describe('MSSQL Domain schemaName Option', () => {
    it('should allow domains to use custom schemaName with connection config', async () => {
      const memoryDomain = new MemoryMSSQL({
        ...DOMAIN_CONFIG,
        schemaName: 'domain_test_schema',
      });

      expect(memoryDomain).toBeDefined();
      await memoryDomain.init();

      // Test a basic operation to verify it works
      const thread = {
        id: `thread-schema-test-${Date.now()}`,
        resourceId: 'test-resource',
        title: 'Test Schema Thread',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const savedThread = await memoryDomain.saveThread({ thread });
      expect(savedThread.id).toBe(thread.id);

      // Clean up thread
      await memoryDomain.deleteThread({ threadId: thread.id });
    });

    it('should allow domains to use pool with custom schemaName', async () => {
      const memoryDomain = new MemoryMSSQL({
        pool: connectedPool,
        schemaName: 'pool_schema_test',
      });

      expect(memoryDomain).toBeDefined();
      await memoryDomain.init();

      // Test a basic operation to verify it works
      const thread = {
        id: `thread-pool-schema-test-${Date.now()}`,
        resourceId: 'test-resource',
        title: 'Test Pool Schema Thread',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const savedThread = await memoryDomain.saveThread({ thread });
      expect(savedThread.id).toBe(thread.id);

      // Clean up thread
      await memoryDomain.deleteThread({ threadId: thread.id });
    });
  });

  describe('MSSQL listWorkflowRuns ordering', () => {
    it('lists runs newest createdAt first even when insertion order disagrees', async () => {
      const pool = createTestPool();
      await pool.connect();
      const workflows = new WorkflowsMSSQL({ pool });
      await workflows.init();
      const workflowName = `ordering-${Date.now()}`;
      const snapshot = { status: 'running', context: {} } as any;
      for (const runId of ['a', 'b', 'c']) {
        await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot });
      }
      // `a` was inserted first but carries the newest createdAt, as with clock skew between app servers.
      const createdAt = { a: 3_000, b: 1_000, c: 2_000 };
      for (const [runId, offset] of Object.entries(createdAt)) {
        await pool
          .request()
          .input('createdAt', sql.DateTime2, new Date(Date.UTC(2026, 0, 1) + offset))
          .input('workflowName', workflowName)
          .input('runId', runId)
          .query(
            'UPDATE [mastra_workflow_snapshot] SET [createdAt] = @createdAt WHERE [workflow_name] = @workflowName AND [run_id] = @runId',
          );
      }

      const { runs } = await workflows.listWorkflowRuns({ workflowName, perPage: 2, page: 0 });
      expect(runs.map(run => run.runId)).toEqual(['a', 'c']);

      await pool
        .request()
        .input('workflowName', workflowName)
        .query('DELETE FROM [mastra_workflow_snapshot] WHERE [workflow_name] = @workflowName');
      await pool.close();
    });
  });
} else {
  describe('MSSQLStore', () => {
    it('should be defined', () => {
      expect(MSSQLStore).toBeDefined();
    });
  });
}

// Configuration validation tests (run even without ENABLE_TESTS)
createConfigValidationTests({
  storeName: 'MSSQLStore',
  createStore: config => new MSSQLStore(config as any),
  validConfigs: [
    {
      description: 'valid server/port config',
      config: {
        id: 'test-store',
        server: 'localhost',
        port: 1433,
        database: 'master',
        user: 'sa',
        password: 'password',
      },
    },
    {
      description: 'config with schemaName',
      config: {
        id: 'test-store',
        server: 'localhost',
        port: 1433,
        database: 'master',
        user: 'sa',
        password: 'password',
        schemaName: 'custom_schema',
      },
    },
    {
      description: 'valid connection string',
      config: { id: 'test-store', connectionString: CONNECTION_STRING },
    },
    {
      description: 'pre-configured ConnectionPool',
      config: {
        id: 'test-store',
        pool: new sql.ConnectionPool({
          server: 'localhost',
          database: 'master',
          user: 'sa',
          password: 'password',
        }),
      },
    },
    {
      description: 'pool with schemaName',
      config: {
        id: 'test-store',
        pool: new sql.ConnectionPool({
          server: 'localhost',
          database: 'master',
          user: 'sa',
          password: 'password',
        }),
        schemaName: 'custom_schema',
      },
    },
    {
      description: 'disableInit with server config',
      config: {
        id: 'test-store',
        server: 'localhost',
        port: 1433,
        database: 'master',
        user: 'sa',
        password: 'password',
        disableInit: true,
      },
    },
    {
      description: 'disableInit with pool config',
      config: {
        id: 'test-store',
        pool: new sql.ConnectionPool({
          server: 'localhost',
          database: 'master',
          user: 'sa',
          password: 'password',
        }),
        disableInit: true,
      },
    },
  ],
  invalidConfigs: [
    {
      description: 'empty server',
      config: {
        id: 'test-store',
        server: '',
        port: 1433,
        database: 'master',
        user: 'sa',
        password: 'password',
      },
      expectedError: /server must be provided/i,
    },
    {
      description: 'empty database',
      config: {
        id: 'test-store',
        server: 'localhost',
        port: 1433,
        database: '',
        user: 'sa',
        password: 'password',
      },
      expectedError: /database must be provided/i,
    },
    {
      description: 'empty connectionString',
      config: { id: 'test-store', connectionString: '' },
      expectedError: /connectionString must be provided/i,
    },
  ],
});

// MSSQL-specific: pool exposure test (run even without ENABLE_TESTS)
describe('MSSQLStore Pool Exposure', () => {
  it('should expose pool as public field', () => {
    const pool = new sql.ConnectionPool({
      server: 'localhost',
      database: 'master',
      user: 'sa',
      password: 'password',
    });

    const store = new MSSQLStore({
      id: 'test-store',
      pool,
    });

    expect(store.pool).toBe(pool);
  });
});

// Index configuration tests (only run when ENABLE_TESTS=true)
if (process.env.ENABLE_TESTS === 'true') {
  // Helper to check if a MSSQL index exists in a specific schema
  const mssqlIndexExists = async (store: MSSQLStore, namePattern: string): Promise<boolean> => {
    const schemaName = (store as any).schema || 'dbo';
    try {
      const result = await store.pool.request().input('schemaName', schemaName).input('namePattern', `%${namePattern}%`)
        .query(`
          SELECT 1 as found
          FROM sys.indexes i
          INNER JOIN sys.tables t ON i.object_id = t.object_id
          INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
          WHERE s.name = @schemaName AND i.name LIKE @namePattern
        `);
      return result.recordset.length > 0;
    } catch {
      return false;
    }
  };

  // Store-level index configuration tests
  // Uses unique schema names to avoid index collision between tests
  const storeTestId = Math.floor(Date.now() / 1000) % 100000;
  createStoreIndexTests({
    storeName: 'MSSQLStore',
    createDefaultStore: () =>
      new MSSQLStore({
        ...TEST_CONFIG,
        id: 'mssql-idx-default',
        schemaName: `idx_s_${storeTestId}_d`,
      }),
    createStoreWithSkipDefaults: () =>
      new MSSQLStore({
        ...TEST_CONFIG,
        id: 'mssql-idx-skip',
        schemaName: `idx_s_${storeTestId}_s`,
        skipDefaultIndexes: true,
      }),
    createStoreWithCustomIndexes: indexes =>
      new MSSQLStore({
        ...TEST_CONFIG,
        id: 'mssql-idx-custom',
        schemaName: `idx_s_${storeTestId}_c`,
        indexes: indexes.map(idx => ({
          name: idx.name,
          table: (idx as any).table || TABLE_THREADS,
          columns: (idx as any).columns || ['title'],
        })),
      }),
    createStoreWithInvalidTable: indexes =>
      new MSSQLStore({
        ...TEST_CONFIG,
        id: 'mssql-idx-invalid',
        schemaName: `idx_s_${storeTestId}_i`,
        indexes: indexes.map(idx => ({
          name: idx.name,
          table: (idx as any).table || 'nonexistent_table_xyz',
          columns: (idx as any).columns || ['id'],
        })),
      }),
    indexExists: (store, pattern) => mssqlIndexExists(store as MSSQLStore, pattern),
    defaultIndexPattern: 'threads_resourceid',
    customIndexName: 'custom_mssql_test_idx',
    customIndexDef: {
      name: 'custom_mssql_test_idx',
      table: TABLE_THREADS,
      columns: ['title'],
    },
    invalidTableIndexDef: {
      name: 'invalid_table_idx',
      table: 'nonexistent_table_xyz',
      columns: ['id'],
    },
  });

  // Domain-level index configuration tests (using MemoryMSSQL as representative)
  // Uses unique schema names to avoid index collision between tests
  const domainTestId = (Math.floor(Date.now() / 1000) % 100000) + 1;
  let currentDomainTestSchema = '';

  createDomainIndexTests({
    domainName: 'MemoryMSSQL',
    createDefaultDomain: () => {
      currentDomainTestSchema = `idx_d_${domainTestId}_d`;
      return new MemoryMSSQL({
        ...DOMAIN_CONFIG,
        schemaName: currentDomainTestSchema,
      });
    },
    createDomainWithSkipDefaults: () => {
      currentDomainTestSchema = `idx_d_${domainTestId}_s`;
      return new MemoryMSSQL({
        ...DOMAIN_CONFIG,
        schemaName: currentDomainTestSchema,
        skipDefaultIndexes: true,
      });
    },
    createDomainWithCustomIndexes: indexes => {
      currentDomainTestSchema = `idx_d_${domainTestId}_c`;
      return new MemoryMSSQL({
        ...DOMAIN_CONFIG,
        schemaName: currentDomainTestSchema,
        indexes: indexes.map(idx => ({
          name: idx.name,
          table: (idx as any).table || TABLE_THREADS,
          columns: (idx as any).columns || ['title'],
        })),
      });
    },
    createDomainWithInvalidTable: indexes => {
      currentDomainTestSchema = `idx_d_${domainTestId}_i`;
      return new MemoryMSSQL({
        ...DOMAIN_CONFIG,
        schemaName: currentDomainTestSchema,
        indexes: indexes.map(idx => ({
          name: idx.name,
          table: (idx as any).table || 'nonexistent_table_xyz',
          columns: (idx as any).columns || ['id'],
        })),
      });
    },
    indexExists: async (_domain, pattern) => {
      // Create a fresh pool to check indexes
      const pool = createTestPool();
      try {
        await pool.connect();
        const result = await pool
          .request()
          .input('schemaName', currentDomainTestSchema)
          .input('namePattern', `%${pattern}%`).query(`
            SELECT 1 as found
            FROM sys.indexes i
            INNER JOIN sys.tables t ON i.object_id = t.object_id
            INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
            WHERE s.name = @schemaName AND i.name LIKE @namePattern
          `);
        return result.recordset.length > 0;
      } finally {
        await pool.close();
      }
    },
    defaultIndexPattern: 'threads_resourceid',
    customIndexName: 'custom_memory_mssql_idx',
    customIndexDef: {
      name: 'custom_memory_mssql_idx',
      table: TABLE_THREADS,
      columns: ['title'],
    },
    invalidTableIndexDef: {
      name: 'invalid_domain_table_idx',
      table: 'nonexistent_table_xyz',
      columns: ['id'],
    },
  });
}

// No live DB needed here, so unlike the rest this suite isn't gated behind ENABLE_TESTS.
describe('MemoryMSSQL error propagation (no empty-on-error)', () => {
  // These reads used to swallow DB errors and return an empty page, so an outage
  // looked exactly like "no data". They should throw instead.
  const createFailingDomain = () => {
    const pool = {
      request: () => ({
        input: vi.fn(),
        query: vi.fn().mockRejectedValue(new Error('simulated backend outage')),
      }),
    };
    return new MemoryMSSQL({ pool: pool as any });
  };

  // Also check the cause is the original error, so a broken mock can't pass as
  // a real outage.
  const expectOutage = async (promise: Promise<unknown>, idPattern: RegExp) => {
    const err: any = await promise.then(
      () => {
        throw new Error('expected the read to reject, but it resolved');
      },
      e => e,
    );
    expect(err).toMatchObject({ id: expect.stringMatching(idPattern) });
    expect(String(err?.cause?.message ?? err?.message)).toContain('simulated backend outage');
  };

  it('listThreads re-throws backend failures instead of returning empty', async () => {
    await expectOutage(createFailingDomain().listThreads({}), /LIST_THREADS.*FAILED/);
  });

  it('listMessages re-throws backend failures instead of returning empty', async () => {
    await expectOutage(createFailingDomain().listMessages({ threadId: 'thread-err' }), /LIST_MESSAGES.*FAILED/);
  });

  it('listMessagesById re-throws backend failures instead of returning empty', async () => {
    await expectOutage(
      createFailingDomain().listMessagesById({ messageIds: ['msg-err'] }),
      /LIST_MESSAGES_BY_ID.*FAILED/,
    );
  });
});
