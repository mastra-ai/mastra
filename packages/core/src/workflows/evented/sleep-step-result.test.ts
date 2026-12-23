import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockStore } from '../../storage/mock';
import { createStep, createWorkflow } from './index';

describe.each([1, 2] as const)('evented sleep completion (storage v%i)', storageVersion => {
  describe.each(['sleep', 'sleepUntil'] as const)('%s', timer => {
    it.each([true, false])('replays recorded input with emitStepEvents=%s (#30008)', async emitStepEvents => {
      const { workflow, run, snapshot } = await setup({ emitStepEvents, replay: true });
      await workflow.startWorkers();
      try {
        expect((await run.start({ inputData: { value: 'order' } })).status).toBe('failed');
        const saved = (await snapshot())?.context.wait;
        const input = { value: 'prepared order' };
        expect(await run.timeTravel({ step: 'after' })).toMatchObject({ status: 'success', result: input });
        expect(saved).toMatchObject({
          status: 'success',
          payload: input,
          output: input,
          startedAt: expect.any(Number),
          endedAt: expect.any(Number),
        });
      } finally {
        await workflow.stopWorkers();
      }
    });

    it.each(['read', 'write', 'exhausted write'] as const)('handles a %s fault at completion', async fault => {
      const { workflow, run, store, pubsub, after } = await setup();
      let completing = false;
      let failures = 0;
      const reject = (operation: 'read' | 'write') => {
        if (
          completing &&
          (fault === operation || (fault === 'exhausted write' && operation === 'write')) &&
          (failures === 0 || fault === 'exhausted write')
        ) {
          failures++;
          throw new Error(`sleep completion ${operation} failed`);
        }
      };
      const publish = pubsub.publish.bind(pubsub);
      vi.spyOn(pubsub, 'publish').mockImplementation((topic, event, options) => {
        if (event.type === 'workflow.step.end' && event.data.executionPath[0] === 0) completing = true;
        return publish(topic, event, options);
      });
      if (storageVersion === 1) {
        const load = store.loadWorkflowSnapshot.bind(store);
        vi.spyOn(store, 'loadWorkflowSnapshot').mockImplementation(async params => {
          reject('read');
          return load(params);
        });
        const write = store.updateWorkflowResults.bind(store);
        vi.spyOn(store, 'updateWorkflowResults').mockImplementation(async params => {
          if (params.stepId === 'wait' && params.result.status === 'success') reject('write');
          return write(params);
        });
      } else {
        const load = store.loadWorkflowRun.bind(store);
        vi.spyOn(store, 'loadWorkflowRun').mockImplementation(async params => {
          reject('read');
          return load(params);
        });
        const append = store.appendWorkflowRunEntries.bind(store);
        vi.spyOn(store, 'appendWorkflowRunEntries').mockImplementation(async params => {
          if (params.steps.wait?.status === 'success') reject('write');
          return append(params);
        });
      }
      await workflow.startWorkers();
      try {
        const input = { value: 'order' };
        const result = await run.start({ inputData: input });
        if (fault === 'exhausted write') {
          expect(result.status).toBe('failed');
          expect(after).not.toHaveBeenCalled();
          expect(failures).toBe(3);
        } else {
          expect(result).toMatchObject({ status: 'success', result: input });
          expect(after).toHaveBeenCalledExactlyOnceWith(input);
          expect(failures).toBe(1);
        }
      } finally {
        await workflow.stopWorkers();
      }
    });

    it('returns a successful run when the final sleep handoff has to be retried', async () => {
      const { workflow, run, pubsub } = await setup({ terminalSleep: true });
      const publish = pubsub.publish.bind(pubsub);
      let rejectedHandoff = false;
      vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event, options) => {
        if (topic === 'workflows' && event.type === 'workflow.end' && !rejectedHandoff) {
          rejectedHandoff = true;
          throw new Error('transient failure publishing the stored run end');
        }
        return publish(topic, event, options);
      });
      await workflow.startWorkers();
      try {
        const input = { value: 'order' };
        const execution = run.start({ inputData: input });
        let result: Awaited<typeof execution> | undefined;
        void execution.then(
          value => (result = value),
          () => {},
        );
        await vi.waitFor(() => expect(result).toMatchObject({ status: 'success', result: input }));
        expect(rejectedHandoff).toBe(true);
      } finally {
        await workflow.stopWorkers();
      }
    });

    it.each([
      ['retries a transient failure publishing the timer completion', 1, 'success'],
      ['fails the run when the timer completion can never be published', Infinity, 'failed'],
    ] as const)('%s', async (_name, rejections, status) => {
      const { workflow, run, pubsub, after } = await setup();
      const publish = pubsub.publish.bind(pubsub);
      let rejected = 0;
      vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event, options) => {
        if (topic === 'workflows' && event.type === 'workflow.step.end' && event.data.executionPath[0] === 0) {
          if (rejected < rejections) {
            rejected++;
            throw new Error('pubsub unavailable');
          }
        }
        return publish(topic, event, options);
      });
      await workflow.startWorkers();
      try {
        const input = { value: 'order' };
        const result = await run.start({ inputData: input });
        expect(result.status).toBe(status);
        if (status === 'success') {
          expect(result).toMatchObject({ result: input });
          expect(rejected).toBe(1);
        } else {
          expect(after).not.toHaveBeenCalled();
          expect(rejected).toBe(3);
        }
      } finally {
        await workflow.stopWorkers();
      }
    });

    it('does not advance a run canceled before timer completion is delivered', async () => {
      const { workflow, run, pubsub, snapshot, after, store } = await setup();
      const fired = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const dispatched = Promise.withResolvers<void>();
      let completing = false;
      const publish = pubsub.publish.bind(pubsub);
      vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event, options) => {
        if (event.type === 'workflow.step.end') {
          fired.resolve();
          await release.promise;
          completing = true;
        }
        return publish(topic, event, options);
      });
      const load = store.loadWorkflowSnapshot.bind(store);
      vi.spyOn(store, 'loadWorkflowSnapshot').mockImplementation(async params => {
        const result = await load(params);
        if (completing) dispatched.resolve();
        return result;
      });
      const loadRun = store.loadWorkflowRun.bind(store);
      vi.spyOn(store, 'loadWorkflowRun').mockImplementation(async params => {
        const result = await loadRun(params);
        if (completing) dispatched.resolve();
        return result;
      });
      await workflow.startWorkers();
      try {
        const execution = run.start({ inputData: { value: 'order' } });
        await fired.promise;
        await run.cancel();
        expect((await execution).status).toBe('canceled');
        release.resolve();
        await dispatched.promise;
        expect(await snapshot()).toMatchObject({ status: 'canceled', context: { wait: { status: 'waiting' } } });
        expect(after).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await workflow.stopWorkers();
      }
    });

    async function setup({ emitStepEvents = true, replay = false, terminalSleep = false } = {}) {
      const schema = z.object({ value: z.string() }).partial();
      const after = vi.fn((input: z.infer<typeof schema>) => input);
      const definition = createWorkflow({
        id: 'sleep-completion',
        inputSchema: schema,
        outputSchema: schema,
        retryConfig: { attempts: 0 },
        options: { storageVersion, emitStepEvents },
      });
      if (replay)
        definition.then(
          createStep({
            id: 'prepare',
            inputSchema: schema,
            outputSchema: schema,
            execute: async ({ inputData }) => ({ value: `prepared ${inputData.value}` }),
          }),
        );
      const waiting =
        timer === 'sleep'
          ? definition.sleep(1, { id: 'wait' })
          : definition.sleepUntil(() => new Date(Date.now() + 1), { id: 'wait' });
      if (!terminalSleep) {
        waiting.then(
          createStep({
            id: 'after',
            inputSchema: schema,
            outputSchema: schema,
            execute: async ({ inputData }) => {
              const output = after(inputData);
              if (replay && after.mock.calls.length === 1) throw new Error('transient successor error');
              return output;
            },
          }),
        );
      }
      const committed = waiting.commit();
      const storage = new MockStore();
      const pubsub = new EventEmitterPubSub();
      const workflow = new Mastra({ storage, pubsub, logger: false, workflows: { [committed.id]: committed } });
      const run = await committed.createRun();
      const store = (await storage.getStore('workflows'))!;
      const snapshot = () => store.loadWorkflowSnapshot({ workflowName: committed.id, runId: run.runId });
      return { workflow, run, store, pubsub, snapshot, after };
    }
  });
});
