import { randomUUID } from 'node:crypto';
import { createContinuedResultTransferTest, createWorkflowsTests } from '@internal/storage-test-utils';
import type { WorkflowRunHeader, WorkflowsStorage } from '@mastra/core/storage';
import type { StepResult } from '@mastra/core/workflows';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const headerOf = (runId: string): WorkflowRunHeader => ({
  runId,
  status: 'running',
  activePaths: [],
  activeStepsPath: {},
  serializedStepGraph: [],
  suspendedPaths: {},
  waitingPaths: {},
  resumeLabels: {},
  timestamp: 1,
});
const ok = (output: unknown): StepResult<any, any, any, any> => ({
  status: 'success',
  output,
  payload: {},
  startedAt: 1,
  endedAt: 2,
});

// `index.test.ts` runs the shared suite with row versioning off, the default outside Azure.
describe('MSSQL storage v2 with row versioning', async () => {
  const db = await createTestDatabase('journal', { rowVersioning: true });
  const storage = db.openStore();
  beforeAll(() => storage.init());
  afterAll(() => db.drop());

  createWorkflowsTests({ storage });
});

describe.each([false, true])('MSSQL storage v2 across processes (row versioning %s)', async rowVersioning => {
  const db = await createTestDatabase('journal_races', { rowVersioning });
  const workflowName = 'races';
  let workflows: WorkflowsStorage;
  let peer: WorkflowsStorage;

  beforeAll(async () => {
    const stores = [db.openStore(), db.openStore()];
    await stores[0]!.init();
    // Two upgraded servers starting on a database from before storage v2 create its tables at once.
    await stores[0]!.pool.request().query('DROP TABLE mastra_workflow_runs; DROP TABLE mastra_workflow_run_entries;');
    await Promise.all([db.openStore(), ...stores].map(store => store.init()));
    [workflows, peer] = (await Promise.all(stores.map(async store => (await store.getStore('workflows'))!))) as [
      WorkflowsStorage,
      WorkflowsStorage,
    ];
  });
  afterAll(() => db.drop());

  it('reads the steps and state of one version of a run while other processes write it', async () => {
    const run = { workflowName, runId: randomUUID() };
    await workflows.writeWorkflowRunCheckpoint({ ...run, header: headerOf(run.runId), steps: {}, state: { n: 0 } });
    // Each write adds a step and counts it in the state.
    let written = 0;
    const write = async (store: WorkflowsStorage, name: string) => {
      for (let i = 0; i < 20; i++) {
        await store.appendWorkflowRunEntries({
          ...run,
          steps: { [`${name}-${i}`]: ok(i) },
          statePatch: [{ op: 'set', path: [`${name}-${i}`], value: true }],
        });
        written++;
      }
    };
    const read = async (store: WorkflowsStorage) => {
      while (written < 40) {
        const stored = (await store.loadWorkflowRun({ ...run, successfulSteps: 'full' }))!;
        expect(
          Object.keys(stored.state)
            .filter(key => key !== 'n')
            .sort(),
        ).toEqual(Object.keys(stored.steps).sort());
      }
    };
    await Promise.all([write(workflows, 'a'), write(peer, 'b'), read(workflows), read(peer)]);
    expect(Object.keys((await workflows.loadWorkflowRun({ ...run, successfulSteps: 'full' }))!.steps)).toHaveLength(40);
  });

  // A nested run's state builds on its parent's. Deleting the parent stores the state it gave.
  it('keeps the inherited state of a nested run while the runs above it are deleted', async () => {
    for (let iteration = 0; iteration < 25; iteration++) {
      const [grandparent, parent, child] = ['grandparent', 'parent', 'child'].map(name => ({
        workflowName,
        runId: `${name}-${randomUUID()}`,
      })) as [any, any, any];
      const start = async (run: { runId: string }, base: { runId: string } | undefined, key: string) => {
        const { lastSeq } = base ? (await workflows.loadWorkflowRunHeader(base as any))! : { lastSeq: 0 };
        await workflows.writeWorkflowRunCheckpoint({
          ...run,
          workflowName,
          header: headerOf(run.runId),
          steps: {},
          ...(base
            ? {
                stateBase: { ...base, workflowName, seq: lastSeq },
                statePatch: [{ op: 'set', path: [key], value: true }],
              }
            : { state: { [key]: true } }),
        });
      };
      await start(grandparent, undefined, 'fromGrandparent');
      await start(parent, grandparent, 'fromParent');
      await start(child, parent, 'fromChild');
      const expected = { fromGrandparent: true, fromParent: true, fromChild: true };

      const reads = () => [workflows, peer].map(store => store.loadWorkflowRunState(child));
      const [first, second, , , ...later] = await Promise.all([
        ...reads(),
        workflows.deleteWorkflowRunById(iteration % 2 ? parent : grandparent),
        peer.deleteWorkflowRunById(iteration % 2 ? grandparent : parent),
        ...reads(),
      ]);

      for (const state of [first, second, ...later]) expect(state).toEqual(expected);
      expect(await workflows.loadWorkflowRunState(child)).toEqual(expected);
    }
  });

  it('refuses a step id the table has no room for instead of cutting it', async () => {
    const run = { workflowName, runId: randomUUID() };
    const longest = 's'.repeat(512);
    const steps = { [longest]: ok(1) };
    await workflows.writeWorkflowRunCheckpoint({ ...run, header: headerOf(run.runId), steps, state: {} });

    const append = workflows.appendWorkflowRunEntries({ ...run, steps: { [`${longest}s`]: ok(2) } });
    await expect(append).rejects.toThrow('has 513 characters');
    expect((await workflows.loadWorkflowRun({ ...run, successfulSteps: 'full' }))!.steps).toEqual(steps);
  });

  // SQL Server's JSON functions refuse JSON nested deeper than 128 levels.
  it('continues from a step whose result is nested deeper than SQL Server can edit', async () => {
    const run = { workflowName, runId: randomUUID() };
    let output: unknown = 'bottom';
    for (let depth = 0; depth < 200; depth++) output = { nested: output };
    const deep = { ...ok(output), metadata: { startedBy: 'first' } };
    await workflows.writeWorkflowRunCheckpoint({ ...run, header: headerOf(run.runId), steps: { deep }, state: {} });

    await workflows.appendWorkflowRunEntriesContinuing({
      ...run,
      steps: { next: { status: 'running', startedAt: 3, payload: {}, metadata: { startedBy: 'next' } } },
      continued: { stepId: 'deep', eventId: 'first' },
      startGuard: { eventId: 'next' },
    });
    const { steps } = (await workflows.loadWorkflowRun({ ...run, successfulSteps: 'full' }))!;
    expect(steps.deep).toEqual({ ...deep, metadata: { startedBy: 'first', __continuationStarted: true } });
  });

  it('stores a large state and many steps', async () => {
    const run = { workflowName, runId: randomUUID() };
    const text = 'ü'.repeat(3_000_000);
    const steps = Object.fromEntries(Array.from({ length: 6_000 }, (_, i) => [`step-${i}`, ok(i)]));
    await workflows.writeWorkflowRunCheckpoint({ ...run, header: headerOf(run.runId), steps, state: { text } });
    await workflows.writeWorkflowRunCheckpoint({ ...run, header: headerOf(run.runId), steps, state: { text } });

    const stored = (await peer.loadWorkflowRun({ ...run, successfulSteps: 'full' }))!;
    expect(stored.steps).toEqual(steps);
    expect(stored.state.text === text).toBe(true);
  });
});

