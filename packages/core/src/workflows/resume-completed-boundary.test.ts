/**
 * Regression for https://github.com/mastra-ai/mastra/issues/31873
 *
 * Resuming a step that suspended inside a parallel or conditional entry
 * re-executes the block and returns the block's result straight out of
 * `executeEntry` — it never runs the shared entry tail that persists the
 * top-level `entry-end` checkpoint. Storage therefore stops at the nested
 * resumed step, still pointing at the block, and the next entry only writes
 * over that state when it starts. A crash in between leaves a checkpoint where
 * the block looks unfinished, so `restart()` replays it: the branch re-runs, or
 * the parallel block is entered again.
 *
 * Each test runs the block, resumes the suspended step, and keeps the run's
 * tables after every write the resume makes. It selects the checkpoint a
 * completed block should have left, restores that exact state into fresh
 * storage with a freshly built workflow, and restarts there. Copying the store's
 * tables (rather than a snapshot) keeps the tests on both storage versions.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../mastra';
import { cloneRunData } from '../storage/domains/workflows/inmemory';
import { MockStore } from '../storage/mock';
import { createWorkflow } from './create';
import type { WorkflowRunState } from './types';
import { createStep } from './workflow';

const anySchema = z.any();

/** Marks a resume call that deliberately omits the `resumeData` property entirely. */
const OMITTED = Symbol('omitted-resume-data');

type Fn = ReturnType<typeof vi.fn>;
type Built = {
  workflow: any;
  fns: Record<string, Fn>;
  workflows?: Record<string, any>;
  /** Optional per-build observation hooks the tests read back after a run. */
  seen?: Record<string, Array<Record<string, unknown>>>;
};

/** The ids of the workflow and of every nested workflow it composes, for write capture. */
function workflowIdsOf(built: Built): string[] {
  return [built.workflow.id, ...Object.values(built.workflows ?? {}).map((w: any) => w.id)];
}

function step(id: string, execute: (params: { inputData: any }) => Promise<any>) {
  const fn = vi.fn(execute);
  return { fn, step: createStep({ id, inputSchema: anySchema, outputSchema: anySchema, execute: fn }) };
}

/** A step that suspends on its first run and returns the resume payload on the second. */
function approvalStep(id: string) {
  const fn = vi.fn(async ({ resumeData, suspend }: any) => {
    if (resumeData === undefined) {
      await suspend({});
      return { approved: false };
    }
    return { approved: Boolean(resumeData) };
  });
  return {
    fn,
    step: createStep({ id, inputSchema: anySchema, outputSchema: anySchema, resumeSchema: anySchema, execute: fn }),
  };
}

/** A step that suspends on its first invocation and succeeds on any later one. */
function suspendOnceStep(id: string) {
  let calls = 0;
  const fn = vi.fn(async ({ suspend }: any) => {
    calls += 1;
    if (calls === 1) {
      await suspend({});
      return { done: false };
    }
    return { done: true };
  });
  return {
    fn,
    step: createStep({ id, inputSchema: anySchema, outputSchema: anySchema, resumeSchema: anySchema, execute: fn }),
  };
}

/**
 * A step that suspends with a caller-supplied payload on its first run, and on every later run
 * records the `suspendData` / `resumeData` it was handed so a restarted run can be inspected.
 */
function payloadGateStep(id: string, suspendData: unknown) {
  const seen: Array<{ suspendData: unknown; resumeData: unknown }> = [];
  const fn = vi.fn(async ({ resumeData, suspend, suspendData: incoming }: any) => {
    seen.push({ suspendData: incoming, resumeData });
    if (incoming === undefined) {
      await suspend(suspendData);
      return { done: false };
    }
    return { done: true };
  });
  return {
    seen,
    fn,
    step: createStep({ id, inputSchema: anySchema, outputSchema: anySchema, resumeSchema: anySchema, execute: fn }),
  };
}

const RUN_TABLES = ['workflows', 'workflowRunHeaders', 'workflowRunEntries'] as const;
const WRITE_METHODS = [
  'persistWorkflowSnapshot',
  'updateWorkflowResults',
  'updateWorkflowState',
  'updateWorkflowRunHeader',
  'writeWorkflowRunCheckpoint',
  'appendWorkflowRunEntries',
  'appendWorkflowRunStateDraft',
  'deleteWorkflowRunById',
] as const;

type RunTables = Record<(typeof RUN_TABLES)[number], Map<string, any>>;

async function runTablesOf(storage: InstanceType<typeof MockStore>): Promise<RunTables> {
  return ((await storage.getStore('workflows')) as any).db;
}

function copyRunTables(tables: RunTables): RunTables {
  return Object.fromEntries(RUN_TABLES.map(table => [table, cloneRunData(tables[table])])) as RunTables;
}

