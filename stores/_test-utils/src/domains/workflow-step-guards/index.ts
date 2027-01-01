import { randomUUID } from 'node:crypto';
import { WorkflowsStorage } from '@mastra/core/storage';
import type {
  MastraStorage,
  StatePatchOp,
  WorkflowRunContinuingAppend,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState } from '@mastra/core/workflows';
import { assert, beforeEach, describe, expect, it } from 'vitest';

type StepWrite = {
  stepId: string;
  result: StepResult<any, any, any, any>;
  requestContext: Record<string, any>;
  state?: Record<string, any>;
  startGuard?: WorkflowStepStartGuard;
  completionGuard?: WorkflowStepCompletionGuard;
};

export function createWorkflowStepGuardTests({
  storage,
  peerStorage = storage,
}: {
  storage: MastraStorage;
  peerStorage?: MastraStorage;
}) {
  describe.each([1, 2] as const)('Workflow occurrence guards (storage v%i)', storageVersion => {
    const stores = [storage, peerStorage];
    const workflowName = 'guarded-workflow';
    beforeEach(async ctx => {
      const workflows = await storage.getStore('workflows');
      if (!workflows?.supportsWorkflowStepGuards()) ctx.skip();
      if (storageVersion === 2 && !workflows?.supportsRunJournal()) ctx.skip();
    });

    // v1 writes the step into the run's snapshot; v2 appends it, with `state` as a patch.
    async function writeStep(worker: WorkflowsStorage | undefined, runId: string, { state, ...write }: StepWrite) {
      if (storageVersion === 1) {
        await worker!.updateWorkflowResults({ workflowName, runId, ...write, state });
        return;
      }
      await worker!.appendWorkflowRunEntries({
        workflowName,
        runId,
        steps: { [write.stepId]: write.result },
        requestContext: write.requestContext,
        statePatch: state && Object.entries(state).map(([key, value]) => ({ op: 'set' as const, path: [key], value })),
        startGuard: write.startGuard,
        completionGuard: write.completionGuard,
      });
    }
    // v1 keeps a run's state in the snapshot's `__state` step, v2 in `value`.
    const stateOf = (snapshot: WorkflowRunState | null | undefined) =>
      storageVersion === 1 ? snapshot?.context.__state : snapshot?.value;

    async function setup() {
      const [a, b] = await Promise.all(stores.map(store => store.getStore('workflows')));
      const runId = randomUUID();
      const snapshot: WorkflowRunState = {
        runId,
        status: 'running',
        context: {},
        value: {},
        activePaths: [],
        activeStepsPath: {},
        serializedStepGraph: [],
        suspendedPaths: {},
        waitingPaths: {},
        resumeLabels: {},
        timestamp: Date.now(),
      };
      if (storageVersion === 1) {
        await a!.persistWorkflowSnapshot({ workflowName, runId, snapshot });
      } else {
        const { context, value, ...header } = snapshot;
        await a!.writeWorkflowRunCheckpoint({ workflowName, runId, header, steps: context, state: value });
      }
      const write = (worker: typeof a, eventId: string, expectedStartedBy?: string) =>
        writeStep(worker, runId, {
          stepId: 'step',
          result: { status: 'running', startedAt: 1, payload: {}, metadata: { startedBy: eventId } },
          requestContext: {},
          startGuard: { eventId, expectedStartedBy },
        });
      const finish = (eventId: string, n: number) =>
        writeStep(a, runId, {
          stepId: 'step',
          result: {
            status: 'success',
            payload: {},
            output: n,
            startedAt: 1,
            endedAt: 2,
            metadata: { startedBy: eventId },
          },
          requestContext: { n },
          state: { n },
          completionGuard: { eventId },
        });
      const load = () => a!.loadWorkflowSnapshot({ workflowName, runId, storageVersion });
      return { a, b, runId, write, finish, load };
    }

    it('allows the same interrupted delivery to take over a running occurrence', async () => {
      const { a, b, write, load } = await setup();
      await write(a, 'first');
      await write(b, 'first');
      expect((await load())!.context.step).toMatchObject({ status: 'running', metadata: { startedBy: 'first' } });
    });

    it('does not execute or erase an already completed occurrence on redelivery', async () => {
      const { a, b, write, finish, load } = await setup();
      await write(a, 'first');
      await finish('first', 1);
      const before = await load();
      const error = await write(b, 'first').catch(e => e);
      // The rejection carries the stored run, so the delivery continues from what was committed.
      expect(error).toMatchObject({
        code: 'WORKFLOW_STEP_CONFLICT',
        reason: 'completed',
        storedResult: { status: 'success', output: 1 },
        storedRequestContext: { n: 1 },
      });
      expect(stateOf(error.storedSnapshot)).toEqual({ n: 1 });
      expect(await load()).toEqual(before);
    });

    it('lets one next loop iteration win while rejecting stale and competing starts', async () => {
      const { a, b, write, finish, load } = await setup();
      await write(a, 'first');
      await finish('first', 1);
      const outcomes = await Promise.allSettled([write(a, 'second-a', 'first'), write(b, 'second-b', 'first')]);
      expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter(result => result.status === 'rejected')).toHaveLength(1);
      const before = await load();
      await expect(write(a, 'old-copy')).rejects.toMatchObject({ code: 'WORKFLOW_STEP_CONFLICT', reason: 'stale' });
      expect(await load()).toEqual(before);
    });

    it('does not rewind state or request context when a committed completion is replayed', async () => {
      const { a, runId, write, finish, load } = await setup();
      await write(a, 'first');
      await finish('first', 1);
      await writeStep(a, runId, {
        stepId: 'later',
        result: { status: 'success', payload: {}, output: 2, startedAt: 1, endedAt: 2 },
        requestContext: { n: 2 },
        state: { n: 2 },
      });
      const before = await load();
      await expect(finish('first', 1)).rejects.toMatchObject({ code: 'WORKFLOW_STEP_CONFLICT', reason: 'completed' });
      expect(await load()).toEqual(before);
    });

    it('prunes a control predecessor without rewinding newer state or accepting an older occurrence', async () => {
      const { a, b, runId, write, finish, load } = await setup();
      await write(a, 'first');
      await finish('first', 1);
      const predecessor = (await load())!.context.step;
      assert(predecessor?.status === 'success');
      await writeStep(a, runId, {
        stepId: 'later',
        result: { status: 'success', payload: {}, output: 2, startedAt: 1, endedAt: 2 },
        requestContext: { n: 2 },
        state: { n: 2 },
      });
      const prune = () =>
        writeStep(b, runId, {
          stepId: 'step',
          result: { ...predecessor, output: undefined },
          requestContext: { n: 999 },
          state: { n: 999 },
          completionGuard: { eventId: 'first', pruneOnly: true },
        });
      await prune();
      const pruned = await load();
      expect(pruned!.context.step).toMatchObject({ metadata: { __continuationStarted: true } });
      assert(pruned?.context.step?.status === 'success');
      expect(pruned.context.step.output).toBeUndefined();
      expect(stateOf(pruned)).toEqual({ n: 2 });
      expect(pruned!.requestContext).toEqual({ n: 2 });
      await prune();
      expect(await load()).toEqual(pruned);
      await expect(finish('first', 999)).rejects.toMatchObject({ reason: 'stale' });
      await write(a, 'second', 'first');
      const newer = await load();
      await expect(prune()).rejects.toMatchObject({ reason: 'stale' });
      expect(await load()).toEqual(newer);
    });

    it('does not let a fresh delivery replace an occurrence still executing on another worker', async () => {
      const { a, b, write, load } = await setup();
      await write(a, 'first');
      const before = await load();
      await expect(write(b, 'competing', 'first')).rejects.toMatchObject({
        code: 'WORKFLOW_STEP_CONFLICT',
        reason: 'stale',
      });
      expect(await load()).toEqual(before);
    });

    it('allows only one delivery to claim a checkpointed restart successor', async () => {
      const { a, b, runId, write, load } = await setup();
      await writeStep(a, runId, {
        stepId: 'step',
        requestContext: {},
        result: {
          status: 'running',
          startedAt: 1,
          payload: {},
          metadata: { startedBy: 'restart', __restartPending: true },
        },
      });
      await expect(write(a, 'stale', 'wrong-restart')).rejects.toMatchObject({ reason: 'stale' });
      const outcomes = await Promise.allSettled([
        write(a, 'successor-a', 'restart'),
        write(b, 'successor-b', 'restart'),
      ]);
      expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter(result => result.status === 'rejected')).toHaveLength(1);
      expect((await load())!.context.step?.metadata?.__restartPending).toBeUndefined();
    });

    it('prunes a predecessor only when its successor claims the full input atomically', async () => {
      const { a, b, runId, write, finish, load } = await setup();
      await write(a, 'first');
      await finish('first', 1);
      const predecessor = (await load())!.context.step;
      assert(predecessor?.status === 'success');
      const claim = (eventId: string) =>
        writeStep(b, runId, {
          stepId: 'next',
          requestContext: { n: 1 },
          result: { status: 'running', startedAt: 3, payload: 1, metadata: { startedBy: eventId } },
          startGuard: {
            eventId,
            previousStep: {
              stepId: 'step',
              eventId: 'first',
              result: { ...predecessor, output: undefined, metadata: undefined },
            },
          },
        });
      await claim('next-first');
      const before = await load();
      assert(before?.context.step?.status === 'success');
      expect(before.context.step.output).toBeUndefined();
      // The stored metadata stays, also when the successor doesn't send it.
      expect(before.context.step.metadata).toEqual({ startedBy: 'first', __continuationStarted: true });
      expect(before!.context.next).toMatchObject({ status: 'running', payload: 1 });
      await expect(write(a, 'first')).rejects.toMatchObject({ reason: 'stale' });
      await expect(finish('first', 999)).rejects.toMatchObject({ reason: 'stale' });
      await expect(claim('next-competing')).rejects.toMatchObject({ reason: 'stale' });
      expect(await load()).toEqual(before);

      // An old successor redelivery must not prune a newer occurrence of its predecessor.
      await write(a, 'second', 'first');
      await finish('second', 2);
      await claim('next-first');
      expect((await load())!.context.step).toMatchObject({ output: 2, metadata: { startedBy: 'second' } });
    });

    it('fails explicitly rather than executing a guarded step without its run snapshot', async () => {
      const worker = await stores[0]!.getStore('workflows');
      await expect(
        writeStep(worker, randomUUID(), {
          stepId: 'step',
          requestContext: {},
          result: { status: 'running', startedAt: 1, payload: {}, metadata: { startedBy: 'first' } },
          startGuard: { eventId: 'first' },
        }),
      ).rejects.toMatchObject({ code: 'WORKFLOW_STEP_CONFLICT', reason: 'missing' });
    });

    it.each(['start', 'completion'] as const)('accepts a legacy row on a guarded %s write', async phase => {
      const { a, b, runId, write, finish, load } = await setup();
      await writeStep(a, runId, {
        stepId: 'step',
        requestContext: {},
        result: { status: 'running', startedAt: 1, payload: {} },
      });
      if (phase === 'start') await write(b, 'first');
      else await finish('first', 1);
      expect((await load())!.context.step).toMatchObject({
        status: phase === 'start' ? 'running' : 'success',
        metadata: { startedBy: 'first' },
      });
      const before = await load();
      await expect(write(b, 'competing')).rejects.toMatchObject({ reason: 'stale' });
      expect(await load()).toEqual(before);
    });

    // The claim of a step a resume re-enters (`resumeClaim`). Besides what any start accepts, it takes
    // a running record started by the expected occurrence: what a worker that resumed the step
    // without a guard leaves behind when it stops.
    describe('resume claims', () => {
      async function setupResume(stored: StepResult<any, any, any, any>) {
        const context = await setup();
        await writeStep(context.a, context.runId, { stepId: 'step', requestContext: {}, result: stored });
        const claim = (worker: typeof context.a, eventId: string, expectedStartedBy: string, resumeClaim = true) =>
          writeStep(worker, context.runId, {
            stepId: 'step',
            result: { status: 'running', startedAt: 3, payload: {}, metadata: { startedBy: eventId } },
            requestContext: {},
            startGuard: { eventId, expectedStartedBy, ...(resumeClaim ? { resumeClaim } : {}) },
          });
        return { ...context, claim };
      }
      const runningUnder = (eventId: string): StepResult<any, any, any, any> => ({
        status: 'running',
        startedAt: 1,
        payload: {},
        metadata: { startedBy: eventId },
      });

      it('takes a running record of the expected occurrence, which a plain start refuses', async () => {
        const { a, claim, load } = await setupResume(runningUnder('resumed-by-old-worker'));
        const before = await load();
        await expect(claim(a, 'resume', 'resumed-by-old-worker', false)).rejects.toMatchObject({ reason: 'stale' });
        expect(await load()).toEqual(before);
        await claim(a, 'resume', 'resumed-by-old-worker');
        expect((await load())!.context.step).toMatchObject({ status: 'running', metadata: { startedBy: 'resume' } });
      });

      it('refuses a running record of another occurrence', async () => {
        const { a, claim, load } = await setupResume(runningUnder('other'));
        const before = await load();
        await expect(claim(a, 'resume', 'expected')).rejects.toMatchObject({ reason: 'stale' });
        expect(await load()).toEqual(before);
      });

      it('takes a finished attempt of the expected occurrence, as a retry does', async () => {
        const { a, claim, load } = await setupResume({
          status: 'failed',
          error: new Error('Transient failure'),
          payload: {},
          startedAt: 1,
          endedAt: 2,
          metadata: { startedBy: 'attempt' },
        });
        await claim(a, 'retry', 'attempt');
        expect((await load())!.context.step).toMatchObject({ status: 'running', metadata: { startedBy: 'retry' } });
      });

      it('lets one of two claims expecting the same occurrence win', async () => {
        const { a, b, claim, load } = await setupResume(runningUnder('resumed-by-old-worker'));
        const outcomes = await Promise.allSettled([
          claim(a, 'resume-a', 'resumed-by-old-worker'),
          claim(b, 'resume-b', 'resumed-by-old-worker'),
        ]);
        expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        const refused = outcomes.filter(result => result.status === 'rejected');
        expect(refused).toHaveLength(1);
        expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({ reason: 'stale' });
        const winner = outcomes[0]!.status === 'fulfilled' ? 'resume-a' : 'resume-b';
        expect((await load())!.context.step).toMatchObject({ metadata: { startedBy: winner } });
      });
    });

    it('rejects old completions after a later loop iteration has started', async () => {
      const { a, write, finish, load } = await setup();
      await write(a, 'first');
      await finish('first', 1);
      await write(a, 'second', 'first');
      const before = await load();
      await expect(finish('first', 1)).rejects.toMatchObject({ code: 'WORKFLOW_STEP_CONFLICT', reason: 'stale' });
      expect(await load()).toEqual(before);
    });

    // The engine names the step to mark instead of sending its result, which it may hold only as a
    // stub. Each case runs on the store's own method and on the base class default, which loads the
    // stored result and passes it to `appendWorkflowRunEntries`, so the two must store the same run.
    describe.each(['store', 'default'] as const)('marking a step continued by name (%s implementation)', via => {
      beforeEach(ctx => {
        if (storageVersion !== 2) ctx.skip();
      });

      const continuing = (worker: WorkflowsStorage | undefined, args: WorkflowRunContinuingAppend) =>
        via === 'store'
          ? worker!.appendWorkflowRunEntriesContinuing(args)
          : WorkflowsStorage.prototype.appendWorkflowRunEntriesContinuing.call(worker!, args);

      /** A finished `step`, then `later` with newer state and request context. */
      async function setupFinished() {
        const context = await setup();
        await context.write(context.a, 'first');
        await context.finish('first', 1);
        await writeStep(context.a, context.runId, {
          stepId: 'later',
          result: { status: 'success', payload: {}, output: 2, startedAt: 1, endedAt: 2 },
          requestContext: { n: 2 },
          state: { n: 2 },
        });
        // `next` starts after `step`'s occurrence `first`, and marks it.
        const claim = (eventId: string) =>
          continuing(context.b, {
            workflowName,
            runId: context.runId,
            steps: { next: { status: 'running', startedAt: 3, payload: 1, metadata: { startedBy: eventId } } },
            requestContext: { n: 3 },
            continued: { stepId: 'step', eventId: 'first' },
            startGuard: { eventId },
          });
        const prune = () =>
          continuing(context.b, {
            workflowName,
            runId: context.runId,
            steps: {},
            requestContext: { n: 999 },
            statePatch: [{ op: 'set', path: ['n'], value: 999 }],
            continued: { stepId: 'step' },
            completionGuard: { eventId: 'first', pruneOnly: true },
          });
        return { ...context, claim, prune };
      }

      const runningUnderFirst: StepResult<any, any, any, any> = {
        status: 'running',
        startedAt: 1,
        payload: {},
        metadata: { startedBy: 'first' },
      };

      const marked = (result: StepResult<any, any, any, any> | undefined) => ({
        ...result,
        metadata: { ...result?.metadata, __continuationStarted: true },
      });

      it('marks the predecessor with its full stored result when its successor starts', async () => {
        const { claim, load } = await setupFinished();
        const stored = (await load())!.context.step;
        expect(stored).toMatchObject({ status: 'success', output: 1 });
        await claim('next-first');
        const after = await load();
        expect(after!.context.step).toEqual(marked(stored));
        expect(after!.context.next).toMatchObject({ status: 'running', payload: 1 });
        expect(after!.requestContext).toEqual({ n: 3 });
        // The marked entry keeps the step's first-write position, which orders the run's steps.
        expect(Object.keys(after!.context)).toEqual(['step', 'later', 'next']);
      });

      it('does not mark a predecessor that is not a success of the occurrence named', async () => {
        const { a, runId, claim, load } = await setupFinished();
        // Still started by `first`, but stored as running rather than as a success.
        await writeStep(a, runId, { stepId: 'step', requestContext: {}, result: runningUnderFirst });
        const before = (await load())!.context.step;
        await claim('next-first');
        expect((await load())!.context.step).toEqual(before);
      });

      it('rejects a prune by name of a step that has not succeeded', async () => {
        const { a, runId, prune, load } = await setupFinished();
        await writeStep(a, runId, { stepId: 'step', requestContext: {}, result: runningUnderFirst });
        const before = await load();
        await expect(prune()).rejects.toMatchObject({
          code: 'WORKFLOW_STEP_CONFLICT',
          reason: 'stale',
          storedResult: before!.context.step,
        });
        expect(await load()).toEqual(before);
      });

      it('rejects a stale predecessor, a late completion and a competing successor after the mark', async () => {
        const { a, write, finish, claim, load } = await setupFinished();
        await claim('next-first');
        const before = await load();
        await expect(write(a, 'first')).rejects.toMatchObject({ reason: 'stale' });
        await expect(finish('first', 999)).rejects.toMatchObject({ reason: 'stale' });
        await expect(claim('next-competing')).rejects.toMatchObject({ reason: 'stale' });
        expect(await load()).toEqual(before);
      });

      it('does not mark a newer occurrence of the predecessor on an old successor redelivery', async () => {
        const { a, write, finish, claim, load } = await setupFinished();
        await claim('next-first');
        await write(a, 'second', 'first');
        await finish('second', 2);
        const newer = (await load())!.context.step;
        // `next` is still running under `next-first`, so the redelivery passes its own guard.
        await claim('next-first');
        expect((await load())!.context.step).toEqual(newer);
        expect(newer).toMatchObject({ output: 2, metadata: { startedBy: 'second' } });
        expect(newer?.metadata?.__continuationStarted).toBeUndefined();
      });

      it('keeps a step patch applied to the predecessor', async () => {
        const { a, runId, claim, load } = await setupFinished();
        await a!.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: {},
          stepPatches: { step: [{ op: 'set', path: ['output'], value: 5 }] },
        });
        const patched = (await load())!.context.step;
        expect(patched).toMatchObject({ output: 5 });
        await claim('next-first');
        expect((await load())!.context.step).toEqual(marked(patched));
      });

      it('keeps a step patch applied to a step pruned by name', async () => {
        const { a, runId, prune, load } = await setupFinished();
        await a!.appendWorkflowRunEntries({
          workflowName,
          runId,
          steps: {},
          stepPatches: { step: [{ op: 'set', path: ['output'], value: 5 }] },
        });
        const patched = (await load())!.context.step;
        expect(patched).toMatchObject({ output: 5 });
        await prune();
        expect((await load())!.context.step).toEqual(marked(patched));
      });

      it('prunes a step by name, keeping its stored result, state and request context', async () => {
        const { a, write, finish, prune, load } = await setupFinished();
        const stored = (await load())!.context.step;
        await prune();
        const pruned = await load();
        expect(pruned!.context.step).toEqual(marked(stored));
        expect(Object.keys(pruned!.context)).toEqual(['step', 'later']);
        expect(stateOf(pruned)).toEqual({ n: 2 });
        expect(pruned!.requestContext).toEqual({ n: 2 });
        await prune();
        expect(await load()).toEqual(pruned);
        await expect(finish('first', 999)).rejects.toMatchObject({ reason: 'stale' });
        await write(a, 'second', 'first');
        const newer = await load();
        // The rejection reports the stored result in full, as for any guarded write.
        await expect(prune()).rejects.toMatchObject({ reason: 'stale', storedResult: newer!.context.step });
        expect(await load()).toEqual(newer);
      });

      // An older worker writes no occurrence, so the guard accepts the prune of its row unchecked
      // (`workflow-step-guard.ts`: a stored step without `startedBy`), and the flag goes on a
      // `metadata` that the stored row lacks.
      it.each(['absent', 'null'] as const)(
        'marks a step stored with %s metadata when pruning it by name',
        async kind => {
          const { a, runId, prune, load } = await setupFinished();
          await writeStep(a, runId, {
            stepId: 'step',
            requestContext: {},
            result: {
              status: 'success',
              payload: {},
              output: 1,
              startedAt: 1,
              endedAt: 2,
              ...(kind === 'null' && { metadata: null as any }),
            },
          });
          const stored = (await load())!.context.step;
          expect(stored?.metadata ?? undefined).toBeUndefined();
          await prune();
          expect((await load())!.context.step).toEqual(marked(stored));
        },
      );

      // A step written without a result (stored as SQL NULL) or with a JSON `null` one is no
      // success of any occurrence, as the guard sees it in `appendWorkflowRunEntries`.
      it.each([
        ['without a result', undefined],
        ['with a null result', null],
      ] as const)('rejects a prune by name of a step stored %s', async (_kind, result) => {
        const { a, runId, prune, load } = await setupFinished();
        await writeStep(a, runId, { stepId: 'step', requestContext: {}, result: result as any });
        const before = await load();
        await expect(prune()).rejects.toMatchObject({ code: 'WORKFLOW_STEP_CONFLICT', reason: 'stale' });
        expect(await load()).toEqual(before);
      });

      // The guard looks the step up by name, where an `Object.prototype` member would stand in for it.
      it.each(['constructor', 'toString'])('rejects a prune by name of an unstored step named %s', async stepId => {
        const { b, runId, load } = await setupFinished();
        const before = await load();
        await expect(
          continuing(b, {
            workflowName,
            runId,
            steps: {},
            continued: { stepId },
            completionGuard: { eventId: 'first', pruneOnly: true },
          }),
        ).rejects.toMatchObject({ code: 'WORKFLOW_STEP_CONFLICT', reason: 'stale' });
        expect(await load()).toEqual(before);
      });

      it.for(['absent', 'constructor'])(
        'checks the fence before rejecting a prune by name of an unstored step %s',
        async (stepId, ctx) => {
          const { a, b, runId, load } = await setupFinished();
          if (!(await a!.supportsRunFencing())) return ctx.skip();
          const lost = await a!.claimRunOwnership({ runId, ownerId: 'lost', leaseMs: 60_000 });
          const current = await a!.claimRunOwnership({ runId, ownerId: 'current', leaseMs: 60_000, force: true });
          const fence = (claim: typeof lost) => ({
            runId,
            ownerId: claim.record!.ownerId,
            generation: claim.record!.generation,
          });
          const prune = (claim: typeof lost) =>
            continuing(b, {
              workflowName,
              runId,
              steps: {},
              continued: { stepId },
              completionGuard: { eventId: 'first', pruneOnly: true },
              fence: fence(claim),
            });
          const before = await load();
          await expect(prune(lost)).rejects.toMatchObject({ id: 'STORAGE_RUN_FENCE_CONFLICT' });
          await expect(prune(current)).rejects.toMatchObject({ code: 'WORKFLOW_STEP_CONFLICT', reason: 'stale' });
          expect(await load()).toEqual(before);
        },
      );

      it('rejects a prune by name of a step that is not stored', async () => {
        const { b, runId, load } = await setupFinished();
        const before = await load();
        await expect(
          continuing(b, {
            workflowName,
            runId,
            steps: {},
            continued: { stepId: 'absent' },
            completionGuard: { eventId: 'first', pruneOnly: true },
          }),
        ).rejects.toMatchObject({ code: 'WORKFLOW_STEP_CONFLICT', reason: 'stale' });
        expect(await load()).toEqual(before);
      });

      it('takes the occurrence of a prune by name from its completion guard alone', async () => {
        const { b, runId, load } = await setupFinished();
        const stored = (await load())!.context.step;
        const prune = {
          workflowName,
          runId,
          steps: {},
          continued: { stepId: 'step', eventId: 'other' },
          completionGuard: { eventId: 'first', pruneOnly: true as const },
        };
        // A prune names one occurrence, its completion guard's: a second one could disagree. The
        // directive is checked where this file is compiled with `tsc`, which `@mastra/pg`'s build
        // does through its `src/storage/test-utils.ts`; vitest strips it.
        // @ts-expect-error
        await continuing(b, prune);
        // Passed anyway from untyped code, the extra id is ignored.
        expect((await load())!.context.step).toEqual(marked(stored));
      });

      // A step's stored result is its latest entry with the step patches after it applied, so a
      // patch can change the occurrence or the status the mark is decided on.
      const patches: Record<'occurrence' | 'status', StatePatchOp> = {
        occurrence: { op: 'set', path: ['metadata', 'startedBy'], value: 'second' },
        status: { op: 'set', path: ['status'], value: 'running' },
      };

      it.each(['occurrence', 'status'] as const)(
        'does not mark a predecessor whose step patch changed its %s',
        async patch => {
          const { a, runId, claim, load } = await setupFinished();
          await a!.appendWorkflowRunEntries({
            workflowName,
            runId,
            steps: {},
            stepPatches: { step: [patches[patch]] },
          });
          const patched = (await load())!.context.step;
          await claim('next-first');
          expect((await load())!.context.step).toEqual(patched);
        },
      );

      it.each(['occurrence', 'status'] as const)(
        'rejects a prune by name of a step whose step patch changed its %s',
        async patch => {
          const { a, runId, prune, load } = await setupFinished();
          await a!.appendWorkflowRunEntries({
            workflowName,
            runId,
            steps: {},
            stepPatches: { step: [patches[patch]] },
          });
          const before = await load();
          await expect(prune()).rejects.toMatchObject({ reason: 'stale', storedResult: before!.context.step });
          expect(await load()).toEqual(before);
        },
      );

      // A step id is any string, so the guarded append keeps it as an own key, not a prototype.
      it('starts a step named `__proto__` that marks its predecessor', async () => {
        const { b, runId, load } = await setupFinished();
        const stored = (await load())!.context.step;
        await continuing(b, {
          workflowName,
          runId,
          steps: { ['__proto__']: { status: 'running', startedAt: 3, payload: 1, metadata: { startedBy: 'proto' } } },
          continued: { stepId: 'step', eventId: 'first' },
          startGuard: { eventId: 'proto' },
        });
        const after = (await load())!.context;
        expect(Object.keys(after)).toEqual(['step', 'later', '__proto__']);
        expect(Object.getOwnPropertyDescriptor(after, '__proto__')?.value).toMatchObject({
          status: 'running',
          payload: 1,
        });
        expect(after.step).toEqual(marked(stored));
      });

      it('still loads the marked predecessor as a summary', async () => {
        const { a, runId, claim } = await setupFinished();
        await claim('next-first');
        const run = await a!.loadWorkflowRun({ workflowName, runId, successfulSteps: 'summary' });
        expect(run!.summarizedStepIds).toContain('step');
        expect(run!.steps.step).toEqual({
          status: 'success',
          startedAt: 1,
          endedAt: 2,
          metadata: { startedBy: 'first', __continuationStarted: true },
        });
      });
    });
  });
}

