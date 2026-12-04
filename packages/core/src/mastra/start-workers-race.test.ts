import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../events/event-emitter';
import type { PubSubDeliveryMode } from '../events/pubsub';
import type { EventCallback, SubscribeOptions } from '../events/types';
import { MockStore } from '../storage/mock';
import { ORCHESTRATION_GROUP } from '../worker/workers/orchestration-worker';
import { createStep, createWorkflow } from '../workflows/evented';
import { Mastra } from '.';

class GatedPubSub extends EventEmitterPubSub {
  readonly entered = Promise.withResolvers<void>();
  readonly gate = Promise.withResolvers<void>();
  readonly subscriptions = new Map<EventCallback, string | undefined>();

  constructor(private readonly modes: ReadonlyArray<PubSubDeliveryMode> = ['pull', 'push']) {
    super();
  }

  override get supportedModes(): ReadonlyArray<PubSubDeliveryMode> {
    return this.modes;
  }

  override async subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions): Promise<void> {
    if (topic === 'workflows') {
      this.entered.resolve();
      await this.gate.promise;
    }
    await super.subscribe(topic, cb, options);
    if (topic === 'workflows') this.subscriptions.set(cb, options?.group);
  }

  override async unsubscribe(topic: string, cb: EventCallback): Promise<void> {
    await super.unsubscribe(topic, cb);
    if (topic === 'workflows') this.subscriptions.delete(cb);
  }
}

describe('explicit and lazy worker startup (#29085)', () => {
  it.each(['explicit', 'lazy'] as const)('shares the pull subscription when %s starts first', async first => {
    const pubsub = new GatedPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), pubsub });
    const explicit = () => mastra.startWorkers();
    const lazy = () => mastra.__ensureExecutionWorkersStarted();
    const starts = [(first === 'explicit' ? explicit : lazy)()];
    try {
      await pubsub.entered.promise;
      starts.push((first === 'explicit' ? lazy : explicit)());
      // Let the second caller reach startup while the first broker call is gated.
      await setImmediate();
      pubsub.gate.resolve();
      await Promise.all(starts);
      expect([...pubsub.subscriptions.values()]).toEqual([ORCHESTRATION_GROUP]);
      await mastra.stopWorkers();
      expect(pubsub.subscriptions.size).toBe(0);
    } finally {
      pubsub.gate.resolve();
      await Promise.allSettled(starts);
      await mastra.shutdown();
    }
  });

  it('shares the grouped push subscription and executes a workflow step once', async () => {
    const pubsub = new GatedPubSub(['push']);
    const execute = vi.fn(async () => ({ n: 1 }));
    const inputSchema = z.object({});
    const outputSchema = z.object({ n: z.number() });
    const countingWorkflow = createWorkflow({ id: 'counting-workflow', inputSchema, outputSchema })
      .then(createStep({ id: 'count', inputSchema, outputSchema, execute }))
      .commit();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), pubsub, workflows: { countingWorkflow } });
    const starts = [mastra.startWorkers()];
    try {
      await pubsub.entered.promise;
      starts.push(mastra.__ensureExecutionWorkersStarted());
      await setImmediate();
      pubsub.gate.resolve();
      await Promise.all(starts);
      expect([...pubsub.subscriptions.values()]).toEqual([ORCHESTRATION_GROUP]);

      const run = await mastra.getWorkflow('countingWorkflow').createRun();
      const result = await run.start({ inputData: {} });
      expect(result.status).toBe('success');
      expect(execute).toHaveBeenCalledTimes(1);
      await mastra.stopWorkers();
      expect(pubsub.subscriptions.size).toBe(0);
    } finally {
      pubsub.gate.resolve();
      await Promise.allSettled(starts);
      await mastra.shutdown();
    }
  });

  it('leaves no subscription when stopped during a named orchestration start and can restart', async () => {
    const pubsub = new GatedPubSub();
    const mastra = new Mastra({ logger: false, storage: new MockStore(), pubsub });
    const pending = [mastra.startWorkers('orchestration')];
    try {
      await pubsub.entered.promise;
      pending.push(mastra.stopWorkers());
      // The broker stays blocked for a turn in which unfenced teardown can finish.
      await setImmediate();
      pubsub.gate.resolve();
      await Promise.all(pending);
      expect(pubsub.subscriptions.size).toBe(0);

      await mastra.startWorkers('orchestration');
      expect([...pubsub.subscriptions.values()]).toEqual([ORCHESTRATION_GROUP]);
      await mastra.stopWorkers();
      expect(pubsub.subscriptions.size).toBe(0);
    } finally {
      pubsub.gate.resolve();
      await Promise.allSettled(pending);
      await mastra.shutdown();
    }
  });
});
