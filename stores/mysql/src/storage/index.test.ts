import { createDatasetFidelityTests, createSpan, createTestSuite } from '@internal/storage-test-utils';
import { createPool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DatasetsMySQL } from './domains/datasets';
import { StoreOperationsMySQL } from './domains/operations';
import { WorkflowsMySQL } from './domains/workflows';

import { MySQLStore } from './index';
import type { MySQLStoreConfig } from './index';

const TEST_CONFIG: MySQLStoreConfig = {
  host: process.env.MYSQL_HOST || 'localhost',
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_USER || 'mastra',
  password: process.env.MYSQL_PASSWORD || 'mastra',
  allowPublicKeyRetrieval: true,
  database: process.env.MYSQL_DB || 'mastra',
  max: 10,
};

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('MySQLStore configuration validation', () => {
  it('initializes with minimal config shape', () => {
    expect(() => new MySQLStore(TEST_CONFIG)).not.toThrow();
  });

  it('throws when no connection information provided', () => {
    // @ts-expect-error testing runtime validation
    expect(() => new MySQLStore({})).toThrowError();
  });
});

const store = new MySQLStore(TEST_CONFIG);
// MySQL does not persist tool mocks / tool mock reports — it rejects them.
// The peer has its own pool, standing in for a second process.
const peerStore = new MySQLStore({ ...TEST_CONFIG, id: 'mysql-peer' });
createTestSuite(
  store,
  { toolMocks: false, skillsMetadataFilter: false, saveMessagesReturnsStoredDate: true },
  { peerStorage: peerStore },
);

describe('MySQL dataset field fidelity', () => {
  const writer = store.stores.datasets;
  if (!writer) throw new Error('MySQL dataset storage is not configured');
  beforeAll(() => writer.init());
  createDatasetFidelityTests(() => writer);

  it.each(['hello 🌎 漢字', { nested: ['hello 🌎 漢字'] }])(
    'preserves Unicode JSON %j when the connection character set is Latin1',
    async value => {
      const dataset = await writer.createDataset({ name: 'unicode-connection' });
      const pool = createPool({
        host: TEST_CONFIG.host,
        port: TEST_CONFIG.port,
        user: TEST_CONFIG.user,
        password: TEST_CONFIG.password,
        allowPublicKeyRetrieval: true,
        database: TEST_CONFIG.database,
        charset: 'latin1',
        connectionLimit: 1,
        dateStrings: true,
      });
      const reader = new DatasetsMySQL({
        pool,
        operations: new StoreOperationsMySQL({ pool, database: TEST_CONFIG.database }),
      });
      try {
        // Keep results UTF-8 while exercising CAST's connection-dependent character set.
        await pool.query('SET character_set_results = utf8mb4');
        const payload = { input: value, groundTruth: value, expectedTrajectory: value };
        const item = await writer.addItem({ datasetId: dataset.id, ...payload });
        expect(await reader.getItemById({ id: item.id })).toMatchObject(payload);
        await writer.updateItem({ datasetId: dataset.id, id: item.id, metadata: { edited: true } });
        await writer.batchDeleteItems({ datasetId: dataset.id, itemIds: [item.id] });
        const history = await reader.getItemHistory(item.id);
        expect(history).toHaveLength(3);
        for (const row of history) expect(row).toMatchObject(payload);
      } finally {
        await pool.end();
        await writer.deleteDataset({ id: dataset.id });
      }
    },
  );
});

afterAll(async () => {
  await store.close();
  await peerStore.close();
});

