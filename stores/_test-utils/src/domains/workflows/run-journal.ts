import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type {
  RunFenceScope,
  StateVersion,
  WorkflowsStorage,
  WorkflowRun,
  WorkflowRunHeader,
} from '@mastra/core/storage';
import {
  getSnapshotMemoryInfo,
  isRunFenceConflictError,
  setRunFenceContext,
  STATE_CHECKPOINT_PATCHES,
  summarizeStepResult,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState } from '@mastra/core/workflows';
import { beforeEach, describe, expect, it } from 'vitest';
import { createSampleSuspendedSnapshotWithThread } from './data';

// `WorkflowRunState.value` is typed as string-valued, but holds any workflow state.
const makeSnapshot = (runId: string, overrides: Record<string, any> = {}): WorkflowRunState =>
  ({
    runId,
    status: 'running',
    value: {},
    context: {},
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    serializedStepGraph: [],
    waitingPaths: {},
    timestamp: 1,
    ...overrides,
  }) as WorkflowRunState;

const makeHeader = (runId: string, overrides: Record<string, any> = {}): WorkflowRunHeader => {
  const { context: _context, value: _value, ...header } = makeSnapshot(runId, overrides);
  return header;
};

const ok = (output: unknown) =>
  ({ status: 'success', output, payload: {}, startedAt: 1, endedAt: 2 }) as StepResult<any, any, any, any>;

const parsed = (run: WorkflowRun) =>
  (typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot) as WorkflowRunState;

// Runs are listed by createdAt, which v2 writes take from the clock.
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

// A stored run's opaque identity, which the store picks.
const token = expect.any(String);

/**
 * Conformance cases for storage v2 runs (`storageVersion: 2`), stored as a header plus
 * append-only entries. Skipped for adapters whose `supportsRunJournal()` is false.
 */
