import { randomUUID } from 'node:crypto';
import { createWorkflowStepGuardTests } from '@internal/storage-test-utils';
import type { WorkflowsStorage } from '@mastra/core/storage';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// With READ_COMMITTED_SNAPSHOT on, as on Azure SQL Database, a read that decides a write is only
// safe when it takes a lock itself.
describe.each([false, true])('MSSQL workflow step guards (row versioning %s)', async rowVersioning => {
  // Two stores with their own pools stand in for two processes.
  const db = await createTestDatabase('step_guards', { rowVersioning });
  const [storage, peerStorage] = [db.openStore(), db.openStore()];

  beforeAll(async () => {
    await storage.init();
    await peerStorage.init();
    expect((await storage.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
  });
  afterAll(() => db.drop());

  createWorkflowStepGuardTests({ storage, peerStorage });
});

describe('MSSQL guarded snapshot writes and run deletes', async () => {
  const db = await createTestDatabase('guarded_runs');
  const workflowName = 'guarded-run';
  let workflows: WorkflowsStorage;

  beforeAll(async () => {
    const storage = db.openStore();
    await storage.init();
    workflows = (await storage.getStore('workflows'))!;
  });
  afterAll(() => db.drop());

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

  it('refuses the write of a stalled resume after another copy applied its event', async () => {
    const runId = randomUUID();
    await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshotOf(runId) });
    const applyEvent = (expectedLastTriggerEventId: string | null, appliedTriggerEventIds: string[]) =>
      workflows.persistWorkflowSnapshot({
        workflowName,
        runId,
        snapshot: snapshotOf(runId, { appliedTriggerEventIds }),
        expectedLastTriggerEventId,
      });

    // Eleven, so an order by the text of the array index would name another event than the last.
    const events = Array.from({ length: 11 }, (_, index) => `event-${index}`);
    expect(await applyEvent(null, events)).toBe(true);
    expect(await applyEvent(null, ['stale'])).toBe(false);
    expect(await applyEvent('event-9', ['stale'])).toBe(false);
    expect((await load(runId))!.appliedTriggerEventIds).toEqual(events);
    expect(await applyEvent('event-10', [...events, 'next'])).toBe(true);
  });

  it('applies an event to a run whose result is nested deeper than SQL Server can parse', async () => {
    const runId = randomUUID();
    let output: unknown = 'bottom';
    for (let depth = 0; depth < 200; depth++) output = { nested: output };
    const context = { deep: { status: 'success', output, payload: {}, startedAt: 1, endedAt: 2 } } as any;
    await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshotOf(runId, { context }) });
    const applyEvent = (expectedLastTriggerEventId: string | null) =>
      workflows.persistWorkflowSnapshot({
        workflowName,
        runId,
        snapshot: snapshotOf(runId, { context, appliedTriggerEventIds: ['event-1'] }),
        expectedLastTriggerEventId,
      });

    expect(await applyEvent(null)).toBe(true);
    expect(await applyEvent(null)).toBe(false);
  });

  it('does not bring back a run deleted between a read and the write based on it', async () => {
    const runId = randomUUID();
    const written = await workflows.persistWorkflowSnapshot({
      workflowName,
      runId,
      snapshot: snapshotOf(runId),
      expectedLastTriggerEventId: null,
      requireStoredRun: true,
    });
    expect(written).toBe(false);
    expect(await load(runId)).toBeNull();
  });

  it('keeps the resource of a run saved again without one', async () => {
    const runId = randomUUID();
    const snapshot = snapshotOf(runId);
    await workflows.persistWorkflowSnapshot({ workflowName, runId, resourceId: 'owner', snapshot });
    await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot });
    expect((await workflows.getWorkflowRunById({ workflowName, runId }))!.resourceId).toBe('owner');
  });

  it('deletes a run only while it has the expected status and guarded-only snapshot', async () => {
    const runId = randomUUID();
    await workflows.persistWorkflowSnapshot({
      workflowName,
      runId,
      snapshot: snapshotOf(runId, { status: 'suspended', guardedOnlySnapshotId: 'snapshot-1' }),
    });

    await workflows.deleteWorkflowRunById({ workflowName, runId, expectedStatus: ['success', 'failed'] });
    await workflows.deleteWorkflowRunById({ workflowName, runId, expectedGuardedOnlySnapshotId: 'snapshot-2' });
    expect(await load(runId)).not.toBeNull();

    await workflows.deleteWorkflowRunById({
      workflowName,
      runId,
      expectedStatus: 'suspended',
      expectedGuardedOnlySnapshotId: 'snapshot-1',
    });
    expect(await load(runId)).toBeNull();
  });
});