describe('retention', () => {
  it('prunes expired observability spans in bounded batches', async () => {
    const retentionStore = new MySQLStore({
      ...TEST_CONFIG,
      id: 'mysql-retention-test',
      retention: { observability: { spans: { maxAge: '30d', batchSize: 1 } } },
    });

    try {
      await retentionStore.init();
      const observability = await retentionStore.getStore('observability');
      expect(observability).toBeDefined();
      await observability!.dangerouslyClearAll();
      await observability!.createSpan({
        span: createSpan({ traceId: 'expired', spanId: 'expired', startedAt: new Date(Date.now() - 31 * 86_400_000) }),
      });
      await observability!.createSpan({
        span: createSpan({
          traceId: 'retained',
          spanId: 'retained',
          startedAt: new Date(Date.now() - 29 * 86_400_000),
        }),
      });

      await expect(retentionStore.prune()).resolves.toEqual([
        { domain: 'observability', table: 'mastra_ai_spans', deleted: 1, done: true },
      ]);
      await expect(observability!.getTrace({ traceId: 'expired' })).resolves.toBeNull();
      await expect(observability!.getTrace({ traceId: 'retained' })).resolves.not.toBeNull();
    } finally {
      await retentionStore.close();
    }
  });

  it('prunes expired memory threads, messages and resources (#33066)', async () => {
    const retentionStore = new MySQLStore({
      ...TEST_CONFIG,
      id: 'mysql-memory-retention-test',
      retention: {
        memory: { threads: { maxAge: '10d' }, messages: { maxAge: '10d' }, resources: { maxAge: '10d' } },
      },
    });
    const old = new Date(Date.now() - 11 * 86_400_000);
    const recent = new Date(Date.now() - 9 * 86_400_000);

    try {
      await retentionStore.init();
      const memory = (await retentionStore.getStore('memory'))!;
      await memory.dangerouslyClearAll();
      for (const [id, createdAt] of [
        ['old', old],
        ['recent', recent],
      ] as const) {
        await memory.saveThread({
          thread: { id: `thread-${id}`, resourceId: 'r', title: id, createdAt, updatedAt: createdAt, metadata: {} },
        });
        await memory.saveMessages({
          messages: [
            {
              id: `message-${id}`,
              threadId: `thread-${id}`,
              resourceId: 'r',
              role: 'user',
              createdAt,
              content: { format: 2, parts: [{ type: 'text', text: id }] },
            },
          ],
        });
        await memory.saveResource({
          resource: { id: `resource-${id}`, workingMemory: id, metadata: {}, createdAt, updatedAt: createdAt },
        });
      }

      await expect(retentionStore.prune()).resolves.toEqual([
        { domain: 'memory', table: 'mastra_messages', deleted: 1, done: true },
        { domain: 'memory', table: 'mastra_resources', deleted: 1, done: true },
        { domain: 'memory', table: 'mastra_threads', deleted: 1, done: true },
      ]);
      await expect(memory.getResourceById({ resourceId: 'resource-old' })).resolves.toBeNull();
      await expect(memory.getResourceById({ resourceId: 'resource-recent' })).resolves.not.toBeNull();
      await expect(memory.getThreadById({ threadId: 'thread-old' })).resolves.toBeNull();
      await expect(memory.getThreadById({ threadId: 'thread-recent' })).resolves.not.toBeNull();
      const { messages } = await memory.listMessagesById({ messageIds: ['message-old', 'message-recent'] });
      expect(messages.map(m => m.id)).toEqual(['message-recent']);
    } finally {
      await retentionStore.close();
    }
  });

  it('creates a retention index only for memory tables with a policy, and reuses it', async () => {
    const pool = createPool({ ...TEST_CONFIG, connectionLimit: 1 });
    const retentionIndexes = async () => {
      const [rows] = await pool.query(
        `SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME LIKE 'mastra\\_%\\_retention\\_idx'
           AND TABLE_NAME IN ('mastra_threads', 'mastra_messages', 'mastra_resources')`,
      );
      return (rows as { name: string }[]).map(r => r.name).sort();
    };
    const retentionStore = new MySQLStore({
      ...TEST_CONFIG,
      id: 'mysql-memory-retention-index-test',
      retention: { memory: { threads: { maxAge: '10d' } } },
    });

    try {
      for (const name of await retentionIndexes()) {
        const table = name.replace(/^mastra_(.*)_retention_idx$/, 'mastra_$1');
        await pool.query(`DROP INDEX \`${name}\` ON \`${table}\``);
      }
      await retentionStore.init();

      await retentionStore.prune();
      expect(await retentionIndexes()).toEqual(['mastra_threads_retention_idx']);

      await expect(retentionStore.prune()).resolves.toBeDefined();
      expect(await retentionIndexes()).toEqual(['mastra_threads_retention_idx']);
    } finally {
      await retentionStore.close();
      await pool.end();
    }
  });

  // https://github.com/mastra-ai/mastra/issues/33890
  it('prunes aged workflow snapshots and indexes updatedAt for it', async () => {
    const pool = createPool({ ...TEST_CONFIG, connectionLimit: 1 });
    const retentionStore = new MySQLStore({
      ...TEST_CONFIG,
      id: 'mysql-workflow-retention-test',
      retention: { workflows: { workflowSnapshot: { maxAge: '10d' } } },
    });
    try {
      await retentionStore.init();
      // Start without the index so the assertion below proves prune created it.
      const [existing] = await pool.query(
        `SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'mastra_workflow_snapshot' AND INDEX_NAME = 'mastra_workflowSnapshot_retention_idx'`,
      );
      if ((existing as unknown[]).length > 0) {
        await pool.query('DROP INDEX `mastra_workflowSnapshot_retention_idx` ON `mastra_workflow_snapshot`');
      }
      const workflows = (await retentionStore.getStore('workflows'))!;
      await workflows.dangerouslyClearAll();
      await workflows.persistWorkflowSnapshot({
        workflowName: 'wf',
        runId: 'run-old',
        snapshot: { status: 'success' } as any,
      });
      await workflows.persistWorkflowSnapshot({
        workflowName: 'wf',
        runId: 'run-recent',
        snapshot: { status: 'success' } as any,
      });
      await pool.query(`UPDATE mastra_workflow_snapshot SET updatedAt = ?, createdAt = ? WHERE run_id = 'run-old'`, [
        new Date(Date.now() - 30 * 86_400_000),
        new Date(Date.now() - 30 * 86_400_000),
      ]);
      // Created long ago but updated recently: retention anchors on updatedAt, so it stays.
      await workflows.persistWorkflowSnapshot({
        workflowName: 'wf',
        runId: 'run-old-but-active',
        snapshot: { status: 'suspended' } as any,
      });
      await pool.query(`UPDATE mastra_workflow_snapshot SET createdAt = ? WHERE run_id = 'run-old-but-active'`, [
        new Date(Date.now() - 30 * 86_400_000),
      ]);

      const results = await retentionStore.prune();
      expect(results).toContainEqual({
        domain: 'workflows',
        table: 'mastra_workflow_snapshot',
        deleted: 1,
        done: true,
      });
      await expect(workflows.getWorkflowRunById({ runId: 'run-old', workflowName: 'wf' })).resolves.toBeNull();
      await expect(workflows.getWorkflowRunById({ runId: 'run-recent', workflowName: 'wf' })).resolves.not.toBeNull();
      await expect(
        workflows.getWorkflowRunById({ runId: 'run-old-but-active', workflowName: 'wf' }),
      ).resolves.not.toBeNull();

      const [rows] = await pool.query(
        `SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mastra_workflow_snapshot'
           AND INDEX_NAME = 'mastra_workflowSnapshot_retention_idx'`,
      );
      expect(rows).toHaveLength(1);
    } finally {
      await retentionStore.close();
      await pool.end();
    }
  });
});

