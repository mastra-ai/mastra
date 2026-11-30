/**
 * Regression test for issue #21639.
 *
 * `persistStepUpdate` derives its durable-operation id from the run id and the
 * current execution path, with an optional `phase` suffix. Replay engines
 * (`@mastra/inngest`) feed that id straight into `step.run`, so two persists
 * on the same execution path within one function execution produce duplicate
 * step ids and trigger Inngest's `AUTOMATIC_PARALLEL_INDEXING` warning.
 *
 * Every `persistStepUpdate` call site must therefore carry a distinct phase.
 * These tests record the operation ids passed to `wrapDurableOperation` during
 * a single execution and assert they are unique.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../mastra';
import { MockStore } from '../storage/mock';
import { createWorkflow } from './create';
import { DefaultExecutionEngine } from './default';
import { createStep } from './workflow';

function recordOperationIds() {
  const ids: string[] = [];
  const spy = vi.spyOn(DefaultExecutionEngine.prototype, 'wrapDurableOperation').mockImplementation(async function (
    this: DefaultExecutionEngine,
    operationId: string,
    operationFn: () => any,
  ) {
    ids.push(operationId);
    return operationFn();
  } as any);

  return {
    spy,
    /** Step-update ids recorded since the last take, then reset. */
    take() {
      const stepUpdateIds = ids.filter(id => id.includes('.stepUpdate'));
      ids.length = 0;
      return stepUpdateIds;
    },
  };
}

function duplicatesOf(ids: string[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) dupes.add(id);
    seen.add(id);
  }
  return [...dupes];
}

const ioSchema = z.object({ n: z.number() });