/**
 * What a store's database client sent and received, recorded by the adapter's test: every
 * statement's arguments and every returned row, as text.
 */
export type RecordedTransfers = {
  /** Forget what was recorded so far. */
  reset(): void;
  /** Everything recorded since the last `reset`. */
  seen(): string;
};

/**
 * Storage v2 only: marking a step continued by name (`appendWorkflowRunEntriesContinuing`) keeps
 * the step's result inside the database, which is why the method exists. `storage` must run on a
 * database client the adapter's test wraps to record into `transfers`.
 */
export function createContinuedResultTransferTest({
  storage,
  transfers,
}: {
  storage: MastraStorage;
  transfers: RecordedTransfers;
}) {
  describe('Marking a step continued by name (storage v2)', () => {
    it("never sends the marked step's result between the store and its database", async () => {
      const workflows = (await storage.getStore('workflows'))!;
      expect(workflows.supportsWorkflowStepGuards() && workflows.supportsRunJournal()).toBe(true);
      const workflowName = 'continued-result-transfer';
      const runId = randomUUID();
      const marker = `continued-result-${randomUUID()}`;
      await workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId,
        header: {
          runId,
          status: 'running',
          activePaths: [],
          activeStepsPath: {},
          serializedStepGraph: [],
          suspendedPaths: {},
          waitingPaths: {},
          resumeLabels: {},
          timestamp: Date.now(),
        },
        steps: {},
        state: {},
      });
      await workflows.appendWorkflowRunEntries({
        workflowName,
        runId,
        steps: { step: { status: 'running', startedAt: 1, payload: {}, metadata: { startedBy: 'first' } } },
        startGuard: { eventId: 'first' },
      });
      await workflows.appendWorkflowRunEntries({
        workflowName,
        runId,
        steps: {
          step: {
            status: 'success',
            payload: {},
            output: { marker },
            startedAt: 1,
            endedAt: 2,
            metadata: { startedBy: 'first' },
          },
        },
        completionGuard: { eventId: 'first' },
      });

      transfers.reset();
      // A successor starts and marks `step`, then a control entry prunes it by name.
      await workflows.appendWorkflowRunEntriesContinuing({
        workflowName,
        runId,
        steps: { next: { status: 'running', startedAt: 3, payload: {}, metadata: { startedBy: 'next' } } },
        continued: { stepId: 'step', eventId: 'first' },
        startGuard: { eventId: 'next' },
      });
      const startSeen = transfers.seen();
      transfers.reset();
      await workflows.appendWorkflowRunEntriesContinuing({
        workflowName,
        runId,
        steps: {},
        continued: { stepId: 'step' },
        completionGuard: { eventId: 'first', pruneOnly: true },
      });
      const pruneSeen = transfers.seen();

      // Each write was recorded, and neither sent nor received the result.
      for (const seen of [startSeen, pruneSeen]) {
        expect(seen).toContain(workflowName);
        expect(seen).not.toContain(marker);
      }
      // Both writes marked the stored result, which still holds the output.
      const stored = await workflows.loadWorkflowRun({ workflowName, runId, successfulSteps: 'full' });
      expect(stored!.steps.step).toMatchObject({ output: { marker }, metadata: { __continuationStarted: true } });
      expect(stored!.steps.next).toMatchObject({ status: 'running' });
    });
  });
}