/** Makes `tables` hold exactly what `copy` holds. */
function restoreRunTables(tables: RunTables, copy: RunTables) {
  for (const table of RUN_TABLES) {
    tables[table].clear();
    for (const [key, value] of copy[table]) tables[table].set(key, value);
  }
}

type Capture = { workflowName: string; tables: RunTables; snapshot: WorkflowRunState | undefined };

/**
 * Copies the run's tables after every write made while the returned callback runs.
 * Covers the writes of both storage versions. Pass several workflow ids to also
 * capture the writes of nested child workflows; the array order is write order.
 */
async function captureWrites(
  storage: InstanceType<typeof MockStore>,
  workflowIds: string | string[],
  runId: string,
  run: () => Promise<unknown>,
): Promise<Capture[]> {
  const ids = new Set(Array.isArray(workflowIds) ? workflowIds : [workflowIds]);
  const store: any = (await storage.getStore('workflows'))!;
  const tables = await runTablesOf(storage);
  const load = store.loadWorkflowSnapshot.bind(store);
  const captures: Capture[] = [];
  const spies: Array<{ mockRestore: () => void }> = [];

  try {
    for (const method of WRITE_METHODS) {
      const write = store[method].bind(store);
      spies.push(
        vi.spyOn(store, method).mockImplementation(async (args: any) => {
          const result = await write(args);
          if (!ids.has(args?.workflowName)) return result;
          const snapshot = await load({ workflowName: args.workflowName, runId });
          captures.push({
            workflowName: args.workflowName,
            tables: copyRunTables(tables),
            snapshot: snapshot ? JSON.parse(JSON.stringify(snapshot)) : undefined,
          });
          return result;
        }),
      );
    }

    await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }

  return captures;
}

/**
 * The checkpoint a finished block should have left: the top-level pointer at the
 * block, nothing in flight, every step of the block done and the next entry not started.
 * Pass `workflowName` to look at a nested parent's own writes; pass `null` for
 * `nextStepId` when the boundary is the run's last entry.
 */
function completedBlockCapture(
  captures: Capture[],
  index: number,
  blockStepIds: string[],
  nextStepId: string | null,
  workflowName?: string,
): Capture | undefined {
  return captures.findLast(capture => {
    if (workflowName !== undefined && capture.workflowName !== workflowName) return false;
    const snapshot = capture.snapshot;
    if (!snapshot || snapshot.status !== 'running') return false;
    if (snapshot.activePaths.length !== 1 || snapshot.activePaths[0] !== index) return false;
    if (Object.keys(snapshot.activeStepsPath ?? {}).length > 0) return false;
    if (!blockStepIds.every(id => snapshot.context[id]?.status === 'success')) return false;
    return nextStepId === null || snapshot.context[nextStepId] === undefined;
  });
}

