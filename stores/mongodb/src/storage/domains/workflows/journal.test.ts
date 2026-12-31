import { randomUUID } from 'node:crypto';
import type { StateRef, WorkflowRunHeader } from '@mastra/core/storage';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MongoDBStore } from '../../index';
import type { WorkflowsStorageMongoDB } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// What the shared storage v2 suite does not cover.
describe.skipIf(!process.env.MONGODB_REPLICA_SET_URL)('MongoDB storage v2 runs', () => {
  const uri = process.env.MONGODB_REPLICA_SET_URL || 'mongodb://localhost:27019/?directConnection=true';
  const dbName = `journal_${randomUUID().replaceAll('-', '')}`;
  const client = new MongoClient(uri);
  const stores = ['a', 'b'].map(id => new MongoDBStore({ id: `journal-${id}`, uri, dbName }));
  let workflows: WorkflowsStorageMongoDB;
  let peer: WorkflowsStorageMongoDB;
  const workflowName = 'orders';

  beforeAll(async () => {
    await stores[0]!.init();
    [workflows, peer] = (await Promise.all(stores.map(store => store.getStore('workflows')))) as [
      WorkflowsStorageMongoDB,
      WorkflowsStorageMongoDB,
    ];
  });
  afterAll(async () => {
    await client.db(dbName).dropDatabase();
    await Promise.all([client, ...stores].map(open => open.close()));
  });

  const header = (runId: string, fields: Partial<WorkflowRunHeader> = {}) =>
    ({ runId, status: 'running', timestamp: 1, ...fields }) as WorkflowRunHeader;
  async function startRun(state: { state?: Record<string, any>; stateBase?: StateRef }) {
    const runId = randomUUID();
    const run = { workflowName, runId };
    const written = await workflows.writeWorkflowRunCheckpoint({ ...run, header: header(runId), steps: {}, ...state });
    return { ...run, ...written! };
  }
  const versionOf = ({ runId, lastSeq }: { runId: string; lastSeq: number }): StateRef => ({
    workflowName,
    runId,
    seq: lastSeq,
  });
  const stateOf = (runId: string) => workflows.loadWorkflowRunState({ workflowName, runId });
  const countEntries = (runId: string) =>
    client.db(dbName).collection('mastra_workflow_run_entries').countDocuments({ run_id: runId });

  it('refuses a checkpoint that has not seen the last resume event', async () => {
    const { runId } = await startRun({ state: {} });
    const write = (expectedLastTriggerEventId: string | null, applied: string[]) =>
      workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId,
        header: header(runId, { appliedTriggerEventIds: applied }),
        steps: {},
        state: { applied },
        expectedLastTriggerEventId,
        requireStoredRun: true,
      });

    expect(await write(null, ['first'])).not.toBeNull();
    expect(await write(null, ['late'])).toBeNull();
    expect(await write('first', ['first', 'second'])).not.toBeNull();
    expect(await stateOf(runId)).toEqual({ applied: ['first', 'second'] });
  });

  it('refuses a checkpoint of a run that was deleted, or stored again under its id', async () => {
    const { runId, runToken } = await startRun({ state: { from: 'first' } });
    const write = (guards: { requireStoredRun?: boolean; expectedRunToken?: string }) =>
      workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId,
        header: header(runId),
        steps: {},
        state: { from: 'late' },
        ...guards,
      });
    await workflows.deleteWorkflowRunById({ workflowName, runId });

    expect(await write({ requireStoredRun: true })).toBeNull();
    expect(await workflows.loadWorkflowRunHeader({ workflowName, runId })).toBeNull();

    await workflows.writeWorkflowRunCheckpoint({
      workflowName,
      runId,
      header: header(runId),
      steps: {},
      state: { from: 'second' },
    });
    expect(await write({ expectedRunToken: runToken })).toBeNull();
    expect(await stateOf(runId)).toEqual({ from: 'second' });
  });

  it("keeps a nested run's state when its parent and grandparent are deleted at once", async () => {
    for (let round = 0; round < 30; round++) {
      const grandparent = await startRun({ state: { round } });
      const parent = await startRun({ stateBase: versionOf(grandparent) });
      const child = await startRun({ stateBase: versionOf(parent) });

      const [loaded] = await Promise.all([
        stateOf(child.runId),
        workflows.deleteWorkflowRunById({ workflowName, runId: parent.runId }),
        peer.deleteWorkflowRunById({ workflowName, runId: grandparent.runId }),
      ]);

      expect(loaded).toEqual({ round });
      expect(await stateOf(child.runId)).toEqual({ round });
    }
  });

  // A write that meets another transaction on the same run fails in MongoDB and has to run again.
  it('deletes a run while two servers read and write it', async () => {
    const step = { status: 'success', output: 1, payload: {}, startedAt: 1, endedAt: 2 } as const;
    for (let round = 0; round < 30; round++) {
      const { runId } = await startRun({ state: { round } });
      const run = { workflowName, runId };
      const load = (server: WorkflowsStorageMongoDB) => server.loadWorkflowRun({ ...run, successfulSteps: 'full' });

      const [, , , ...loaded] = await Promise.all([
        workflows.deleteWorkflowRunById(run),
        workflows.appendWorkflowRunEntries({ ...run, steps: { first: step } }),
        peer.appendWorkflowRunEntries({ ...run, steps: { second: step } }),
        load(workflows),
        load(peer),
      ]);

      for (const stored of loaded) expect(stored === null ? { round } : stored.state).toEqual({ round });
      expect(await load(peer)).toBeNull();
      expect(await countEntries(runId)).toBe(0);
    }
  });

  it('prunes idle runs with their entries, and keeps the state of a run built on one', async () => {
    const idle = await startRun({ state: { from: 'idle' } });
    const child = await startRun({ stateBase: versionOf(idle) });
    const runs = client.db(dbName).collection('mastra_workflow_runs');
    await runs.updateOne({ run_id: idle.runId }, { $set: { updatedAt: new Date(Date.now() - 2 * 86_400_000) } });

    const results = await workflows.prune({ workflowSnapshot: { maxAge: '1d' } });

    expect(results.map(({ table, deleted }) => [table, deleted])).toEqual([
      ['mastra_workflow_snapshot', 0],
      ['mastra_workflow_runs', 1],
    ]);
    expect(await countEntries(idle.runId)).toBe(0);
    expect(await stateOf(child.runId)).toEqual({ from: 'idle' });
  });

  it('keeps every append of two servers writing to one run', async () => {
    const { runId } = await startRun({ state: {} });
    const steps = Array.from({ length: 40 }, (_, i) => `step-${i}`);

    await Promise.all(
      steps.map((stepId, i) =>
        [workflows, peer][i % 2]!.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: { [stepId]: { status: 'success', output: i, payload: {}, startedAt: 1, endedAt: 2 } },
        }),
      ),
    );

    const stored = await workflows.loadWorkflowRun({ workflowName, runId, successfulSteps: 'full' });
    expect(Object.keys(stored!.steps).sort()).toEqual([...steps].sort());
    expect(stored!.lastSeq).toBe(1 + steps.length);
  });
});
