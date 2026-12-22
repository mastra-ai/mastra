import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockStore } from '../../storage/mock';
import { createStep as createDefaultStep, createWorkflow as createDefaultWorkflow } from '../index';
import { createStep, createWorkflow } from './index';

// Issue #34090: the evented foreach used `null` output slots to mean "still running", so an
// iteration that returned null or undefined was never counted as finished and the run hung.
describe('evented foreach with null/undefined iteration output (#34090)', () => {
  let mastra: Mastra | undefined;

  afterEach(async () => {
    await mastra?.stopWorkers();
    mastra = undefined;
  });

  const build = (engine: 'default' | 'evented', concurrency: number, storageVersion?: 2) => {
    const make: any =
      engine === 'evented'
        ? { createStep, createWorkflow }
        : { createStep: createDefaultStep, createWorkflow: createDefaultWorkflow };
    const list = make.createStep({
      id: 'list',
      inputSchema: z.object({}),
      outputSchema: z.array(z.number()),
      execute: async () => [1, 2, 3, 4],
    });
    const lookup = make.createStep({
      id: 'lookup',
      inputSchema: z.number(),
      outputSchema: z.any(),
      execute: async ({ inputData }: { inputData: number }) =>
        inputData === 2 ? null : inputData === 3 ? undefined : inputData * 10,
    });
    const workflowId = `foreach-null-${engine}-${concurrency}-${storageVersion ?? 1}`;
    const workflow = make
      .createWorkflow({
        id: workflowId,
        inputSchema: z.object({}),
        outputSchema: z.any(),
        ...(storageVersion ? { options: { storageVersion } } : {}),
      })
      .then(list)
      .foreach(lookup, { concurrency })
      .commit();
    mastra = new Mastra({
      workflows: { [workflowId]: workflow },
      storage: new MockStore(),
      pubsub: new EventEmitterPubSub(),
      logger: false,
    });
    return workflow;
  };

  const runOnce = async (engine: 'default' | 'evented', concurrency: number, storageVersion?: 2) => {
    const workflow = build(engine, concurrency, storageVersion);
    await mastra!.startWorkers();
    const run = await workflow.createRun();
    const result = await Promise.race([
      run.start({ inputData: {} }),
      new Promise(resolve => setTimeout(() => resolve({ status: 'hung' }), 3000)),
    ]);
    const stored = await workflow.getWorkflowRunById(run.runId);
    await mastra!.stopWorkers();
    mastra = undefined;
    return { result: result as any, stored };
  };

  for (const concurrency of [1, 2, 4]) {
    for (const storageVersion of [undefined, 2] as const) {
      it(`completes like the default engine (concurrency ${concurrency}, storage v${storageVersion ?? 1})`, async () => {
        const expected = await runOnce('default', concurrency);
        expect(expected.result.status).toBe('success');

        const actual = await runOnce('evented', concurrency, storageVersion);
        expect(actual.result.status).toBe('success');
        expect(actual.result.result).toEqual(expected.result.result);
        expect(actual.result.result).toEqual([10, null, undefined, 40]);
        expect(actual.result.result[1]).toBeNull();
        expect(actual.result.result[2]).toBeUndefined();
        expect(actual.stored?.status).toBe('success');
        expect(actual.stored?.steps.lookup?.output).toEqual(expected.stored?.steps.lookup?.output);
      });
    }
  }
  // The completed-null marker is engine bookkeeping: it must not reach a run read back from
  // storage when the foreach ends in any other state either.
  const MARKER = '__mastra_foreach_completed_null__';
  const buildEnding = (ending: 'fail' | 'suspend', concurrency: number) => {
    const list = createStep({
      id: 'list',
      inputSchema: z.object({}),
      outputSchema: z.array(z.number()),
      execute: async () => [1, 2, 3, 4],
    });
    const lookup = createStep({
      id: 'lookup',
      inputSchema: z.number(),
      outputSchema: z.any(),
      resumeSchema: z.object({ value: z.number() }),
      execute: async ({ inputData, resumeData, suspend }) => {
        if (inputData === 2) return null;
        if (inputData === 3) return undefined;
        if (inputData === 4) {
          if (ending === 'fail') throw new Error('item 4 failed');
          if (!resumeData) return suspend({});
          return resumeData.value;
        }
        return inputData * 10;
      },
    });
    const workflow = createWorkflow({
      id: `foreach-null-${ending}-${concurrency}`,
      inputSchema: z.object({}),
      outputSchema: z.any(),
    })
      .then(list)
      .foreach(lookup, { concurrency })
      .commit();
    const storage = new MockStore();
    mastra = new Mastra({
      workflows: { [workflow.id]: workflow },
      storage,
      pubsub: new EventEmitterPubSub(),
      logger: false,
    });
    return { workflow, storage };
  };

  for (const concurrency of [1, 4]) {
    it(`keeps the marker out of a failed foreach read back from storage (concurrency ${concurrency})`, async () => {
      const { workflow, storage } = buildEnding('fail', concurrency);
      await mastra!.startWorkers();
      const run = await workflow.createRun();
      const result: any = await Promise.race([
        run.start({ inputData: {} }),
        new Promise(resolve => setTimeout(() => resolve({ status: 'hung' }), 3000)),
      ]);
      expect(result.status).toBe('failed');
      // Let iterations still settling after the failure land before reading back.
      await new Promise(resolve => setTimeout(resolve, 200));
      const stored = await workflow.getWorkflowRunById(run.runId);
      expect(stored?.status).toBe('failed');
      expect(JSON.stringify(stored)).not.toContain(MARKER);
      expect(JSON.stringify(result)).not.toContain(MARKER);
      const snapshot = await (await storage.getStore('workflows'))!.loadWorkflowSnapshot({
        workflowName: workflow.id,
        runId: run.runId,
      });
      expect(JSON.stringify(snapshot)).not.toContain(MARKER);
    });

    it(`keeps the marker out of a suspended foreach read back from storage, then resumes (concurrency ${concurrency})`, async () => {
      const { workflow } = buildEnding('suspend', concurrency);
      await mastra!.startWorkers();
      const run = await workflow.createRun();
      const result: any = await Promise.race([
        run.start({ inputData: {} }),
        new Promise(resolve => setTimeout(() => resolve({ status: 'hung' }), 3000)),
      ]);
      expect(result.status).toBe('suspended');
      expect(JSON.stringify(result)).not.toContain(MARKER);
      const stored = await workflow.getWorkflowRunById(run.runId);
      expect(stored?.status).toBe('suspended');
      expect(JSON.stringify(stored)).not.toContain(MARKER);

      const resumed: any = await Promise.race([
        run.resume({ step: 'lookup', resumeData: { value: 40 }, forEachIndex: 3 }),
        new Promise(resolve => setTimeout(() => resolve({ status: 'hung' }), 3000)),
      ]);
      expect(resumed.status).toBe('success');
      expect(resumed.result).toEqual([10, null, undefined, 40]);
      const final = await workflow.getWorkflowRunById(run.runId);
      expect(final?.status).toBe('success');
      expect(JSON.stringify(final)).not.toContain(MARKER);
    });
  }
  // Only a foreach's output slots carry markers; any other step output is user data and reads back as stored.
  const readBackSingleStep = async (id: string, output: unknown) => {
    const step = createStep({
      id: 'emit',
      inputSchema: z.object({}),
      outputSchema: z.any(),
      execute: async () => output,
    });
    const workflow = createWorkflow({ id, inputSchema: z.object({}), outputSchema: z.any() })
      .then(step)
      .commit();
    mastra = new Mastra({
      workflows: { [id]: workflow },
      storage: new MockStore(),
      pubsub: new EventEmitterPubSub(),
      logger: false,
    });
    await mastra.startWorkers();
    const run = await workflow.createRun();
    const result: any = await run.start({ inputData: {} });
    expect(result.status).toBe('success');
    return (await workflow.getWorkflowRunById(run.runId)) as any;
  };

  it('reads back a non-foreach step output that nests a marker-shaped object unchanged', async () => {
    const output = { wrapped: { [MARKER]: 'null' }, list: [{ [MARKER]: 'undefined' }] };
    const stored = await readBackSingleStep('nested-marker-shaped', output);
    expect(stored.steps.emit.output).toEqual({ wrapped: { [MARKER]: 'null' }, list: [{ [MARKER]: 'undefined' }] });
  });

  it('reads back a step output with a circular reference without crashing', async () => {
    const output: Record<string, unknown> = { name: 'loop' };
    output.self = output;
    const stored = await readBackSingleStep('circular-output', output);
    expect(stored.steps.emit.output.name).toBe('loop');
    expect(stored.steps.emit.output.self).toBe(stored.steps.emit.output.self.self);
  });
});
