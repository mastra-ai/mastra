import { randomUUID } from 'node:crypto';
import type { WorkflowsStorage } from '@mastra/core/storage';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { beforeAll, describe, expect, it } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

describe('MySQL workflow run guards', async () => {
  const { open } = await useStoreDatabase('run_guards');
  const stores = [open('run-guards-a'), open('run-guards-b')];
  const workflowName = 'report';
  let workflows: WorkflowsStorage;
  let peer: WorkflowsStorage;

  beforeAll(async () => {
    for (const store of stores) await store.init();
    workflows = (await stores[0]!.getStore('workflows'))!;
    peer = (await stores[1]!.getStore('workflows'))!;
  });

  const snapshotOf = (runId: string, fields: Partial<WorkflowRunState> = {}): WorkflowRunState => ({
    runId,
    status: 'running',
    value: {},
    context: {},
    activePaths: [],
    activeStepsPath: {},
    serializedStepGraph: [],
    suspendedPaths: {},
    waitingPaths: {},
    resumeLabels: {},
    timestamp: Date.now(),
    ...fields,
  });
  const load = (runId: string) => workflows.loadWorkflowSnapshot({ workflowName, runId });

  it('refuses a snapshot read before another process applied a resume', async () => {
    const runId = randomUUID();
    const save = (fields: Partial<WorkflowRunState>, expectedLastTriggerEventId?: string | null) =>
      peer.persistWorkflowSnapshot({
        workflowName,
        runId,
        snapshot: snapshotOf(runId, fields),
        expectedLastTriggerEventId,
      });

    expect(await save({}, null)).toBe(true);
    expect(await save({ appliedTriggerEventIds: ['resume-1'] }, null)).toBe(true);
    expect(await save({ appliedTriggerEventIds: ['resume-1', 'resume-2'] }, 'resume-1')).toBe(true);

    expect(await save({ status: 'suspended' }, null)).toBe(false);
    expect(await save({ status: 'suspended' }, 'resume-1')).toBe(false);
    expect(await save({ status: 'suspended' }, 'RESUME-2')).toBe(false);
    expect(await load(runId)).toMatchObject({ status: 'running', appliedTriggerEventIds: ['resume-1', 'resume-2'] });
  });

  it('does not bring back a deleted run from a late snapshot', async () => {
    const runId = randomUUID();
    const save = () =>
      workflows.persistWorkflowSnapshot({
        workflowName,
        runId,
        snapshot: snapshotOf(runId),
        expectedLastTriggerEventId: null,
        requireStoredRun: true,
      });
    expect(await save()).toBe(false);
    expect(await load(runId)).toBeNull();

    await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshotOf(runId) });
    expect(await save()).toBe(true);
  });

  it('keeps the owner of a run saved again without one', async () => {
    const runId = randomUUID();
    await workflows.persistWorkflowSnapshot({
      workflowName,
      runId,
      resourceId: 'user-1',
      snapshot: snapshotOf(runId),
    });
    await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshotOf(runId) });
    expect(await workflows.getWorkflowRunById({ workflowName, runId })).toMatchObject({ resourceId: 'user-1' });
  });

  it('deletes a run only while it has the expected status and snapshot id', async () => {
    const runId = randomUUID();
    const remove = (guards: { expectedStatus?: 'running' | 'success'; expectedGuardedOnlySnapshotId?: string }) =>
      workflows.deleteWorkflowRunById({ workflowName, runId, ...guards });
    await workflows.persistWorkflowSnapshot({
      workflowName,
      runId,
      snapshot: snapshotOf(runId, { guardedOnlySnapshotId: 'only-1' }),
    });

    await remove({ expectedStatus: 'success' });
    await remove({ expectedStatus: 'running', expectedGuardedOnlySnapshotId: 'only-2' });
    expect(await load(runId)).not.toBeNull();

    await remove({ expectedStatus: 'running', expectedGuardedOnlySnapshotId: 'only-1' });
    expect(await load(runId)).toBeNull();
  });

  // At MySQL's default isolation level, two of these could each lock the gap the other inserts into.
  it('saves the first snapshot of many claimed runs at once', async () => {
    const runs = await Promise.all(
      Array.from({ length: 40 }, async (_, index) => {
        const runId = randomUUID();
        const { record } = await workflows.claimRunOwnership({ runId, ownerId: 'a', leaseMs: 30_000 });
        return { runId, fence: { runId, generation: record!.generation, ownerId: 'a' }, index };
      }),
    );
    const saved = await Promise.all(
      runs.map(({ runId, fence, index }) =>
        (index % 2 ? workflows : peer).persistWorkflowSnapshot({
          workflowName,
          runId,
          snapshot: snapshotOf(runId),
          expectedStatus: 'running',
          fence,
        }),
      ),
    );
    expect(saved).toEqual(runs.map(() => true));
  });
});
