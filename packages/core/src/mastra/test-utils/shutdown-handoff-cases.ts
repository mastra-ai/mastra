/**
 * What `shutdown()` does to evented runs during a rolling deploy, shared by the Redis Streams and Google Cloud
 * Pub/Sub suites. An "old" and a "new" instance are separate Mastra instances on one broker prefix and one store, the
 * way two pods are.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { PubSub } from '../../events/pubsub';
import { InMemoryStore } from '../../storage';
import { createStep, createWorkflow } from '../../workflows/evented';
import { Mastra } from '../index';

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

/** `createPubSub` returns a new connection on the broker prefix it is given. */
export function shutdownHandoffCases(createPubSub: (prefix: string) => PubSub) {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  /** Only the old instance runs the scheduler, so a schedule that fires is always claimed there. */
  function deploy() {
    const id = `shutdown-handoff-${randomUUID()}`;
    const one = deferred();
    const two = deferred();
    const executed: string[] = [];
    const storage = new InMemoryStore();
    const instance = (name: string, scheduler?: { enabled: false }) => {
      const pubsub = createPubSub(id);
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
    const startRunOnOld = async ({ alone = false } = {}) => {
      await old.mastra.startWorkers();
      const run = await old.mastra.getWorkflow('workflow').createRun();
      const result = run.start({ inputData: {} });
      await vi.waitFor(() => expect(executed).toEqual(['old:one']), { timeout: 10_000 });
      if (!alone) await next.mastra.startWorkers();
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
      const shutdown = old.mastra.shutdown({ drainTimeout: 20_000 });
      await vi.waitFor(() => expect(readerClosed).toBe(true), { timeout: 5_000 });
      return { shutdown };
    };

    const takesWorkflowEvents = () => old.mastra.getWorkerConfig().orchestration.enabled;

    return { old, next, storage, executed, one, two, startRunOnOld, shutDownOld, takesWorkflowEvents };
  }

  describe('shutdown() during a rolling deploy', { timeout: 60_000 }, () => {
    // An instance that kept reading `workflows` until its drain window ended took the run's next steps, and
    // whichever was in flight at the deadline was cut and ran again (COR-1691).
    it('finishes the step in flight once and leaves the rest of the run to the other instance', async () => {
      const { old, executed, one, two, startRunOnOld, shutDownOld, takesWorkflowEvents } = deploy();
      const { result } = await startRunOnOld();
      const { shutdown } = await shutDownOld();
      one.resolve();
      await vi.waitFor(() => expect(executed).toEqual(['old:one', 'new:two']), { timeout: 10_000 });
      await vi.waitFor(() => expect(takesWorkflowEvents()).toBe(false), { timeout: 5_000 });

      // An instance that is shutting down starts no workers: neither the lazy start a new evented agent run or a
      // background task triggers, nor an explicit one.
      await old.mastra.__ensureExecutionWorkersStarted();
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

      // Released first: Google Cloud Pub/Sub delivers workflow events in order, so it can hold the fire back behind
      // the step in flight. Where the fire goes is already decided by the tick.
      one.resolve();
      two.resolve();
      await vi.waitFor(() => expect(executed).toContain('new:nightly'), { timeout: 30_000 });
      await expect(result).resolves.toMatchObject({ status: 'success' });
      await shutdown;
      expect(executed.filter(entry => entry.endsWith(':nightly'))).toEqual(['new:nightly']);
    });

    // The opt-out. With nobody else consuming, an instance that stopped reading would leave its run waiting for
    // the next boot.
    it("keeps taking the run's steps until the run ends with drain: 'run'", async () => {
      const { old, executed, one, two, startRunOnOld } = deploy();
      const { result } = await startRunOnOld({ alone: true });
      const shutdown = old.mastra.shutdown({ drain: 'run', drainTimeout: 20_000 });
      one.resolve();
      two.resolve();

      await expect(result).resolves.toMatchObject({ status: 'success' });
      await shutdown;
      expect(executed).toEqual(STEPS.map(stepId => `old:${stepId}`));
    });
  });
}
