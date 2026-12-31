import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

/**
 * A prune locks a run's `updatedAt` index entry and then its row. A save locks them the other way
 * round. Each test plays one side by hand, with more changed rows, so MySQL rolls back the store's side.
 */
describe('MySQL workflow snapshots: a save and a prune that deadlock', async () => {
  const { open, pool } = await useStoreDatabase('prune_deadlock');
  const store = open('prune-deadlock');
  const workflowName = 'wf';
  const runId = 'run-1';
  const retention = { workflowSnapshot: { maxAge: '30d' as const } };
  const longAgo = new Date('2020-01-01T00:00:00.000Z');
  const ofRun = `workflow_name = '${workflowName}' AND run_id = '${runId}'`;
  let other: PoolConnection;

  const save = async (id: string, status: 'running' | 'success', updatedAt?: Date) =>
    (await store.getStore('workflows'))!.persistWorkflowSnapshot({
      workflowName,
      runId: id,
      updatedAt,
      snapshot: {
        runId: id,
        status,
        value: {},
        context: {},
        activePaths: [],
        activeStepsPath: {},
        serializedStepGraph: [],
        suspendedPaths: {},
        waitingPaths: {},
        resumeLabels: {},
        timestamp: 1,
      } as any,
    });

  const deadlocks = async () => {
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT COUNT AS count FROM information_schema.INNODB_METRICS WHERE NAME = 'lock_deadlocks'",
    );
    return Number(rows[0]!.count);
  };

  /** Waits until a statement of the store is blocked by the connection held by the test. */
  const storeIsBlocked = () =>
    expect
      .poll(
        async () => {
          const [rows] = await pool.query<RowDataPacket[]>(
            `SELECT 1 FROM performance_schema.data_lock_waits w
             JOIN performance_schema.threads t ON t.THREAD_ID = w.BLOCKING_THREAD_ID
             WHERE t.PROCESSLIST_ID = ?`,
            [other.threadId],
          );
          return rows.length;
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

  beforeAll(async () => {
    await store.init();
    // Creates the `updatedAt` index.
    await (await store.getStore('workflows'))!.prune(retention);
    await pool.query('CREATE TABLE weight (id INT PRIMARY KEY)');
  });

  beforeEach(async () => {
    await save(runId, 'running', longAgo);
    other = await pool.getConnection();
    await other.beginTransaction();
    await other.query(`INSERT INTO weight VALUES ${Array.from({ length: 50 }, (_, i) => `(${i})`).join(', ')}`);
  });

  afterEach(async () => {
    await other.rollback();
    other.release();
  });

  it('saves the run', async () => {
    const before = await deadlocks();
    await other.query(
      `SELECT updatedAt FROM mastra_workflow_snapshot FORCE INDEX (mastra_workflowSnapshot_retention_idx)
       WHERE updatedAt < '2021-01-01' LOCK IN SHARE MODE`,
    );
    const saved = save(runId, 'success').then(
      () => 'saved',
      error => error,
    );
    await storeIsBlocked();
    await other.query(`SELECT 1 FROM mastra_workflow_snapshot WHERE ${ofRun} FOR UPDATE`);
    await other.rollback();

    expect(await saved).toBe('saved');
    expect(await deadlocks()).toBeGreaterThan(before);
    const workflows = (await store.getStore('workflows'))!;
    expect(await workflows.loadWorkflowRunStatus({ workflowName, runId })).toBe('success');
  });

  it('prunes the run', async () => {
    const before = await deadlocks();
    await other.query(`SELECT 1 FROM mastra_workflow_snapshot WHERE ${ofRun} FOR UPDATE`);
    const workflows = (await store.getStore('workflows'))!;
    const pruned = workflows.prune(retention).then(
      () => 'pruned',
      error => error,
    );
    await storeIsBlocked();
    await other.query(`UPDATE mastra_workflow_snapshot SET updatedAt = '2020-02-01' WHERE ${ofRun}`);
    await other.rollback();

    expect(await pruned).toBe('pruned');
    expect(await deadlocks()).toBeGreaterThan(before);
    expect(await workflows.loadWorkflowRunStatus({ workflowName, runId })).toBeNull();
  });
});