const firstStep = () =>
  createStep({
    id: 'first',
    inputSchema: ioSchema,
    outputSchema: ioSchema,
    execute: async ({ inputData }) => ({ n: inputData.n + 1 }),
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('durable operation ids — persistStepUpdate (issue #21639)', () => {
  it('emits unique stepUpdate operation ids across suspend and resume executions', async () => {
    const recorder = recordOperationIds();

    const second = createStep({
      id: 'second',
      inputSchema: ioSchema,
      outputSchema: ioSchema,
      resumeSchema: z.object({ approved: z.boolean() }),
      execute: async ({ inputData, resumeData, suspend }) => {
        if (!resumeData) {
          await suspend({});
          return { n: inputData.n };
        }
        return { n: inputData.n + 1 };
      },
    });

    const workflow = createWorkflow({
      id: 'dup-op-id-suspend-wf',
      inputSchema: ioSchema,
      outputSchema: ioSchema,
    })
      .then(firstStep())
      .then(second)
      .commit();

    const storage = new MockStore();
    new Mastra({ logger: false, storage, workflows: { 'dup-op-id-suspend-wf': workflow } });

    const run = await workflow.createRun();

    const suspended = await run.start({ inputData: { n: 0 } });
    expect(suspended.status).toBe('suspended');

    const suspendIds = recorder.take();
    expect(suspendIds.length).toBeGreaterThan(0);
    expect(duplicatesOf(suspendIds)).toEqual([]);

    const resumed = await run.resume({ step: 'second', resumeData: { approved: true } });
    expect(resumed.status).toBe('success');

    const resumeIds = recorder.take();
    expect(resumeIds.length).toBeGreaterThan(0);
    expect(duplicatesOf(resumeIds)).toEqual([]);
  });

  it('emits unique stepUpdate operation ids for a fully successful run', async () => {
    const recorder = recordOperationIds();

    const second = createStep({
      id: 'second',
      inputSchema: ioSchema,
      outputSchema: ioSchema,
      execute: async ({ inputData }) => ({ n: inputData.n + 1 }),
    });

    const workflow = createWorkflow({
      id: 'dup-op-id-success-wf',
      inputSchema: ioSchema,
      outputSchema: ioSchema,
    })
      .then(firstStep())
      .then(second)
      .commit();

    const storage = new MockStore();
    new Mastra({ logger: false, storage, workflows: { 'dup-op-id-success-wf': workflow } });

    const run = await workflow.createRun();
    const result = await run.start({ inputData: { n: 0 } });
    expect(result.status).toBe('success');

    const ids = recorder.take();
    expect(ids.length).toBeGreaterThan(0);
    expect(duplicatesOf(ids)).toEqual([]);
  });

  it('emits unique stepUpdate operation ids for a run containing a sleep', async () => {
    const recorder = recordOperationIds();

    const last = createStep({
      id: 'last',
      inputSchema: ioSchema,
      outputSchema: ioSchema,
      execute: async ({ inputData }) => ({ n: inputData.n + 1 }),
    });

    const workflow = createWorkflow({
      id: 'dup-op-id-sleep-wf',
      inputSchema: ioSchema,
      outputSchema: ioSchema,
    })
      .sleep(1)
      .then(last)
      .commit();

    const storage = new MockStore();
    new Mastra({ logger: false, storage, workflows: { 'dup-op-id-sleep-wf': workflow } });

    const run = await workflow.createRun();
    const result = await run.start({ inputData: { n: 0 } });
    expect(result.status).toBe('success');

    const ids = recorder.take();
    expect(ids.length).toBeGreaterThan(0);
    expect(duplicatesOf(ids)).toEqual([]);
  });
});

/**
 * A step resumed inside a parallel or conditional entry now runs the shared entry
 * tail, which persists the block's own completion with `phase: 'entry-end'`
 * (issue #31873). That is a new persist on the block's execution path, so it must
 * not collide with the persists the resumed step already makes on the same path.
 */
describe.each([1, 2] as const)(
  'durable operation ids — resuming a step inside a block (issue #31873, storage v%s)',
  storageVersion => {
    const workflowOf = (id: string) =>
      createWorkflow({ id, inputSchema: ioSchema, outputSchema: ioSchema, options: { storageVersion } });

    const gate = () =>
      createStep({
        id: 'gate',
        inputSchema: z.any(),
        outputSchema: z.any(),
        resumeSchema: z.boolean(),
        execute: async ({ resumeData, suspend }: any) => {
          if (resumeData === undefined) {
            await suspend({});
            return { n: 0 };
          }
          return { n: 1 };
        },
      });

    // A block hands its downstream entry a payload keyed by the step ids that ran,
    // so the terminal step accepts anything and produces the workflow's output shape.
    const lastStep = () =>
      createStep({
        id: 'last',
        inputSchema: z.any(),
        outputSchema: ioSchema,
        execute: async () => ({ n: 1 }),
      });

    it('emits unique stepUpdate ids when a conditional entry resumes', async () => {
      const recorder = recordOperationIds();

      const skipped = createStep({
        id: 'skipped',
        inputSchema: z.any(),
        outputSchema: z.any(),
        execute: async () => ({ n: 0 }),
      });

      const workflow = workflowOf('dup-op-id-conditional-resume')
        .then(firstStep())
        .branch([
          [async () => true, gate()],
          [async () => false, skipped],
        ])
        .then(lastStep())
        .commit();

      const storage = new MockStore();
      new Mastra({ logger: false, storage, workflows: { 'dup-op-id-conditional-resume': workflow } });

      const run = await workflow.createRun();
      expect((await run.start({ inputData: { n: 0 } })).status).toBe('suspended');
      recorder.take();

      const resumed = await run.resume({ step: 'gate', resumeData: true });
      expect(resumed.status).toBe('success');

      const ids = recorder.take();
      expect(ids.length).toBeGreaterThan(0);
      expect(duplicatesOf(ids)).toEqual([]);
      // The resumed block persists its own completion at the top-level entry path.
      expect(ids.filter(id => id.endsWith('.path.[1].stepUpdate.entry-end'))).toHaveLength(1);
    });

    it('emits unique stepUpdate ids when a parallel entry resumes', async () => {
      const recorder = recordOperationIds();

      const other = createStep({
        id: 'other',
        inputSchema: z.any(),
        outputSchema: z.any(),
        execute: async () => ({ n: 0 }),
      });

      const workflow = workflowOf('dup-op-id-parallel-resume')
        .then(firstStep())
        .parallel([gate(), other])
        .then(lastStep())
        .commit();

      const storage = new MockStore();
      new Mastra({ logger: false, storage, workflows: { 'dup-op-id-parallel-resume': workflow } });

      const run = await workflow.createRun();
      expect((await run.start({ inputData: { n: 0 } })).status).toBe('suspended');
      recorder.take();

      const resumed = await run.resume({ step: 'gate', resumeData: true });
      expect(resumed.status).toBe('success');

      const ids = recorder.take();
      expect(ids.length).toBeGreaterThan(0);
      expect(duplicatesOf(ids)).toEqual([]);
      expect(ids.filter(id => id.endsWith('.path.[1].stepUpdate.entry-end'))).toHaveLength(1);
    });
  },
);
