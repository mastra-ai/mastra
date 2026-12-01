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

/** Six steps in a row. A step with a gate waits for it. Every execution is recorded as `<instance>:<step>`. */
function makeWorkflow(id: string, instance: string, gates: Record<string, Promise<void>>, executed: string[]) {
  const workflow = createWorkflow({ id, inputSchema: z.object({}), outputSchema: z.object({}) });
  for (const stepId of STEPS) {
    workflow.then(
      createStep({
        id: stepId,
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        execute: async () => {
          executed.push(`${instance}:${stepId}`);
          await gates[stepId];
          return {};
        },
      }),
    );
  }
  return workflow.commit();
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

describe("shutdown({ drain: 'step' }) during a rolling deploy", () => {
  // Without it the old instance keeps reading `workflows` until its drain window ends, takes the
  // run's next steps, and whichever is in flight at the deadline is cut and runs again (COR-1691).
  it('finishes the step in flight once and leaves the rest of the run to the other instance', async () => {
    const id = `drain-step-${randomUUID()}`;
    const one = deferred();
    const two = deferred();
    const executed: string[] = [];
    const storage = new InMemoryStore();
    const instance = (name: string) => {
      const pubsub = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix: id, blockMs: 50 });
      const mastra = new Mastra({
        workflows: { workflow: makeWorkflow(id, name, { one: one.promise, two: two.promise }, executed) },
        storage,
        pubsub,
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
    const next = instance('new');
    const takesWorkflowEvents = () => old.mastra.getWorkerConfig().orchestration.enabled;

    // Only the old instance consumes, so the first step starts there.
    await old.mastra.startWorkers();
    const run = await old.mastra.getWorkflow('workflow').createRun();
    const result = run.start({ inputData: {} });
    await vi.waitFor(() => expect(executed).toEqual(['old:one']), { timeout: 10_000 });
    await next.mastra.startWorkers();

    // A read the old instance issued before it stopped can still hand it one more batch, so the
    // first step is released only once its reader is closed.
    let readerClosed = false;
    const { unsubscribe } = old.pubsub;
    old.pubsub.unsubscribe = async (topic, cb) => {
      await unsubscribe.call(old.pubsub, topic, cb);
      if (topic === 'workflows') readerClosed = true;
    };

    const shutdown = old.mastra.shutdown({ drain: 'step', drainTimeout: 20_000 });
    await vi.waitFor(() => expect(readerClosed).toBe(true), { timeout: 5_000 });
    one.resolve();
    await vi.waitFor(() => expect(executed).toEqual(['old:one', 'new:two']), { timeout: 10_000 });
    await vi.waitFor(() => expect(takesWorkflowEvents()).toBe(false), { timeout: 5_000 });

    // What a new evented agent run or a background task does on the old instance while it still
    // waits for its run to finish elsewhere.
    await old.mastra.__ensureExecutionWorkersStarted();
    expect(takesWorkflowEvents()).toBe(false);
    // A boot that was still starting workers when the instance was told to shut down.
    await old.mastra.startWorkers();
    expect(takesWorkflowEvents()).toBe(false);

    two.resolve();
    await expect(result).resolves.toMatchObject({ status: 'success' });
    await shutdown;

    expect(executed).toEqual(STEPS.map((stepId, index) => `${index === 0 ? 'old' : 'new'}:${stepId}`));
  });
});
