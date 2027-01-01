import { createSampleWorkflowSnapshot, createWorkflowStepGuardTests } from '@internal/storage-test-utils';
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

  it('applies an event to a run whose result is nested deeper than SQL Server can parse', async () => {
    const workflows = (await storage.getStore('workflows'))!;
    const { snapshot, runId } = createSampleWorkflowSnapshot('running');
    let output: unknown = 'bottom';
    for (let depth = 0; depth < 200; depth++) output = { nested: output };
    const context = { deep: { status: 'success', output, payload: {}, startedAt: 1, endedAt: 2 } } as any;
    const run = { workflowName: 'guarded-run', runId };
    await workflows.persistWorkflowSnapshot({ ...run, snapshot: { ...snapshot, context } });
    const applyEvent = (expectedLastTriggerEventId: string | null) =>
      workflows.persistWorkflowSnapshot({
        ...run,
        snapshot: { ...snapshot, context, appliedTriggerEventIds: ['event-1'] },
        expectedLastTriggerEventId,
      });

    expect(await applyEvent(null)).toBe(true);
    expect(await applyEvent(null)).toBe(false);
  });
});
