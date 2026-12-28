import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockStore } from '../../storage/mock';
import { createTimeTravelExecutionParams } from '../utils';
import { createStep, createWorkflow } from './index';

// See https://github.com/mastra-ai/mastra/issues/29735.
const withTimeout = <T>(promise: Promise<T>, ms = 5000) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`did not settle within ${ms}ms`)), ms)),
  ]);

describe('evented time travel into a nested workflow step', () => {
  it('re-runs the nested step with its recorded input', async () => {
    const schema = z.object({ customer: z.string().optional(), order: z.number().optional() });
    const inputs: unknown[] = [];
    let failures = 0;

    const prepare = createStep({
      id: 'prepare',
      inputSchema: schema,
      outputSchema: schema,
      execute: async ({ inputData }) => ({ ...inputData, order: 42 }),
    });
    const charge = createStep({
      id: 'charge',
      inputSchema: schema,
      outputSchema: schema,
      execute: async ({ inputData }) => {
        inputs.push(inputData);
        if (failures++ === 0) throw new Error('transient failure');
        return inputData;
      },
    });
    const inner = createWorkflow({ id: 'inner', inputSchema: schema, outputSchema: schema })
      .then(prepare)
      .then(charge)
      .commit();
    const outer = createWorkflow({ id: 'outer', inputSchema: schema, outputSchema: schema }).then(inner).commit();

    const storage = new MockStore();
    const mastra = new Mastra({
      logger: false,
      storage,
      pubsub: new EventEmitterPubSub(),
      workflows: { outer, inner },
    });

    await mastra.startWorkers();
    try {
      const run = await mastra.getWorkflow('outer').createRun();
      expect((await run.start({ inputData: { customer: 'c1' } })).status).toBe('failed');

      const workflowsStore = (await storage.getStore('workflows'))!;
      const innerRunsBefore = await workflowsStore.listWorkflowRuns({ workflowName: 'inner' });

      const recovered = await withTimeout(run.timeTravel({ step: ['inner', 'charge'] }));

      expect(recovered.status).toBe('success');
      expect(inputs).toEqual([
        { customer: 'c1', order: 42 },
        { customer: 'c1', order: 42 },
      ]);
      // The recorded nested run is reused rather than a new one being created.
      const innerRunsAfter = await workflowsStore.listWorkflowRuns({ workflowName: 'inner' });
      expect(innerRunsAfter.total).toBe(innerRunsBefore.total);
    } finally {
      await mastra.stopWorkers();
    }
  });

  it('settles when time travelling to a step inside a nested foreach', async () => {
    const item = z.object({ i: z.number() });
    const inputs: unknown[] = [];
    let failures = 0;

    const list = createStep({
      id: 'list',
      inputSchema: z.object({}),
      outputSchema: z.array(item),
      execute: async () => [{ i: 0 }],
    });
    const work = createStep({
      id: 'work',
      inputSchema: item,
      outputSchema: item,
      execute: async ({ inputData }) => {
        inputs.push(inputData);
        if (failures++ === 0) throw new Error('transient failure');
        return inputData;
      },
    });
    const innerf = createWorkflow({ id: 'innerf', inputSchema: z.object({}), outputSchema: z.array(item) })
      .then(list)
      .foreach(work)
      .commit();
    const outerf = createWorkflow({ id: 'outerf', inputSchema: z.object({}), outputSchema: z.array(item) })
      .then(innerf)
      .commit();

    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      pubsub: new EventEmitterPubSub(),
      workflows: { outerf, innerf },
    });

    await mastra.startWorkers();
    try {
      const run = await mastra.getWorkflow('outerf').createRun();
      expect((await run.start({ inputData: {} })).status).toBe('failed');

      const recovered = await withTimeout(run.timeTravel({ step: ['innerf', 'work'] }));

      expect(recovered.status).toBe('success');
      expect(inputs).toEqual([{ i: 0 }, { i: 0 }]);
    } finally {
      await mastra.stopWorkers();
    }
  });

  it('replays each foreach iteration of a nested workflow from its own recorded run', async () => {
    const item = z.object({ n: z.number() });
    const tagged = z.object({ n: z.number(), tag: z.string() });
    const calls: { input: { n: number; tag: string }; runId: string }[] = [];
    let failed = false;
    const prepare = createStep({
      id: 'prepare',
      inputSchema: item,
      outputSchema: tagged,
      execute: async ({ inputData }) => ({ ...inputData, tag: `t${inputData.n}` }),
    });
    const charge = createStep({
      id: 'charge',
      inputSchema: tagged,
      outputSchema: tagged,
      execute: async ({ inputData, runId }) => {
        calls.push({ input: inputData, runId });
        if (inputData.n === 0 && !failed) {
          failed = true;
          throw new Error('boom');
        }
        return inputData;
      },
    });
    const inner = createWorkflow({ id: 'inner', inputSchema: item, outputSchema: tagged })
      .then(prepare)
      .then(charge)
      .commit();
    // With concurrency, a later iteration starts last, so the step-level nestedRunId is not iteration 0's run.
    const outer = createWorkflow({ id: 'outer', inputSchema: z.array(item), outputSchema: z.array(tagged) })
      .foreach(inner, { concurrency: 3 })
      .commit();
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      pubsub: new EventEmitterPubSub(),
      workflows: { outer, inner },
    });
    await mastra.startWorkers();
    try {
      const run = await mastra.getWorkflow('outer').createRun();
      expect((await withTimeout(run.start({ inputData: [{ n: 0 }, { n: 1 }, { n: 2 }] }))).status).toBe('failed');
      const recordedRunIds = new Map(calls.map(call => [call.input.n, call.runId]));
      calls.length = 0;

      const result = await withTimeout(run.timeTravel({ step: ['inner', 'charge'] }));

      expect(result.status).toBe('success');
      // Only the failed iteration re-runs, in its own recorded child run with its recorded input.
      // Iterations that already succeeded keep their output and do not run again.
      expect(calls).toEqual([{ input: { n: 0, tag: 't0' }, runId: recordedRunIds.get(0) }]);
      expect(result.status === 'success' && result.result).toEqual([
        { n: 0, tag: 't0' },
        { n: 1, tag: 't1' },
        { n: 2, tag: 't2' },
      ]);
    } finally {
      await mastra.stopWorkers();
    }
  });

  it('reuses the recorded child of a single-item foreach when per-iteration ids are missing', async () => {
    const item = z.object({ n: z.number() });
    const tagged = z.object({ n: z.number(), tag: z.string() });
    const calls: { input: unknown; runId: string }[] = [];
    let failed = false;
    const prepare = createStep({
      id: 'prepare',
      inputSchema: item,
      outputSchema: tagged,
      execute: async ({ inputData }) => ({ ...inputData, tag: `t${inputData.n}` }),
    });
    const charge = createStep({
      id: 'charge',
      inputSchema: tagged,
      outputSchema: tagged,
      execute: async ({ inputData, runId }) => {
        calls.push({ input: inputData, runId });
        if (!failed) {
          failed = true;
          throw new Error('boom');
        }
        return inputData;
      },
    });
    const inner = createWorkflow({ id: 'inner', inputSchema: item, outputSchema: tagged })
      .then(prepare)
      .then(charge)
      .commit();
    const outer = createWorkflow({ id: 'outer', inputSchema: z.array(item), outputSchema: z.array(tagged) })
      .foreach(inner)
      .commit();
    const storage = new MockStore();
    const mastra = new Mastra({
      logger: false,
      storage,
      pubsub: new EventEmitterPubSub(),
      workflows: { outer, inner },
    });
    await mastra.startWorkers();
    try {
      const run = await mastra.getWorkflow('outer').createRun();
      expect((await withTimeout(run.start({ inputData: [{ n: 0 }] }))).status).toBe('failed');
      const recordedRunId = calls[0]!.runId;
      calls.length = 0;

      // Snapshots written before per-iteration ids existed carry only `nestedRunId`.
      const workflowsStore = (await storage.getStore('workflows'))!;
      const snapshot = (await workflowsStore.loadWorkflowSnapshot({ workflowName: 'outer', runId: run.runId }))!;
      const innerResult = snapshot.context.inner as { metadata: Record<string, unknown> };
      expect(innerResult.metadata.foreachNestedRunIds).toBeDefined();
      delete innerResult.metadata.foreachNestedRunIds;
      await workflowsStore.persistWorkflowSnapshot({ workflowName: 'outer', runId: run.runId, snapshot });

      const result = await withTimeout(run.timeTravel({ step: ['inner', 'charge'] }));

      expect(result.status).toBe('success');
      expect(calls).toEqual([{ input: { n: 0, tag: 't0' }, runId: recordedRunId }]);
    } finally {
      await mastra.stopWorkers();
    }
  });

  it('runs only item 0 in the recorded child of a single-item foreach when context adds items', async () => {
    const item = z.object({ n: z.number() });
    const tagged = z.object({ n: z.number(), tag: z.string() });
    const calls: { input: { n: number; tag: string }; runId: string }[] = [];
    let failed = false;
    const prepare = createStep({
      id: 'prepare',
      inputSchema: item,
      outputSchema: tagged,
      execute: async ({ inputData }) => ({ ...inputData, tag: `t${inputData.n}` }),
    });
    const charge = createStep({
      id: 'charge',
      inputSchema: tagged,
      outputSchema: tagged,
      execute: async ({ inputData, runId }) => {
        calls.push({ input: inputData, runId });
        if (!failed) {
          failed = true;
          throw new Error('boom');
        }
        return inputData;
      },
    });
    const inner = createWorkflow({ id: 'inner', inputSchema: item, outputSchema: tagged })
      .then(prepare)
      .then(charge)
      .commit();
    const outer = createWorkflow({ id: 'outer', inputSchema: z.array(item), outputSchema: z.array(tagged) })
      .foreach(inner, { concurrency: 3 })
      .commit();
    const storage = new MockStore();
    const mastra = new Mastra({
      logger: false,
      storage,
      pubsub: new EventEmitterPubSub(),
      workflows: { outer, inner },
    });
    await mastra.startWorkers();
    try {
      const run = await mastra.getWorkflow('outer').createRun();
      expect((await withTimeout(run.start({ inputData: [{ n: 0 }] }))).status).toBe('failed');
      const recordedRunId = calls[0]!.runId;
      calls.length = 0;

      // A legacy snapshot carries only the shared `nestedRunId`, which names item 0's child.
      const workflowsStore = (await storage.getStore('workflows'))!;
      const snapshot = (await workflowsStore.loadWorkflowSnapshot({ workflowName: 'outer', runId: run.runId }))!;
      delete (snapshot.context.inner as { metadata: Record<string, unknown> }).metadata.foreachNestedRunIds;
      await workflowsStore.persistWorkflowSnapshot({ workflowName: 'outer', runId: run.runId, snapshot });

      const result = await withTimeout(
        run.timeTravel({
          step: ['inner', 'charge'],
          context: { inner: { status: 'failed', payload: [{ n: 0 }, { n: 1 }, { n: 2 }] } } as any,
        }),
      );

      // Only item 0 replays in the recorded child. The added items get new children, which have no
      // recorded input, so the run fails instead of reporting item 0's data for every item.
      expect(calls).toEqual([{ input: { n: 0, tag: 't0' }, runId: recordedRunId }]);
      expect(result.status).toBe('failed');
    } finally {
      await mastra.stopWorkers();
    }
  });
});