// Run recovery lists running and waiting runs of every workflow on a timer.
// https://github.com/mastra-ai/mastra/issues/33890
describe('MySQL workflow status index', () => {
  const INDEX = 'mastra_workflow_snapshot_name_status_createdat_idx';
  const COLUMN = 'snapshot_status';
  const DROP_INDEX = `DROP INDEX \`${INDEX}\` ON \`mastra_workflow_snapshot\``;
  const DROP_COLUMN = `ALTER TABLE \`mastra_workflow_snapshot\` DROP COLUMN \`${COLUMN}\``;

  it('can be created from the exported DDL when the connection character set is Latin1', async () => {
    const statements = WorkflowsMySQL.getExportDDL().filter(ddl => ddl.includes(COLUMN));
    expect(statements).toHaveLength(2);
    const setup = new MySQLStore({ ...TEST_CONFIG, id: 'mysql-status-index-latin1' });
    const pool = createPool({ ...TEST_CONFIG, connectionLimit: 1, charset: 'latin1_swedish_ci' });
    try {
      await setup.init();
      await pool.query(DROP_INDEX);
      await pool.query(DROP_COLUMN);
      for (const statement of statements) await expect(pool.query(statement)).resolves.toBeDefined();
    } finally {
      await setup.close();
      await pool.end();
    }
  });

  it('is added to an existing table and lets a status listing read only the matching runs', async () => {
    const pool = createPool({ ...TEST_CONFIG, connectionLimit: 1 });
    const hasIndex = async () => {
      const [rows] = await pool.query(
        `SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'mastra_workflow_snapshot' AND INDEX_NAME = ?`,
        [INDEX],
      );
      return (rows as unknown[]).length > 0;
    };
    const open = (skipDefaultIndexes: boolean) =>
      new MySQLStore({ ...TEST_CONFIG, id: `mysql-status-index-${skipDefaultIndexes}`, skipDefaultIndexes });
    const before = open(true);
    const after = open(false);
    try {
      // A table from before the index existed, with runs already in it.
      await before.init();
      if (await hasIndex()) {
        await pool.query(DROP_INDEX);
        await pool.query(DROP_COLUMN);
      }
      const seed = (await before.getStore('workflows'))!;
      await seed.dangerouslyClearAll();
      for (let i = 0; i < 200; i++) {
        await seed.persistWorkflowSnapshot({
          workflowName: 'wf',
          runId: `run-${i}`,
          snapshot: { status: i < 2 ? 'running' : 'success', context: {} } as any,
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
        });
      }
      await before.init();
      expect(await hasIndex()).toBe(false);

      await after.init();
      expect(await hasIndex()).toBe(true);
      await pool.query('ANALYZE TABLE mastra_workflow_snapshot');

      // Explain the statement the adapter really sends.
      const workflows = (await after.getStore('workflows'))!;
      const execute = vi.spyOn(after['pool'], 'execute');
      const { runs } = await workflows.listWorkflowRuns({
        workflowName: 'wf',
        status: 'running',
        perPage: false,
        summary: true,
      });
      expect(runs.map(run => run.runId)).toEqual(['run-1', 'run-0']);
      const [sql, params] = execute.mock.calls.at(-1)! as unknown as [string, unknown[]];
      const [plan] = await pool.query(`EXPLAIN FORMAT=TRADITIONAL ${sql}`, params);
      // The statement also lists storage v2 runs; the v1 snapshots it selects from are read through the index.
      expect(plan).toContainEqual(expect.objectContaining({ table: 'mastra_workflow_snapshot', key: INDEX, rows: 2 }));
      const reads = plan as { table: string; type: string }[];
      expect(reads.filter(({ table, type }) => table === 's' && type === 'ALL')).toEqual([]);
    } finally {
      await before.close();
      await after.close();
      await pool.end();
    }
  });

  it('finishes a build that stopped after adding the column', async () => {
    const first = new MySQLStore({ ...TEST_CONFIG, id: 'mysql-status-index-partial' });
    const second = new MySQLStore({ ...TEST_CONFIG, id: 'mysql-status-index-retry' });
    const pool = createPool({ ...TEST_CONFIG, connectionLimit: 1 });
    try {
      await first.init();
      await pool.query(DROP_INDEX);
      await second.init();
      await expect(pool.query(DROP_INDEX)).resolves.toBeDefined();
      await second.init();
    } finally {
      await first.close();
      await second.close();
      await pool.end();
    }
  });

  it.each(['column', 'index'])('gives up on the %s when an open transaction holds the table', async missing => {
    const setup = new MySQLStore({ ...TEST_CONFIG, id: `mysql-status-index-busy-${missing}` });
    const pool = createPool({ ...TEST_CONFIG, connectionLimit: 1 });
    const reader = createPool({ ...TEST_CONFIG, connectionLimit: 1 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let release: ReturnType<typeof setTimeout> | undefined;
    try {
      await setup.init();
      const workflows = (await setup.getStore('workflows')) as WorkflowsMySQL;
      await pool.query(DROP_INDEX);
      if (missing === 'column') await pool.query(DROP_COLUMN);

      const transaction = await reader.getConnection();
      await transaction.beginTransaction();
      await transaction.query('SELECT 1 FROM mastra_workflow_snapshot LIMIT 1');
      let open = true;
      const commit = async () => {
        if (!open) return;
        open = false;
        await transaction.commit();
        transaction.release();
      };
      // Lets the test fail instead of hanging when the build waits for the transaction.
      release = setTimeout(() => void commit(), 8000);

      const build = workflows.createDefaultIndexes();
      await new Promise(resolve => setTimeout(resolve, 200));
      await workflows.persistWorkflowSnapshot({
        workflowName: 'wf',
        runId: 'live',
        snapshot: { status: 'running', context: {} } as any,
      });
      await build;
      expect(open).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(INDEX),
        expect.objectContaining({ code: 'ER_LOCK_WAIT_TIMEOUT' }),
      );

      // The next startup finishes the job.
      await commit();
      await workflows.createDefaultIndexes();
      await expect(pool.query(DROP_INDEX)).resolves.toBeDefined();
      await workflows.createDefaultIndexes();
    } finally {
      clearTimeout(release);
      warn.mockRestore();
      await setup.close();
      await pool.end();
      await reader.end();
    }
  });

  it('lets runs be saved while the index builds', async () => {
    const setup = new MySQLStore({ ...TEST_CONFIG, id: 'mysql-status-index-online' });
    const pool = createPool({ ...TEST_CONFIG, connectionLimit: 1 });
    try {
      await setup.init();
      const workflows = (await setup.getStore('workflows')) as WorkflowsMySQL;
      await workflows.dangerouslyClearAll();
      await pool.query(DROP_INDEX);
      await pool.query(DROP_COLUMN);
      // Enough data for the build to outlast many writes.
      const snapshot = JSON.stringify({ status: 'success', context: { pad: 'x'.repeat(8000) } });
      for (let batch = 0; batch < 60; batch++) {
        const now = new Date();
        const rows = Array.from({ length: 500 }, (_, i) => ['wf', `run-${batch}-${i}`, snapshot, now, now]);
        await pool.query(
          'INSERT INTO mastra_workflow_snapshot (workflow_name, run_id, snapshot, createdAt, updatedAt) VALUES ?',
          [rows],
        );
      }

      let building = true;
      const build = workflows.createDefaultIndexes().finally(() => (building = false));
      let saved = 0;
      while (building) {
        await workflows.persistWorkflowSnapshot({
          workflowName: 'wf',
          runId: 'live',
          snapshot: { status: 'running', context: {} } as any,
        });
        if (building) saved++;
      }
      await build;

      await expect(pool.query(DROP_INDEX)).resolves.toBeDefined();
      await workflows.createDefaultIndexes();
      // A build that blocks writes lets only the first few through.
      expect(saved).toBeGreaterThan(20);
    } finally {
      await (await setup.getStore('workflows'))?.dangerouslyClearAll();
      await setup.close();
      await pool.end();
    }
  });
});