/** Restores a captured state into fresh storage and restarts the run there. */
async function restartFromCapture(build: () => Built, runId: string, capture: Capture) {
  const next = build();
  const storage = new MockStore();
  new Mastra({
    logger: false,
    storage,
    workflows: { wf: next.workflow, ...(next.workflows ?? {}) },
  });
  restoreRunTables(await runTablesOf(storage), capture.tables);

  const store = (await storage.getStore('workflows'))!;
  const stored = await store.loadWorkflowSnapshot({ workflowName: next.workflow.id, runId });
  expect(stored?.status).toBe('running');

  const restarted = await (await next.workflow.createRun({ runId })).restart();
  return { restarted: restarted as any, stored, store, fns: next.fns, built: next };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each([1, 2] as const)(
  'resume of a step inside a parallel or conditional entry (issue #31873, storage v%s)',
  storageVersion => {
    const workflowOf = (id: string) =>
      createWorkflow({ id, inputSchema: anySchema, outputSchema: anySchema, options: { storageVersion } });

    /** Registers the built workflow and any nested ones under stable ids. */
    const register = (storage: InstanceType<typeof MockStore>, built: Built) =>
      new Mastra({
        logger: false,
        storage,
        workflows: { wf: built.workflow, child: built.workflows?.child, ...(built.workflows ?? {}) },
      });

    /**
     * Starts the block, resumes the suspended arm, and returns the writes the resume made.
     * `step` may be a single id or a path into nested workflows.
     */
    async function resumeBlock(
      build: () => Built,
      suspendedStep: string | string[],
      resumeData: unknown = true,
      resumeOptions: Record<string, unknown> = {},
    ) {
      const first = build();
      const storage = new MockStore();
      register(storage, first);

      const run = await first.workflow.createRun();
      const started = await run.start({ inputData: {} });
      expect(started.status).toBe('suspended');

      const base = (await storage.getStore('workflows'))!;
      let resumed: any;
      const captures = await captureWrites(storage, workflowIdsOf(first), run.runId, async () => {
        resumed = await run.resume({ step: suspendedStep, resumeData, ...resumeOptions });
      });

      return { first, run, resumed, captures, store: base };
    }

    /**
     * Starts the block, resumes the suspended arm with the given arguments, and returns the writes
     * the resume made. `resumeData === OMITTED` calls `run.resume({ step })` with no `resumeData`
     * property at all; `false` / `null` are passed through verbatim.
     */
    async function resumeWithArgs(build: () => Built, resumeArgs: Record<string, unknown>) {
      const first = build();
      const storage = new MockStore();
      register(storage, first);

      const run = await first.workflow.createRun();
      const started = await run.start({ inputData: {} });
      expect(started.status).toBe('suspended');

      const base = (await storage.getStore('workflows'))!;
      let resumed: any;
      const captures = await captureWrites(storage, workflowIdsOf(first), run.runId, async () => {
        resumed = await run.resume(resumeArgs as any);
      });

      return { first, run, resumed, captures, store: base };
    }

    /**
     * Starts the block and resumes the suspended arm with no resume data at all,
     * i.e. `run.resume({ step })`. The resumed step still has to record its start.
     */
    async function resumeBlockWithoutData(build: () => Built, suspendedStep: string | string[]) {
      const first = build();
      const storage = new MockStore();
      register(storage, first);

      const run = await first.workflow.createRun();
      const started = await run.start({ inputData: {} });
      expect(started.status).toBe('suspended');

      const base = (await storage.getStore('workflows'))!;
      let resumed: any;
      const captures = await captureWrites(storage, workflowIdsOf(first), run.runId, async () => {
        resumed = await run.resume({ step: suspendedStep });
      });

      return { first, run, resumed, captures, store: base, storage };
    }

    it('does not re-run a resumed branch once the conditional entry completed', async () => {
      const build = (): Built => {
        const start = step('start', async () => ({}));
        const gate = approvalStep('gate');
        const skipped = step('skipped', async () => ({ skipped: true }));
        const after = step('after', async ({ inputData }) => ({ after: inputData.gate.approved }));
        const takeBranch = vi.fn(async () => true);
        const skipBranch = vi.fn(async () => false);
        const workflow = workflowOf('resume-conditional-boundary')
          .then(start.step)
          .branch([
            [takeBranch, gate.step],
            [skipBranch, skipped.step],
          ])
          .then(after.step)
          .commit();
        return {
          workflow,
          fns: {
            start: start.fn,
            gate: gate.fn,
            skipped: skipped.fn,
            after: after.fn,
            takeBranch,
            skipBranch,
          },
        };
      };

      const { first, run, resumed, captures } = await resumeBlock(build, 'gate');
      expect(resumed.status).toBe('success');
      expect(first.fns.gate).toHaveBeenCalledTimes(2);
      // Both branches are evaluated on the first run, and only then.
      expect(first.fns.takeBranch).toHaveBeenCalledTimes(1);
      expect(first.fns.skipBranch).toHaveBeenCalledTimes(1);
      expect(first.fns.skipped).not.toHaveBeenCalled();

      const boundary = completedBlockCapture(captures, 1, ['gate'], 'after');
      expect(boundary, 'the resumed conditional entry never persisted its own completion').toBeDefined();

      const { restarted, fns } = await restartFromCapture(build, run.runId, boundary!);
      expect(fns.gate).not.toHaveBeenCalled();
      expect(fns.skipped).not.toHaveBeenCalled();
      // A restart from the finished block runs the next entry; it must not pick a branch again.
      expect(fns.takeBranch).not.toHaveBeenCalled();
      expect(fns.skipBranch).not.toHaveBeenCalled();
      expect(fns.after).toHaveBeenCalledTimes(1);
      expect(restarted.status).toBe('success');
      expect(restarted.result).toEqual(resumed.result);
    });

    it('does not re-run a parallel entry once it completed after a resume', async () => {
      const build = (): Built => {
        const start = step('start', async () => ({}));
        const gate = approvalStep('gate');
        const other = step('other', async () => ({ other: true }));
        const after = step('after', async ({ inputData }) => ({
          after: inputData.gate.approved && inputData.other.other,
        }));
        const workflow = workflowOf('resume-parallel-boundary')
          .then(start.step)
          .parallel([gate.step, other.step])
          .then(after.step)
          .commit();
        return { workflow, fns: { start: start.fn, gate: gate.fn, other: other.fn, after: after.fn } };
      };

      const { first, run, resumed, captures } = await resumeBlock(build, 'gate');
      expect(resumed.status).toBe('success');
      expect(first.fns.gate).toHaveBeenCalledTimes(2);
      expect(first.fns.other).toHaveBeenCalledTimes(1);

      const boundary = completedBlockCapture(captures, 1, ['gate', 'other'], 'after');
      expect(boundary, 'the resumed parallel entry never persisted its own completion').toBeDefined();

      const { restarted, fns } = await restartFromCapture(build, run.runId, boundary!);
      expect(fns.gate).not.toHaveBeenCalled();
      expect(fns.other).not.toHaveBeenCalled();
      expect(fns.after).toHaveBeenCalledTimes(1);
      expect(restarted.status).toBe('success');
      expect(restarted.result).toEqual(resumed.result);
    });

    it('does not re-run a resumed conditional entry that completed without resume data', async () => {
      const build = (): Built => {
        const start = step('start', async () => ({}));
        const gate = suspendOnceStep('gate');
        const skipped = step('skipped', async () => ({ skipped: true }));
        const after = step('after', async () => ({ after: true }));
        const takeBranch = vi.fn(async () => true);
        const skipBranch = vi.fn(async () => false);
        const workflow = workflowOf('resume-conditional-no-data')
          .then(start.step)
          .branch([
            [takeBranch, gate.step],
            [skipBranch, skipped.step],
          ])
          .then(after.step)
          .commit();
        return {
          workflow,
          fns: {
            start: start.fn,
            gate: gate.fn,
            skipped: skipped.fn,
            after: after.fn,
            takeBranch,
            skipBranch,
          },
        };
      };

      const { first, run, resumed, captures } = await resumeBlockWithoutData(build, 'gate');
      expect(resumed.status).toBe('success');
      expect(first.fns.gate).toHaveBeenCalledTimes(2);
      expect(first.fns.takeBranch).toHaveBeenCalledTimes(1);
      expect(first.fns.skipBranch).toHaveBeenCalledTimes(1);
      expect(first.fns.skipped).not.toHaveBeenCalled();

      const boundary = completedBlockCapture(captures, 1, ['gate'], 'after');
      expect(boundary, 'a resume with no resume data never persisted the conditional entry completion').toBeDefined();

      const { restarted, fns } = await restartFromCapture(build, run.runId, boundary!);
      expect(fns.gate).not.toHaveBeenCalled();
      expect(fns.takeBranch).not.toHaveBeenCalled();
      expect(fns.skipBranch).not.toHaveBeenCalled();
      expect(fns.after).toHaveBeenCalledTimes(1);
      expect(restarted.status).toBe('success');
      expect(restarted.result).toEqual(resumed.result);
    });

    it('does not re-run a parallel entry that completed without resume data', async () => {
      const build = (): Built => {
        const start = step('start', async () => ({}));
        const gate = suspendOnceStep('gate');
        const other = step('other', async () => ({ other: true }));
        const after = step('after', async ({ inputData }) => ({
          after: inputData.gate.done && inputData.other.other,
        }));
        const workflow = workflowOf('resume-parallel-no-data')
          .then(start.step)
          .parallel([gate.step, other.step])
          .then(after.step)
          .commit();
        return { workflow, fns: { start: start.fn, gate: gate.fn, other: other.fn, after: after.fn } };
      };

      const { first, run, resumed, captures } = await resumeBlockWithoutData(build, 'gate');
      expect(resumed.status).toBe('success');
      expect(first.fns.gate).toHaveBeenCalledTimes(2);
      expect(first.fns.other).toHaveBeenCalledTimes(1);

      const boundary = completedBlockCapture(captures, 1, ['gate', 'other'], 'after');
      expect(boundary, 'a resume with no resume data never persisted the parallel entry completion').toBeDefined();

      const { restarted, fns } = await restartFromCapture(build, run.runId, boundary!);
      expect(fns.gate).not.toHaveBeenCalled();
      expect(fns.other).not.toHaveBeenCalled();
      expect(fns.after).toHaveBeenCalledTimes(1);
      expect(restarted.status).toBe('success');
      expect(restarted.result).toEqual(resumed.result);
    });

    it('keeps a parallel entry suspended when only one of its arms resumes', async () => {
      const build = (): Built => {
        const start = step('start', async () => ({}));
        const gateA = approvalStep('gateA');
        const gateB = approvalStep('gateB');
        const after = step('after', async ({ inputData }) => ({
          after: inputData.gateA.approved && inputData.gateB.approved,
        }));
        const workflow = workflowOf('resume-parallel-partial')
          .then(start.step)
          .parallel([gateA.step, gateB.step])
          .then(after.step)
          .commit();
        return { workflow, fns: { start: start.fn, gateA: gateA.fn, gateB: gateB.fn, after: after.fn } };
      };

      const { first, run, resumed, store } = await resumeBlock(build, 'gateA');
      expect(resumed.status).toBe('suspended');

      const stored = await store.loadWorkflowSnapshot({
        workflowName: first.workflow.id,
        runId: run.runId,
      });
      expect(stored?.status).toBe('suspended');
      expect(stored?.activePaths).toEqual([1]);
      expect(stored?.context.gateA.status).toBe('success');
      expect(stored?.context.gateB.status).toBe('suspended');
      expect(stored?.context.after).toBeUndefined();

      const armsBefore = first.fns.gateA.mock.calls.length;
      const final = await run.resume({ step: 'gateB', resumeData: true });
      expect(final.status).toBe('success');
      // Resuming the second arm continues the block; it does not replay the first.
      expect(first.fns.gateA.mock.calls.length).toBe(armsBefore);
      expect(first.fns.gateB).toHaveBeenCalledTimes(2);
      expect(first.fns.after).toHaveBeenCalledTimes(1);
    });

    it('still pauses at the block boundary when the resume uses perStep', async () => {
      const build = (): Built => {
        const start = step('start', async () => ({}));
        const gate = approvalStep('gate');
        const other = step('other', async () => ({ other: true }));
        const after = step('after', async () => ({ after: true }));
        const workflow = workflowOf('resume-per-step')
          .then(start.step)
          .parallel([gate.step, other.step])
          .then(after.step)
          .commit();
        return { workflow, fns: { start: start.fn, gate: gate.fn, other: other.fn, after: after.fn } };
      };

      const { first, run, resumed, store } = await resumeBlock(build, 'gate', true, { perStep: true });
      expect(resumed.status).toBe('paused');

      const stored = await store.loadWorkflowSnapshot({ workflowName: first.workflow.id, runId: run.runId });
      expect(stored?.status).toBe('paused');
      expect(stored?.activePaths).toEqual([1]);
      expect(stored?.context.gate.status).toBe('success');
      expect(stored?.context.other.status).toBe('success');
      expect(stored?.context.after).toBeUndefined();

      expect(first.fns.gate).toHaveBeenCalledTimes(2);
      expect(first.fns.other).toHaveBeenCalledTimes(1);
      expect(first.fns.after).not.toHaveBeenCalled();
    });

    describe('payload-free resume keeps the suspend data across a crash (issue #31873)', () => {
      const originalSuspendData = { token: 'original-suspend-data' };
      // `false` / `null` are compatibility controls: they are resume *data*, so the suspended
      // step's payload must survive exactly as it does for any other defined value. Only the
      // `OMITTED` row exercises the payload-free call shape this fix targets.
      const cases: Array<{
        name: string;
        resumeArgs: Record<string, unknown>;
        expectResumeData: unknown;
        expectStoredResumePayload: unknown;
        storedAbsent?: boolean;
      }> = [
        {
          name: 'resumeData omitted',
          resumeArgs: { step: 'gate' },
          expectResumeData: undefined,
          expectStoredResumePayload: undefined,
          storedAbsent: true,
        },
        {
          name: 'resumeData false',
          resumeArgs: { step: 'gate', resumeData: false },
          expectResumeData: false,
          expectStoredResumePayload: false,
        },
        {
          name: 'resumeData null',
          resumeArgs: { step: 'gate', resumeData: null },
          expectResumeData: null,
          expectStoredResumePayload: null,
        },
      ];

      it.each(cases)(
        'restores the payload after a restart when $name',
        async ({ resumeArgs, expectResumeData, expectStoredResumePayload, storedAbsent }) => {
          const build = (): Built => {
            const start = step('start', async () => ({}));
            const gate = payloadGateStep('gate', originalSuspendData);
            const other = step('other', async () => ({ other: true }));
            const after = step('after', async () => ({ after: true }));
            const workflow = workflowOf('resume-suspend-data')
              .then(start.step)
              .parallel([gate.step, other.step])
              .then(after.step)
              .commit();
            return {
              workflow,
              fns: { start: start.fn, gate: gate.fn, other: other.fn, after: after.fn },
              seen: { gate: gate.seen },
            };
          };

          const { first, run, resumed, captures } = await resumeWithArgs(build, resumeArgs);
          expect(resumed.status).toBe('success');

          // The write the resumed step made when it started running, before it completed.
          const startCapture = captures.findLast(
            capture =>
              capture.workflowName === first.workflow.id &&
              capture.snapshot?.context.gate?.status === 'running' &&
              capture.snapshot?.context.after === undefined,
          );
          expect(startCapture, 'the resumed step never recorded a running start').toBeDefined();
          // The resumed step is the active step at that point, not merely a running record.
          expect(startCapture!.snapshot!.activeStepsPath?.gate).toBeDefined();
          expect(startCapture!.snapshot!.context.gate.suspendPayload).toEqual(originalSuspendData);
          // What the start record kept as `resumePayload`: absent for a payload-free resume, the
          // exact falsy value for the `false`/`null` controls.
          if (storedAbsent) {
            expect(startCapture!.snapshot!.context.gate).not.toHaveProperty('resumePayload');
          } else {
            expect(startCapture!.snapshot!.context.gate.resumePayload).toBe(expectStoredResumePayload);
          }

          // Crash right there: restore the running start record into fresh storage and restart.
          const { restarted, built, store } = await restartFromCapture(build, run.runId, startCapture!);
          expect(restarted.status).toBe('success');
          expect(restarted.result).toEqual(resumed.result);

          // The restarted run re-enters the gate exactly once, still handed the original suspend data
          // and the resume data verbatim (a payload-free resume passes `undefined`, never a stand-in).
          const gateCalls = built.seen!.gate!;
          expect(gateCalls).toHaveLength(1);
          expect(gateCalls[0]).toEqual({ suspendData: originalSuspendData, resumeData: expectResumeData });
          // The completed run does not leave the suspend payload on the finished gate result.
          // `restarted.result` is the trailing `after` step's output, so check the stored gate record.
          const finished = await store.loadWorkflowSnapshot({ workflowName: first.workflow.id, runId: run.runId });
          expect(finished?.context.gate?.status).toBe('success');
          expect(finished?.context.gate).not.toHaveProperty('suspendPayload');
        },
      );
    });

    describe('payload-free resume of a nested run publishes the parent boundary (issue #31873)', () => {
      const siblingSuspendData = { token: 'sibling-suspend-data' };

      it('persists the parent block completion after resuming a nested run without data', async () => {
        const build = (): Built => {
          const start = step('start', async () => ({}));
          const gate = suspendOnceStep('gate');
          const sibling = step('sibling', async () => ({ sibling: true }));
          const after = step('after', async () => ({ after: true }));

          const child = workflowOf('nested-child').then(gate.step).commit();
          const workflow = workflowOf('nested-parent-parallel')
            .then(start.step)
            .parallel([child, sibling.step])
            .then(after.step)
            .commit();

          return {
            workflow,
            workflows: { child },
            fns: { start: start.fn, gate: gate.fn, sibling: sibling.fn, after: after.fn },
          };
        };

        const { first, run, resumed, captures } = await resumeBlockWithoutData(build, ['nested-child', 'gate']);
        expect(resumed.status).toBe('success');
        expect(first.fns.after).toHaveBeenCalledTimes(1);

        // The parent's own completed-block checkpoint must exist: the nested step done, nothing
        // in flight, and `after` not started.
        const parentBoundary = completedBlockCapture(captures, 1, ['nested-child'], 'after', first.workflow.id);
        expect(
          parentBoundary,
          'a payload-free nested resume never persisted the parent block completion',
        ).toBeDefined();

        // The parent must not persist a `running` re-entry while the nested run is still in flight:
        // the boundary appears only after the hand-back, never as a parent-claims-re-entry snapshot.
        const inFlightParent = captures.filter(
          capture =>
            capture.workflowName === first.workflow.id &&
            capture.snapshot?.activeStepsPath?.['nested-child'] !== undefined,
        );
        expect(inFlightParent, 'the parent persisted a running re-entry before the nested hand-back').toHaveLength(0);

        // The child finished before the parent's boundary was written.
        const childSuccessIndex = captures.findIndex(
          capture =>
            capture.workflowName === 'nested-child' &&
            capture.snapshot?.status === 'success' &&
            capture.snapshot?.context?.gate?.status === 'success',
        );
        const parentBoundaryIndex = captures.indexOf(parentBoundary!);
        expect(childSuccessIndex).toBeGreaterThanOrEqual(0);
        expect(childSuccessIndex).toBeLessThan(parentBoundaryIndex);

        const { restarted, fns } = await restartFromCapture(build, run.runId, parentBoundary!);
        expect(restarted.status).toBe('success');
        expect(fns.gate).not.toHaveBeenCalled();
        expect(fns.sibling).not.toHaveBeenCalled();
        expect(fns.after).toHaveBeenCalledTimes(1);
        expect(restarted.result).toEqual(resumed.result);
      });

      it('persists the parent block completion after resuming a nested run inside a conditional entry', async () => {
        const build = (): Built => {
          const start = step('start', async () => ({}));
          const gate = suspendOnceStep('gate');
          const skipped = step('skipped', async () => ({ skipped: true }));
          const after = step('after', async () => ({ after: true }));

          const child = workflowOf('nested-child-conditional').then(gate.step).commit();
          const workflow = workflowOf('nested-parent-conditional')
            .then(start.step)
            .branch([
              [async () => true, child],
              [async () => false, skipped.step],
            ])
            .then(after.step)
            .commit();

          return {
            workflow,
            workflows: { child },
            fns: { start: start.fn, gate: gate.fn, skipped: skipped.fn, after: after.fn },
          };
        };

        const { first, run, resumed, captures } = await resumeBlockWithoutData(build, [
          'nested-child-conditional',
          'gate',
        ]);
        expect(resumed.status).toBe('success');
        expect(first.fns.after).toHaveBeenCalledTimes(1);
        expect(first.fns.skipped).not.toHaveBeenCalled();

        const parentBoundary = completedBlockCapture(
          captures,
          1,
          ['nested-child-conditional'],
          'after',
          first.workflow.id,
        );
        expect(
          parentBoundary,
          'a payload-free nested resume never persisted the conditional parent block completion',
        ).toBeDefined();

        const inFlightParent = captures.filter(
          capture =>
            capture.workflowName === first.workflow.id &&
            capture.snapshot?.activeStepsPath?.['nested-child-conditional'] !== undefined,
        );
        expect(inFlightParent, 'the parent persisted a running re-entry before the nested hand-back').toHaveLength(0);

        const childSuccessIndex = captures.findIndex(
          capture =>
            capture.workflowName === 'nested-child-conditional' &&
            capture.snapshot?.status === 'success' &&
            capture.snapshot?.context?.gate?.status === 'success',
        );
        const parentBoundaryIndex = captures.indexOf(parentBoundary!);
        expect(childSuccessIndex).toBeGreaterThanOrEqual(0);
        expect(childSuccessIndex).toBeLessThan(parentBoundaryIndex);

        const { restarted, fns } = await restartFromCapture(build, run.runId, parentBoundary!);
        expect(restarted.status).toBe('success');
        expect(fns.gate).not.toHaveBeenCalled();
        expect(fns.skipped).not.toHaveBeenCalled();
        expect(fns.after).toHaveBeenCalledTimes(1);
        expect(restarted.result).toEqual(resumed.result);
      });

      it('leaves the parent suspended when an independent arm has not resumed', async () => {
        // The nested arm completes without data while the sibling arm stays suspended, so the
        // parent must not publish a running completed-block checkpoint yet.
        const build = (): Built => {
          const start = step('start', async () => ({}));
          const gate = suspendOnceStep('gate');
          const sibling = payloadGateStep('sibling', siblingSuspendData);
          const after = step('after', async () => ({ after: true }));

          const child = workflowOf('nested-child-partial').then(gate.step).commit();
          const workflow = workflowOf('nested-parent-partial')
            .then(start.step)
            .parallel([child, sibling.step])
            .then(after.step)
            .commit();

          return {
            workflow,
            workflows: { child },
            fns: { start: start.fn, gate: gate.fn, sibling: sibling.fn, after: after.fn },
          };
        };

        const { first, run, resumed, captures, store, storage } = await resumeBlockWithoutData(build, [
          'nested-child-partial',
          'gate',
        ]);
        expect(resumed.status).toBe('suspended');

        const stored = await store.loadWorkflowSnapshot({ workflowName: first.workflow.id, runId: run.runId });
        expect(stored?.status).toBe('suspended');
        expect(stored?.context.after).toBeUndefined();
        expect(stored?.context.sibling.status).toBe('suspended');
        // The arm that has not resumed still holds its own suspend data.
        expect(stored?.context.sibling.suspendPayload).toEqual(siblingSuspendData);

        // No parent running checkpoint claims the block finished.
        const parentBoundary = completedBlockCapture(
          captures,
          1,
          ['nested-child-partial', 'sibling'],
          'after',
          first.workflow.id,
        );
        expect(parentBoundary).toBeUndefined();
        // The nested arm is done and keeps its own terminal write with its suspend payload intact.
        expect(stored?.context['nested-child-partial'].status).toBe('success');

        // Resume the remaining arm. The block now completes without replaying the nested arm.
        const nestedCallsBefore = first.fns.gate.mock.calls.length;
        const siblingCallsBefore = first.fns.sibling.mock.calls.length;
        let secondResume: any;
        const secondCaptures = await captureWrites(storage, workflowIdsOf(first), run.runId, async () => {
          secondResume = await run.resume({ step: 'sibling', resumeData: true });
        });
        expect(secondResume.status).toBe('success');
        expect(first.fns.gate.mock.calls.length).toBe(nestedCallsBefore);
        expect(first.fns.sibling.mock.calls.length).toBe(siblingCallsBefore + 1);
        expect(first.fns.after).toHaveBeenCalledTimes(1);

        const completedBoundary = completedBlockCapture(
          secondCaptures,
          1,
          ['nested-child-partial', 'sibling'],
          'after',
          first.workflow.id,
        );
        expect(
          completedBoundary,
          'resuming the remaining arm never persisted the completed parent block',
        ).toBeDefined();
      });
    });

    describe('two-level payload-free resume unwinds the boundaries in order (issue #31873)', () => {
      it('writes inner terminal, middle completion, then the outer completion', async () => {
        const build = (): Built => {
          const start = step('start', async () => ({}));
          const gate = suspendOnceStep('gate');
          const middlePeer = step('middlePeer', async () => ({ middlePeer: true }));
          const outerPeer = step('outerPeer', async () => ({ outerPeer: true }));
          const after = step('after', async () => ({ after: true }));

          const inner = workflowOf('unwind-inner').then(gate.step).commit();
          const middle = workflowOf('unwind-middle').parallel([inner, middlePeer.step]).commit();
          const takeBranch = vi.fn(async () => true);
          const skipBranch = vi.fn(async () => false);
          const workflow = workflowOf('unwind-outer')
            .then(start.step)
            // The outer parent is a conditional entry (at activePaths index 1) whose selected arm
            // is the middle nested workflow.
            .branch([
              [takeBranch, middle],
              [skipBranch, outerPeer.step],
            ])
            .then(after.step)
            .commit();

          return {
            workflow,
            workflows: { 'unwind-inner': inner, 'unwind-middle': middle },
            fns: {
              start: start.fn,
              gate: gate.fn,
              middlePeer: middlePeer.fn,
              outerPeer: outerPeer.fn,
              after: after.fn,
              takeBranch,
              skipBranch,
            },
          };
        };

        const { first, run, resumed, captures } = await resumeBlockWithoutData(build, [
          'unwind-middle',
          'unwind-inner',
          'gate',
        ]);
        expect(resumed.status).toBe('success');
        expect(first.fns.after).toHaveBeenCalledTimes(1);

        const indexOf = (predicate: (capture: Capture) => boolean) => captures.findIndex(predicate);

        // Inner terminal success is written before the middle block's completion boundary, which is
        // written before the outer block's completion boundary.
        const innerTerminal = indexOf(
          capture =>
            capture.workflowName === 'unwind-inner' &&
            capture.snapshot?.status === 'success' &&
            capture.snapshot?.context?.gate?.status === 'success',
        );
        const middleBoundary = indexOf(
          capture =>
            capture.workflowName === 'unwind-middle' &&
            capture.snapshot?.status === 'running' &&
            capture.snapshot?.context?.['unwind-inner']?.status === 'success' &&
            capture.snapshot?.context?.middlePeer?.status === 'success' &&
            Object.keys(capture.snapshot?.activeStepsPath ?? {}).length === 0,
        );
        const middleTerminal = indexOf(
          capture =>
            capture.workflowName === 'unwind-middle' &&
            capture.snapshot?.status === 'success' &&
            capture.snapshot?.context?.['unwind-inner']?.status === 'success' &&
            capture.snapshot?.context?.middlePeer?.status === 'success',
        );
        const outerBoundary = indexOf(
          capture =>
            capture.workflowName === first.workflow.id &&
            capture.snapshot?.status === 'running' &&
            capture.snapshot?.context?.['unwind-middle']?.status === 'success' &&
            capture.snapshot?.context?.after === undefined &&
            capture.snapshot?.activePaths?.length === 1 &&
            capture.snapshot?.activePaths?.[0] === 1 &&
            Object.keys(capture.snapshot?.activeStepsPath ?? {}).length === 0,
        );

        expect(innerTerminal, 'the inner run never reported terminal success').toBeGreaterThanOrEqual(0);
        expect(middleBoundary, 'the middle block never recorded its own completion').toBeGreaterThanOrEqual(0);
        expect(middleTerminal, 'the middle run never reported terminal success').toBeGreaterThanOrEqual(0);
        expect(outerBoundary, 'the outer block never recorded its own completion').toBeGreaterThanOrEqual(0);
        expect(innerTerminal).toBeLessThan(middleBoundary);
        expect(middleBoundary).toBeLessThan(middleTerminal);
        expect(middleTerminal).toBeLessThan(outerBoundary);

        // Restarting from the outer boundary runs only the trailing step.
        const outerCapture = captures[outerBoundary]!;
        const { restarted, fns } = await restartFromCapture(build, run.runId, outerCapture);
        expect(restarted.status).toBe('success');
        expect(fns.gate).not.toHaveBeenCalled();
        expect(fns.middlePeer).not.toHaveBeenCalled();
        expect(fns.outerPeer).not.toHaveBeenCalled();
        expect(fns.takeBranch).not.toHaveBeenCalled();
        expect(fns.skipBranch).not.toHaveBeenCalled();
        expect(fns.after).toHaveBeenCalledTimes(1);
        expect(restarted.result).toEqual(resumed.result);
      });
    });
  },
);
