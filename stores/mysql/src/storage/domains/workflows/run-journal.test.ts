import { randomUUID } from 'node:crypto';
import { createContinuedResultTransferTest } from '@internal/storage-test-utils';
import type { StatePatchOp, StateRef, WorkflowRunHeader, WorkflowsStorage } from '@mastra/core/storage';
import type { StepResult } from '@mastra/core/workflows';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

// MySQL-specific behavior of storage v2 runs. The shared conformance tests run from `index.test.ts`.

const RACE_TIMEOUT = 60_000;

const headerOf = (runId: string, status: WorkflowRunHeader['status'] = 'running'): WorkflowRunHeader => ({
  runId,
  status,
  activePaths: [],
  activeStepsPath: {},
  serializedStepGraph: [],
  suspendedPaths: {},
  waitingPaths: {},
  resumeLabels: {},
  timestamp: Date.now(),
});
const success = (output: unknown): StepResult<any, any, any, any> => ({
  status: 'success',
  payload: {},
  output,
  startedAt: 1,
  endedAt: 2,
});
const set = (key: string, value: unknown): StatePatchOp[] => [{ op: 'set', path: [key], value }];

describe('MySQL storage v2 runs across two processes', async () => {
  const { open, pool } = await useStoreDatabase('journal');
  const stores = [open('journal-a'), open('journal-b')];
  const workflowName = 'report';
  let store: WorkflowsStorage;
  let peer: WorkflowsStorage;

  beforeAll(async () => {
    for (const each of stores) await each.init();
    store = (await stores[0]!.getStore('workflows'))!;
    peer = (await stores[1]!.getStore('workflows'))!;
  });

  const newRun = () => ({ workflowName, runId: randomUUID() });
  const checkpoint = (
    run: { workflowName: string; runId: string },
    write: { state?: Record<string, any>; stateBase?: StateRef; statePatch?: StatePatchOp[] },
    on = store,
  ) => on.writeWorkflowRunCheckpoint({ ...run, header: headerOf(run.runId), steps: {}, ...write });

  it(
    'keeps every step when many processes create and append to one run at once',
    async () => {
      for (let iteration = 0; iteration < 10; iteration++) {
        const run = newRun();
        const names = Array.from({ length: 12 }, (_, index) => `step-${index}`);
        const written = await Promise.all(
          names.map((name, index) =>
            (index % 2 ? store : peer).appendWorkflowRunEntries({
              ...run,
              header: headerOf(run.runId),
              steps: { [name]: success(index) },
            }),
          ),
        );
        expect(written.map(result => result!.lastSeq).sort((a, b) => a - b)).toEqual(
          names.map((_, index) => index + 1),
        );
        const loaded = await store.loadWorkflowRun({ ...run, successfulSteps: 'full' });
        expect(Object.keys(loaded!.steps).sort()).toEqual([...names].sort());
      }
    },
    RACE_TIMEOUT,
  );

  /** Three runs, each taking its state from the one before it. */
  async function chain() {
    const [a, b, c] = [newRun(), newRun(), newRun()];
    const { lastSeq: aSeq } = (await checkpoint(a, { state: { a: 1 } }))!;
    const { lastSeq: bSeq } = (await checkpoint(b, { stateBase: { ...a, seq: aSeq }, statePatch: set('b', 2) }))!;
    await checkpoint(c, { stateBase: { ...b, seq: bSeq }, statePatch: set('c', 3) });
    return { a, b, c, expected: { a: 1, b: 2, c: 3 } };
  }

  // The first run is deleted after a reader followed the link to it and before the reader gets there.
  it.each(['delete of', 'load through'])(
    "keeps a run's state when a %s the run it builds on races the delete of an earlier one",
    async reader => {
      const { a, b, c, expected } = await chain();
      let reached!: () => void;
      const atFirstRun = new Promise<void>(resolve => (reached = resolve));
      let resume!: () => void;
      const resumed = new Promise<void>(resolve => (resume = resolve));
      const storePool = stores[0]!['pool'];
      const getConnection = vi.spyOn(storePool, 'getConnection').mockImplementationOnce(async () => {
        getConnection.mockRestore();
        const connection = await storePool.getConnection();
        const execute = connection.execute.bind(connection) as (...args: any[]) => Promise<any>;
        const spy = vi.spyOn(connection, 'execute').mockImplementation((async (sql: string, params: unknown[]) => {
          if (sql.includes('mastra_workflow_run_entries') && params.includes(a.runId)) {
            spy.mockRestore();
            reached();
            await resumed;
          }
          return execute(sql, params);
        }) as any);
        return connection;
      });

      const reading =
        reader === 'delete of' ? store.deleteWorkflowRunById(b).then(() => expected) : store.loadWorkflowRunState(c);
      await atFirstRun;
      const deleting = peer.deleteWorkflowRunById(a);
      // Long enough for a delete that isn't waiting for the reader to finish.
      await Promise.race([deleting, new Promise(resolve => setTimeout(resolve, 500))]);
      resume();

      expect(await reading).toEqual(expected);
      await deleting;
      expect(await peer.loadWorkflowRunState(c)).toEqual(expected);
    },
  );

  it(
    "keeps a run's state while the runs it builds on are deleted and read at once",
    async () => {
      for (let iteration = 0; iteration < 30; iteration++) {
        const { a, b, c, expected } = await chain();
        const read = () => peer.loadWorkflowRunState(c);
        const remove = (run: typeof a, on: WorkflowsStorage) => () => on.deleteWorkflowRunById(run);
        const calls = [read, remove(a, store), read, remove(b, peer), read];
        const order = calls.map((_, index) => calls[(index + iteration) % calls.length]!);
        const results = await Promise.all(order.map(call => call()));

        for (const state of results) if (state) expect(state).toEqual(expected);
        expect(await store.loadWorkflowRunState(c)).toEqual(expected);
      }
    },
    RACE_TIMEOUT,
  );

  it(
    'starts nested runs on a parent that keeps writing, without a deadlock',
    async () => {
      const parent = newRun();
      let { lastSeq } = (await checkpoint(parent, { state: { n: 0 } }))!;
      for (let iteration = 1; iteration <= 20; iteration++) {
        const children = Array.from({ length: 4 }, newRun);
        const seq = lastSeq;
        const [appended] = await Promise.all([
          store.appendWorkflowRunEntries({ ...parent, steps: {}, statePatch: set('n', iteration) }),
          ...children.map(child => checkpoint(child, { stateBase: { ...parent, seq } }, peer)),
        ]);
        for (const child of children) {
          expect(await store.loadWorkflowRunState(child)).toEqual({ n: iteration - 1 });
        }
        lastSeq = appended!.lastSeq;
      }
    },
    RACE_TIMEOUT,
  );

  it('stores a checkpoint of many large steps and reads it back in order', async () => {
    const run = newRun();
    const steps = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, index) => [`step-${index}`, success({ index, text: '🌎'.repeat(5_000) })]),
    );
    await store.writeWorkflowRunCheckpoint({ ...run, header: headerOf(run.runId), steps });
    const loaded = await peer.loadWorkflowRun({ ...run, successfulSteps: 'full' });
    expect(Object.keys(loaded!.steps)).toEqual(Object.keys(steps));
    expect(loaded!.steps['step-999']).toEqual(steps['step-999']);
    const summary = await peer.loadWorkflowRun({ ...run, successfulSteps: 'summary' });
    expect(summary!.summarizedStepIds).toHaveLength(1_000);
  });

  it('keeps runs and steps whose ids differ only in case apart, and the key order of what they store', async () => {
    const run = newRun();
    const other = { ...run, runId: run.runId.toUpperCase() };
    const output = { zeta: 1, a: { y: 1, b: 2 } };
    await store.writeWorkflowRunCheckpoint({
      ...run,
      header: headerOf(run.runId),
      steps: { fetch: success(output), Fetch: success('other') },
    });
    expect(await store.loadWorkflowRunHeader(other)).toBeNull();
    await store.appendWorkflowRunEntries({ ...run, steps: { Fetch: success('again') } });
    const steps = (await peer.loadWorkflowRunSteps({ ...run, stepIds: ['fetch', 'Fetch'] }))!;
    expect(JSON.stringify(steps.fetch)).toBe(JSON.stringify(success(output)));
    expect(steps.Fetch).toEqual(success('again'));
  });

  it('lists a run whose request context holds text MySQL cannot read as JSON', async () => {
    const run = newRun();
    const header = { ...headerOf(run.runId), requestContext: { cut: '🌎'.slice(0, 1) } };
    await store.writeWorkflowRunCheckpoint({ ...run, header, steps: {} });
    const { runs } = await store.listWorkflowRuns({ workflowName, summary: true });
    expect(runs.find(({ runId }) => runId === run.runId)?.snapshot).toMatchObject({ status: 'running' });
  });

  it('refuses a stale checkpoint, and one of a run deleted and stored again', async () => {
    const run = newRun();
    const header = { ...headerOf(run.runId), appliedTriggerEventIds: ['resume-1'] };
    const write = (guards: Partial<Parameters<WorkflowsStorage['writeWorkflowRunCheckpoint']>[0]>) =>
      store.writeWorkflowRunCheckpoint({ ...run, header, steps: {}, ...guards });
    expect(await write({ requireStoredRun: true })).toBeNull();
    const { runToken } = (await write({}))!;

    expect(await write({ expectedLastTriggerEventId: null })).toBeNull();
    expect(await write({ expectedLastTriggerEventId: 'resume-1', expectedRunToken: runToken })).toMatchObject({
      runToken,
    });

    await store.deleteWorkflowRunById(run);
    await write({});
    expect(await write({ expectedRunToken: runToken })).toBeNull();
  });

  it('prunes aged runs with their entries, keeping the state of a run built on one', async () => {
    const [old, recent] = [newRun(), newRun()];
    const { lastSeq } = (await checkpoint(old, { state: { kept: true } }))!;
    await checkpoint(recent, { stateBase: { ...old, seq: lastSeq } });
    await pool.query('UPDATE mastra_workflow_runs SET updatedAt = ? WHERE run_id = ?', [
      '2020-01-01 00:00:00',
      old.runId,
    ]);

    const results = await store.prune({ workflowSnapshot: { maxAge: '30d' } });

    expect(results).toContainEqual(expect.objectContaining({ table: 'mastra_workflow_runs', deleted: 1, done: true }));
    expect(await store.loadWorkflowRunHeader(old)).toBeNull();
    const [entries] = await pool.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS count FROM mastra_workflow_run_entries WHERE run_id = ?',
      [old.runId],
    );
    expect(Number(entries[0]!.count)).toBe(0);
    expect(await store.loadWorkflowRunState(recent)).toEqual({ kept: true });
  });
});

// Records what crosses between the store and the database: every statement's arguments and rows, on
// the pool and on each connection it hands out.
function recordTransfers(pool: Pool) {
  let seen: string[] = [];
  const recorded = new WeakSet<object>();
  const record = (target: Pool | PoolConnection) => {
    if (recorded.has(target)) return;
    recorded.add(target);
    for (const method of ['query', 'execute'] as const) {
      const send = target[method].bind(target) as (...args: unknown[]) => Promise<unknown[]>;
      (target as any)[method] = async (...args: unknown[]) => {
        seen.push(JSON.stringify(args));
        const result = await send(...args);
        seen.push(JSON.stringify(result[0]));
        return result;
      };
    }
  };
  record(pool);
  const getConnection = pool.getConnection.bind(pool);
  pool.getConnection = async () => {
    const connection = await getConnection();
    record(connection);
    return connection;
  };
  return {
    reset: () => {
      seen = [];
    },
    seen: () => seen.join('\n'),
  };
}

describe('MySQL continued step results', async () => {
  const { open } = await useStoreDatabase('continued_transfer');
  const storage = open('continued-transfer');
  const transfers = recordTransfers(storage['pool']);

  beforeAll(() => storage.init());

  createContinuedResultTransferTest({ storage, transfers });
});
