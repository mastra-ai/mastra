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
});
