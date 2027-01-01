import { expect, it } from 'vitest';
import { createTestDatabase } from '../../test-database';

// The snapshot table keeps its rows apart from the index a run is found by. A read locks the index
// entry, then the row. When a delete locked them the other way round, the two could deadlock: the
// read hung until the server looked for deadlocks, every 5 seconds, and then failed.
it.each([{}, { expectedStatus: 'success' as const }])(
  'reads a run while it is deleted (%j)',
  async guard => {
    const db = await createTestDatabase('delete_race');
    try {
      const store = db.openStore();
      await store.init();
      const workflows = (await store.getStore('workflows'))!;
      const run = { workflowName: 'deleted-while-read', runId: 'run' };
      const snapshot = { runId: run.runId, status: 'success', context: {}, value: {}, timestamp: 1 } as any;

      // The statement of `loadWorkflowSnapshot`, repeated inside the server: the deadlock needs a read
      // within microseconds of a delete, which reads sent one by one almost never hit.
      let reading = true;
      const reads = store.pool
        .request()
        .input('param0', run.workflowName)
        .input('param1', run.runId)
        .query(
          `DECLARE @end DATETIME2 = DATEADD(SECOND, 3, SYSUTCDATETIME()), @snapshot NVARCHAR(MAX), @deadlocks INT = 0;
        WHILE SYSUTCDATETIME() < @end AND @deadlocks = 0
        BEGIN TRY
          SELECT @snapshot = [snapshot] FROM [mastra_workflow_snapshot] WHERE [workflow_name] = @param0 AND [run_id] = @param1;
        END TRY
        BEGIN CATCH
          IF ERROR_NUMBER() <> 1205 THROW;
          SET @deadlocks += 1;
        END CATCH;
        SELECT @deadlocks AS deadlocks;`,
        )
        .finally(() => (reading = false));
      let deletes = 0;
      while (reading) {
        await workflows.persistWorkflowSnapshot({ ...run, snapshot });
        await workflows.deleteWorkflowRunById({ ...run, ...guard });
        deletes++;
      }

      expect((await reads).recordset[0].deadlocks).toBe(0);
      expect(deletes).toBeGreaterThan(10);
    } finally {
      await db.drop();
    }
  },
  60_000,
);