export function createRunJournalTests({ getStore }: { getStore: () => WorkflowsStorage }) {
  describe('storage v2 runs', () => {
    let store: WorkflowsStorage;
    let workflowName: string;

    beforeEach(ctx => {
      store = getStore();
      if (!store.supportsRunJournal()) return ctx.skip();
      workflowName = `wf-${randomUUID()}`;
    });

    const runId = () => `run-${randomUUID()}`;
    const load = (id: string, storageVersion?: 1 | 2) =>
      store.loadWorkflowSnapshot({ workflowName, runId: id, storageVersion });
    const loadRun = (id: string, successfulSteps: 'full' | 'summary' = 'full') =>
      store.loadWorkflowRun({ workflowName, runId: id, successfulSteps });

    // Write a snapshot the way the engine does: the thread always comes from the whole run.
    const checkpoint = (id: string, snapshot: WorkflowRunState, extra: Record<string, any> = {}) => {
      const { context, value, ...header } = snapshot;
      return store.writeWorkflowRunCheckpoint({
        workflowName,
        runId: id,
        threadId: getSnapshotMemoryInfo(snapshot)?.threadId,
        header,
        steps: context,
        state: value,
        ...extra,
      });
    };
    const append = (
      id: string,
      snapshot: WorkflowRunState,
      stepIds: string[],
      state = false,
      extra: Record<string, any> = {},
    ) => {
      const { context, value, ...header } = snapshot;
      return store.appendWorkflowRunEntries({
        workflowName,
        runId: id,
        threadId: getSnapshotMemoryInfo(snapshot)?.threadId,
        header,
        steps: Object.fromEntries(stepIds.map(stepId => [stepId, context[stepId]!])),
        state: state ? value : undefined,
        ...extra,
      });
    };
    const set = (path: (string | number)[], value: unknown) => ({ op: 'set' as const, path, value });
    const bytes = (...ops: unknown[][]) => ops.reduce((sum: number, o) => sum + JSON.stringify(o).length, 0);
    const columnsOf = async (run: { workflowName: string; runId: string }) => {
      const { stateSeq, statePatchCount, statePatchBytes, stateBytes } = (await store.loadWorkflowRunHeader(run))!;
      return { stateSeq, statePatchCount, statePatchBytes, stateBytes };
    };

    describe('writes', () => {
      it('round-trips a checkpoint through every reader', async () => {
        const id = runId();
        const snapshot = makeSnapshot(id, {
          context: { input: { q: 1 }, a: ok(1), b: ok({ nested: [1, 2] }) },
          value: { n: 1 },
          suspendedPaths: { b: [1] },
          activeStepsPath: { b: [1] },
        });
        await checkpoint(id, snapshot);

        const { context, value, ...header } = snapshot;
        const stored = await loadRun(id);
        expect(stored).toEqual({
          header,
          lastSeq: 4,
          runToken: token,
          startStateSeq: 4,
          stateSeq: 4,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: JSON.stringify(value).length,
          state: value,
          steps: context,
          summarizedStepIds: [],
        });
        expect(Object.keys(stored!.steps)).toEqual(['input', 'a', 'b']);
        expect(await store.loadWorkflowRunHeader({ workflowName, runId: id })).toEqual({
          header,
          lastSeq: 4,
          runToken: stored!.runToken,
          startStateSeq: 4,
          stateSeq: 4,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: JSON.stringify(value).length,
        });
        expect(await load(id)).toEqual(snapshot);
        expect(parsed((await store.getWorkflowRunById({ workflowName, runId: id }))!)).toEqual(snapshot);
      });

      it('appends the given steps, and the state only when given', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1), b: ok(2) }, value: { n: 1 } }));

        await store.appendWorkflowRunEntries({ workflowName, runId: id, header: makeHeader(id), steps: { c: ok(3) } });
        let stored = await loadRun(id);
        expect(stored!.state).toEqual({ n: 1 });
        expect(stored!.lastSeq).toBe(4);

        await store.appendWorkflowRunEntries({
          workflowName,
          runId: id,
          header: makeHeader(id, { status: 'success' }),
          steps: { a: ok(10) },
          state: { n: 2 },
        });
        stored = await loadRun(id);
        expect(stored!.header.status).toBe('success');
        expect(stored!.state).toEqual({ n: 2 });
        expect(stored!.lastSeq).toBe(6);
        // The latest entry per step, kept where each step was first written.
        expect(Object.entries(stored!.steps)).toEqual([
          ['a', ok(10)],
          ['b', ok(2)],
          ['c', ok(3)],
        ]);
      });

      it('replaces all earlier entries on a checkpoint, keeping seq increasing', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { input: {}, a: ok(1), b: ok(2) }, value: { n: 1 } }));
        await append(id, makeSnapshot(id, { context: { input: {}, a: ok(3), b: ok(2) } }), ['a']);

        await checkpoint(id, makeSnapshot(id, { context: { input: {}, a: ok(4) }, value: { fresh: true } }));
        expect(await loadRun(id)).toMatchObject({ lastSeq: 8, steps: { input: {}, a: ok(4) }, state: { fresh: true } });
        expect(Object.keys((await loadRun(id))!.steps)).toEqual(['input', 'a']);

        await append(id, makeSnapshot(id, { context: { input: {}, a: ok(5) } }), ['a']);
        expect((await load(id))!.context).toEqual({ input: {}, a: ok(5) });
      });

      it('rebuilds the same run when an append is repeated', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { input: {}, a: ok(1) }, value: { n: 1 } }));

        const next = makeSnapshot(id, { context: { input: {}, a: ok(1), b: ok(2) }, value: { n: 2 } });
        await append(id, next, ['b'], true);
        await append(id, next, ['b'], true);

        expect(await load(id)).toEqual(next);
      });

      it('rebuilds many writes of one step to the latest, in every reader', async () => {
        const id = runId();
        const context: Record<string, any> = { input: {}, loop: ok(0) };
        const snapshot = makeSnapshot(id, { context });
        await checkpoint(id, snapshot);
        for (let i = 1; i <= 30; i++) {
          context.loop = ok(i);
          await append(id, snapshot, ['loop']);
        }

        expect((await loadRun(id))!.steps.loop).toEqual(ok(30));
        expect(await store.loadWorkflowRunSteps({ workflowName, runId: id, stepIds: ['loop'] })).toEqual({
          loop: ok(30),
        });
        expect((await load(id))!.context.loop).toEqual(ok(30));
        const run = await store.getWorkflowRunById({ workflowName, runId: id });
        expect(parsed(run!).context.loop).toEqual(ok(30));
        const { runs } = await store.listWorkflowRuns({ workflowName });
        expect(parsed(runs[0]!).context.loop).toEqual(ok(30));
      });

      it('creates the run when appending to one that is not stored', async () => {
        const id = runId();
        await store.appendWorkflowRunEntries({
          workflowName,
          runId: id,
          resourceId: 'res',
          header: makeHeader(id),
          steps: { a: ok(1) },
        });

        expect(await loadRun(id)).toEqual({
          header: makeHeader(id),
          lastSeq: 1,
          runToken: token,
          startStateSeq: 0,
          stateSeq: 0,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: null,
          state: {},
          steps: { a: ok(1) },
          summarizedStepIds: [],
        });
        expect((await store.getWorkflowRunById({ workflowName, runId: id }))!.resourceId).toBe('res');
      });

      it('returns the last seq of each write, and a run token that changes only when the run is recreated', async () => {
        const id = runId();
        const header = makeHeader(id);
        const first = await store.writeWorkflowRunCheckpoint({
          workflowName,
          runId: id,
          header,
          steps: { a: ok(1) },
          state: {},
        });
        expect(first).toEqual({ lastSeq: 2, runToken: token });
        const { runToken } = first!;
        expect(
          await store.appendWorkflowRunEntries({
            workflowName,
            runId: id,
            header,
            steps: { b: ok(2) },
            state: { n: 1 },
          }),
        ).toEqual({ lastSeq: 4, runToken });
        expect(await store.appendWorkflowRunEntries({ workflowName, runId: id, header, steps: {} })).toEqual({
          lastSeq: 4,
          runToken,
        });
        expect(
          await store.writeWorkflowRunCheckpoint({ workflowName, runId: id, header, steps: {}, state: {} }),
        ).toEqual({ lastSeq: 5, runToken });
        expect(
          await store.updateWorkflowRunHeader({ workflowName, runId: id, opts: { status: 'success' } }),
        ).toMatchObject({ runToken });

        // Deleted and written again under the same id, it is another run.
        await store.deleteWorkflowRunById({ workflowName, runId: id });
        const recreated = await store.appendWorkflowRunEntries({ workflowName, runId: id, header, steps: {} });
        expect(recreated).toEqual({ lastSeq: 0, runToken: token });
        expect(recreated!.runToken).not.toBe(runToken);
        expect((await store.loadWorkflowRunHeader({ workflowName, runId: id }))!.runToken).toBe(recreated!.runToken);
        expect((await loadRun(id))!.runToken).toBe(recreated!.runToken);
      });

      it('writes a checkpoint or an append only when the stored status matches expectedStatus', async () => {
        const notCanceled = ['running', 'success'] as const;
        // A run that isn't stored yet is always written.
        const id = runId();
        expect(
          await store.writeWorkflowRunCheckpoint({
            workflowName,
            runId: id,
            header: makeHeader(id),
            steps: { a: ok(1) },
            state: { n: 1 },
            expectedStatus: [...notCanceled],
          }),
        ).toEqual({ lastSeq: 2, runToken: token });
        const appended = runId();
        expect(
          await store.appendWorkflowRunEntries({
            workflowName,
            runId: appended,
            header: makeHeader(appended),
            steps: { a: ok(1) },
            expectedStatus: [],
          }),
        ).toEqual({ lastSeq: 1, runToken: token });
        expect(
          await store.appendWorkflowRunEntries({
            workflowName,
            runId: id,
            header: makeHeader(id),
            steps: { b: ok(2) },
            expectedStatus: 'running',
          }),
        ).toEqual({ lastSeq: 3, runToken: token });

        // Another process cancels the run: guarded writes of its owner leave it exactly as it is.
        await store.updateWorkflowRunHeader({ workflowName, runId: id, opts: { status: 'canceled' } });
        const stored = await loadRun(id);
        expect(
          await store.appendWorkflowRunEntries({
            workflowName,
            runId: id,
            header: makeHeader(id, { status: 'success' }),
            steps: { c: ok(3) },
            state: { n: 2 },
            expectedStatus: [...notCanceled],
          }),
        ).toBeNull();
        expect(
          await store.writeWorkflowRunCheckpoint({
            workflowName,
            runId: id,
            header: makeHeader(id),
            steps: {},
            state: {},
            expectedStatus: [...notCanceled],
          }),
        ).toBeNull();
        expect(await loadRun(id)).toEqual(stored);
        expect(await store.loadWorkflowRunHeader({ workflowName, runId: id })).toMatchObject({
          header: { status: 'canceled' },
          lastSeq: 3,
        });
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: id })).toBe('canceled');

        // Without a guard, the write lands on the canceled run.
        expect(
          await store.appendWorkflowRunEntries({
            workflowName,
            runId: id,
            header: makeHeader(id, { status: 'canceled' }),
            steps: { c: ok(3) },
          }),
        ).toEqual({ lastSeq: 4, runToken: token });
      });

      it("records the drive's start state seq, and loads the state as of a seq", async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        const header = makeHeader(id);
        await store.writeWorkflowRunCheckpoint({ ...run, header, steps: { a: ok(1) }, state: { n: 1 } });
        await store.appendWorkflowRunEntries({ ...run, header, steps: {}, state: { n: 2 } });
        // Plain appends keep the checkpoint's start state.
        expect((await store.loadWorkflowRunHeader(run))!.startStateSeq).toBe(2);
        // A resumed drive's first append moves it to the version the resume started from.
        await store.appendWorkflowRunEntries({
          ...run,
          header,
          steps: {},
          statePatch: [{ op: 'set', path: ['n'], value: 4 }],
          startStateSeq: 3,
        });
        expect((await store.loadWorkflowRunHeader(run))!.startStateSeq).toBe(3);
        expect((await loadRun(id))!.startStateSeq).toBe(3);

        expect(await store.loadWorkflowRunState({ ...run, seq: 2 })).toEqual({ n: 1 });
        expect(await store.loadWorkflowRunState({ ...run, seq: 3 })).toEqual({ n: 2 });
        expect(await store.loadWorkflowRunState({ ...run, seq: 4 })).toEqual({ n: 4 });
        expect(await store.loadWorkflowRunState({ workflowName, runId: 'nope', seq: 1 })).toBeNull();

        // A later checkpoint starts a new drive.
        await store.writeWorkflowRunCheckpoint({ ...run, header, steps: {}, state: { n: 5 } });
        expect((await store.loadWorkflowRunHeader(run))!.startStateSeq).toBe(5);
      });

      it('keeps every concurrent append to one run, each under its own seq', async () => {
        const stored = runId();
        const unstored = runId();
        await checkpoint(stored, makeSnapshot(stored, { context: { input: {} } }));
        const stepIds = Array.from({ length: 20 }, (_, i) => `s${i}`);

        await Promise.all(
          [stored, unstored].flatMap(id =>
            stepIds.map(stepId =>
              store.appendWorkflowRunEntries({
                workflowName,
                runId: id,
                header: makeHeader(id),
                steps: { [stepId]: ok(stepId) },
              }),
            ),
          ),
        );

        const expected = Object.fromEntries(stepIds.map(stepId => [stepId, ok(stepId)]));
        expect(await loadRun(stored)).toMatchObject({ lastSeq: 22, steps: { input: {}, ...expected } });
        expect(await loadRun(unstored)).toMatchObject({ lastSeq: 20, steps: expected });
      });

      it('copies on write and read, so later edits do not reach storage', async () => {
        const id = runId();
        const a = ok({ list: [1] }) as any;
        const state = { nested: { n: 1 } };
        const header = makeHeader(id, { activePaths: [0] });
        await store.writeWorkflowRunCheckpoint({ workflowName, runId: id, header, steps: { a }, state });
        a.output.list.push(2);
        state.nested.n = 2;
        header.activePaths.push(1);

        const stored = await loadRun(id);
        expect(stored).toMatchObject({ header: { activePaths: [0] }, state: { nested: { n: 1 } } });
        expect((stored!.steps.a as any).output).toEqual({ list: [1] });

        (stored!.steps.a as any).output.list.push(3);
        stored!.header.activePaths.push(3);
        (await store.loadWorkflowRunHeader({ workflowName, runId: id }))!.header.activePaths.push(4);
        (await store.loadWorkflowRunSteps({ workflowName, runId: id, stepIds: ['a'] }))!.a!.payload.x = 1;
        expect(await loadRun(id)).toMatchObject({ header: { activePaths: [0] }, steps: { a: ok({ list: [1] }) } });
      });

      it('stores requestContext as JSON, keeping the JSON form of live values', async () => {
        // A request context can hold live objects, like a chat thread that references a store.
        class Live {
          readonly store: { rows: Map<number, string> };
          constructor(readonly name: string) {
            this.store = { rows: new Map([[1, name]]) };
          }
          toJSON() {
            return { live: this.name };
          }
        }
        const id = runId();
        const run = { workflowName, runId: id };
        const live = new Live('header');
        await store.writeWorkflowRunCheckpoint({
          ...run,
          header: makeHeader(id, { requestContext: { a: 1, live } }),
          steps: {},
          state: {},
        });
        await store.appendWorkflowRunEntries({
          ...run,
          steps: { a: ok(1) },
          requestContext: { appended: new Live('a') },
        });
        await store.mergeWorkflowRunStepResult({
          ...run,
          stepId: 'b',
          result: ok(2),
          requestContext: { merged: new Live('b'), at: new Date(5) },
        });
        live.store.rows.set(2, 'later');

        const requestContext = {
          a: 1,
          live: { live: 'header' },
          appended: { live: 'a' },
          merged: { live: 'b' },
          at: new Date(5).toISOString(),
        };
        expect((await store.loadWorkflowRunHeader(run))!.header.requestContext).toEqual(requestContext);
        expect((await loadRun(id))!.header.requestContext).toEqual(requestContext);
      });

      it('keeps createdAt and resourceId when later writes omit resourceId', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id), { resourceId: 'res' });
        const createdAt = (await store.getWorkflowRunById({ workflowName, runId: id }))!.createdAt;
        await tick();
        await append(id, makeSnapshot(id, { context: { a: ok(1) } }), ['a']);
        await checkpoint(id, makeSnapshot(id));

        const run = await store.getWorkflowRunById({ workflowName, runId: id });
        expect(run!.createdAt).toEqual(createdAt);
        expect(run!.updatedAt.getTime()).toBeGreaterThan(createdAt.getTime());
        expect(run!.resourceId).toBe('res');
        expect((await store.loadWorkflowRunHeader({ workflowName, runId: id }))!.resourceId).toBe('res');
      });

      it('loads the header without a resource id when none was written', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id));
        expect(await store.loadWorkflowRunHeader({ workflowName, runId: id })).not.toHaveProperty('resourceId');
      });
    });

    describe('loads', () => {
      it('summarizes successful steps only, keeping input and every other result in full', async () => {
        const id = runId();
        const succeeded = {
          ...ok({ big: 'x' }),
          resumePayload: { r: 1 },
          suspendPayload: { s: 1 },
          suspendOutput: { o: 1 },
          suspendedAt: 3,
          resumedAt: 4,
          metadata: { iterationCount: 2 },
        };
        const suspended = { status: 'suspended', payload: { p: 1 }, suspendPayload: { s: 1 }, startedAt: 1 };
        const failed = { status: 'failed', payload: { p: 1 }, error: 'boom', startedAt: 1, endedAt: 2 };
        const running = { status: 'running', payload: { p: 1 }, resumePayload: { r: 1 }, startedAt: 1 };
        // An input that happens to look like a successful result.
        const input = { status: 'success', output: 1 };
        await checkpoint(
          id,
          makeSnapshot(id, { context: { input, a: succeeded, b: suspended, c: failed, d: running } }),
        );

        const stored = await loadRun(id, 'summary');
        expect(stored!.summarizedStepIds).toEqual(['a']);
        expect(stored!.steps).toEqual({
          input,
          a: {
            status: 'success',
            startedAt: 1,
            endedAt: 2,
            suspendedAt: 3,
            resumedAt: 4,
            metadata: { iterationCount: 2 },
          },
          b: suspended,
          c: failed,
          d: running,
        });
        expect(Object.keys(stored!.steps)).toEqual(['input', 'a', 'b', 'c', 'd']);
      });

      it('summarizes exactly like summarizeStepResult, keeping nulls and value types', async () => {
        const id = runId();
        const result = {
          status: 'success',
          output: { big: 'x' },
          payload: {},
          startedAt: 0,
          endedAt: 2,
          suspendedAt: null,
          metadata: { flag: false, n: 0, s: '', none: null, list: [], nested: { t: true } },
        };
        await checkpoint(id, makeSnapshot(id, { context: { a: result } }));

        const stored = await loadRun(id, 'summary');
        expect(stored!.steps.a).toStrictEqual(summarizeStepResult(result as any));
        expect(Object.keys(stored!.steps.a!)).not.toContain('resumedAt');
      });

      it('summarizes the latest result of each step', async () => {
        const id = runId();
        const running = { status: 'running', payload: { p: 1 }, startedAt: 1 };
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1), b: running } }));
        await append(id, makeSnapshot(id, { context: { a: { status: 'failed', error: 'x' }, b: ok(2) } }), ['a', 'b']);

        const stored = await loadRun(id, 'summary');
        expect(stored!.summarizedStepIds).toEqual(['b']);
        expect(stored!.steps).toEqual({
          a: { status: 'failed', error: 'x' },
          b: { status: 'success', startedAt: 1, endedAt: 2 },
        });
      });

      it('loads the latest result of the given steps only', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1), b: ok(2) } }));
        await append(id, makeSnapshot(id, { context: { a: ok(10) } }), ['a']);

        expect(await store.loadWorkflowRunSteps({ workflowName, runId: id, stepIds: ['a', 'missing'] })).toEqual({
          a: ok(10),
        });
        expect(await store.loadWorkflowRunSteps({ workflowName, runId: id, stepIds: [] })).toEqual({});
        expect(await store.loadWorkflowRunSteps({ workflowName, runId: 'nope', stepIds: ['a'] })).toBeNull();
      });

      it('loads the steps only while the run is at `expectedLastSeq` and `expectedRunToken`', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        const header = makeHeader(id);
        const load = (expected: { lastSeq: number; runToken?: string }, stepIds = ['a']) =>
          store.loadWorkflowRunSteps({
            ...run,
            stepIds,
            expectedLastSeq: expected.lastSeq,
            expectedRunToken: expected.runToken,
          });
        const written = (await store.writeWorkflowRunCheckpoint({ ...run, header, steps: { a: ok(1) }, state: {} }))!;
        expect(await load(written)).toEqual({ a: ok(1) });
        // With no steps to load, the load still says whether the run is the one expected.
        expect(await load(written, [])).toEqual({});
        expect(await load({ lastSeq: written.lastSeq, runToken: 'another-run' })).toBeNull();
        expect(await load({ lastSeq: written.lastSeq, runToken: 'another-run' }, [])).toBeNull();

        // A draft leaves the steps as they are, but it is a write to the run.
        const { seq } = await store.appendWorkflowRunStateDraft({ ...run, state: { x: 1 } });
        expect(await load(written)).toBeNull();
        expect(await load(written, [])).toBeNull();
        expect(await load({ ...written, lastSeq: seq })).toEqual({ a: ok(1) });

        const appended = (await store.appendWorkflowRunEntries({ ...run, header, steps: { a: ok(2) } }))!;
        expect(await load({ ...written, lastSeq: seq })).toBeNull();
        expect(await load(appended)).toEqual({ a: ok(2) });

        // A header update (a cancel, a resume's claim) isn't a write to the run's entries.
        await store.updateWorkflowRunHeader({ ...run, opts: { status: 'canceled' } });
        expect(await load(appended)).toEqual({ a: ok(2) });

        await store.deleteWorkflowRunById(run);
        expect(await load(appended)).toBeNull();
        expect(await load(appended, [])).toBeNull();

        // Recreated under the same id and written up to the same seq, it is still another run.
        const recreated = (await store.writeWorkflowRunCheckpoint({ ...run, header, steps: { a: ok(3) }, state: {} }))!;
        await store.appendWorkflowRunStateDraft({ ...run, state: {} });
        await store.appendWorkflowRunEntries({ ...run, header, steps: { a: ok(3) } });
        expect((await store.loadWorkflowRunHeader(run))!.lastSeq).toBe(appended.lastSeq);
        expect(await load(appended)).toBeNull();
        expect(await load(appended, [])).toBeNull();
        expect(await load({ lastSeq: appended.lastSeq, runToken: recreated.runToken })).toEqual({ a: ok(3) });
      });

      it('loads the latest result of each step up to a seq, leaving out steps written again since', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        const header = makeHeader(id);
        const { lastSeq: first } = (await store.writeWorkflowRunCheckpoint({ ...run, header, steps: { a: ok(1) } }))!;
        const { lastSeq: second } = (await store.appendWorkflowRunEntries({ ...run, header, steps: { b: ok(2) } }))!;

        const steps = (upToSeq?: number) => store.loadWorkflowRunSteps({ ...run, stepIds: ['a', 'b'], upToSeq });
        expect(await steps(first)).toEqual({ a: ok(1) });
        expect(await steps(second)).toEqual({ a: ok(1), b: ok(2) });
        expect(await steps(0)).toEqual({});

        // Writing a again deletes its earlier entry, so as of an earlier seq a has none.
        await store.appendWorkflowRunEntries({ ...run, header, steps: { a: ok(10) } });
        expect(await steps(second)).toEqual({ b: ok(2) });
        await store.appendWorkflowRunEntries({ ...run, header, steps: { b: ok(20) } });
        expect(await steps(second)).toEqual({});
        expect(await steps()).toEqual({ a: ok(10), b: ok(20) });
      });

      it('loads the header without the entries, and only for v2 runs', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1) } }));
        await store.persistWorkflowSnapshot({ workflowName, runId: 'v1', snapshot: makeSnapshot('v1') });

        expect(await store.loadWorkflowRunHeader({ workflowName, runId: id })).toEqual({
          header: makeHeader(id),
          lastSeq: 2,
          runToken: token,
          startStateSeq: 2,
          stateSeq: 2,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: 2,
        });
        expect(await store.loadWorkflowRunHeader({ workflowName, runId: 'v1' })).toBeNull();
        expect(await store.loadWorkflowRunHeader({ workflowName, runId: 'nope' })).toBeNull();
        expect(await store.loadWorkflowRun({ workflowName, runId: 'v1', successfulSteps: 'full' })).toBeNull();
        expect(await store.loadWorkflowRunSteps({ workflowName, runId: 'v1', stepIds: ['a'] })).toBeNull();
      });

      it('loads the header and one step together, as one version of the run', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1), b: ok(2) } }));

        expect(await store.loadWorkflowRunStep({ workflowName, runId: id, stepId: 'a' })).toEqual({
          header: makeHeader(id),
          lastSeq: 3,
          runToken: token,
          startStateSeq: 3,
          stateSeq: 3,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: 2,
          steps: { a: ok(1) },
        });
        // A step with no entry loads the header with no steps.
        expect(await store.loadWorkflowRunStep({ workflowName, runId: id, stepId: 'missing' })).toMatchObject({
          lastSeq: 3,
          steps: {},
        });
        expect(await store.loadWorkflowRunStep({ workflowName, runId: 'nope', stepId: 'a' })).toBeNull();
        await store.persistWorkflowSnapshot({ workflowName, runId: 'v1', snapshot: makeSnapshot('v1') });
        expect(await store.loadWorkflowRunStep({ workflowName, runId: 'v1', stepId: 'a' })).toBeNull();
      });

      it('keeps loading one step while the run is written to, as one version of the run', async () => {
        // The engine reads one step of a live run (a nested run start reads its parent's step), so
        // concurrent appends must not fail the read, and the header and step it returns must come
        // from the same version of the run. Every write stamps the same marker on both, so a read
        // stitched from two versions returns mismatched markers. A composed header read + step
        // read used to give up after enough writes landed in between.
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(0) }, timestamp: 0 }));

        const writes = Array.from({ length: 20 }, (_, i) =>
          store.appendWorkflowRunEntries({
            workflowName,
            runId: id,
            header: makeHeader(id, { timestamp: i + 1 }),
            steps: { a: ok(i + 1) },
          }),
        );
        const reads = Array.from({ length: 20 }, () =>
          store.loadWorkflowRunStep({ workflowName, runId: id, stepId: 'a' }),
        );
        const [results] = await Promise.all([Promise.all(reads), Promise.all(writes)]);
        for (const stored of results) {
          expect(stored!.steps.a).toEqual(ok(stored!.header.timestamp));
        }
      });
    });

    describe('step patches', () => {
      const progress = (k: number, output: unknown) => ({
        op: 'set' as const,
        path: ['metadata', 'foreachProgress', String(k)],
        value: { output },
      });
      const running = (done: Record<number, { output: unknown }>) =>
        ({ status: 'running', payload: [1, 2, 3], startedAt: 1, metadata: { foreachProgress: done } }) as any;
      const patch = (id: string, stepPatches: Record<string, unknown[]>) =>
        append(id, makeSnapshot(id), [], false, { stepPatches });

      /** The steps every reader returns for a run, which must agree. */
      async function stepsOf(id: string) {
        const { steps } = (await loadRun(id))!;
        const byId = await store.getWorkflowRunById({ workflowName, runId: id });
        const listed = (await store.listWorkflowRuns({ workflowName })).runs.find(run => run.runId === id);
        for (const context of [(await load(id))!.context, parsed(byId!).context, parsed(listed!).context]) {
          expect(context).toEqual(steps);
        }
        return steps;
      }

      it('rebuilds a step from its latest full entry and the patches after it, on every reader', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1), each: running({}) } }));
        await patch(id, { each: [progress(0, 10)] });
        await patch(id, { each: [progress(1, 20)] });
        const each = running({ 0: { output: 10 }, 1: { output: 20 } });

        expect(await stepsOf(id)).toEqual({ a: ok(1), each });
        expect(await store.loadWorkflowRunSteps({ workflowName, runId: id, stepIds: ['each'] })).toEqual({ each });
        const summary = await loadRun(id, 'summary');
        expect(summary!.steps).toEqual({ a: summarizeStepResult(ok(1) as any), each });
        expect(summary!.summarizedStepIds).toEqual(['a']);
        // A patched result is a copy: editing it doesn't reach the store.
        const edited: any = (await loadRun(id))!.steps;
        edited.each.metadata.foreachProgress[2] = { output: 30 };
        expect((await loadRun(id))!.steps).toEqual({ a: ok(1), each });
      });

      it('keeps a step where it was first written when a new entry replaces it and its patches, on every reader', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1), each: running({}), z: ok(9) } }));
        await patch(id, { each: [progress(0, 10)] });
        const { lastSeq: patched } = (await patch(id, { each: [progress(1, 20)] }))!;
        // each is replaced twice, so its place carries through an entry that itself replaced others.
        await append(id, makeSnapshot(id, { context: { each: running({ 0: { output: 10 } }) } }), ['each']);
        await append(id, makeSnapshot(id, { context: { each: running({ 0: { output: 10 } }), late: ok(3) } }), [
          'late',
        ]);
        await append(id, makeSnapshot(id, { context: { each: running({ 0: { output: 10 }, 1: { output: 20 } }) } }), [
          'each',
        ]);
        await append(id, makeSnapshot(id, { context: { a: ok(2) } }), ['a']);
        await patch(id, { each: [{ op: 'set', path: ['status'], value: 'success' }] });

        const each = { ...running({ 0: { output: 10 }, 1: { output: 20 } }), status: 'success' };
        expect(await stepsOf(id)).toEqual({ a: ok(2), each, z: ok(9), late: ok(3) });
        const byId = await store.getWorkflowRunById({ workflowName, runId: id });
        const readers = [(await loadRun(id))!.steps, (await loadRun(id, 'summary'))!.steps];
        for (const context of [...readers, (await load(id))!.context, parsed(byId!).context]) {
          expect(Object.keys(context)).toEqual(['a', 'each', 'z', 'late']);
        }
        // Their earlier entries are gone, so as of an earlier seq neither has a result.
        expect(
          await store.loadWorkflowRunSteps({ workflowName, runId: id, stepIds: ['a', 'each'], upToSeq: patched }),
        ).toEqual({});
      });

      it('summarizes a step that is successful once patched, from its patched result', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1), each: running({}) } }));
        await patch(id, {
          a: [{ op: 'set', path: ['output'], value: 2 }],
          each: [
            { op: 'set', path: ['status'], value: 'success' },
            { op: 'set', path: ['output'], value: [10] },
          ],
        });

        const summary = await loadRun(id, 'summary');
        expect(summary!.steps).toEqual({
          a: summarizeStepResult(ok(2) as any),
          each: summarizeStepResult({ ...running({}), status: 'success', output: [10] }),
        });
        expect(summary!.summarizedStepIds).toEqual(['a', 'each']);
        expect((await loadRun(id))!.steps).toEqual({
          a: ok(2),
          each: { ...running({}), status: 'success', output: [10] },
        });
      });

      it('applies only the patches after the latest full entry, and a checkpoint drops them', async () => {
        const id = runId();
        await patch(id, { stray: [progress(0, 1)] });
        await append(id, makeSnapshot(id, { context: { each: running({}) } }), ['each']);
        await patch(id, { each: [progress(0, 10)] });
        await append(id, makeSnapshot(id, { context: { each: running({ 5: { output: 50 } }) } }), ['each']);
        await patch(id, { each: [progress(6, 60)] });
        const each = running({ 5: { output: 50 }, 6: { output: 60 } });

        expect(await stepsOf(id)).toEqual({ each });
        expect(await store.loadWorkflowRunSteps({ workflowName, runId: id, stepIds: ['each', 'stray'] })).toEqual({
          each,
        });

        await checkpoint(id, makeSnapshot(id, { context: { each: running({}) } }));
        expect(await stepsOf(id)).toEqual({ each: running({}) });
        await patch(id, { each: [progress(1, 20)] });
        expect(await stepsOf(id)).toEqual({ each: running({ 1: { output: 20 } }) });
      });

      it('merges a result into the step as patched, keeping the progress the patches added', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { each: { ...running({}), output: [null, null] } } }));
        await patch(id, { each: [progress(0, 10), { op: 'set', path: ['output', 0], value: 10 }] });

        const { metadata: _, ...iteration } = { ...running({}), output: [null, 20] };
        const merged = await store.mergeWorkflowRunStepResult({
          workflowName,
          runId: id,
          stepId: 'each',
          result: iteration,
        });
        const each = { ...running({ 0: { output: 10 } }), output: [10, 20] };
        expect(merged!.result).toEqual(each);
        expect(await stepsOf(id)).toEqual({ each });
      });
    });

    describe('state patches', () => {
      // A parent, child and grandchild run, sharing a run id as nested runs do.
      const family = () => {
        const id = runId();
        const run = (name: string) => ({ workflowName: `${workflowName}-${name}`, runId: id });
        const childOf = (name: string) =>
          makeHeader(id, { parentWorkflow: { workflowId: `${workflowName}-${name}`, runId: id, stepId: 'nested' } });
        return {
          run,
          parent: run('parent'),
          child: run('child'),
          grandchild: run('grandchild'),
          header: makeHeader(id),
          childOf,
        };
      };

      /** The state every reader returns for a run, which must agree. */
      async function statesOf(run: { workflowName: string; runId: string }) {
        const loaded = await store.loadWorkflowRun({ ...run, successfulSteps: 'summary' });
        const snapshot = await store.loadWorkflowSnapshot(run);
        const byId = await store.getWorkflowRunById(run);
        const listed = (await store.listWorkflowRuns({ workflowName: run.workflowName })).runs[0];
        for (const other of [snapshot!.value, parsed(byId!).value, parsed(listed!).value]) {
          expect(other).toEqual(loaded!.state);
        }
        return loaded!;
      }

      it('applies every patch after the latest full state, in order, ignoring earlier ones', async () => {
        const { parent, header } = family();
        const early = [set(['a'], 'ignored')];
        const p1 = [set(['list', 1], 'y'), { op: 'delete' as const, path: ['gone'] }];
        const p2 = [set(['n'], 2)];
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, state: { a: 0 } });
        await store.appendWorkflowRunEntries({ ...parent, header, steps: {}, statePatch: early });
        await store.appendWorkflowRunEntries({
          ...parent,
          header,
          steps: {},
          state: { n: 1, list: ['x'], gone: true },
        });
        await store.appendWorkflowRunEntries({ ...parent, header, steps: { a: ok(1) }, statePatch: p1 });
        await store.appendWorkflowRunEntries({ ...parent, header, steps: {}, statePatch: p2 });

        const loaded = await statesOf(parent);
        expect(loaded.state).toEqual({ n: 2, list: ['x', 'y'] });
        expect(loaded.statePatchBytes).toBe(bytes(p1, p2));
        expect(loaded.lastSeq).toBe(6);
        // Rebuilding doesn't touch the stored entries.
        expect((await statesOf(parent)).state).toEqual({ n: 2, list: ['x', 'y'] });
      });

      it('stores a checkpoint as a version of another run plus a patch', async () => {
        const { parent, child, header, childOf } = family();
        const { lastSeq } = (await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: {},
          state: { p: 1 },
        }))!;
        await store.writeWorkflowRunCheckpoint({
          ...child,
          header: childOf('parent'),
          steps: {},
          stateBase: { ...parent, seq: lastSeq },
          statePatch: [set(['n'], 1)],
        });
        const loaded = await statesOf(child);
        expect(loaded.state).toEqual({ p: 1, n: 1 });
        // Only the run's own patches count.
        expect(loaded.statePatchBytes).toBe(bytes([set(['n'], 1)]));

        // Without a base, a checkpoint patch applies to an empty state.
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, statePatch: [set(['o'], 1)] });
        expect((await statesOf(parent)).state).toEqual({ o: 1 });
      });

      it("starts a run from another run's state version, recursively", async () => {
        const { parent, child, grandchild, header, childOf } = family();
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, state: { p: 1, list: [1] } });
        const { lastSeq: parentSeq } = (await store.appendWorkflowRunEntries({
          ...parent,
          header,
          steps: {},
          statePatch: [set(['p'], 2)],
        }))!;
        await store.writeWorkflowRunCheckpoint({
          ...child,
          header: childOf('parent'),
          steps: { input: {} as any },
          stateBase: { ...parent, seq: parentSeq },
        });
        expect((await statesOf(child)).state).toEqual({ p: 2, list: [1] });

        const c1 = [set(['list', 1], 2)];
        const { lastSeq: childSeq } = (await store.appendWorkflowRunEntries({
          ...child,
          header: childOf('parent'),
          steps: {},
          statePatch: c1,
        }))!;
        await store.writeWorkflowRunCheckpoint({
          ...grandchild,
          header: childOf('child'),
          steps: {},
          stateBase: { ...child, seq: childSeq },
        });
        const g1 = [set(['g'], true)];
        await store.appendWorkflowRunEntries({ ...grandchild, header: childOf('child'), steps: {}, statePatch: g1 });

        const loadedChild = await statesOf(child);
        expect(loadedChild.state).toEqual({ p: 2, list: [1, 2] });
        expect(loadedChild.statePatchBytes).toBe(bytes(c1));
        const loadedGrandchild = await statesOf(grandchild);
        expect(loadedGrandchild.state).toEqual({ p: 2, list: [1, 2], g: true });
        expect(loadedGrandchild.statePatchBytes).toBe(bytes(g1));
        // The parent's state is untouched by its children's patches.
        expect((await statesOf(parent)).state).toEqual({ p: 2, list: [1] });
        // Patching the header rebuilds the same state.
        const updated = await store.updateWorkflowState({ ...grandchild, opts: { status: 'canceled' } });
        expect(updated!.value).toEqual({ p: 2, list: [1, 2], g: true });
      });

      it("keeps reading the version it was built on after the other run's state moves on or starts over", async () => {
        const { parent, child, header, childOf } = family();
        const { lastSeq } = (await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: { a: ok(1) },
          state: { list: ['a', 'b', 'c'] },
        }))!;
        await store.writeWorkflowRunCheckpoint({
          ...child,
          header: childOf('parent'),
          steps: {},
          stateBase: { ...parent, seq: lastSeq },
        });
        await store.appendWorkflowRunEntries({
          ...child,
          header: childOf('parent'),
          steps: {},
          statePatch: [set(['list', 3], 'd')],
        });

        // The parent shrinks its list, then a checkpoint (time travel) starts its state over.
        await store.appendWorkflowRunEntries({ ...parent, header, steps: {}, state: { list: ['x'] } });
        expect((await statesOf(child)).state).toEqual({ list: ['a', 'b', 'c', 'd'] });
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: { b: ok(2) }, state: { other: 1 } });
        expect((await statesOf(child)).state).toEqual({ list: ['a', 'b', 'c', 'd'] });
        // The checkpoint still replaces the parent's own steps and state.
        expect(await store.loadWorkflowRun({ ...parent, successfulSteps: 'full' })).toMatchObject({
          steps: { b: ok(2) },
          state: { other: 1 },
          statePatchBytes: 0,
        });
        expect(Object.keys((await store.loadWorkflowRun({ ...parent, successfulSteps: 'full' }))!.steps)).toEqual([
          'b',
        ]);

        // A full state replaces the base.
        await store.appendWorkflowRunEntries({ ...child, header: childOf('parent'), steps: {}, state: { own: true } });
        expect((await statesOf(child)).state).toEqual({ own: true });
      });

      it('rejects a checkpoint built on a state version that is not stored', async () => {
        const { run, parent, child, header, childOf } = family();
        const notStored = /not stored/;
        // The base run isn't stored.
        await expect(
          store.writeWorkflowRunCheckpoint({
            ...child,
            header: childOf('parent'),
            steps: {},
            stateBase: { ...parent, seq: 3 },
          }),
        ).rejects.toThrow(notStored);
        expect(await store.loadWorkflowRun({ ...child, successfulSteps: 'full' })).toBeNull();

        // A later checkpoint of the base run dropped the version, or the draft was never stored.
        const { lastSeq: dropped } = (await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: {},
          state: { v: 1 },
        }))!;
        const { lastSeq } = (await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: {},
          state: { v: 2 },
        }))!;
        for (const stateBase of [
          { ...parent, seq: dropped },
          { ...parent, seq: lastSeq, draft: true as const },
        ]) {
          await expect(
            store.writeWorkflowRunCheckpoint({ ...child, header: childOf('parent'), steps: {}, stateBase }),
          ).rejects.toThrow(notStored);
        }
        expect(await store.loadWorkflowRun({ ...child, successfulSteps: 'full' })).toBeNull();

        // A write that `expectedStatus` rejects doesn't keep the base run's earlier versions either.
        const canceled = run('canceled');
        await store.writeWorkflowRunCheckpoint({
          ...canceled,
          header: { ...childOf('parent'), status: 'canceled' },
          steps: {},
        });
        expect(
          await store.writeWorkflowRunCheckpoint({
            ...canceled,
            header: childOf('parent'),
            steps: {},
            stateBase: { ...parent, seq: lastSeq },
            expectedStatus: 'running',
          }),
        ).toBeNull();
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, state: { v: 3 } });
        await expect(
          store.writeWorkflowRunCheckpoint({
            ...child,
            header: childOf('parent'),
            steps: {},
            stateBase: { ...parent, seq: lastSeq },
          }),
        ).rejects.toThrow(notStored);
      });

      it("rejects a state version its run hasn't written yet, so runs can't build on each other in a loop", async () => {
        const { parent, child, header, childOf } = family();
        const { lastSeq } = (await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: {},
          state: { x: 1 },
        }))!;
        // A version past the parent's `lastSeq`, though a full state below it is stored.
        await expect(
          store.writeWorkflowRunCheckpoint({
            ...child,
            header: childOf('parent'),
            steps: {},
            stateBase: { ...parent, seq: lastSeq + 1 },
          }),
        ).rejects.toThrow(/not stored/);
        expect(await store.loadWorkflowRun({ ...child, successfulSteps: 'full' })).toBeNull();

        const { lastSeq: childSeq } = (await store.writeWorkflowRunCheckpoint({
          ...child,
          header: childOf('parent'),
          steps: {},
          stateBase: { ...parent, seq: lastSeq },
        }))!;
        // The parent can't build on a version of the child's state that builds on it, nor on its own next version.
        for (const stateBase of [
          { ...child, seq: childSeq + 1 },
          { ...parent, seq: lastSeq + 1 },
        ]) {
          await expect(store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, stateBase })).rejects.toThrow(
            /not stored/,
          );
        }
        // On the child's stored version it can: that version builds on an earlier one of the parent's.
        await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: {},
          stateBase: { ...child, seq: childSeq },
        });
        expect((await statesOf(parent)).state).toEqual({ x: 1 });
        expect((await statesOf(child)).state).toEqual({ x: 1 });
      });

      it('builds every run on a base run deleted or checkpointed while they checkpoint, or rejects them', async () => {
        for (let round = 0; round < 10; round++) {
          const { run, parent, header, childOf } = family();
          const { lastSeq } = (await store.writeWorkflowRunCheckpoint({
            ...parent,
            header,
            steps: {},
            state: { list: ['a'] },
          }))!;
          // The first children to build on the base run, alongside its delete or a checkpoint that
          // starts its state over (and drops the version they build on, unless they share it first).
          const children = ['c1', 'c2', 'c3'].map(name => run(`${name}-${round}`));
          const results = await Promise.allSettled([
            ...children.map(c =>
              store.writeWorkflowRunCheckpoint({
                ...c,
                header: childOf('parent'),
                steps: {},
                stateBase: { ...parent, seq: lastSeq },
              }),
            ),
            round % 2
              ? store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, state: { list: ['b'] } })
              : store.deleteWorkflowRunById(parent),
          ]);
          expect(results.at(-1)!.status).toBe('fulfilled');
          for (const [i, c] of children.entries()) {
            const result = results[i]!;
            if (result.status === 'rejected') {
              expect(String(result.reason)).toMatch(/not stored/);
              expect(await store.loadWorkflowRun({ ...c, successfulSteps: 'full' })).toBeNull();
            } else {
              expect((await statesOf(c)).state).toEqual({ list: ['a'] });
            }
          }
        }
      });

      it('starts from an empty state when the checkpoint has no state', async () => {
        const { parent, header } = family();
        await store.appendWorkflowRunEntries({ ...parent, header, steps: {}, state: { p: 1 } });
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {} });
        expect((await statesOf(parent)).state).toEqual({});
      });

      it("serves a run's drafts to runs built on them, and leaves them out of the run's own state", async () => {
        const { run, parent, header, childOf } = family();
        const { lastSeq } = (await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: {},
          state: { list: ['a'] },
        }))!;
        const d1 = await store.appendWorkflowRunStateDraft({
          ...parent,
          on: { seq: lastSeq },
          ops: [set(['list', 1], 'b')],
        });
        const d2 = await store.appendWorkflowRunStateDraft({
          ...parent,
          on: { ...d1, draft: true },
          ops: [set(['list', 2], 'c')],
        });
        const full = await store.appendWorkflowRunStateDraft({ ...parent, state: { list: ['z'] } });
        const d3 = await store.appendWorkflowRunStateDraft({
          ...parent,
          on: { ...full, draft: true },
          ops: [set(['n'], 1)],
        });
        expect([d1.seq, d2.seq, full.seq, d3.seq]).toEqual([lastSeq + 1, lastSeq + 2, lastSeq + 3, lastSeq + 4]);

        const children = { c1: d1.seq, c2: d2.seq, c3: d3.seq };
        for (const [name, seq] of Object.entries(children)) {
          await store.writeWorkflowRunCheckpoint({
            ...run(name),
            header: childOf('parent'),
            steps: {},
            stateBase: { ...parent, seq, draft: true },
          });
        }
        const expected = { c1: { list: ['a', 'b'] }, c2: { list: ['a', 'b', 'c'] }, c3: { list: ['z'], n: 1 } };
        for (const [name, state] of Object.entries(expected)) {
          expect((await statesOf(run(name))).state).toEqual(state);
        }

        // Drafts never change the run's own state, so a restart reads the stored one.
        const loaded = await statesOf(parent);
        expect(loaded.state).toEqual({ list: ['a'] });
        expect(loaded.statePatchBytes).toBe(0);
        expect(loaded.lastSeq).toBe(d3.seq);
        // A later state patch applies to the stored state, not to a draft.
        await store.appendWorkflowRunEntries({ ...parent, header, steps: {}, statePatch: [set(['m'], 1)] });
        expect((await statesOf(parent)).state).toEqual({ list: ['a'], m: 1 });

        // A checkpoint keeps the drafts the runs built on them read.
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, state: { fresh: true } });
        expect((await statesOf(parent)).state).toEqual({ fresh: true });
        for (const [name, state] of Object.entries(expected)) {
          expect((await statesOf(run(name))).state).toEqual(state);
        }
      });

      it('fails a draft of a run that is not stored', async () => {
        const { parent } = family();
        await expect(store.appendWorkflowRunStateDraft({ ...parent, state: {} })).rejects.toThrow();
      });

      it.each([undefined, 2] as const)('keeps descendant state when deleting with version %s', async storageVersion => {
        const { run, parent, child, grandchild, header, childOf } = family();
        const sibling = run('sibling');
        const { lastSeq } = (await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: {},
          state: { list: ['a'] },
        }))!;
        const draft = await store.appendWorkflowRunStateDraft({
          ...parent,
          on: { seq: lastSeq },
          ops: [set(['list', 1], 'b')],
        });
        const c1 = [set(['c'], 1)];
        await store.writeWorkflowRunCheckpoint({
          ...child,
          header: childOf('parent'),
          steps: {},
          stateBase: { ...parent, seq: lastSeq },
          statePatch: c1,
        });
        const { lastSeq: siblingSeq } = (await store.writeWorkflowRunCheckpoint({
          ...sibling,
          header: childOf('parent'),
          steps: {},
          stateBase: { ...parent, seq: draft.seq, draft: true },
        }))!;
        await store.writeWorkflowRunCheckpoint({
          ...grandchild,
          header: childOf('sibling'),
          steps: {},
          stateBase: { ...sibling, seq: siblingSeq },
        });

        await store.deleteWorkflowRunById({ ...parent, storageVersion });
        expect(await store.loadWorkflowRun({ ...parent, successfulSteps: 'full' })).toBeNull();
        const loadedChild = await statesOf(child);
        expect(loadedChild.state).toEqual({ list: ['a'], c: 1 });
        expect(loadedChild.statePatchBytes).toBe(bytes(c1));
        expect((await statesOf(sibling)).state).toEqual({ list: ['a', 'b'] });
        expect((await statesOf(grandchild)).state).toEqual({ list: ['a', 'b'] });
        // A run recreated under the deleted key starts its seq over without changing them.
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, state: { other: 1 } });
        expect((await statesOf(child)).state).toEqual({ list: ['a'], c: 1 });
        expect((await statesOf(sibling)).state).toEqual({ list: ['a', 'b'] });
      });

      // A parent drive: full states and patches, a draft no run built on, and a chain of drafts a
      // child built on; then a resumed drive starting from `driveStart`.
      async function parentWithDrafts() {
        const { run, parent, child, header, childOf } = family();
        const write = async (extra: Record<string, any>) =>
          (await store.appendWorkflowRunEntries({ ...parent, header, steps: {}, ...extra }))!.lastSeq;
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, state: { a: 1 } });
        await write({ statePatch: [set(['b'], 1)] });
        await write({ state: { a: 2 } });
        const driveStart = await write({ statePatch: [set(['c'], 1)] });
        const unused = await store.appendWorkflowRunStateDraft({
          ...parent,
          on: { seq: driveStart },
          ops: [set(['d'], 1)],
        });
        const chained = await store.appendWorkflowRunStateDraft({
          ...parent,
          on: { seq: driveStart },
          ops: [set(['e'], 1)],
        });
        const used = await store.appendWorkflowRunStateDraft({
          ...parent,
          on: { ...chained, draft: true },
          ops: [set(['f'], 1)],
        });
        await store.writeWorkflowRunCheckpoint({
          ...child,
          header: childOf('parent'),
          steps: {},
          stateBase: { ...parent, seq: used.seq, draft: true },
        });
        const lastSeq = await write({ startStateSeq: driveStart, statePatch: [set(['g'], 1)] });
        const buildOn = (base: StateVersion) =>
          store.writeWorkflowRunCheckpoint({
            ...run(`late-${base.seq}`),
            header: childOf('parent'),
            steps: {},
            stateBase: { ...parent, ...base },
          });
        return { parent, child, run, driveStart, unused, lastSeq, buildOn };
      }

      it('drops the state entries no version in use reads, keeping every version that is', async () => {
        const { parent, child, driveStart, unused, lastSeq, buildOn } = await parentWithDrafts();

        await store.dropUnusedStateEntries({ ...parent, expectedLastSeq: lastSeq });

        expect((await statesOf(parent)).state).toEqual({ a: 2, c: 1, g: 1 });
        expect(await store.loadWorkflowRunState({ ...parent, seq: driveStart })).toEqual({ a: 2, c: 1 });
        expect((await statesOf(child)).state).toEqual({ a: 2, c: 1, e: 1, f: 1 });
        expect((await store.loadWorkflowRunHeader(parent))!.lastSeq).toBe(lastSeq);
        // A run starting on the dropped draft after the drive ended fails instead of reading other state.
        await expect(buildOn({ seq: unused.seq, draft: true })).rejects.toThrow();
        await buildOn({ seq: driveStart });
      });

      it('keeps a protected draft until a later cleanup judges it by its links', async () => {
        // A child links the draft it was handed with its own first write, which can land after the
        // parent's drive closed: the closing drive protects the drafts it minted this drive.
        const { parent, run, unused, lastSeq, buildOn } = await parentWithDrafts();

        await store.dropUnusedStateEntries({ ...parent, expectedLastSeq: lastSeq, protectDraftSeqs: [unused.seq] });
        await buildOn({ seq: unused.seq, draft: true });
        expect((await statesOf(run(`late-${unused.seq}`))).state).toEqual({ a: 2, c: 1, d: 1 });

        // Linked, the draft survives the next, unprotected cleanup as a real reference.
        await store.dropUnusedStateEntries({ ...parent, expectedLastSeq: lastSeq });
        expect((await statesOf(run(`late-${unused.seq}`))).state).toEqual({ a: 2, c: 1, d: 1 });
      });

      it('drops nothing when the run was written since, or is another run under the same id', async () => {
        const { parent, unused, lastSeq, buildOn } = await parentWithDrafts();
        const { runToken } = (await store.loadWorkflowRunHeader(parent))!;

        await store.dropUnusedStateEntries({ ...parent, expectedLastSeq: lastSeq - 1 });
        await store.dropUnusedStateEntries({ ...parent, expectedLastSeq: lastSeq, expectedRunToken: `${runToken}-x` });
        await store.dropUnusedStateEntries({ workflowName: 'missing', runId: parent.runId, expectedLastSeq: lastSeq });

        await buildOn({ seq: unused.seq, draft: true });
        expect((await statesOf(parent)).state).toEqual({ a: 2, c: 1, g: 1 });
      });
    });

    describe('concurrent writers', () => {
      const K = STATE_CHECKPOINT_PATCHES;
      const pair = (id: string) => ({
        parent: { workflowName: `${workflowName}-parent`, runId: id },
        child: { workflowName: `${workflowName}-child`, runId: id },
      });

      it('keeps the stored header on a header-less append, merging requestContext shallowly', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        const header = makeHeader(id, { requestContext: { a: 1, nested: { x: 1 } } });
        const { runToken } = (await store.writeWorkflowRunCheckpoint({
          ...run,
          header,
          steps: { a: ok(1) },
          state: { n: 1 },
        }))!;
        // Another write changes the header in between.
        await store.updateWorkflowRunHeader({ ...run, opts: { status: 'suspended' } });
        const before = new Date((await store.getWorkflowRunById(run))!.updatedAt).getTime();
        await tick();

        expect(
          await store.appendWorkflowRunEntries({
            ...run,
            steps: { b: ok(2) },
            requestContext: { b: 2, nested: { y: 2 } },
          }),
        ).toEqual({ lastSeq: 3, runToken });
        const merged = { ...header, status: 'suspended', requestContext: { a: 1, b: 2, nested: { y: 2 } } };
        expect(await loadRun(id)).toMatchObject({ header: merged, lastSeq: 3, steps: { a: ok(1), b: ok(2) } });
        expect(new Date((await store.getWorkflowRunById(run))!.updatedAt).getTime()).toBeGreaterThan(before);

        await store.appendWorkflowRunEntries({ ...run, steps: { c: ok(3) } });
        expect((await store.loadWorkflowRunHeader(run))!.header).toEqual(merged);

        const missing = { workflowName, runId: runId() };
        expect(
          await store.appendWorkflowRunEntries({ ...missing, steps: { a: ok(1) }, requestContext: {} }),
        ).toBeNull();
        expect(await store.appendWorkflowRunEntries({ ...missing, steps: { a: ok(1) } })).toBeNull();
        expect(await store.loadWorkflowRunHeader(missing)).toBeNull();
        expect(await store.loadWorkflowRunSteps({ ...missing, stepIds: ['a'] })).toBeNull();
      });

      it('gives concurrent header-less appends distinct seqs, keeping every step and patch', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        await store.writeWorkflowRunCheckpoint({ ...run, header: makeHeader(id), steps: {}, state: {} });
        const ids = Array.from({ length: 20 }, (_, i) => i);
        // Every patch outgrows the empty state, so full state writes race the appends too.
        const written = await Promise.all(
          ids.map(i =>
            store.appendWorkflowRunEntries({ ...run, steps: { [`s${i}`]: ok(i) }, statePatch: [set([`k${i}`], i)] }),
          ),
        );

        expect(new Set(written.map(w => w!.lastSeq)).size).toBe(ids.length);
        const stored = await loadRun(id);
        expect(stored!.steps).toEqual(Object.fromEntries(ids.map(i => [`s${i}`, ok(i)])));
        expect(stored!.state).toEqual(Object.fromEntries(ids.map(i => [`k${i}`, i])));
      });

      it('keeps one result per step, where it was first written, when appends of the same steps race', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        const header = makeHeader(id);
        await store.writeWorkflowRunCheckpoint({ ...run, header, steps: { a: ok(-1), b: ok(-1) }, state: {} });
        const ids = Array.from({ length: 20 }, (_, i) => i);
        // Both append paths (with and without a header) replace a, and every third write b too.
        const written = await Promise.all(
          ids.map(i =>
            store.appendWorkflowRunEntries({
              ...run,
              ...(i % 2 ? { header } : {}),
              steps: i % 3 ? { a: ok(i) } : { b: ok(i), a: ok(i) },
            }),
          ),
        );

        // The append with the highest `lastSeq` that wrote a step is the one whose result the run keeps.
        const winner = (step: 'a' | 'b') =>
          ids
            .filter(i => step === 'a' || i % 3 === 0)
            .reduce((best, i) => (written[i]!.lastSeq > written[best]!.lastSeq ? i : best));
        const steps = (await loadRun(id))!.steps as Record<string, { output: number }>;
        expect(Object.keys(steps)).toEqual(['a', 'b']);
        expect(steps.a!.output).toBe(winner('a'));
        expect(steps.b!.output).toBe(winner('b'));
        expect(await store.loadWorkflowRunSteps({ ...run, stepIds: ['a', 'b'] })).toEqual(steps);
      });

      it('merges concurrent foreach iterations into the latest result, each seeing the others', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        const n = 20;
        const iteration = (output: unknown[]) =>
          ({ ...ok(output), status: 'running' }) as StepResult<any, any, any, any>;
        const empty = iteration(Array(n).fill(null));
        const header = makeHeader(id, { requestContext: { a: 1 } });
        await store.writeWorkflowRunCheckpoint({ ...run, header, steps: { f: empty }, state: {} });

        const merged = await Promise.all(
          Array.from({ length: n }, (_, i) =>
            store.mergeWorkflowRunStepResult({
              ...run,
              stepId: 'f',
              result: iteration(Array.from({ length: n }, (_, j) => (j === i ? i : null))),
              requestContext: { [`r${i}`]: i },
            }),
          ),
        );

        const full = Array.from({ length: n }, (_, i) => i);
        expect(merged.filter(m => !(m!.result as { output: unknown[] }).output.includes(null))).toHaveLength(1);
        expect(new Set(merged.map(m => m!.lastSeq)).size).toBe(n);
        expect(await store.loadWorkflowRunSteps({ ...run, stepIds: ['f'] })).toEqual({ f: iteration(full) });
        expect((await store.loadWorkflowRunHeader(run))!.header).toEqual({
          ...header,
          requestContext: { a: 1, ...Object.fromEntries(full.map(i => [`r${i}`, i])) },
        });

        // A step that isn't stored takes the result as it is; a run that isn't stored writes nothing.
        expect(
          await store.mergeWorkflowRunStepResult({ ...run, stepId: 'g', result: ok([1]), statePatch: [set(['g'], 1)] }),
        ).toMatchObject({ result: ok([1]) });
        expect(await store.loadWorkflowRunState(run)).toEqual({ g: 1 });
        expect(
          await store.mergeWorkflowRunStepResult({ workflowName, runId: 'nope', stepId: 'f', result: ok([1]) }),
        ).toBe(null);
      });

      it('keeps a failed foreach failed with its first failure while siblings settle late', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        const iteration = (status: string, output: unknown[], failure?: { message: string; index: number }) =>
          ({
            ...ok(output),
            status,
            ...(failure
              ? {
                  error: { message: failure.message },
                  endedAt: failure.index,
                  metadata: { foreachFailedIndex: failure.index },
                }
              : {}),
          }) as unknown as StepResult<any, any, any, any>;
        await store.writeWorkflowRunCheckpoint({
          ...run,
          header: makeHeader(id),
          steps: { f: iteration('running', [null, null, null]) },
          state: {},
        });

        await store.mergeWorkflowRunStepResult({
          ...run,
          stepId: 'f',
          result: iteration('failed', [null, null, null], { message: 'first', index: 1 }),
        });
        // Siblings that read the step before the failure landed: one still running, one failing too.
        await Promise.all([
          store.mergeWorkflowRunStepResult({ ...run, stepId: 'f', result: iteration('running', [10, null, null]) }),
          store.mergeWorkflowRunStepResult({
            ...run,
            stepId: 'f',
            result: iteration('failed', [null, null, null], { message: 'second', index: 2 }),
          }),
        ]);

        expect(await store.loadWorkflowRunSteps({ ...run, stepIds: ['f'] })).toEqual({
          f: iteration('failed', [10, null, null], { message: 'first', index: 1 }),
        });
      });

      it('tracks the state columns across patches, full states, checkpoints and state bases', async () => {
        const { parent, child } = pair(runId());
        const header = makeHeader(parent.runId);
        // Large enough that no patch here makes the state due a full state.
        const state = { n: 1, pad: 'x'.repeat(1000) };
        const size = JSON.stringify(state).length;
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: { a: ok(1) }, state });
        const start = { stateSeq: 2, statePatchCount: 0, statePatchBytes: 0, stateBytes: size };
        expect(await columnsOf(parent)).toEqual(start);

        // Steps and drafts leave them alone.
        await store.appendWorkflowRunEntries({ ...parent, header, steps: { b: ok(2) } });
        await store.appendWorkflowRunStateDraft({ ...parent, on: { seq: 2 }, ops: [set(['d'], 1)] });
        expect(await columnsOf(parent)).toEqual(start);

        const p1 = [set(['n'], 2)];
        const p2 = [set(['m'], 3)];
        await store.appendWorkflowRunEntries({ ...parent, header, steps: {}, statePatch: p1 });
        await store.appendWorkflowRunEntries({ ...parent, steps: { c: ok(3) }, statePatch: p2 });
        await store.mergeWorkflowRunStepResult({ ...parent, stepId: 'c', result: ok(4), statePatch: p1 });
        const patched = { stateSeq: 9, statePatchCount: 3, statePatchBytes: bytes(p1, p2, p1), stateBytes: size };
        expect(await columnsOf(parent)).toEqual(patched);
        expect(await store.loadWorkflowRun({ ...parent, successfulSteps: 'full' })).toMatchObject(patched);

        // A full state starts them over, and so does a checkpoint, from an empty state when it has none.
        const next = { n: 5 };
        await store.appendWorkflowRunEntries({ ...parent, header, steps: {}, state: next });
        expect(await columnsOf(parent)).toEqual({
          stateSeq: 10,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: JSON.stringify(next).length,
        });
        const { lastSeq } = (await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, statePatch: p1 }))!;
        expect(await columnsOf(parent)).toEqual({
          stateSeq: lastSeq,
          statePatchCount: 1,
          statePatchBytes: bytes(p1),
          stateBytes: 2,
        });

        // A state base starts them over without a state size, until the run writes a full state.
        const c1 = [set(['c'], 1)];
        const { lastSeq: childSeq } = (await store.writeWorkflowRunCheckpoint({
          ...child,
          header,
          steps: {},
          stateBase: { ...parent, seq: lastSeq },
          statePatch: c1,
        }))!;
        const based = { stateSeq: childSeq, statePatchCount: 1, statePatchBytes: bytes(c1), stateBytes: null };
        expect(await columnsOf(child)).toEqual(based);
        await store.appendWorkflowRunEntries({ ...child, steps: { a: ok(1) } });
        expect(await columnsOf(child)).toEqual(based);
      });

      it('writes a full state after STATE_CHECKPOINT_PATCHES patches, and loads from it', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        // Large enough that only the count rule fires.
        const pad = 'x'.repeat(10_000);
        const { runToken } = (await store.writeWorkflowRunCheckpoint({
          ...run,
          header: makeHeader(id),
          steps: {},
          state: { pad },
        }))!;
        for (let i = 1; i < K; i++) {
          await store.appendWorkflowRunEntries({ ...run, steps: {}, statePatch: [set(['n'], i)] });
        }
        expect(await columnsOf(run)).toMatchObject({ stateSeq: K, statePatchCount: K - 1 });

        // The patch that reaches the count is followed by the full state.
        expect(await store.appendWorkflowRunEntries({ ...run, steps: {}, statePatch: [set(['n'], K)] })).toEqual({
          lastSeq: K + 1,
          runToken,
        });
        const full = { pad, n: K };
        expect(await columnsOf(run)).toEqual({
          stateSeq: K + 2,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: JSON.stringify(full).length,
        });
        expect(await loadRun(id)).toMatchObject({ lastSeq: K + 2, state: full });
        // Earlier versions still read their patches, and later patches apply to the full state.
        expect(await store.loadWorkflowRunState({ ...run, seq: K })).toEqual({ pad, n: K - 1 });
        await store.appendWorkflowRunEntries({ ...run, steps: {}, statePatch: [set(['n'], 0)] });
        expect(await columnsOf(run)).toMatchObject({ stateSeq: K + 3, statePatchCount: 1 });
        expect((await loadRun(id))!.state).toEqual({ pad, n: 0 });
      });

      it('writes a full state once the patch bytes pass the full state size, after a merge too', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        await store.writeWorkflowRunCheckpoint({ ...run, header: makeHeader(id), steps: {}, state: { n: 0 } });
        const patch = [set(['n'], 1)];
        expect(bytes(patch)).toBeGreaterThan(JSON.stringify({ n: 0 }).length);

        expect(
          await store.mergeWorkflowRunStepResult({ ...run, stepId: 'f', result: ok([1]), statePatch: patch }),
        ).toMatchObject({ lastSeq: 3 });
        expect(await columnsOf(run)).toEqual({
          stateSeq: 4,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: JSON.stringify({ n: 1 }).length,
        });
        expect((await loadRun(id))!.state).toEqual({ n: 1 });
      });

      it('writes a full state after a state base by the patch count only', async () => {
        const { parent, child } = pair(runId());
        const header = makeHeader(parent.runId);
        const { lastSeq } = (await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: {},
          state: { p: 1 },
        }))!;
        await store.writeWorkflowRunCheckpoint({ ...child, header, steps: {}, stateBase: { ...parent, seq: lastSeq } });
        const big = 'x'.repeat(100);
        const expected: Record<string, any> = { p: 1 };
        for (let i = 1; i < K; i++) {
          await store.appendWorkflowRunEntries({ ...child, steps: {}, statePatch: [set([`k${i}`], big)] });
          expected[`k${i}`] = big;
        }
        // Far past the base's size, but the run hasn't written a full state of its own.
        expect(await columnsOf(child)).toMatchObject({ stateSeq: K, statePatchCount: K - 1, stateBytes: null });

        await store.appendWorkflowRunEntries({ ...child, steps: {}, statePatch: [set([`k${K}`], big)] });
        expected[`k${K}`] = big;
        expect(await columnsOf(child)).toEqual({
          stateSeq: K + 2,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: JSON.stringify(expected).length,
        });
        expect(await store.loadWorkflowRunState(child)).toEqual(expected);
      });

      it("keeps a nested run on the parent version it names while the parent's state is checkpointed", async () => {
        const { parent, child } = pair(runId());
        const header = makeHeader(parent.runId);
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, state: { list: ['a'] } });
        const { lastSeq } = (await store.appendWorkflowRunEntries({
          ...parent,
          steps: {},
          statePatch: [set(['list', 1], 'b')],
        }))!;
        await store.writeWorkflowRunCheckpoint({ ...child, header, steps: {}, stateBase: { ...parent, seq: lastSeq } });

        // Each patch outgrows the small state, so the store writes a full state after each.
        for (let i = 2; i < 6; i++) {
          await store.appendWorkflowRunEntries({ ...parent, steps: {}, statePatch: [set(['list', i], `${i}`)] });
        }
        expect(await columnsOf(parent)).toMatchObject({ statePatchCount: 0 });
        expect(await store.loadWorkflowRunState(parent)).toEqual({ list: ['a', 'b', '2', '3', '4', '5'] });
        await store.writeWorkflowRunCheckpoint({ ...parent, header, steps: {}, state: { other: 1 } });

        expect(await store.loadWorkflowRunState(child)).toEqual({ list: ['a', 'b'] });
        expect((await store.loadWorkflowRun({ ...child, successfulSteps: 'full' }))!.state).toEqual({
          list: ['a', 'b'],
        });
      });

      it('skips the full state when a state write lands after its rebuild, and the next append writes it', async () => {
        const id = runId();
        const run = { workflowName, runId: id };
        const header = makeHeader(id);
        await store.writeWorkflowRunCheckpoint({ ...run, header, steps: {}, state: { n: 0 } });
        const original = store.loadWorkflowRunState.bind(store);
        let raced = false;
        // The store rebuilds the state through loadWorkflowRunState; a write lands right after it.
        (store as any).loadWorkflowRunState = async (args: Parameters<typeof original>[0]) => {
          const state = await original(args);
          if (!raced) {
            raced = true;
            await store.appendWorkflowRunEntries({ ...run, header, steps: {}, statePatch: [set(['m'], 1)] });
          }
          return state;
        };
        try {
          await store.appendWorkflowRunEntries({ ...run, steps: {}, statePatch: [set(['n'], 1)] });
        } finally {
          delete (store as any).loadWorkflowRunState;
        }

        expect(raced).toBe(true);
        expect(await columnsOf(run)).toMatchObject({ stateSeq: 3, statePatchCount: 2, stateBytes: 7 });
        expect(await store.loadWorkflowRunState(run)).toEqual({ n: 1, m: 1 });

        // Still due, so the next header-less append writes it.
        await store.appendWorkflowRunEntries({ ...run, steps: {} });
        expect(await columnsOf(run)).toEqual({
          stateSeq: 4,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: JSON.stringify({ n: 1, m: 1 }).length,
        });
        expect(await loadRun(id)).toMatchObject({ lastSeq: 4, state: { n: 1, m: 1 } });
      });

      it('loads only the given top-level keys as of a seq', async () => {
        const { parent, child } = pair(runId());
        const header = makeHeader(parent.runId);
        const pick = (run: { workflowName: string; runId: string }, keys: string[], seq?: number) =>
          store.loadWorkflowRunState({ ...run, keys, seq });
        const { lastSeq: s1 } = (await store.writeWorkflowRunCheckpoint({
          ...parent,
          header,
          steps: {},
          state: { a: 1, b: { x: 1 }, c: 3, z: null, f: false, zero: 0 },
        }))!;
        const { lastSeq: s2 } = (await store.appendWorkflowRunEntries({
          ...parent,
          header,
          steps: {},
          statePatch: [set(['b', 'x'], 2), { op: 'delete', path: ['c'] }, set(['d'], 4)],
        }))!;
        expect(await pick(parent, ['a', 'b', 'c', 'missing'])).toEqual({ a: 1, b: { x: 2 } });
        expect(await pick(parent, ['b', 'c'], s1)).toEqual({ b: { x: 1 }, c: 3 });
        expect(await pick(parent, ['z', 'f', 'zero', 'd'])).toEqual({ z: null, f: false, zero: 0, d: 4 });
        expect(await pick(parent, [])).toEqual({});

        // A root op replaces every key, and so does a full state.
        const { lastSeq: s3 } = (await store.appendWorkflowRunEntries({
          ...parent,
          header,
          steps: {},
          statePatch: [set([], { a: 10, e: 5 })],
        }))!;
        expect(await pick(parent, ['a', 'b'])).toEqual({ a: 10 });
        await store.appendWorkflowRunEntries({ ...parent, header, steps: {}, state: { b: 'full' } });
        expect(await pick(parent, ['a', 'b'])).toEqual({ b: 'full' });
        expect(await pick(parent, ['a', 'e'], s3)).toEqual({ a: 10, e: 5 });

        // A state base is followed the same way.
        await store.writeWorkflowRunCheckpoint({
          ...child,
          header,
          steps: {},
          stateBase: { ...parent, seq: s2 },
          statePatch: [set(['a'], 'child')],
        });
        expect(await pick(child, ['a', 'b', 'd'])).toEqual({ a: 'child', b: { x: 2 }, d: 4 });
        expect(await pick(child, ['c'])).toEqual({});
        expect(await pick({ workflowName, runId: 'nope' }, ['a'])).toBeNull();
      });
    });

    describe('patches', () => {
      it('patches the header with compare-and-set, without writing an entry', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1) } }));
        await store.persistWorkflowSnapshot({ workflowName, runId: 'v1', snapshot: makeSnapshot('v1') });

        expect(
          await store.updateWorkflowRunHeader({
            workflowName,
            runId: id,
            opts: { status: 'canceled', expectedStatus: 'suspended' },
          }),
        ).toBeUndefined();
        expect((await store.loadWorkflowRunHeader({ workflowName, runId: id }))!.header.status).toBe('running');

        const updated = await store.updateWorkflowRunHeader({
          workflowName,
          runId: id,
          opts: { status: 'canceled', expectedStatus: 'running', suspendedPaths: { a: [0] } },
        });
        expect(updated).toEqual({
          header: makeHeader(id, { status: 'canceled', suspendedPaths: { a: [0] } }),
          lastSeq: 2,
          runToken: token,
          startStateSeq: 2,
          stateSeq: 2,
          statePatchCount: 0,
          statePatchBytes: 0,
          stateBytes: 2,
        });
        expect(await store.loadWorkflowRunHeader({ workflowName, runId: id })).toEqual(updated);
        expect((await loadRun(id))!.steps).toEqual({ a: ok(1) });

        expect(
          await store.updateWorkflowRunHeader({ workflowName, runId: 'v1', opts: { status: 'success' } }),
        ).toBeUndefined();
        expect(await store.updateWorkflowRunHeader({ workflowName, runId: 'nope', opts: { status: 'success' } })).toBe(
          undefined,
        );
        expect((await load('v1'))!.status).toBe('running');
      });

      it('patches through updateWorkflowState, and returns the rebuilt run', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1) }, value: { n: 1 } }));

        const skipped = await store.updateWorkflowState({
          workflowName,
          runId: id,
          opts: { status: 'canceled', expectedStatus: 'suspended' },
        });
        expect(skipped).toBeUndefined();
        expect((await load(id))!.status).toBe('running');

        const updated = await store.updateWorkflowState({
          workflowName,
          runId: id,
          opts: { status: 'canceled', expectedStatus: 'running' },
        });
        expect(updated).toMatchObject({ status: 'canceled', context: { a: ok(1) }, value: { n: 1 } });
        expect(await load(id)).toMatchObject({ status: 'canceled', context: { a: ok(1) }, value: { n: 1 } });

        // A version hint limits the patch to that version.
        expect(
          await store.updateWorkflowState({
            workflowName,
            runId: id,
            opts: { status: 'success' },
            storageVersion: 1,
          }),
        ).toBeUndefined();
        expect((await load(id))!.status).toBe('canceled');
      });

      it('rejects updateWorkflowResults', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id));

        await expect(
          store.updateWorkflowResults({ workflowName, runId: id, stepId: 'a', result: ok(1), requestContext: {} }),
        ).rejects.toThrow(/storage v2/);
      });
    });

    // The evented engine's "step running" write, which carries the run's header claim.
    describe('header patch on append', () => {
      beforeEach(ctx => {
        if (!store.supportsAppendHeaderPatch()) ctx.skip();
      });

      const running = (startedBy?: string) =>
        ({
          status: 'running',
          startedAt: 3,
          payload: {},
          ...(startedBy && { metadata: { startedBy } }),
        }) as StepResult<any, any, any, any>;
      const claim = { status: 'running' as const, activePaths: [1], activeStepsPath: { b: [1] } };
      const appendStep = (id: string, stepId: string, extra: Record<string, any> = {}) =>
        store.appendWorkflowRunEntries({
          workflowName,
          runId: id,
          steps: { [stepId]: running() },
          requestContext: { user: 'u' },
          ...extra,
        });

      it('appends the step and patches the header in one write when the status matches', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1) } }));

        const written = await appendStep(id, 'b', { headerPatch: { ...claim, expectedStatus: 'running' } });

        const stored = (await store.loadWorkflowRunHeader({ workflowName, runId: id }))!;
        expect(stored.header).toEqual(makeHeader(id, { ...claim, requestContext: { user: 'u' } }));
        expect(written).toEqual({ lastSeq: 3, runToken: token, headerApplied: true, header: stored.header });
        expect((await loadRun(id))!.steps).toEqual({ a: ok(1), b: running() });
      });

      it('merges the request context as the append and a header update after it would', async () => {
        // A key set to undefined is where a patched merge could differ from the store's own.
        const requestContext = { tenant: undefined, extra: 'x' };
        const [patched, separate] = [runId(), runId()];
        for (const id of [patched, separate]) {
          await checkpoint(id, makeSnapshot(id, { requestContext: { user: 'u', tenant: 't' } }));
        }

        await appendStep(patched, 'b', { requestContext, headerPatch: { ...claim, expectedStatus: 'running' } });
        await appendStep(separate, 'b', { requestContext });
        await store.updateWorkflowRunHeader({
          workflowName,
          runId: separate,
          opts: { ...claim, expectedStatus: 'running' },
        });

        const claimed = async (id: string) => {
          const { requestContext, status, activePaths, activeStepsPath } = (await store.loadWorkflowRunHeader({
            workflowName,
            runId: id,
          }))!.header;
          return { requestContext, status, activePaths, activeStepsPath };
        };
        expect(await claimed(patched)).toEqual(await claimed(separate));
      });

      it('appends the step but leaves the header when the status does not match, returning the stored one', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { status: 'canceled', context: { a: ok(1) } }));

        const written = await appendStep(id, 'b', { headerPatch: { ...claim, expectedStatus: 'running' } });

        const stored = (await store.loadWorkflowRunHeader({ workflowName, runId: id }))!;
        expect(stored.header).toEqual(makeHeader(id, { status: 'canceled', requestContext: { user: 'u' } }));
        expect(written).toEqual({ lastSeq: 3, runToken: token, headerApplied: false, header: stored.header });
        expect((await loadRun(id))!.steps).toEqual({ a: ok(1), b: running() });
      });

      it("writes nothing when the append's own expectedStatus or the missing run rejects it", async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { status: 'suspended' }));
        const before = await loadRun(id);

        expect(
          await appendStep(id, 'b', {
            expectedStatus: 'running',
            headerPatch: { ...claim, expectedStatus: 'suspended' },
          }),
        ).toBeNull();
        expect(await loadRun(id)).toEqual(before);
        expect(await appendStep(runId(), 'b', { headerPatch: claim })).toBeNull();
      });

      it('patches without a request context, and the status filter follows the patched status', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { status: 'pending' }));
        const other = runId();
        await checkpoint(other, makeSnapshot(other, { status: 'pending' }));
        const ids = async (status: 'pending' | 'running') =>
          (await store.listWorkflowRuns({ workflowName, status })).runs.map(run => run.runId).sort();

        const appendBare = (runId: string, expectedStatus: 'pending' | 'running') =>
          store.appendWorkflowRunEntries({
            workflowName,
            runId,
            steps: { b: running() },
            headerPatch: { ...claim, expectedStatus },
          });
        const refused = await appendBare(other, 'running');
        const applied = await appendBare(id, 'pending');

        const stored = (await store.loadWorkflowRunHeader({ workflowName, runId: id }))!;
        expect(stored.header).toEqual(makeHeader(id, claim));
        expect(applied).toEqual({ lastSeq: 2, runToken: token, headerApplied: true, header: stored.header });
        const otherStored = (await store.loadWorkflowRunHeader({ workflowName, runId: other }))!;
        expect(otherStored.header).toEqual(makeHeader(other, { status: 'pending' }));
        expect(refused).toEqual({ lastSeq: 2, runToken: token, headerApplied: false, header: otherStored.header });
        expect(await ids('running')).toEqual([id]);
        expect(await ids('pending')).toEqual([other]);
      });

      it('refuses a header patch together with a full header', async () => {
        const id = runId();
        await expect(append(id, makeSnapshot(id), [], false, { headerPatch: claim })).rejects.toThrow(
          'A header patch applies to header-less appends',
        );
        expect(await load(id)).toBeNull();
      });

      it('writes neither the step nor the header with a stale fence', async ctx => {
        if (!(await store.supportsRunFencing())) return ctx.skip();
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { context: { a: ok(1) } }));
        const claimed = await store.claimRunOwnership({ runId: id, ownerId: 'a', leaseMs: 60_000 });
        await store.claimRunOwnership({ runId: id, ownerId: 'b', leaseMs: 60_000, force: true });
        const fence = { runId: id, ownerId: 'a', generation: claimed.record!.generation };
        const before = await loadRun(id);

        await expect(
          appendStep(id, 'b', { fence, headerPatch: { ...claim, status: 'canceled', expectedStatus: 'running' } }),
        ).rejects.toSatisfy(isRunFenceConflictError);
        expect(await loadRun(id)).toEqual(before);
      });

      describe('with step guards', () => {
        beforeEach(ctx => {
          if (!store.supportsWorkflowStepGuards()) ctx.skip();
        });

        it('patches the header when the guards accept the step', async () => {
          const id = runId();
          await checkpoint(id, makeSnapshot(id));

          const written = await store.appendWorkflowRunEntries({
            workflowName,
            runId: id,
            steps: { b: running('first') },
            requestContext: {},
            startGuard: { eventId: 'first' },
            headerPatch: { ...claim, expectedStatus: 'running' },
          });

          const stored = (await store.loadWorkflowRunHeader({ workflowName, runId: id }))!;
          expect(stored.header).toEqual(makeHeader(id, { ...claim, requestContext: {} }));
          expect(written).toEqual({ lastSeq: 2, runToken: token, headerApplied: true, header: stored.header });
          expect((await loadRun(id))!.steps).toEqual({ b: running('first') });
        });

        it('writes neither the step nor the header when the guards reject the step', async () => {
          const id = runId();
          await checkpoint(id, makeSnapshot(id, { context: { b: running('first') } }));
          const before = await loadRun(id);

          await expect(
            store.appendWorkflowRunEntries({
              workflowName,
              runId: id,
              steps: { b: running('competing') },
              requestContext: { user: 'u' },
              startGuard: { eventId: 'competing', expectedStartedBy: 'first' },
              headerPatch: { ...claim, expectedStatus: 'running' },
            }),
          ).rejects.toMatchObject({ code: 'WORKFLOW_STEP_CONFLICT', reason: 'stale' });
          expect(await loadRun(id)).toEqual(before);
        });
      });
    });

    describe('reads, lists and deletes', () => {
      it('finds runs of either version, unless a version is given', async () => {
        await store.persistWorkflowSnapshot({
          workflowName,
          runId: 'v1-run',
          resourceId: 'res',
          snapshot: makeSnapshot('v1-run', { status: 'success' }),
        });
        await checkpoint('v2-run', makeSnapshot('v2-run', { status: 'suspended', context: { a: ok(1) } }), {
          resourceId: 'res',
        });

        expect(await load('v1-run')).toMatchObject({ status: 'success' });
        expect(await load('v2-run')).toMatchObject({ status: 'suspended', context: { a: ok(1) } });
        expect(await load('v2-run', 2)).toMatchObject({ status: 'suspended' });
        expect(await load('v1-run', 1)).toMatchObject({ status: 'success' });
        expect(await load('v2-run', 1)).toBeNull();
        expect(await load('v1-run', 2)).toBeNull();
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'v1-run' })).toBe('success');
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'v2-run' })).toBe('suspended');
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'nope' })).toBeNull();
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'v1-run', storageVersion: 1 })).toBe('success');
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'v2-run', storageVersion: 2 })).toBe(
          'suspended',
        );
        // A hint reads only that store, so a run stored under the other version is absent.
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'v2-run', storageVersion: 1 })).toBeNull();
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'v1-run', storageVersion: 2 })).toBeNull();
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'nope', storageVersion: 1 })).toBeNull();
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'nope', storageVersion: 2 })).toBeNull();

        const v2 = await store.getWorkflowRunById({ runId: 'v2-run', workflowName });
        expect(v2).toMatchObject({ runId: 'v2-run', workflowName, resourceId: 'res', storageVersion: 2 });
        expect(parsed(v2!)).toMatchObject({ status: 'suspended', context: { a: ok(1) } });
        expect(await store.getWorkflowRunById({ runId: 'v2-run', workflowName, storageVersion: 2 })).toMatchObject({
          runId: 'v2-run',
        });
        expect(await store.getWorkflowRunById({ runId: 'v2-run', workflowName, storageVersion: 1 })).toBeNull();

        const v1 = await store.getWorkflowRunById({ runId: 'v1-run', workflowName });
        expect(v1).toMatchObject({ runId: 'v1-run', workflowName, resourceId: 'res' });
        expect(v1!.storageVersion).toBeUndefined();
        expect(await store.getWorkflowRunById({ runId: 'v1-run', workflowName, storageVersion: 2 })).toBeNull();
      });

      it('resolves status within the requested storage version when both stores contain the run id', async () => {
        await store.persistWorkflowSnapshot({
          workflowName,
          runId: 'both',
          snapshot: makeSnapshot('both', { status: 'running' }),
        });
        await checkpoint('both', makeSnapshot('both', { status: 'suspended' }));

        // Without a hint the storage v2 header wins, as `loadWorkflowSnapshot` resolves it.
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'both' })).toBe('suspended');
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'both', storageVersion: 2 })).toBe('suspended');
        expect(await store.loadWorkflowRunStatus({ workflowName, runId: 'both', storageVersion: 1 })).toBe('running');
        expect(await load('both', 1)).toMatchObject({ status: 'running' });
        expect(await load('both', 2)).toMatchObject({ status: 'suspended' });
      });

      it('lists both versions together, newest first across pages', async () => {
        await store.persistWorkflowSnapshot({ workflowName, runId: 'r1', snapshot: makeSnapshot('r1') });
        await tick();
        await checkpoint('r2', makeSnapshot('r2', { context: { a: ok(2) } }));
        await tick();
        await store.persistWorkflowSnapshot({ workflowName, runId: 'r3', snapshot: makeSnapshot('r3') });
        await tick();
        await checkpoint('r4', makeSnapshot('r4', { context: { a: ok(4) } }));

        const page0 = await store.listWorkflowRuns({ workflowName, perPage: 2, page: 0 });
        const page1 = await store.listWorkflowRuns({ workflowName, perPage: 2, page: 1 });
        expect(page0.total).toBe(4);
        expect(page1.total).toBe(4);
        expect(page0.runs.map(r => r.runId)).toEqual(['r4', 'r3']);
        expect(page1.runs.map(r => r.runId)).toEqual(['r2', 'r1']);

        const [r4, r3] = page0.runs;
        expect(r4).toMatchObject({ workflowName, storageVersion: 2 });
        expect(parsed(r4!).context).toEqual({ a: ok(4) });
        expect(r3!.storageVersion).toBeUndefined();

        const all = await store.listWorkflowRuns({ workflowName });
        expect(all.runs.map(r => r.runId)).toEqual(['r4', 'r3', 'r2', 'r1']);
        expect(all.total).toBe(4);
      });

      it('filters v2 runs by status, resourceId and date', async () => {
        const resourceId = `res-${randomUUID()}`;
        await checkpoint('a', makeSnapshot('a', { status: 'suspended' }), { resourceId });
        await tick();
        await checkpoint('b', makeSnapshot('b', { status: 'success' }));
        await tick();
        await checkpoint('c', makeSnapshot('c', { status: 'suspended' }));
        const createdB = (await store.getWorkflowRunById({ workflowName, runId: 'b' }))!.createdAt;

        const ids = async (filter: Record<string, any>) =>
          (await store.listWorkflowRuns({ workflowName, ...filter })).runs.map(r => r.runId);

        expect(await ids({ status: 'suspended' })).toEqual(['c', 'a']);
        expect(await ids({ resourceId })).toEqual(['a']);
        expect(await ids({ fromDate: createdB })).toEqual(['c', 'b']);
        expect(await ids({ toDate: createdB })).toEqual(['b', 'a']);
        expect(await ids({ fromDate: createdB, toDate: createdB })).toEqual(['b']);
        expect((await store.listWorkflowRuns({ resourceId })).runs.map(r => r.runId)).toEqual(['a']);

        // A patched status is what the filter sees.
        await store.updateWorkflowRunHeader({ workflowName, runId: 'b', opts: { status: 'suspended' } });
        expect(await ids({ status: 'suspended' })).toEqual(['c', 'b', 'a']);
      });

      it('includes v2 runs in threadId filters, including a thread an append added', async () => {
        const threadId = `thread-${randomUUID()}`;
        const durable = createSampleSuspendedSnapshotWithThread({ threadId, layout: 'durable' });
        await checkpoint(durable.runId, durable.snapshot);

        // The thread first appears with an append, as when an agent step suspends.
        const agentic = createSampleSuspendedSnapshotWithThread({ threadId, layout: 'agentic-loop' });
        await checkpoint(agentic.runId, { ...agentic.snapshot, status: 'running', context: { input: {} } as any });
        await append(agentic.runId, agentic.snapshot, [agentic.stepId]);

        const { runs } = await store.listWorkflowRuns({ workflowName, threadId });
        expect(runs.map(r => r.runId)).toEqual(expect.arrayContaining([durable.runId, agentic.runId]));
      });

      it('returns status and timestamp in summary mode', async () => {
        const id = runId();
        await checkpoint(id, makeSnapshot(id, { status: 'success', timestamp: 1234, context: { a: ok(1) } }));

        const { runs, total } = await store.listWorkflowRuns({ workflowName, summary: true });
        expect(total).toBe(1);
        expect(runs[0]).toMatchObject({ runId: id, storageVersion: 2 });
        expect(parsed(runs[0]!)).toMatchObject({ status: 'success', timestamp: 1234 });
      });

      it('deletes only the hinted storage version when both formats exist', async () => {
        const run = { workflowName, runId: 'both-versions' };
        const snapshot = makeSnapshot(run.runId);
        await store.persistWorkflowSnapshot({ ...run, snapshot });
        await checkpoint(run.runId, snapshot);

        await store.deleteWorkflowRunById({ ...run, storageVersion: 1 });
        expect(await store.loadWorkflowSnapshot({ ...run, storageVersion: 1 })).toBeNull();
        expect(await loadRun(run.runId)).not.toBeNull();

        await store.persistWorkflowSnapshot({ ...run, snapshot });
        await store.deleteWorkflowRunById({ ...run, storageVersion: 2 });
        expect(await loadRun(run.runId)).toBeNull();
        expect(await store.loadWorkflowSnapshot({ ...run, storageVersion: 1 })).toEqual(snapshot);
      });

      it('deletes a run only while its status matches the guard', async ctx => {
        if (!store.supportsGuardedRunDeletes()) ctx.skip();
        for (const storageVersion of [1, 2] as const) {
          const run = { workflowName, runId: `guarded-delete-v${storageVersion}` };
          const running = makeSnapshot(run.runId, { status: 'running' });
          const write = (snapshot: WorkflowRunState) =>
            storageVersion === 1
              ? store.persistWorkflowSnapshot({ ...run, snapshot })
              : checkpoint(run.runId, snapshot);
          await write(running);
          await (storageVersion === 1
            ? store.updateWorkflowState({ ...run, storageVersion, opts: { status: 'canceled' } })
            : store.updateWorkflowRunHeader({ ...run, opts: { status: 'canceled' } }));

          await store.deleteWorkflowRunById({ ...run, storageVersion, expectedStatus: 'running' });
          expect(await store.loadWorkflowSnapshot({ ...run, storageVersion })).toMatchObject({ status: 'canceled' });

          await write(running);
          await store.deleteWorkflowRunById({ ...run, storageVersion, expectedStatus: ['running'] });
          expect(await store.loadWorkflowSnapshot({ ...run, storageVersion })).toBeNull();
        }
      });

      it('keeps a newer running record stored under the same run id as the guarded one', async ctx => {
        if (!store.supportsGuardedRunDeletes()) ctx.skip();
        for (const storageVersion of [1, 2] as const) {
          const run = { workflowName, runId: `guarded-replaced-v${storageVersion}` };
          const write = (snapshot: WorkflowRunState) =>
            storageVersion === 1
              ? store.persistWorkflowSnapshot({ ...run, snapshot })
              : checkpoint(run.runId, snapshot);
          const guarded = {
            storageVersion,
            expectedStatus: 'running' as const,
            expectedGuardedOnlySnapshotId: 'first',
          };
          // A later execution's record, with its own id or none, is not the one the guard names.
          for (const replacement of ['second', undefined]) {
            await write(
              makeSnapshot(run.runId, {
                status: 'running',
                guardedOnlySnapshot: replacement !== undefined,
                guardedOnlySnapshotId: replacement,
              }),
            );
            await store.deleteWorkflowRunById({ ...run, ...guarded });
            expect(await store.loadWorkflowSnapshot({ ...run, storageVersion })).toMatchObject({ status: 'running' });
          }

          await write(
            makeSnapshot(run.runId, { status: 'running', guardedOnlySnapshot: true, guardedOnlySnapshotId: 'first' }),
          );
          await store.deleteWorkflowRunById({ ...run, ...guarded });
          expect(await store.loadWorkflowSnapshot({ ...run, storageVersion })).toBeNull();
        }
      });

      it('rejects a stale fence when deleting a v1 snapshot', async ctx => {
        if (!(await store.supportsRunFencing())) ctx.skip();
        const run = { workflowName, runId: 'fenced-v1-delete' };
        const snapshot = makeSnapshot(run.runId);
        await store.persistWorkflowSnapshot({ ...run, snapshot });
        const claim = await store.claimRunOwnership({ runId: run.runId, ownerId: 'old', leaseMs: 60_000 });
        const takeover = await store.claimRunOwnership({
          runId: run.runId,
          ownerId: 'new',
          leaseMs: 60_000,
          force: true,
        });
        await expect(
          store.deleteWorkflowRunById({
            ...run,
            storageVersion: 1,
            fence: { runId: run.runId, ownerId: 'old', generation: claim.record!.generation },
          }),
        ).rejects.toSatisfy(isRunFenceConflictError);
        expect(await store.loadWorkflowSnapshot({ ...run, storageVersion: 1 })).toEqual(snapshot);
        await store.deleteWorkflowRunById({
          ...run,
          storageVersion: 1,
          fence: { runId: run.runId, ownerId: 'new', generation: takeover.record!.generation },
        });
        expect(await store.loadWorkflowSnapshot({ ...run, storageVersion: 1 })).toBeNull();
      });

      it('deletes runs of either version', async () => {
        await store.persistWorkflowSnapshot({ workflowName, runId: 'v1-run', snapshot: makeSnapshot('v1-run') });
        await checkpoint('v2-run', makeSnapshot('v2-run', { context: { a: ok(1) } }));
        await checkpoint('other', makeSnapshot('other', { context: { a: ok(1) } }));

        await store.deleteWorkflowRunById({ workflowName, runId: 'v2-run' });
        await store.deleteWorkflowRunById({ workflowName, runId: 'v1-run' });
        expect(await store.getWorkflowRunById({ workflowName, runId: 'v2-run' })).toBeNull();
        expect(await store.getWorkflowRunById({ workflowName, runId: 'v1-run' })).toBeNull();
        expect(await loadRun('v2-run')).toBeNull();
        expect(await store.loadWorkflowRunSteps({ workflowName, runId: 'v2-run', stepIds: ['a'] })).toBeNull();
        expect((await store.listWorkflowRuns({ workflowName })).runs.map(r => r.runId)).toEqual(['other']);

        // A run written again after its deletion holds only the new entries.
        await append('v2-run', makeSnapshot('v2-run', { context: { b: ok(2) } }), ['b']);
        expect(await loadRun('v2-run')).toMatchObject({ lastSeq: 1, steps: { b: ok(2) } });
      });
    });

    describe('fencing', () => {
      beforeEach(async ctx => {
        if (!(await store.supportsRunFencing())) ctx.skip();
      });

      it('rejects stale fences on every write, and writes nothing', async () => {
        const id = runId();
        const original = makeSnapshot(id, { context: { a: ok(1) }, value: { n: 1 } });
        await checkpoint(id, original);

        const claim = await store.claimRunOwnership({ runId: id, ownerId: 'a', leaseMs: 60_000 });
        expect(claim.acquired).toBe(true);
        const takeover = await store.claimRunOwnership({ runId: id, ownerId: 'b', leaseMs: 60_000, force: true });
        expect(takeover.acquired).toBe(true);
        const fence = { runId: id, ownerId: 'a', generation: claim.record!.generation };
        const changed = makeSnapshot(id, { status: 'success', context: { a: ok(2), b: ok(3) }, value: { n: 2 } });

        const rejected = (write: Promise<unknown>) => expect(write).rejects.toSatisfy(isRunFenceConflictError);
        await rejected(append(id, changed, ['a', 'b'], true, { fence }));
        await rejected(checkpoint(id, changed, { fence }));
        await rejected(append(id, changed, ['a', 'b'], true, { fence, expectedStatus: 'running' }));
        await rejected(checkpoint(id, changed, { fence, expectedStatus: 'running' }));
        await rejected(store.updateWorkflowRunHeader({ workflowName, runId: id, opts: { status: 'canceled' }, fence }));
        await rejected(
          store.updateWorkflowState({
            workflowName,
            runId: id,
            opts: { status: 'canceled' },
            storageVersion: 2,
            fence,
          }),
        );
        await rejected(store.deleteWorkflowRunById({ workflowName, runId: id, fence }));
        // The engine writes state drafts with the fence of the run fence scope it runs in.
        const scopes = new AsyncLocalStorage<RunFenceScope | undefined>();
        const context = setRunFenceContext({ current: () => scopes.getStore(), run: (s, f) => scopes.run(s, f) });
        await rejected(
          context.run({ fenceFor: () => fence }, () =>
            store.appendWorkflowRunStateDraft({ workflowName, runId: id, state: { stale: 1 } }),
          ),
        );
        expect(await load(id)).toEqual(original);
        expect((await loadRun(id))!.lastSeq).toBe(2);

        const fresh = runId();
        const claimFresh = await store.claimRunOwnership({ runId: fresh, ownerId: 'a', leaseMs: 60_000 });
        await store.claimRunOwnership({ runId: fresh, ownerId: 'b', leaseMs: 60_000, force: true });
        const staleFresh = { runId: fresh, ownerId: 'a', generation: claimFresh.record!.generation };
        await rejected(checkpoint(fresh, makeSnapshot(fresh), { fence: staleFresh }));
        await rejected(append(fresh, makeSnapshot(fresh), [], false, { fence: staleFresh }));
        expect(await load(fresh)).toBeNull();
      });
    });
  });
}
