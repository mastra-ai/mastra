import {
  createTestSuite,
  createClientAcceptanceTests,
  createConfigValidationTests,
  createDomainDirectTests,
  createStoreIndexTests,
  createDomainIndexTests,
} from '@internal/storage-test-utils';
import { Mastra } from '@mastra/core/mastra';
import type { CreateIndexOptions } from '@mastra/core/storage';
import { TABLE_THREADS } from '@mastra/core/storage';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { Pool } from 'pg';
import { afterAll, describe, it, expect, vi } from 'vitest';
import { z } from 'zod/v4';

import { schemaNamePrefix } from '../shared/schema-name';
import { PoolAdapter } from './client';
import { generateIndexSQL } from './db';
import { buildConstraintName, POSTGRES_IDENTIFIER_MAX_LENGTH } from './db/constraint-utils';
import { BackgroundTasksPG } from './domains/background-tasks';
import { ChannelsPG } from './domains/channels';
import { DatasetsPG } from './domains/datasets';
import { ExperimentsPG } from './domains/experiments';
import { MCPClientsPG } from './domains/mcp-clients';
import { MCPServersPG } from './domains/mcp-servers';
import { MemoryPG } from './domains/memory';
import { NotificationsPG } from './domains/notifications';
import { ObservabilityPG } from './domains/observability';
import { PromptBlocksPG } from './domains/prompt-blocks';
import { SchedulesPG } from './domains/schedules';
import { ScorerDefinitionsPG } from './domains/scorer-definitions';
import { ScoresPG } from './domains/scores';
import { SkillsPG } from './domains/skills';
import { ToolProviderConnectionsPG } from './domains/tool-provider-connections';
import { WorkflowDefinitionsPG } from './domains/workflow-definitions';
import { WorkflowsPG, workflowSnapshotStatusIndexName, workflowSnapshotThreadIdIndexName } from './domains/workflows';
import { WorkspacesPG } from './domains/workspaces';
import { pgTests, TEST_CONFIG, connectionString } from './test-utils';
import { PostgresStore, exportSchemas } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Each suite gets a second store on the same database and schema, with its own pool, standing in
// for another process in the races of the pending-signal tests.
const peers: PostgresStore[] = [];
const withPeer = (config: typeof TEST_CONFIG, name: string) => {
  const peerStorage = new PostgresStore({ ...config, id: `${config.id}-${name}-peer` });
  peers.push(peerStorage);
  createTestSuite(new PostgresStore(config), {}, { peerStorage });
};

withPeer(TEST_CONFIG, 'public');
withPeer({ ...TEST_CONFIG, schemaName: 'my_schema' }, 'my-schema');
// Schema names that are only valid when quoted, e.g. one schema per tenant (#24790)
withPeer({ ...TEST_CONFIG, schemaName: 'my-tenant' }, 'my-tenant');

afterAll(async () => {
  await Promise.all(peers.map(peer => peer.close()));
});

describe('agent persistence', () => {
  it('persists a sparse model-only agent override', async () => {
    const store = new PostgresStore(TEST_CONFIG);
    const agentId = `model-owned-agent-${Date.now()}`;

    try {
      await store.init();
      const agents = await store.getStore('agents');
      if (!agents) throw new Error('Agents storage is unavailable');

      await agents.create({
        // @ts-expect-error Sparse Editor-owned overrides intentionally omit code-owned instructions and model.
        agent: {
          id: agentId,
          name: 'Model Owned Agent',
          modelList: [
            {
              id: 'primary',
              provider: 'openai',
              modelId: 'gpt-5.1',
              enabled: true,
              maxRetries: 0,
            },
          ],
        },
      });

      const version = await agents.getVersionByNumber(agentId, 1);
      expect(version).toMatchObject({
        name: 'Model Owned Agent',
        instructions: '',
        model: {},
        modelList: [
          {
            id: 'primary',
            provider: 'openai',
            modelId: 'gpt-5.1',
            enabled: true,
            maxRetries: 0,
          },
        ],
      });
    } finally {
      await store.close();
    }
  });
});

// Helper to create a pre-configured pg.Pool
const createTestPool = () => {
  return new Pool({ connectionString });
};

