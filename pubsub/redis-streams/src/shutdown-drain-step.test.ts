import { randomUUID } from 'node:crypto';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createStep, createWorkflow } from '@mastra/core/workflows/evented';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

const STEPS = ['one', 'two', 'three', 'four', 'five', 'six'];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}

function recordingStep(id: string, instance: string, executed: string[], gate?: Promise<void>) {
  return createStep({
    id,
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    execute: async () => {
      executed.push(`${instance}:${id}`);
      await gate;
      return {};
    },
  });
}

/** Six steps in a row. A step with a gate waits for it. Every execution is recorded as `<instance>:<step>`. */
function makeWorkflow(id: string, instance: string, gates: Record<string, Promise<void>>, executed: string[]) {
  const workflow = createWorkflow({ id, inputSchema: z.object({}), outputSchema: z.object({}) });
  for (const stepId of STEPS) workflow.then(recordingStep(stepId, instance, executed, gates[stepId]));
  return workflow.commit();
}

/** One step on a schedule that is never due by itself; a test makes it due. */
function makeNightly(instance: string, executed: string[]) {
  return createWorkflow({
    id: 'nightly',
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    schedule: { cron: '0 0 1 1 *', inputData: {} },
  })
    .then(recordingStep('nightly', instance, executed))
    .commit();
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

/**
 * An "old" and a "new" instance of one app on one Redis Streams prefix and one store. Only the old one runs the
 * scheduler, so a schedule that fires is always claimed there.
 */
function deploy() {
  const id = `drain-step-${randomUUID()}`;
  const one = deferred();
  const two = deferred();
  const executed: string[] = [];
  const storage = new InMemoryStore();
  const instance = (name: string, scheduler?: { enabled: false }) => {
    const pubsub = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix: id, blockMs: 50 });
    const mastra = new Mastra({
      workflows: {
        workflow: makeWorkflow(id, name, { one: one.promise, two: two.promise }, executed),
        nightly: makeNightly(name, executed),
      },
      storage,
      pubsub,
      scheduler,
      notifications: { dispatch: { enabled: false } },
      logger: false,
    });
    cleanups.push(async () => {
      one.resolve();
      two.resolve();
      await mastra.shutdown({ drainTimeout: 0 });
    });
    return { mastra, pubsub };
  };
  const old = instance('old');
  const next = instance('new', { enabled: false });

  /** Starts a run whose first step is in flight on the old instance, then brings the new instance up. */
  const startRunOnOld = async () => {
    await old.mastra.startWorkers();
    const run = await old.mastra.getWorkflow('workflow').createRun();
    const result = run.start({ inputData: {} });
    await vi.waitFor(() => expect(executed).toEqual(['old:one']), { timeout: 10_000 });
    await next.mastra.startWorkers();
    return { result };
  };

  /**
   * Begins the old instance's shutdown and resolves once it stopped reading `workflows`. A read it issued before
   * that can still hand it one more batch, so tests release the first step only after this resolves.
   */
  const shutDownOld = async () => {
    let readerClosed = false;
    const { unsubscribe } = old.pubsub;
    old.pubsub.unsubscribe = async (topic, cb) => {
      await unsubscribe.call(old.pubsub, topic, cb);
      if (topic === 'workflows') readerClosed = true;
    };
    const shutdown = old.mastra.shutdown({ drain: 'step', drainTimeout: 20_000 });
    await vi.waitFor(() => expect(readerClosed).toBe(true), { timeout: 5_000 });
    return { shutdown };
  };

  const takesWorkflowEvents = () => old.mastra.getWorkerConfig().orchestration.enabled;

  return { old, next, storage, executed, one, two, startRunOnOld, shutDownOld, takesWorkflowEvents };
}

describe("shutdown({ drain: 'step' }) during a rolling deploy", () => {
  // Without it the old instance keeps reading `workflows` until its drain window ends, takes the
  // run's next steps, and whichever is in flight at the deadline is cut and runs again (COR-1691).
  it('finishes the step in flight once and leaves the rest of the run to the other instance', async () => {
    const { old, executed, one, two, startRunOnOld, shutDownOld, takesWorkflowEvents } = deploy();
    const { result } = await startRunOnOld();
    const { shutdown } = await shutDownOld();
    one.resolve();
    await vi.waitFor(() => expect(executed).toEqual(['old:one', 'new:two']), { timeout: 10_000 });
    await vi.waitFor(() => expect(takesWorkflowEvents()).toBe(false), { timeout: 5_000 });

    // What a new evented agent run or a background task does on the old instance while it still
    // waits for its run to finish elsewhere.
    await old.mastra.__ensureExecutionWorkersStarted();
    expect(takesWorkflowEvents()).toBe(false);
    // A boot that was still loading when the instance was told to shut down.
    await old.mastra.startWorkers();
    expect(takesWorkflowEvents()).toBe(false);

    two.resolve();
    await expect(result).resolves.toMatchObject({ status: 'success' });
    await shutdown;

    expect(executed).toEqual(STEPS.map((stepId, index) => `${index === 0 ? 'old' : 'new'}:${stepId}`));
  });

  // The old instance's worker reports running until its step in flight ends, although it already unsubscribed. A
  // fire kept local to the old instance in that window reached nobody, and the scheduled run never started.
  it('starts a schedule that fires while the old instance finishes its step on the other instance', async () => {
    const { old, storage, executed, one, two, startRunOnOld, shutDownOld, takesWorkflowEvents } = deploy();
    const { result } = await startRunOnOld();
    await vi.waitFor(() => expect(old.mastra.scheduler?.isRunning).toBe(true));
    const { shutdown } = await shutDownOld();
    // Still finishing its first step.
    expect(takesWorkflowEvents()).toBe(true);

    const schedules = (await storage.getStore('schedules'))!;
    await schedules.updateSchedule('wf_nightly', { nextFireAt: Date.now() - 5_000 });
    await old.mastra.scheduler!.tick();
    await vi.waitFor(() => expect(executed).toContain('new:nightly'), { timeout: 10_000 });

    one.resolve();
    two.resolve();
    await expect(result).resolves.toMatchObject({ status: 'success' });
    await shutdown;
    expect(executed.filter(entry => entry.endsWith(':nightly'))).toEqual(['new:nightly']);
  });

  it('stops a worker that was still starting when shutdown began', async () => {
    const { old, takesWorkflowEvents } = deploy();
    const subscribing = deferred();
    const proceed = deferred();
    const { subscribe } = old.pubsub;
    old.pubsub.subscribe = async (topic, cb, options) => {
      if (topic === 'workflows' && options?.group) {
        subscribing.resolve();
        await proceed.promise;
      }
      return subscribe.call(old.pubsub, topic, cb, options);
    };

    const start = old.mastra.startWorkers();
    await subscribing.promise;
    const shutdown = old.mastra.shutdown({ drain: 'step', drainTimeout: 20_000 });
    proceed.resolve();

    await expect(start).resolves.toBeUndefined();
    await shutdown;
    expect(takesWorkflowEvents()).toBe(false);
  });
});