it('creates no secondary storage v2 indexes with skipDefaultIndexes', async () => {
  const db = await createTestDatabase('journal_indexes');
  try {
    const store = db.openStore({ skipDefaultIndexes: true });
    await store.init();
    const { recordset } = await store.pool.request().query(
      `SELECT name FROM sys.indexes WHERE is_unique = 0
       AND object_id IN (OBJECT_ID('mastra_workflow_runs'), OBJECT_ID('mastra_workflow_run_entries'))`,
    );
    expect(recordset).toEqual([]);
  } finally {
    await db.drop();
  }
});

it('returns the run a state update changed when the run was replaced meanwhile', async () => {
  const db = await createTestDatabase('journal_replaced', { rowVersioning: true });
  try {
    const store = db.openStore();
    await store.init();
    const workflows = (await store.getStore('workflows'))!;
    const run = { workflowName: 'replaced', runId: 'run' };
    await workflows.writeWorkflowRunCheckpoint({ ...run, header: headerOf(run.runId), steps: {}, state: {} });

    // Replaces the run under its id while the update waits for its row.
    const replacement = store.pool.transaction();
    await replacement.begin();
    await replacement.request().query(
      `SELECT * INTO #run FROM mastra_workflow_runs; ALTER TABLE #run DROP COLUMN seq_id;
       DELETE FROM mastra_workflow_runs; UPDATE #run SET runToken = '${randomUUID()}';
       INSERT INTO mastra_workflow_runs SELECT * FROM #run;`,
    );
    const update = workflows.updateWorkflowState({ ...run, opts: { status: 'success' }, storageVersion: 2 });
    update.catch(() => {});
    await vi.waitFor(
      async () => {
        const { recordset } = await store.pool
          .request()
          .query(`SELECT 1 AS found FROM sys.dm_exec_requests WHERE database_id = DB_ID() AND wait_type LIKE 'LCK%'`);
        expect(recordset).toHaveLength(1);
      },
      { timeout: 10_000 },
    );
    await replacement.commit();

    expect(await update).toMatchObject({ status: 'success' });
    expect(await workflows.loadWorkflowRunStatus(run)).toBe('success');
  } finally {
    await db.drop();
  }
});

describe('MSSQL continued step results', async () => {
  const db = await createTestDatabase('continued');
  const storage = db.openStore();
  let seen: string[] = [];
  const query = sql.Request.prototype.query;

  beforeAll(async () => {
    await storage.init();
    // Every statement's parameters and returned rows.
    vi.spyOn(sql.Request.prototype, 'query').mockImplementation(async function (this: sql.Request, ...args: any[]) {
      seen.push(JSON.stringify(Object.values(this.parameters).map(parameter => parameter.value)));
      const result = await (query as (...args: any[]) => Promise<any>).apply(this, args);
      seen.push(JSON.stringify(result.recordsets));
      return result;
    } as any);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await db.drop();
  });

  createContinuedResultTransferTest({ storage, transfers: { reset: () => (seen = []), seen: () => seen.join('\n') } });
});
