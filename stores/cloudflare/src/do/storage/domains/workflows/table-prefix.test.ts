import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import { CloudflareDOStorage } from '../../../index';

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

/**
 * Stands in for a Durable Object's `ctx.storage.sql` with a real SQLite database, mirroring the
 * adapter in `../../index.test.ts`. Like workerd's SqlStorage, `exec` runs synchronously and
 * transaction statements are refused (workerd only allows `transactionSync()`).
 */
function createSqlStorage() {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    sql: {
      exec(query: string, ...bindings: SQLInputValue[]) {
        if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(query)) {
          throw new Error('Durable Object SqlStorage does not allow transaction statements; use transactionSync()');
        }
        const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
        return { toArray: () => rows };
      },
    },
  };
}

describe('workflow tables with long table prefixes (Durable Objects)', () => {
  it.each([37, 38, 39])('initializes the workflow tables with a %i-character prefix', async length => {
    const { db, sql } = createSqlStorage();
    const tablePrefix = 'p'.repeat(length);
    const storage = new CloudflareDOStorage({ sql: sql as never, tablePrefix });
    await storage.init();

    // A 39-character prefix pushes `mastra_workflow_run_owners` to 65 characters, past
    // PostgreSQL's 63-byte ceiling. SQLite accepts the name, so init must succeed at every length.
    const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(
      row => row.name,
    );
    expect(names).toContain(`${tablePrefix}${SNAPSHOT_TABLE}`);
    expect(names).toContain(`${tablePrefix}${OWNERS_TABLE}`);
  });

  it('runs ownership and snapshots against the 65-character owners table', async () => {
    const { sql } = createSqlStorage();
    const tablePrefix = 'q'.repeat(39);
    const storage = new CloudflareDOStorage({ sql: sql as never, tablePrefix });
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