describe('createTimeTravelExecutionParams', () => {
  it('carries only the nested run ids recorded in the snapshot into rebuilt step results', () => {
    const step = (id: string) =>
      createStep({ id, inputSchema: z.any(), outputSchema: z.any(), execute: async ({ inputData }) => inputData });
    const inner = createWorkflow({ id: 'inner', inputSchema: z.any(), outputSchema: z.any() })
      .then(step('charge'))
      .commit();
    const outer = createWorkflow({ id: 'outer', inputSchema: z.any(), outputSchema: z.any() })
      .then(step('first'))
      .then(inner)
      .commit();

    const now = Date.now();
    const params = createTimeTravelExecutionParams({
      steps: ['inner', 'charge'],
      graph: outer.buildExecutionGraph(),
      // Caller-supplied context must not choose which recorded nested run gets reused.
      context: {
        first: { status: 'success', payload: {}, output: {}, metadata: { nestedRunId: 'someone-elses-run' } },
        inner: {
          status: 'failed',
          payload: {},
          metadata: { nestedRunId: 'someone-elses-run', foreachNestedRunIds: { 0: 'someone-elses-run' } },
        },
      } as any,
      snapshot: {
        runId: 'run-1',
        status: 'failed',
        value: {},
        context: {
          input: {},
          first: {
            status: 'success',
            payload: {},
            output: {},
            startedAt: now,
            endedAt: now,
            metadata: { iterationCount: 2 },
          },
          inner: {
            status: 'failed',
            payload: {},
            startedAt: now,
            endedAt: now,
            metadata: {
              nestedRunId: 'child-1',
              foreachNestedRunIds: { 0: 'child-0', 1: 'child-1' },
              iterationCount: 3,
            },
          },
        } as any,
        serializedStepGraph: [],
        activePaths: [],
        activeStepsPath: {},
        suspendedPaths: {},
        resumeLabels: {},
        waitingPaths: {},
        timestamp: now,
      },
    });

    expect(params.stepResults.inner).toMatchObject({ status: 'running' });
    expect((params.stepResults.inner as any).metadata).toEqual({
      nestedRunId: 'child-1',
      foreachNestedRunIds: { 0: 'child-0', 1: 'child-1' },
    });
    expect(params.stepResults.first).not.toHaveProperty('metadata');
  });

  it.each([
    { label: 'several items', stored: [{ n: 0 }, { n: 1 }], expected: undefined },
    { label: 'one item', stored: [{ n: 0 }], expected: { nestedRunId: 'child-last' } },
  ])(
    'keeps a foreach nested run id without per-iteration ids only when the stored input has $label',
    ({ stored, expected }) => {
      const charge = createStep({
        id: 'charge',
        inputSchema: z.any(),
        outputSchema: z.any(),
        execute: async ({ inputData }) => inputData,
      });
      const inner = createWorkflow({ id: 'inner', inputSchema: z.any(), outputSchema: z.any() }).then(charge).commit();
      const outer = createWorkflow({ id: 'outer', inputSchema: z.any(), outputSchema: z.any() })
        .foreach(inner)
        .commit();

      const now = Date.now();
      const params = createTimeTravelExecutionParams({
        steps: ['inner', 'charge'],
        graph: outer.buildExecutionGraph(),
        // A caller-supplied one-item payload must not make the shared id look like item 0's.
        context: { inner: { status: 'failed', payload: [{ n: 0 }] } } as any,
        snapshot: {
          runId: 'run-1',
          status: 'failed',
          value: {},
          context: {
            input: stored,
            inner: {
              status: 'failed',
              payload: stored,
              startedAt: now,
              endedAt: now,
              metadata: { nestedRunId: 'child-last' },
            },
          } as any,
          serializedStepGraph: [],
          activePaths: [],
          activeStepsPath: {},
          suspendedPaths: {},
          resumeLabels: {},
          waitingPaths: {},
          timestamp: now,
        },
      });

      expect((params.stepResults.inner as any)?.metadata).toEqual(expected);
    },
  );
});