describe('read/write pools', () => {
  it('falls back to the writer pool when readPool is omitted', async () => {
    const writePool = createTestPool();
    const store = new PostgresStore({ id: 'pg-write-pool-test', writePool });

    try {
      expect(store.pool).toBe(writePool);
      expect(store.readPool).toBe(writePool);
      expect(store.readDb).toBe(store.db);
    } finally {
      await store.close();
      await writePool.end();
    }
  });

  it('routes plain reads to readPool and writes to writePool', async () => {
    const writePool = createTestPool();
    const readPool = createTestPool();
    const writeQuery = vi.spyOn(writePool, 'query').mockResolvedValue({ rows: [], rowCount: 1 } as never);
    const readQuery = vi.spyOn(readPool, 'query').mockResolvedValue({ rows: [], rowCount: 0 } as never);
    const store = new PostgresStore({ id: 'pg-read-write-pool-test', writePool, readPool });
    const blobs = await store.getStore('blobs');

    try {
      await blobs.get('hash');
      expect(readQuery).toHaveBeenCalledWith(expect.stringContaining('SELECT'), ['hash']);
      expect(writeQuery).not.toHaveBeenCalled();

      await blobs.delete('hash');
      expect(writeQuery).toHaveBeenCalledWith(expect.stringContaining('DELETE'), ['hash']);
    } finally {
      await store.close();
      await Promise.all([writePool.end(), readPool.end()]);
    }
  });

  it('keeps read-modify-write paths on the writer even when the replica lags', async () => {
    const writePool = createTestPool();
    const readPool = createTestPool();
    // Simulate a replica that never catches up: every read sees an empty table.
    const readQuery = vi.spyOn(readPool, 'query').mockResolvedValue({ rows: [], rowCount: 0 } as never);
    const store = new PostgresStore({ id: 'pg-lagging-replica-test', writePool, readPool });

    try {
      await store.init();
      const memory = await store.getStore('memory');
      const agents = await store.getStore('agents');
      const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const threadId = `lag-thread-${suffix}`;
      const agentId = `lag-agent-${suffix}`;
      const now = new Date();

      await memory.saveThread({
        thread: {
          id: threadId,
          resourceId: 'lag-resource',
          title: 'before',
          metadata: { a: 1 },
          createdAt: now,
          updatedAt: now,
        },
      });
      // Public read goes to the (lagging) reader, so it must not see the thread yet.
      expect(await memory.getThreadById({ threadId })).toBeNull();
      expect(readQuery).toHaveBeenCalled();

      // Mutation paths must validate/merge against the writer, not the reader.
      await memory.saveMessages({
        messages: [
          {
            id: `lag-msg-${suffix}`,
            threadId,
            resourceId: 'lag-resource',
            role: 'user',
            type: 'text',
            content: { format: 2, parts: [{ type: 'text', text: 'hi' }] },
            createdAt: now,
          },
        ],
      });
      const updated = await memory.updateThread({ id: threadId, title: 'after', metadata: { b: 2 } });
      expect(updated.title).toBe('after');
      expect(updated.metadata).toEqual({ a: 1, b: 2 });

      await agents.create({
        agent: { id: agentId, name: 'lag', instructions: 'x', model: { provider: 'p', name: 'm' } },
      });
      expect(await agents.getById(agentId)).toBeNull();
      const updatedAgent = await agents.update({ id: agentId, metadata: { touched: true } });
      expect(updatedAgent.metadata).toEqual({ touched: true });

      // Base-class dataset flows (core DatasetsStorage) gate on a dataset lookup
      // before delegating to the PG writer; that gate must also use the writer.
      const datasets = await store.getStore('datasets');
      const filters = { organizationId: `lag-org-${suffix}`, projectId: `lag-proj-${suffix}` };
      const dataset = await datasets.createDataset({ name: 'lag', ...filters });
      expect(await datasets.getDatasetById({ id: dataset.id, filters })).toBeNull();
      const updatedDataset = await datasets.updateDataset({
        id: dataset.id,
        filters,
        description: 'after',
        inputSchema: { type: 'object' },
      });
      expect(updatedDataset.description).toBe('after');
      const [item] = await datasets.batchInsertItems({
        datasetId: dataset.id,
        filters,
        items: [{ input: { q: 1 } }],
      });
      await datasets.updateItem({ id: item!.id, datasetId: dataset.id, filters, input: { q: 2 } });
      // Schema validation must list existing items from the writer: the lagging
      // replica sees no items, so a schema the stored item violates would pass.
      await expect(
        datasets.updateDataset({
          id: dataset.id,
          filters,
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        }),
      ).rejects.toThrow(/schema/i);
      await datasets.batchDeleteItems({ datasetId: dataset.id, filters, itemIds: [item!.id] });
      await datasets.deleteDataset({ id: dataset.id, filters });

      await memory.deleteThread({ threadId });
      await agents.delete(agentId);
    } finally {
      await store.close();
      await Promise.all([writePool.end(), readPool.end()]);
    }
  });

  it('reads the observational memory head from the writer even when the replica lags', async () => {
    const writePool = createTestPool();
    const readPool = createTestPool();
    // A replica that never catches up: every read sees an empty table.
    vi.spyOn(readPool, 'query').mockResolvedValue({ rows: [], rowCount: 0 } as never);
    const store = new PostgresStore({ id: 'pg-lagging-replica-om-test', writePool, readPool });

    try {
      await store.init();
      const memory = await store.getStore('memory');
      const resourceId = `lag-om-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const first = await memory.initializeObservationalMemory({
        threadId: null,
        resourceId,
        scope: 'resource',
        config: {},
      });
      const next = await memory.createReflectionGeneration({ currentRecord: first, reflection: '- r', tokenCount: 1 });

      // Lifecycle retries re-read the head; a stale (or missing) head would exhaust them.
      const head = await memory.getObservationalMemory(null, resourceId);
      expect(head?.id).toBe(next.id);
      expect(head?.supersededBy ?? null).toBeNull();

      await memory.clearObservationalMemory(null, resourceId);
    } finally {
      await store.close();
      await Promise.all([writePool.end(), readPool.end()]);
    }
  });

  it('does not close caller-provided reader or writer pools', async () => {
    const writePool = createTestPool();
    const readPool = createTestPool();
    const writeEnd = vi.spyOn(writePool, 'end');
    const readEnd = vi.spyOn(readPool, 'end');
    const store = new PostgresStore({ id: 'pg-read-write-close-test', writePool, readPool });

    await store.close();
    expect(writeEnd).not.toHaveBeenCalled();
    expect(readEnd).not.toHaveBeenCalled();

    await Promise.all([writePool.end(), readPool.end()]);
  });

  it('rejects pool and writePool together', async () => {
    const pool = createTestPool();
    const writePool = createTestPool();

    try {
      expect(() => new PostgresStore({ id: 'pg-invalid-pools-test', pool, writePool } as never)).toThrow(
        'provide either pool or writePool, not both',
      );
    } finally {
      await Promise.all([pool.end(), writePool.end()]);
    }
  });
});

// Pre-configured pool acceptance tests
createClientAcceptanceTests({
  storeName: 'PostgresStore',
  expectedStoreName: 'PostgresStore',
  createStoreWithClient: () => {
    const pool = createTestPool();
    return new PostgresStore({
      id: 'pg-pool-test',
      pool,
    });
  },
});

// Domain-level pre-configured pool tests
createDomainDirectTests({
  storeName: 'PostgreSQL',
  createMemoryDomain: () => {
    const pool = createTestPool();
    return new MemoryPG({ pool });
  },
  createWorkflowsDomain: () => {
    const pool = createTestPool();
    return new WorkflowsPG({ pool });
  },
  createScoresDomain: () => {
    const pool = createTestPool();
    return new ScoresPG({ pool });
  },
  createDatasetsDomain: () => {
    const pool = createTestPool();
    return new DatasetsPG({ pool });
  },
  createExperimentsDomain: () => {
    const pool = createTestPool();
    return new ExperimentsPG({ pool });
  },
});

// Configuration validation tests
createConfigValidationTests({
  storeName: 'PostgresStore',
  createStore: config => new PostgresStore(config as any),
  validConfigs: [
    {
      description: 'valid host-based config',
      config: {
        id: 'test-store',
        host: 'localhost',
        port: 5432,
        database: 'test',
        user: 'test',
        password: 'test',
      },
    },
    {
      description: 'valid connection string',
      config: { id: 'test-store', connectionString: 'postgresql://user:pass@localhost/db' },
    },
    {
      description: 'config with schemaName',
      config: {
        id: 'test-store',
        host: 'localhost',
        port: 5432,
        database: 'test',
        user: 'test',
        password: 'test',
        schemaName: 'custom_schema',
      },
    },
    {
      description: 'connectionString with schemaName',
      config: {
        id: 'test-store',
        connectionString: 'postgresql://user:pass@localhost/db',
        schemaName: 'custom_schema',
      },
    },
    {
      description: 'pre-configured pg.Pool',
      config: { id: 'test-store', pool: createTestPool() },
    },
    {
      description: 'pool with schemaName',
      config: { id: 'test-store', pool: createTestPool(), schemaName: 'custom_schema' },
    },
    {
      description: 'disableInit with host config',
      config: {
        id: 'test-store',
        host: 'localhost',
        port: 5432,
        database: 'test',
        user: 'test',
        password: 'test',
        disableInit: true,
      },
    },
    {
      description: 'disableInit with pool',
      config: { id: 'test-store', pool: createTestPool(), disableInit: true },
    },
    {
      description: 'connectionString with ssl: true',
      config: { id: 'test-store', connectionString: 'postgresql://user:pass@localhost/db', ssl: true },
    },
    {
      description: 'host config with ssl object',
      config: {
        id: 'test-store',
        host: 'localhost',
        port: 5432,
        database: 'test',
        user: 'test',
        password: 'test',
        ssl: { rejectUnauthorized: false },
      },
    },
    {
      description: 'host config with pool options',
      config: {
        id: 'test-store',
        host: 'localhost',
        port: 5432,
        database: 'test',
        user: 'test',
        password: 'test',
        max: 30,
        idleTimeoutMillis: 60000,
      },
    },
  ],
  invalidConfigs: [
    {
      description: 'empty connectionString',
      config: { id: 'test-store', connectionString: '' },
      expectedError: /connectionString must be provided and cannot be empty/i,
    },
    {
      description: 'empty host',
      config: { id: 'test-store', host: '', port: 5432, database: 'test', user: 'test', password: 'test' },
      expectedError: /host must be provided/i,
    },
    {
      description: 'empty database',
      config: { id: 'test-store', host: 'localhost', port: 5432, database: '', user: 'test', password: 'test' },
      expectedError: /database must be provided/i,
    },
    {
      description: 'empty user',
      config: { id: 'test-store', host: 'localhost', port: 5432, database: 'test', user: '', password: 'test' },
      expectedError: /user must be provided/i,
    },
    {
      description: 'empty password',
      config: { id: 'test-store', host: 'localhost', port: 5432, database: 'test', user: 'test', password: '' },
      expectedError: /password must be provided/i,
    },
    {
      description: 'missing required fields',
      config: { id: 'test-store', user: 'test' },
      expectedError: /invalid config.*Provide either.*pool.*connectionString.*host/i,
    },
    {
      description: 'completely empty config',
      config: { id: 'test-store' },
      expectedError: /invalid config.*Provide either.*pool.*connectionString.*host/i,
    },
  ],
});

// PG-specific tests (public fields, table quoting, permissions, function namespace, timestamp fallback, Cloud SQL, etc.)
pgTests();

// Helper to check if a PostgreSQL index exists in a specific schema
const pgIndexExists = async (store: PostgresStore, namePattern: string): Promise<boolean> => {
  // PostgresStore exposes schema through .schema property
  const schemaName = (store as any).schema || 'public';
  const result = await store.db.oneOrNone<{ exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname ILIKE $2) AS exists`,
    [schemaName, `%${namePattern}%`],
  );
  return result?.exists === true;
};

// Store-level index configuration tests
// Uses unique schema names to avoid index collision between tests
const storeTestId = Math.floor(Date.now() / 1000) % 100000; // Short unique ID
createStoreIndexTests({
  storeName: 'PostgresStore',
  createDefaultStore: () =>
    new PostgresStore({ ...TEST_CONFIG, id: 'pg-idx-default', schemaName: `idx_s_${storeTestId}_d` }),
  createStoreWithSkipDefaults: () =>
    new PostgresStore({
      ...TEST_CONFIG,
      id: 'pg-idx-skip',
      schemaName: `idx_s_${storeTestId}_s`,
      skipDefaultIndexes: true,
    }),
  createStoreWithCustomIndexes: indexes =>
    new PostgresStore({
      ...TEST_CONFIG,
      id: 'pg-idx-custom',
      schemaName: `idx_s_${storeTestId}_c`,
      indexes: indexes as any,
    }),
  createStoreWithInvalidTable: indexes =>
    new PostgresStore({
      ...TEST_CONFIG,
      id: 'pg-idx-invalid',
      schemaName: `idx_s_${storeTestId}_i`,
      indexes: indexes as any,
    }),
  indexExists: (store, pattern) => pgIndexExists(store as PostgresStore, pattern),
  defaultIndexPattern: 'threads_resourceid_createdat',
  customIndexName: 'custom_pg_test_idx',
  customIndexDef: {
    name: 'custom_pg_test_idx',
    table: TABLE_THREADS,
    columns: ['title'],
  },
  invalidTableIndexDef: {
    name: 'invalid_table_idx',
    table: 'nonexistent_table_xyz',
    columns: ['id'],
  },
});

// Domain-level index configuration tests (using MemoryPG as representative)
// Uses unique schema names to avoid index collision between tests
const domainTestId = (Math.floor(Date.now() / 1000) % 100000) + 1; // Short unique ID (different from store)
let currentDomainTestSchema = '';

createDomainIndexTests({
  domainName: 'MemoryPG',
  createDefaultDomain: () => {
    currentDomainTestSchema = `idx_d_${domainTestId}_d`;
    const pool = createTestPool();
    return new MemoryPG({ pool, schemaName: currentDomainTestSchema });
  },
  createDomainWithSkipDefaults: () => {
    currentDomainTestSchema = `idx_d_${domainTestId}_s`;
    const pool = createTestPool();
    return new MemoryPG({ pool, schemaName: currentDomainTestSchema, skipDefaultIndexes: true });
  },
  createDomainWithCustomIndexes: indexes => {
    currentDomainTestSchema = `idx_d_${domainTestId}_c`;
    const pool = createTestPool();
    return new MemoryPG({ pool, schemaName: currentDomainTestSchema, indexes: indexes as any });
  },
  createDomainWithInvalidTable: indexes => {
    currentDomainTestSchema = `idx_d_${domainTestId}_i`;
    const pool = createTestPool();
    return new MemoryPG({ pool, schemaName: currentDomainTestSchema, indexes: indexes as any });
  },
  indexExists: async (_domain, pattern) => {
    // Create a fresh pool to check indexes
    const pool = createTestPool();
    try {
      const result = await pool.query(
        `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname ILIKE $2) AS exists`,
        [currentDomainTestSchema, `%${pattern}%`],
      );
      return result.rows[0]?.exists === true;
    } finally {
      await pool.end();
    }
  },
  defaultIndexPattern: 'threads_resourceid_createdat',
  customIndexName: 'custom_memory_test_idx',
  customIndexDef: {
    name: 'custom_memory_test_idx',
    table: TABLE_THREADS,
    columns: ['title'],
  },
  invalidTableIndexDef: {
    name: 'invalid_domain_table_idx',
    table: 'nonexistent_table_xyz',
    columns: ['id'],
  },
});

describe('MemoryPG error propagation (no empty-on-error)', () => {
  // These reads used to swallow DB errors and return an empty page, so an outage
  // looked exactly like "no data". They should throw instead.
  const createFailingDomain = () => {
    const pool = { query: vi.fn().mockRejectedValue(new Error('simulated backend outage')) };
    return new MemoryPG({ pool: pool as any });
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

  it('listMessagesByResourceId re-throws backend failures instead of returning empty', async () => {
    await expectOutage(
      createFailingDomain().listMessagesByResourceId({ resourceId: 'res-err' }),
      /LIST_MESSAGES_BY_RESOURCE_ID.*FAILED/,
    );
  });

  it('listMessagesById re-throws backend failures instead of returning empty', async () => {
    await expectOutage(
      createFailingDomain().listMessagesById({ messageIds: ['msg-err'] }),
      /LIST_MESSAGES_BY_ID.*FAILED/,
    );
  });
});

// Pool integration tests
describe('PostgresStore pool integration', () => {
  it('should expose the same pool instance that was passed in', async () => {
    const pool = createTestPool();
    const store = new PostgresStore({ id: 'pool-test', pool });
    expect(store.pool).toBe(pool);
    await pool.end();
  });

  it('should not close a passed-in pool when close() is called', async () => {
    const pool = createTestPool();
    const store = new PostgresStore({ id: 'shared-pool-test', pool });

    await store.close();

    // Pool should still be usable after store.close()
    const result = await pool.query('SELECT 1 as test');
    expect(result.rows[0].test).toBe(1);

    await pool.end();
  });

  it('should close pool when close() is called on internally-created pool', async () => {
    const store = new PostgresStore({
      id: 'close-test',
      connectionString,
    });

    expect(store.pool).toBeDefined();
    await store.close();

    // Pool should be closed now
    await expect(store.pool.query('SELECT 1')).rejects.toThrow();
  });
});

describe('WorkflowsPG snapshot sanitization', () => {
  it('round-trips workflow-executed backslash content and strips null characters', async () => {
    const pool = createTestPool();
    const store = new PostgresStore({ id: `pg-sanitize-${Date.now()}`, pool });
    const workflowName = `sanitize-roundtrip-${Date.now()}`;
    const runId = `run-${Date.now()}`;

    const captureStep = createStep({
      id: 'capture-special-strings',
      inputSchema: z.object({
        invalidEscapeV: z.string(),
        invalidEscapeK: z.string(),
        backslashSpace: z.string(),
        validEscape: z.string(),
        nullCharContent: z.string(),
      }),
      outputSchema: z.object({
        invalidEscapeV: z.string(),
        invalidEscapeK: z.string(),
        backslashSpace: z.string(),
        validEscape: z.string(),
        nullCharContent: z.string(),
      }),
      execute: async ({ inputData }) => inputData,
    });

    const workflow = createWorkflow({
      id: workflowName,
      inputSchema: z.object({
        invalidEscapeV: z.string(),
        invalidEscapeK: z.string(),
        backslashSpace: z.string(),
        validEscape: z.string(),
        nullCharContent: z.string(),
      }),
      outputSchema: z.object({
        invalidEscapeV: z.string(),
        invalidEscapeK: z.string(),
        backslashSpace: z.string(),
        validEscape: z.string(),
        nullCharContent: z.string(),
      }),
    })
      .then(captureStep)
      .commit();

    const inputData = {
      invalidEscapeV: 'Omschr\\vijving',
      invalidEscapeK: 'Toepassel\\k',
      backslashSpace: 'hello\\ world',
      validEscape: 'line1\nline2',
      nullCharContent: 'prefix\u0000suffix',
    };

    try {
      await store.init();

      const mastra = new Mastra({
        logger: false,
        storage: store,
        workflows: { [workflowName]: workflow },
      });

      workflow.__registerMastra(mastra);

      const run = await workflow.createRun({ runId });
      const result = await run.start({ inputData });

      expect(result.status).toBe('success');
      expect(result.steps['capture-special-strings']).toMatchObject({
        status: 'success',
        output: {
          invalidEscapeV: 'Omschr\\vijving',
          invalidEscapeK: 'Toepassel\\k',
          backslashSpace: 'hello\\ world',
          validEscape: 'line1\nline2',
          nullCharContent: 'prefix\u0000suffix',
        },
      });

      const workflows = await store.getStore('workflows');
      const loadedSnapshot = await workflows?.loadWorkflowSnapshot({ workflowName, runId });
      expect(loadedSnapshot).toBeDefined();
      expect((loadedSnapshot as any)?.context['capture-special-strings']).toMatchObject({
        status: 'success',
        output: {
          invalidEscapeV: 'Omschr\\vijving',
          invalidEscapeK: 'Toepassel\\k',
          backslashSpace: 'hello\\ world',
          validEscape: 'line1\nline2',
          nullCharContent: 'prefixsuffix',
        },
      });

      const { runs } = await workflows!.listWorkflowRuns({ workflowName, status: 'success' });
      const storedRun = runs.find(run => run.runId === runId);
      expect(storedRun).toBeDefined();
      expect((storedRun?.snapshot as any)?.context['capture-special-strings']).toMatchObject({
        status: 'success',
        output: {
          invalidEscapeV: 'Omschr\\vijving',
          invalidEscapeK: 'Toepassel\\k',
          backslashSpace: 'hello\\ world',
          validEscape: 'line1\nline2',
          nullCharContent: 'prefixsuffix',
        },
      });
    } finally {
      await pool.end();
    }
  });
});

/**
 * Real-Postgres regression for https://github.com/mastra-ai/mastra/issues/17679
 *
 * The simulation tests in packages/core prove the architectural shape
 * of the bug — that MastraCompositeStore.init() broadcasts DDL across
 * the pool via Promise.all. These tests prove the same bug exhibits on
 * an actual `pg.Pool` against an actual Postgres instance under
 * Supabase-shaped constraints (tight pool budget, tight statement
 * timeout), and that the fix resolves it end-to-end.
 *
 * Each test uses a unique `schemaName` so it runs in isolation against
 * the shared `pg-test-db` container and never interferes with the
 * baseline `createTestSuite(...)` runs above.
 */
describe('PostgresStore.init() — parallel DDL fan-out (issue #17679)', () => {
  /** Best-effort isolation: each test runs against its own schema. */
  async function dropSchema(schemaName: string) {
    try {
      const cleanup = new Pool({ connectionString });
      await cleanup.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await cleanup.end();
    } catch {}
  }

  /**
   * Instruments a Pool to observe init-time fan-out. Tracks:
   *   - totalQueries / peakInFlight: concurrent `pool.query()` calls
   *   - totalConnects / peakClientsCheckedOut: concurrent `pool.connect()`
   *     checkouts (the underlying resource a transaction pooler bills)
   *
   * Both metrics are needed because different fixes show up in different
   * places: per-statement serialization shows up in `pool.query()`, while
   * pinning all DDL to one backend shows up as a single `pool.connect()`
   * with zero `pool.query()` traffic.
   */
  function instrumentPool(pool: Pool) {
    const state = {
      inFlight: 0,
      peakInFlight: 0,
      totalQueries: 0,
      checkedOut: 0,
      peakClientsCheckedOut: 0,
      totalConnects: 0,
    };

    const originalQuery = pool.query.bind(pool);
    (pool as any).query = async (...args: any[]) => {
      state.inFlight++;
      state.totalQueries++;
      state.peakInFlight = Math.max(state.peakInFlight, state.inFlight);
      try {
        return await (originalQuery as any)(...args);
      } finally {
        state.inFlight--;
      }
    };

    const originalConnect = pool.connect.bind(pool);
    (pool as any).connect = async () => {
      const client = await (originalConnect as any)();
      state.checkedOut++;
      state.totalConnects++;
      state.peakClientsCheckedOut = Math.max(state.peakClientsCheckedOut, state.checkedOut);
      const originalRelease = client.release.bind(client);
      client.release = (...args: any[]) => {
        state.checkedOut--;
        return originalRelease(...args);
      };
      return client;
    };

    return state;
  }

  it('init() must serialize DDL — peak concurrent pool.query() calls stays at 1', async () => {
    // This is the strongest, most reliable witness to the bug. Unlike
    // the symptoms (statement_timeout, connectionTimeoutMillis) which
    // only surface under Supabase-grade latency amplification and
    // can't be reproduced reliably against a local Postgres, the
    // fan-out itself is directly observable on the pg.Pool the moment
    // init() runs.
    //
    // BEFORE THE FIX: every domain's chained `pool.query(...)` calls
    //   each take their own backend, all concurrently via
    //   `Promise.all`. peakInFlight on this codebase is ~340 (well
    //   over the pool's `max: 20`).
    // AFTER THE FIX: serialized init touches one backend at a time so
    //   peakInFlight === 1.
    //
    // The Supabase production symptom (`canceling statement due to
    // statement timeout`) follows directly from this: any peakInFlight
    // > 1 means DDL is racing on the same relation, and on a real
    // Supabase pooler that race amplifies into the reported timeout.
    const schemaName = `it17679_fanout_${Date.now()}`;
    const pool = new Pool({ connectionString, max: 20 });
    const probe = instrumentPool(pool);

    const store = new PostgresStore({ id: `pg-17679-fanout-${Date.now()}`, pool, schemaName });

    try {
      await store.init();
      // Sanity: init actually ran DDL through SOME path (either pooled
      // queries via pool.query, or a pinned client via pool.connect()).
      expect(probe.totalQueries + probe.totalConnects).toBeGreaterThan(0);
      // The real invariant: at most one backend is in use at any moment
      // during init, whether it's because we serialized per-statement
      // queries (peakInFlight stays at 1, peakClientsCheckedOut === 0)
      // or because we pinned every domain's DDL to a single backend
      // (peakClientsCheckedOut === 1, peakInFlight === 0).
      const peakBackendsInUse = Math.max(probe.peakInFlight, probe.peakClientsCheckedOut);
      expect(peakBackendsInUse).toBe(1);
    } finally {
      await dropSchema(schemaName);
      await store.close();
      await pool.end();
    }
  });

  it('init() must not over-acquire pool slots even when the pool is small (max=2)', async () => {
    // Complementary check: the bug isn't just about peak concurrency
    // in a generous pool — it manifests as "every domain is asking for
    // a connection right now" under any pool size. Here we shrink the
    // pool to 2 and assert at most one backend is in use.
    //
    // BEFORE THE FIX: peakInFlight saturates at 2 (the pool max) and
    //   the other ~340 calls just queue. The init "succeeds" but the
    //   pool is a bottleneck and any per-connection latency (real
    //   Supabase pooler) amplifies that queue into seconds.
    // AFTER THE FIX (either per-statement serial or single-backend
    //   pinning): at most one backend in use.
    const schemaName = `it17679_small_pool_${Date.now()}`;
    const pool = new Pool({ connectionString, max: 2 });
    const probe = instrumentPool(pool);

    const store = new PostgresStore({ id: `pg-17679-small-pool-${Date.now()}`, pool, schemaName });

    try {
      await store.init();
      const peakBackendsInUse = Math.max(probe.peakInFlight, probe.peakClientsCheckedOut);
      expect(peakBackendsInUse).toBe(1);
    } finally {
      await dropSchema(schemaName);
      await store.close();
      await pool.end();
    }
  });
});

describe('PostgresStore.init() — concurrency & disableInit (issue #18282)', () => {
  /** Best-effort isolation: each test runs against its own schema. */
  async function dropSchema(schemaName: string) {
    try {
      const cleanup = new Pool({ connectionString });
      await cleanup.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await cleanup.end();
    } catch {}
  }

  /** Counts how many times `pool.connect()` is called (the pinned-init path). */
  function countConnects(pool: Pool) {
    const state = { connects: 0 };
    const originalConnect = pool.connect.bind(pool);
    // Forward all args (pg's internal pool.query() calls connect with a
    // callback) so wrapping connect doesn't break ordinary queries.
    (pool as any).connect = (...args: any[]) => {
      state.connects++;
      return (originalConnect as any)(...args);
    };
    return state;
  }

  /** Queries table existence through a fresh pool to avoid the instrumented one. */
  async function tableExists(schemaName: string): Promise<boolean> {
    const probePool = new Pool({ connectionString });
    try {
      const res = await probePool.query(`SELECT to_regclass($1) AS tbl`, [`"${schemaName}"."${TABLE_THREADS}"`]);
      return res.rows[0].tbl !== null;
    } finally {
      await probePool.end();
    }
  }

  it('does not throw "RoutingDbClient already has a pinned client" on concurrent init()', async () => {
    // Mirrors the reported architecture: one shared PostgresStore whose
    // init() is triggered by multiple request-scoped Mastra instances at the
    // same time. Both calls race past the boolean guard and reach pin(),
    // and the second pin() throws today. After the single-flight fix, both
    // callers await one shared init promise.
    const schemaName = `it18282_concurrent_${Date.now()}`;
    const pool = new Pool({ connectionString });
    const store = new PostgresStore({ id: `pg-18282-concurrent-${Date.now()}`, pool, schemaName });

    try {
      // Fire several overlapping init() calls. Should resolve, not reject.
      await expect(Promise.all([store.init(), store.init(), store.init()])).resolves.toBeDefined();

      // Schema/tables must actually exist afterwards (init really ran once).
      expect(await tableExists(schemaName)).toBe(true);
    } finally {
      await dropSchema(schemaName);
      await store.close();
      await pool.end();
    }
  });

  it('init() is a no-op when disableInit is true (skips the pinned-client path)', async () => {
    // With externally managed schema, init() must not connect/pin/DDL.
    // The call-site in @mastra/core (mastra/index.ts) asserts init() is
    // "a no-op when disabled" — this enforces that contract for PG.
    const schemaName = `it18282_disabled_${Date.now()}`;
    const pool = new Pool({ connectionString });
    const probe = countConnects(pool);
    const store = new PostgresStore({
      id: `pg-18282-disabled-${Date.now()}`,
      pool,
      schemaName,
      disableInit: true,
    });

    try {
      await store.init();

      // No pinned-client connection should have been acquired.
      expect(probe.connects).toBe(0);

      // And no tables should have been created by init().
      expect(await tableExists(schemaName)).toBe(false);
    } finally {
      await dropSchema(schemaName);
      await store.close();
      await pool.end();
    }
  });

  it('retries init() after a transient connect() failure (#initPromise is reset)', async () => {
    // A failing pool.connect() during boot must not permanently poison the
    // store: the cached #initPromise is reset on failure so a later init()
    // can re-run. Reject the first connect(), then fall through to the real one.
    const schemaName = `it18282_retry_${Date.now()}`;
    const pool = new Pool({ connectionString });
    const originalConnect = pool.connect.bind(pool);
    let failNext = true;
    (pool as any).connect = (...args: any[]) => {
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error('transient connect failure'));
      }
      return (originalConnect as any)(...args);
    };
    const store = new PostgresStore({ id: `pg-18282-retry-${Date.now()}`, pool, schemaName });

    try {
      // First init() hits the failing connect() and must reject.
      await expect(store.init()).rejects.toThrow();

      // A subsequent init() must succeed (the rejected promise was cleared).
      await expect(store.init()).resolves.toBeUndefined();
      expect(await tableExists(schemaName)).toBe(true);
    } finally {
      await dropSchema(schemaName);
      await store.close();
      await pool.end();
    }
  });
});

// ---------------------------------------------------------------------------
// Generated default index names for long schema names (#31238)
//
// A generated default index name is `${schemaPrefix}${base}`. For a long valid
// schema name the combined name exceeds PostgreSQL's 63-byte identifier limit,
// and `parseSqlIdentifier` rejects it: `createIndex()` throws, the domain loop
// logs "Failed to create index ..." and carries on, so the index is silently
// missing; `exportSchemas()` throws outright. The generated names must be
// normalized (hash-on-truncation) at the definition source so runtime creation
// and exported DDL agree, while every currently valid name stays byte-identical.
// ---------------------------------------------------------------------------

// Exact BYTE lengths (the limit is 63 bytes, not characters).
const SCORES_INDEX_SUFFIX = 'mastra_scores_trace_id_span_id_created_at_idx'; // 45 bytes
const WORKFLOW_SNAPSHOT_INDEX_BASE = 'mastra_workflow_snapshot_name_createdat_idx'; // 43 bytes
const schemaOfLength = (encoded: Buffer, length: number) => encoded.subarray(0, length).toString('utf8');

// 17 and 18 byte schema names (s-prefixed, so prefix == schema name): the scores base is 45 bytes,
// so a 17-byte prefix is exactly 63 bytes (still valid) and an 18-byte prefix is 64 (first overflow).
// The cutoff is on the generated prefix, not the raw schema length: a digit-leading schema gains a
// leading `_` from schemaNamePrefix, so a 17-byte digit-leading schema already overflows.
const LONG_SCHEMA_17 = schemaOfLength(Buffer.from(`s${'x'.repeat(20)}`), 17);
const LONG_SCHEMA_18 = schemaOfLength(Buffer.from(`s${'y'.repeat(30)}`), 18);
// The reporter's scale, and PostgreSQL's hard limit.
const LONG_SCHEMA_20 = schemaOfLength(Buffer.from(`reporter_${'z'.repeat(30)}`), 20);
const LONG_SCHEMA_63 = schemaOfLength(Buffer.from(`s${'m'.repeat(80)}`), 63);

const expectedNormalized = (fullName: string) => buildConstraintName({ baseName: fullName, hashWhenTruncated: true });

/** Generated default index names actually present in `pg_indexes`, with validity. */
const generatedIndexes = async (schemaName: string) => {
  const pool = createTestPool();
  try {
    const { rows } = await pool.query<{ indexname: string; valid: boolean }>(
      `SELECT c.relname AS indexname, i.indisvalid AS valid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1`,
      [schemaName],
    );
    return rows;
  } finally {
    await pool.end();
  }
};

describe('[#31238] schema-prefixed default index names', () => {
  const created: string[] = [];

  afterAll(async () => {
    const pool = createTestPool();
    try {
      for (const schema of created) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });

  /**
   * Run-unique schema name of exactly `bytes` ASCII bytes. The random suffix is reserved inside
   * the requested length, and the returned name is the one registered for teardown, so
   * exact-length cases stay unique across runs and clean up the schema they actually created.
   */
  const runUniqueOfLength = (prefix: string, bytes: number) => {
    // Reserve the run-unique suffix inside the requested byte length, then fit whatever seed
    // remains into the space left over, so the result is always exactly `bytes` ASCII bytes and
    // the name registered for teardown is the schema the test actually created. Both the suffix
    // and the seed are clamped to the requested length: a seed longer than the space left for it
    // (or a length too small for the full suffix) used to push the name past `bytes`.
    const suffixLen = Math.min(8, Math.max(0, bytes - 1));
    const suffix = Math.random()
      .toString(36)
      .slice(2, 2 + suffixLen);
    const seedSpace = Math.max(0, bytes - suffix.length - 1);
    const seed = prefix.slice(0, seedSpace);
    const name = `${seed.padEnd(seedSpace, 'n')}_${suffix}`;
    created.push(name);
    return name;
  };

  it('scores default index exists at 17 bytes (63-byte name is still valid)', async () => {
    const schemaName = runUniqueOfLength('xx31238_', 17);
    const fullName = `${schemaName}_${SCORES_INDEX_SUFFIX}`;
    expect(Buffer.byteLength(fullName, 'utf8')).toBe(63);

    const pool = createTestPool();
    const scores = new ScoresPG({ pool, schemaName });
    try {
      await scores.init();
      const indexes = await generatedIndexes(schemaName);
      expect(indexes).toContainEqual({ indexname: fullName, valid: true });
    } finally {
      await pool.end();
    }
  });

  it('scores default index exists for a 17-byte digit-leading schema name', async () => {
    const schemaName = runUniqueOfLength('1', 17);
    expect(/^[0-9]/.test(schemaName)).toBe(true);
    // schemaNamePrefix prepends `_` to a digit-leading name, so the generated prefix is one byte
    // longer than the schema name and 17 bytes already overflows the 63-byte limit.
    const prefix = `${schemaNamePrefix(schemaName)}_`;
    expect(prefix).toBe(`_${schemaName}_`);
    const fullName = `${prefix}${SCORES_INDEX_SUFFIX}`;
    expect(Buffer.byteLength(fullName, 'utf8')).toBeGreaterThan(63);

    const pool = createTestPool();
    const scores = new ScoresPG({ pool, schemaName });
    try {
      await scores.init();
      const expected = expectedNormalized(fullName);
      const indexes = await generatedIndexes(schemaName);
      // Assert the catalog, not the implementation's own output: the raw 64-byte name cannot exist
      // and the hash-normalized form is what the domain actually created.
      expect(indexes.map(i => i.indexname)).toContain(expected);
      expect(indexes.map(i => i.indexname)).not.toContain(fullName);
      expect(indexes).toContainEqual({ indexname: expected, valid: true });
    } finally {
      await pool.end();
    }
  });

  it.each([
    ['18 bytes', 18],
    ['20 bytes (reporter scale)', 20],
    ['63 bytes (PostgreSQL max)', 63],
  ])('scores default index exists at %s', async (_label, bytes) => {
    const schemaName = runUniqueOfLength('xx31238_s', bytes);
    const fullName = `${schemaName}_${SCORES_INDEX_SUFFIX}`;
    expect(Buffer.byteLength(schemaName, 'utf8')).toBe(bytes);
    expect(Buffer.byteLength(fullName, 'utf8')).toBeGreaterThan(63);

    const pool = createTestPool();
    const scores = new ScoresPG({ pool, schemaName });
    try {
      await scores.init();
      const indexes = await generatedIndexes(schemaName);
      const expected = expectedNormalized(fullName);
      expect(expected).toBe(ScoresPG.getDefaultIndexDefs(`${schemaName}_`)[0]!.name);
      expect(indexes).toContainEqual({ indexname: expected, valid: true });
      // The raw over-long name can never be created, so it must not be the one in the catalog.
      expect(indexes.map(i => i.indexname)).not.toContain(fullName);
    } finally {
      await pool.end();
    }
  });

  it('leaves a valid mixed-case schema name byte-identical', async () => {
    // Mixed case in the schema name, with the prefixed default name still under the byte limit.
    const schemaName = runUniqueOfLength('Mx31238_', 16);
    expect(Buffer.byteLength(schemaName, 'utf8')).toBe(16);
    const fullName = `${schemaName}_${SCORES_INDEX_SUFFIX}`;
    expect(fullName).toMatch(/[A-Z]/);
    expect(Buffer.byteLength(fullName, 'utf8')).toBeLessThanOrEqual(63);

    const pool = createTestPool();
    const scores = new ScoresPG({ pool, schemaName });
    try {
      await scores.init();
      const indexes = await generatedIndexes(schemaName);
      expect(indexes).toContainEqual({ indexname: fullName, valid: true });
    } finally {
      await pool.end();
    }
  });

  it('creates and exports the same generated names for a 20-byte schema, warm re-init is idempotent (#31238)', async () => {
    const schemaName = runUniqueOfLength('reporter_', 20);
    expect(Buffer.byteLength(schemaName, 'utf8')).toBe(20);
    const store = new PostgresStore({ ...TEST_CONFIG, id: `pg-31238-${schemaName}`, schemaName });
    const scoresName = expectedNormalized(`${schemaName}_${SCORES_INDEX_SUFFIX}`);
    const snapshotName = expectedNormalized(`${schemaName}_${WORKFLOW_SNAPSHOT_INDEX_BASE}`);

    try {
      await store.init();
      const first = await generatedIndexes(schemaName);
      expect(first).toContainEqual({ indexname: scoresName, valid: true });
      expect(first).toContainEqual({ indexname: snapshotName, valid: true });

      // A warm re-init must not duplicate or drop anything.
      await store.close();
      const reopened = new PostgresStore({ ...TEST_CONFIG, id: `pg-31238-${schemaName}-reinit`, schemaName });
      try {
        await reopened.init();
        const second = await generatedIndexes(schemaName);
        expect(second).toEqual(first);
      } finally {
        await reopened.close();
      }

      // Runtime definitions and exported DDL must agree.
      const ddl = exportSchemas(schemaName);
      expect(ddl).toContain(scoresName);
      expect(ddl).toContain(snapshotName);
    } finally {
      await store.close();
    }
  });

  it('exportSchemas does not throw and includes generated indexes for long schema names', () => {
    for (const schemaName of [LONG_SCHEMA_17, LONG_SCHEMA_18, LONG_SCHEMA_20, LONG_SCHEMA_63]) {
      const ddl = exportSchemas(schemaName);
      expect(ddl).toContain(expectedNormalized(`${schemaName}_${SCORES_INDEX_SUFFIX}`));
      expect(ddl).toContain(expectedNormalized(`${schemaName}_${WORKFLOW_SNAPSHOT_INDEX_BASE}`));
    }
  });

  it('normalizes the workflow snapshot index for a 20-byte schema and keeps sibling names distinct', async () => {
    const schemaName = runUniqueOfLength('xx31238_wf', 20);
    const rawSnapshotName = `${schemaName}_${WORKFLOW_SNAPSHOT_INDEX_BASE}`;
    const snapshotName = expectedNormalized(rawSnapshotName);
    // The whole point of this case: the raw name must overflow, otherwise the normalizer
    // deliberately leaves it unchanged and the test would pass without the fix.
    expect(Buffer.byteLength(rawSnapshotName, 'utf8')).toBeGreaterThan(63);
    expect(snapshotName).not.toBe(rawSnapshotName);

    const store = new PostgresStore({ ...TEST_CONFIG, id: `pg-31238-wf-${schemaName}`, schemaName });

    try {
      await store.init();
      const indexes = await generatedIndexes(schemaName);
      const names = new Set(indexes.map(i => i.indexname));

      // Each workflow-snapshot index is verified by its own expected name.
      const statusName = workflowSnapshotStatusIndexName(schemaName);
      const threadIdName = workflowSnapshotThreadIdIndexName(schemaName);
      expect(indexes).toContainEqual({ indexname: snapshotName, valid: true });
      expect(names.has(statusName)).toBe(true);
      expect(names.has(threadIdName)).toBe(true);
      // The raw over-long name can never be created, so it must not be the one in the catalog.
      expect(names.has(rawSnapshotName)).toBe(false);

      // The three share the long `<schema>_mastra_workflow_snapshot_` prefix; none may collapse.
      const siblings = [snapshotName, statusName, threadIdName];
      expect(new Set(siblings).size).toBe(siblings.length);
      const catalogSnapshotNames = [...names].filter(name => name.includes('mastra_workflow_snapshot'));
      expect(new Set(catalogSnapshotNames).size).toBe(catalogSnapshotNames.length);
    } finally {
      await store.close();
    }
  });
});

// ---------------------------------------------------------------------------
// #31238 covers every generated default-index source, so the normalization rule
// is exercised across all 16 at once: the 15 static getDefaultIndexDefs() methods
// plus WorkflowDefinitionsPG, which now exposes the same static definition source
// for both its runtime init and its DDL export. These are pure definition checks
// (no database), so they run fast and catch a source that was missed by the wrapper.
// ---------------------------------------------------------------------------

/** A definition source: `getExportDDL` is the domain's schema-export method. */
interface StaticIndexSource {
  getDefaultIndexDefs(schemaPrefix: string): CreateIndexOptions[];
  getExportDDL(schemaName?: string): string[];
}

const STATIC_INDEX_SOURCES: Array<[string, StaticIndexSource]> = [
  ['background-tasks', BackgroundTasksPG],
  ['channels', ChannelsPG],
  ['mcp-clients', MCPClientsPG],
  ['mcp-servers', MCPServersPG],
  ['memory', MemoryPG],
  ['notifications', NotificationsPG],
  ['observability', ObservabilityPG],
  ['prompt-blocks', PromptBlocksPG],
  ['schedules', SchedulesPG],
  ['scorer-definitions', ScorerDefinitionsPG],
  ['scores', ScoresPG],
  ['skills', SkillsPG],
  ['tool-provider-connections', ToolProviderConnectionsPG],
  ['workflow-definitions', WorkflowDefinitionsPG],
  ['workflows', WorkflowsPG],
  ['workspaces', WorkspacesPG],
];

// Independent raw base-name fixtures (before any schema prefix), kept separate from the
// implementation so the generated names are checked against a fixed expectation rather than
// against the same code path under test.
const SCORES_BASE = 'mastra_scores_trace_id_span_id_created_at_idx'; // 45 bytes
const OBSERVABILITY_SHARED_PREFIX_BASES = [
  'mastra_ai_spans_entitytype_entityid_idx',
  'mastra_ai_spans_entitytype_entityname_idx',
] as const;

describe('[#31238] generated default index definitions normalize across every source', () => {
  // One pool backs the WorkflowDefinitionsPG instances; definition generation is pure, so it is
  // never queried.
  const pool = createTestPool();
  const client = new PoolAdapter(pool);

  afterAll(async () => {
    await pool.end();
  });

  const prefixFor = (schemaName?: string) =>
    schemaName && schemaName !== 'public' ? `${schemaNamePrefix(schemaName)}_` : '';

  const definitionsFor = (source: string, schemaName?: string): CreateIndexOptions[] => {
    const entry = STATIC_INDEX_SOURCES.find(([name]) => name === source);
    if (!entry) throw new Error(`unknown index source ${source}`);
    return entry[1].getDefaultIndexDefs(prefixFor(schemaName));
  };

  const sourceNames = STATIC_INDEX_SOURCES.map(([name]) => name);

  it('exposes the workflow-definitions instance source from the same static definition path', () => {
    const schemaName = schemaOfLength(Buffer.from(`reporter_${'j'.repeat(80)}`), 20);
    const instance = new WorkflowDefinitionsPG({ client, schemaName }).getDefaultIndexDefinitions();
    expect(instance).toEqual(WorkflowDefinitionsPG.getDefaultIndexDefs(prefixFor(schemaName)));
  });

  it('normalizes every source at exact byte-length boundaries with schema-global unique names', () => {
    const cases: Array<[string, string]> = [
      ['16 bytes', schemaOfLength(Buffer.from(`s${'a'.repeat(80)}`), 16)],
      ['17 bytes', schemaOfLength(Buffer.from(`s${'b'.repeat(80)}`), 17)],
      ['18 bytes', schemaOfLength(Buffer.from(`s${'c'.repeat(80)}`), 18)],
      ['20 bytes (reporter scale)', schemaOfLength(Buffer.from(`reporter_${'d'.repeat(80)}`), 20)],
      ['63 bytes (PostgreSQL max)', schemaOfLength(Buffer.from(`s${'e'.repeat(80)}`), 63)],
    ];

    for (const [label, schemaName] of cases) {
      const prefix = prefixFor(schemaName);
      const seen = new Set<string>();

      for (const source of sourceNames) {
        const defs = definitionsFor(source, schemaName);
        const baseNames = definitionsFor(source, 'public').map(def => def.name);
        expect(defs.length, `${label}/${source}`).toBe(baseNames.length);

        defs.forEach((def, index) => {
          const raw = `${prefix}${baseNames[index]}`;
          const expected =
            Buffer.byteLength(raw, 'utf8') > POSTGRES_IDENTIFIER_MAX_LENGTH
              ? buildConstraintName({ baseName: raw, hashWhenTruncated: true })
              : raw;

          expect(def.name, `${label}/${source}`).toBe(expected);
          expect(Buffer.byteLength(def.name, 'utf8'), `${label}/${source}`).toBeLessThanOrEqual(
            POSTGRES_IDENTIFIER_MAX_LENGTH,
          );
          expect(seen.has(def.name), `${label}/${source} duplicate ${def.name}`).toBe(false);
          seen.add(def.name);
        });
      }
    }
  });

  it('is deterministic across repeated definition calls', () => {
    const schemaName = schemaOfLength(Buffer.from(`reporter_${'f'.repeat(80)}`), 20);
    for (const source of sourceNames) {
      expect(definitionsFor(source, schemaName), source).toEqual(definitionsFor(source, schemaName));
    }
  });

  it('matches independent raw base-name fixtures at the scores boundary and for a shared-prefix pair', () => {
    // 18-byte schema: the smallest scores name that overflows (18 + 1 + 45 = 64).
    const schema18 = schemaOfLength(Buffer.from(`s${'g'.repeat(80)}`), 18);
    const scoresRaw = `${schema18}_${SCORES_BASE}`;
    expect(Buffer.byteLength(scoresRaw, 'utf8')).toBe(64);
    expect(definitionsFor('scores', schema18)[0]!.name).toBe(
      buildConstraintName({ baseName: scoresRaw, hashWhenTruncated: true }),
    );

    // 63-byte schema: both observability names overflow and share the 54-byte truncated prefix,
    // so plain truncation would collapse them; the hash must keep them distinct.
    const schema63 = schemaOfLength(Buffer.from(`s${'h'.repeat(80)}`), 63);
    const observability = definitionsFor('observability', schema63).map(def => def.name);
    const expectedPair = OBSERVABILITY_SHARED_PREFIX_BASES.map(base =>
      buildConstraintName({ baseName: `${schema63}_${base}`, hashWhenTruncated: true }),
    );
    for (const expected of expectedPair) expect(observability).toContain(expected);
    expect(new Set(expectedPair).size).toBe(2);
    // The two collapse to the same identifier under plain truncation; only the hash separates them.
    expect(expectedPair[0]!.slice(0, 54)).toBe(expectedPair[1]!.slice(0, 54));
  });

  it('leaves short, public, and mixed-case names byte-identical', () => {
    const short = 'my_tenant';
    expect(definitionsFor('scores', short)[0]!.name).toBe(`${short}_${SCORES_BASE}`);
    expect(definitionsFor('scores', 'public')[0]!.name).toBe(SCORES_BASE);
    expect(definitionsFor('workflow-definitions', 'public')[0]!.name).toBe('idx_workflow_definitions_status');

    const mixed = 'MySchema';
    const mixedName = definitionsFor('scores', mixed)[0]!.name;
    expect(mixedName).toBe(`${mixed}_${SCORES_BASE}`);
    expect(mixedName).toMatch(/[A-Z]/);
    expect(Buffer.byteLength(mixedName, 'utf8')).toBeLessThanOrEqual(POSTGRES_IDENTIFIER_MAX_LENGTH);
  });

  it('generates DDL that quotes each normalized name and exports every source at the reporter scale', () => {
    const schemaName = schemaOfLength(Buffer.from(`reporter_${'i'.repeat(80)}`), 20);

    for (const source of sourceNames) {
      for (const def of definitionsFor(source, schemaName)) {
        expect(generateIndexSQL(def, schemaName), `${source}/${def.name}`).toContain(`"${def.name}"`);
      }
    }

    // Every source exports the default indexes it creates at init, including WorkflowDefinitionsPG.
    for (const [source, domain] of STATIC_INDEX_SOURCES) {
      const ddl = domain.getExportDDL(schemaName).join('\n');
      for (const def of definitionsFor(source, schemaName)) {
        expect(ddl, `${source}/${def.name}`).toContain(def.name);
      }
    }
  });

  it('exports the normalized workflow-definitions index through exportSchemas', () => {
    // A 63-byte schema overflows even this short base, so normalization is what makes the export
    // and the runtime init agree on one name.
    const schemaName = schemaOfLength(Buffer.from(`s${'k'.repeat(80)}`), 63);
    const definitions = WorkflowDefinitionsPG.getDefaultIndexDefs(prefixFor(schemaName));
    expect(definitions).toHaveLength(1);
    const exportedName = definitions[0]!.name;
    expect(exportedName).not.toBe(`${schemaName}_idx_workflow_definitions_status`);
    expect(Buffer.byteLength(exportedName, 'utf8')).toBeLessThanOrEqual(POSTGRES_IDENTIFIER_MAX_LENGTH);

    const schemaDdl = exportSchemas(schemaName);
    expect(schemaDdl).toContain(exportedName);
    expect(schemaDdl).toContain(WorkflowDefinitionsPG.getExportDDL(schemaName).join('\n'));
  });
});
