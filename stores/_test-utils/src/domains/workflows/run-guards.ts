import { randomUUID } from 'node:crypto';
import type { MastraStorage, WorkflowsStorage } from '@mastra/core/storage';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

type RunStatus = WorkflowRunState['status'];
type WriteOptions = {
  expectedLastTriggerEventId?: string | null;
  requireStoredRun?: boolean;
  /** Storage v2 only. */
  expectedRunToken?: string;
  resourceId?: string;
};

/**
 * Writes and deletes of a whole run that must not undo what another process did since the run was
 * read, on v1 snapshots and on storage v2 checkpoints.
 */
export function createWorkflowRunGuardTests({
  storage,
  peerStorage,
}: {
  storage: MastraStorage;
  peerStorage?: MastraStorage;
}) {
  describe.each([1, 2] as const)('Guarded run writes on storage v%i', storageVersion => {
    let workflows: WorkflowsStorage;
    let peer: WorkflowsStorage;
    let run: { workflowName: string; runId: string };

    beforeAll(async () => {
      workflows = (await storage.getStore('workflows'))!;
      peer = peerStorage ? (await peerStorage.getStore('workflows'))! : workflows;
    });
    beforeEach(ctx => {
      if (storageVersion === 2 && !workflows.supportsRunJournal()) return ctx.skip();
      run = { workflowName: `guarded-${randomUUID()}`, runId: randomUUID() };
    });

    /** Resolves to whether the run was written. */
    async function write(
      fields: Partial<WorkflowRunState> = {},
      { resourceId, expectedRunToken, ...guards }: WriteOptions = {},
      store = workflows,
    ): Promise<boolean> {
      const snapshot: WorkflowRunState = {
        runId: run.runId,
        status: 'running',
        value: {},
        context: {},
        activePaths: [],
        activeStepsPath: {},
        serializedStepGraph: [],
        suspendedPaths: {},
        waitingPaths: {},
        resumeLabels: {},
        timestamp: 1,
        ...fields,
      };
      if (storageVersion === 1) {
        return (await store.persistWorkflowSnapshot({ ...run, snapshot, resourceId, ...guards })) !== false;
      }
      const { context, value, ...header } = snapshot;
      const args = { ...run, header, steps: context, state: value, resourceId, expectedRunToken, ...guards };
      return (await store.writeWorkflowRunCheckpoint(args)) !== null;
    }
    const load = () => workflows.loadWorkflowSnapshot({ ...run, storageVersion });

    it('keeps the resource of a run saved again without one', async () => {
      await write({}, { resourceId: 'owner' });
      await write({ status: 'success' });
      expect(await workflows.getWorkflowRunById({ ...run, storageVersion })).toMatchObject({ resourceId: 'owner' });
    });

    describe('with step guards', () => {
      beforeEach(ctx => {
        if (!workflows.supportsWorkflowStepGuards()) ctx.skip();
      });

      it('refuses a write that has not seen the last resume event', async () => {
        // Eleven, so that sorting the events by the text of their index would find another last one.
        const events = Array.from({ length: 11 }, (_, i) => `$event-${i}`);
        await write();

        expect(await write({ appliedTriggerEventIds: events }, { expectedLastTriggerEventId: null })).toBe(true);
        const stored = await load();
        for (const stale of [null, '$event-0', '$event-9', '$EVENT-10']) {
          expect(await write({ status: 'suspended' }, { expectedLastTriggerEventId: stale })).toBe(false);
        }
        expect(await load()).toEqual(stored);
        expect(stored).toMatchObject({ status: 'running', appliedTriggerEventIds: events });

        const next = [...events, 'next'];
        expect(await write({ appliedTriggerEventIds: next }, { expectedLastTriggerEventId: '$event-10' })).toBe(true);
        expect((await load())!.appliedTriggerEventIds).toEqual(next);
      });

      it('lets one of several copies of a run apply its resume event', async () => {
        await write();
        const copies = Array.from({ length: 6 }, (_, i) => `event-${i}`);

        const written = await Promise.all(
          copies.map((event, i) =>
            write({ appliedTriggerEventIds: [event] }, { expectedLastTriggerEventId: null }, i % 2 ? peer : workflows),
          ),
        );

        const winners = copies.filter((_, i) => written[i]);
        expect(winners).toHaveLength(1);
        expect((await load())!.appliedTriggerEventIds).toEqual(winners);
      });

      it('does not bring back a deleted run from a late write', async () => {
        const guards = { expectedLastTriggerEventId: null, requireStoredRun: true };
        expect(await write({}, { requireStoredRun: true })).toBe(false);
        expect(await load()).toBeNull();
        await write();
        expect(await write({}, { requireStoredRun: true })).toBe(true);
        expect(await write({ status: 'suspended' }, guards)).toBe(true);

        await workflows.deleteWorkflowRunById({ ...run, storageVersion });
        expect(await write({}, guards)).toBe(false);
        expect(await load()).toBeNull();

        // Without `requireStoredRun`, a run that is not stored is written.
        expect(await write({}, { expectedLastTriggerEventId: null })).toBe(true);
      });
    });

    it.runIf(storageVersion === 2)('refuses a checkpoint of a run that was deleted and stored again', async () => {
      const tokenOf = async () => (await workflows.loadWorkflowRunHeader(run))!.runToken;
      await write({ value: { from: 'first' } });
      const expectedRunToken = await tokenOf();
      expect(await write({ value: { from: 'same run' } }, { expectedRunToken })).toBe(true);

      await workflows.deleteWorkflowRunById(run);
      await write({ value: { from: 'second' } });
      expect(await write({ value: { from: 'late' } }, { expectedRunToken })).toBe(false);
      expect((await load())!.value).toEqual({ from: 'second' });
      expect(await write({ value: { from: 'latest' } }, { expectedRunToken: await tokenOf() })).toBe(true);
    });

    describe('guarded deletes', () => {
      beforeEach(ctx => {
        if (!workflows.supportsGuardedRunDeletes()) ctx.skip();
      });
      const remove = (guards: { expectedStatus?: RunStatus | RunStatus[]; expectedGuardedOnlySnapshotId?: string }) =>
        workflows.deleteWorkflowRunById({ ...run, storageVersion, ...guards });

      it('deletes a run only while it has one of the expected statuses', async () => {
        await write();
        // Another process cancels the run after it was read.
        await (storageVersion === 1
          ? peer.updateWorkflowState({ ...run, storageVersion, opts: { status: 'canceled' } })
          : peer.updateWorkflowRunHeader({ ...run, opts: { status: 'canceled' } }));

        await remove({ expectedStatus: 'running' });
        await remove({ expectedStatus: ['success', 'failed'] });
        expect(await load()).toMatchObject({ status: 'canceled' });

        await remove({ expectedStatus: ['failed', 'canceled'] });
        expect(await load()).toBeNull();
      });

      it('keeps a newer record stored under the same run id as the guarded one', async () => {
        const guard = { expectedStatus: 'running' as const, expectedGuardedOnlySnapshotId: 'first' };
        // A later execution's record, with its own id or none, is not the one the guard names.
        for (const guardedOnlySnapshotId of ['second', undefined]) {
          await write({ guardedOnlySnapshot: guardedOnlySnapshotId !== undefined, guardedOnlySnapshotId });
          await remove(guard);
          await remove({ expectedGuardedOnlySnapshotId: 'first' });
          expect(await load()).toMatchObject({ status: 'running' });
        }

        await write({ guardedOnlySnapshot: true, guardedOnlySnapshotId: 'first' });
        await remove({ ...guard, expectedStatus: 'success' });
        expect(await load()).toMatchObject({ status: 'running' });
        await remove(guard);
        expect(await load()).toBeNull();
      });
    });
  });
}
