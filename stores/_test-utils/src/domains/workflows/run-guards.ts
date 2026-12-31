import { randomUUID } from 'node:crypto';
import type { MastraStorage, WorkflowsStorage } from '@mastra/core/storage';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

type WriteGuards = {
  expectedLastTriggerEventId?: string | null;
  requireStoredRun?: boolean;
  resourceId?: string;
};

/**
 * Writes of a whole run that must not undo what another process did since the run was read: a v1
 * snapshot and a storage v2 checkpoint. The guards on deletes are in the storage v2 suite.
 */
export function createWorkflowRunGuardTests({
  storage,
  peerStorage,
}: {
  storage: MastraStorage;
  peerStorage?: MastraStorage;
}) {
  describe.each([1, 2] as const)('Whole run writes on storage v%i', storageVersion => {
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
      { resourceId, ...guards }: WriteGuards = {},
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
      const args = { ...run, header, steps: context, state: value, resourceId, ...guards };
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
        await write();
        expect(await write({ status: 'suspended' }, guards)).toBe(true);

        await workflows.deleteWorkflowRunById({ ...run, storageVersion });
        expect(await write({}, guards)).toBe(false);
        expect(await load()).toBeNull();

        // Without `requireStoredRun`, a run that is not stored is written.
        expect(await write({}, { expectedLastTriggerEventId: null })).toBe(true);
      });
    });
  });
}
