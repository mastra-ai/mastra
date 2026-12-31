import { afterAll, describe, expect, it, vi } from 'vitest';

import { startDurableObject } from '../../__tests__/workerd';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SNAPSHOT_TABLE = 'mastra_workflow_snapshot';
const OWNERS_TABLE = 'mastra_workflow_run_owners';

const snapshot = (runId: string) =>
  ({
    runId,
    status: 'running',
    value: {},
    context: {},
    serializedStepGraph: [],
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    waitingPaths: {},
    timestamp: Date.now(),
  }) as any;

const object = await startDurableObject();
afterAll(() => object.stop());

describe('workflow tables with long table prefixes (Durable Objects)', () => {
  it.each([37, 38, 39])('initializes the workflow tables with a %i-character prefix', async length => {
    const tablePrefix = 'p'.repeat(length);
    const storage = object.createStore(tablePrefix);
    await storage.init();

    // A 39-character prefix pushes `mastra_workflow_run_owners` to 65 characters, past
    // PostgreSQL's 63-byte ceiling. SQLite accepts the name, so init must succeed at every length.
    const tables = await object.query<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`);
    const names = tables.map(table => table.name);
    expect(names).toContain(`${tablePrefix}${SNAPSHOT_TABLE}`);
    expect(names).toContain(`${tablePrefix}${OWNERS_TABLE}`);
  });

  it('runs ownership and snapshots against the 65-character owners table', async () => {
    const storage = object.createStore('q'.repeat(39));
    await storage.init();
    const workflows = (await storage.getStore('workflows'))!;

    const claim = await workflows.claimRunOwnership({ runId: 'run-1', ownerId: 'owner-1', leaseMs: 60_000 });
    expect(claim.acquired).toBe(true);
    expect(claim.record?.ownerId).toBe('owner-1');

    const owner = await workflows.getRunOwnership({ runId: 'run-1' });
    expect(owner?.ownerId).toBe('owner-1');
    expect(owner?.generation).toBe(claim.record?.generation);

    await workflows.persistWorkflowSnapshot({ workflowName: 'wf', runId: 'run-1', snapshot: snapshot('run-1') });

    const listed = await workflows.listWorkflowRuns({ workflowName: 'wf' });
    expect(listed.runs.map(r => r.runId)).toEqual(['run-1']);

    await workflows.dangerouslyClearAll();
    expect((await workflows.listWorkflowRuns({ workflowName: 'wf' })).runs).toEqual([]);
    expect(await workflows.getRunOwnership({ runId: 'run-1' })).toBeNull();
  });
});
