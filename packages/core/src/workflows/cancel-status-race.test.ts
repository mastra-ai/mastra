import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../events/event-emitter';
import { Mastra } from '../mastra';
import { MockStore } from '../storage/mock';
import { createWorkflow } from './create';
import { createStep as createEventedStep, createWorkflow as createEventedWorkflow } from './evented';
import { createStep } from './workflow';

// Regression coverage for https://github.com/mastra-ai/mastra/issues/33033
const ID = 'cancel-status-race';
const any = z.any();

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { open, opened };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

const versions = [1, 2] as const;

describe.each(versions)('a finished run keeps its status (storage v%s)', storageVersion => {
  const options = { validateInputs: false, storageVersion };

  it('default engine: the run finishes between the check and the write of cancel()', async () => {
    const release = gate();
    const build = () =>
      createWorkflow({ id: ID, inputSchema: any, outputSchema: any, options })
        .then(
          createStep({
            id: 'step',
            inputSchema: any,
            outputSchema: any,
            execute: async () => {
              await release.opened;
              return {};
            },
          }),
        )
        .commit();
    const storage = new MockStore();
    const owner = new Mastra({ logger: false, storage, workflows: { [ID]: build() } });
    const other = new Mastra({ logger: false, storage, workflows: { [ID]: build() } });
    const store = (await storage.getStore('workflows'))!;

    const run = await owner.getWorkflow(ID).createRun();
    const started = run.start({ inputData: {} });
    await vi.waitFor(async () =>
      expect((await store.loadWorkflowSnapshot({ workflowName: ID, runId: run.runId }))?.status).toBe('running'),
    );

    const remote = await other.getWorkflow(ID).createRun({ runId: run.runId });
    const method = storageVersion === 2 ? 'updateWorkflowRunHeader' : 'updateWorkflowState';
    const original = (store[method] as any).bind(store);
    vi.spyOn(store, method as any).mockImplementation(async (args: any) => {
      if (args.opts.status === 'canceled') {
        release.open();
        await started;
      }
      return original(args);
    });
    await remote.cancel();

    expect((await started).status).toBe('success');
    expect((await store.loadWorkflowSnapshot({ workflowName: ID, runId: run.runId }))?.status).toBe('success');
    expect(remote.workflowRunStatus).toBe('success');
  });

  const setupEvented = async (build: () => any) => {
    const storage = new MockStore();
    const pubsub = new EventEmitterPubSub();
    const owner = new Mastra({ logger: false, storage, pubsub, workflows: { [ID]: build() } });
    const other = new Mastra({ logger: false, storage, pubsub, workflows: { [ID]: build() } });
    cleanups.push(() => owner.stopWorkers());
    await owner.startWorkers();
    const store = (await storage.getStore('workflows'))!;
    const status = async (runId: string) => (await store.loadWorkflowSnapshot({ workflowName: ID, runId }))?.status;
    return { owner, other, pubsub, store, status };
  };

  it('evented engine: the run finishes while cancel() publishes', async () => {
    const release = gate();
    const { owner, other, pubsub, status } = await setupEvented(() =>
      createEventedWorkflow({ id: ID, inputSchema: any, outputSchema: any, options })
        .then(
          createEventedStep({
            id: 'step',
            inputSchema: any,
            outputSchema: any,
            execute: async () => {
              await release.opened;
              return {};
            },
          }),
        )
        .commit(),
    );
    const run = await owner.getWorkflow(ID).createRun();
    const started = run.start({ inputData: {} });
    await vi.waitFor(async () => expect(await status(run.runId)).toBe('running'));

    const remote = await other.getWorkflow(ID).createRun({ runId: run.runId });
    const publish = pubsub.publish.bind(pubsub);
    vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event, ...rest) => {
      if (event.type === 'workflow.cancel') {
        release.open();
        await started;
      }
      return publish(topic, event, ...rest);
    });
    await remote.cancel();

    expect((await started).status).toBe('success');
    expect(await status(run.runId)).toBe('success');
    expect(remote.workflowRunStatus).toBe('success');
  });

  it.each(['plain', 'parallel', 'foreach'] as const)(
    'evented engine: cancel() lands before a %s suspend is stored',
    async shape => {
      const { owner, other, store, status } = await setupEvented(() => {
        const step = createEventedStep({
          id: 'step',
          inputSchema: any,
          outputSchema: any,
          execute: async ({ suspend }) => suspend({}),
        });
        const workflow = createEventedWorkflow({ id: ID, inputSchema: any, outputSchema: any, options });
        if (shape === 'plain') return workflow.then(step).commit();
        if (shape === 'foreach') return workflow.foreach(step).commit();
        const second = createEventedStep({
          id: 'second',
          inputSchema: any,
          outputSchema: any,
          execute: async () => ({}),
        });
        return workflow.parallel([step, second]).commit();
      });
      const run = await owner.getWorkflow(ID).createRun();
      const remote = await other.getWorkflow(ID).createRun({ runId: run.runId });
      const method = storageVersion === 2 ? 'updateWorkflowRunHeader' : 'updateWorkflowState';
      const original = (store[method] as any).bind(store);
      const suspendWritten = gate();
      // The handle and then the cancel processor each store `canceled`.
      const bothCanceledStored = gate();
      let canceledWrites = 0;
      let suspends = 0;
      vi.spyOn(store, method as any).mockImplementation(async (args: any) => {
        if (args.opts.status === 'canceled') {
          const result = await original(args);
          if (++canceledWrites === 2) bothCanceledStored.open();
          return result;
        }
        if (args.opts.status !== 'suspended') return original(args);
        suspends++;
        await remote.cancel();
        // Hold the suspend until the processor has stored the cancel's end, so that write can't hide a late suspend.
        await bothCanceledStored.opened;
        const result = await original(args);
        suspendWritten.open();
        return result;
      });

      const result = await run.start({ inputData: shape === 'foreach' ? [1] : {} });
      await suspendWritten.opened;

      expect(suspends).toBe(1);
      expect(result.status).toBe('canceled');
      expect(await status(run.runId)).toBe('canceled');
    },
  );
});
