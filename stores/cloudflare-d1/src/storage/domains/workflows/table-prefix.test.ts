import { Miniflare } from 'miniflare';
import { afterAll, describe, expect, it } from 'vitest';

import { D1Store } from '../../index';

const SNAPSHOT_TABLE = 'mastra_workflow_snapshot';
const OWNERS_TABLE = 'mastra_workflow_run_owners';

type D1Binding = Awaited<ReturnType<Miniflare['getD1Database']>>;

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

const tableExists = async (binding: D1Binding, name: string): Promise<boolean> => {
  const row = (await binding
    .prepare(`SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .bind(name)
    .first()) as { count: number } | null;
  return row?.count === 1;
};

describe('workflow tables with long table prefixes (D1)', () => {
  const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: { TEST_DB: ':memory:' } });
  afterAll(() => mf.dispose());

  it.each([37, 38, 39])('initializes the workflow tables with a %i-character prefix', async length => {
    const binding = await mf.getD1Database('TEST_DB');
    const tablePrefix = 'p'.repeat(length);
    const store = new D1Store({ id: `prefix-${length}`, binding: binding as any, tablePrefix });
    await store.init();

    // A 39-character prefix pushes `mastra_workflow_run_owners` to 65 characters, past
    // PostgreSQL's 63-byte ceiling. SQLite accepts the name, so init must succeed at every length.
    expect(await tableExists(binding, `${tablePrefix}${SNAPSHOT_TABLE}`)).toBe(true);
    expect(await tableExists(binding, `${tablePrefix}${OWNERS_TABLE}`)).toBe(true);
  });

  it('runs ownership and snapshots against the 65-character owners table', async () => {
    const binding = await mf.getD1Database('TEST_DB');
    const tablePrefix = 'q'.repeat(39);
    const store = new D1Store({ id: 'prefix-39-ops', binding: binding as any, tablePrefix });
    await store.init();
    const workflows = (await store.getStore('workflows'))!;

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
