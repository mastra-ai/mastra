import { randomUUID } from 'node:crypto';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { OrchestrationWorker } from '@mastra/core/worker';
import type { OrchestrationWorkerConfig } from '@mastra/core/worker';
import { createStep, createWorkflow } from '@mastra/core/workflows/evented';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ValkeyStreamsPubSub } from './index';

it.each([false, true])(
  'redelivers the original terminal event with backoff (localOnly=%s)',
  async localOnly => {
    const pubsub = new ValkeyStreamsPubSub({
      url: process.env.VALKEY_URL ?? 'valkey://localhost:6381',
      keyPrefix: randomUUID(),
      blockMs: 50,
    });
    const publish = pubsub.publish.bind(pubsub);
    vi.spyOn(pubsub, 'publish').mockImplementation((topic, event, options) =>
      publish(
        topic,
        event,
        localOnly && topic === 'workflows' && event.type === 'workflow.end' ? { localOnly } : options,
      ),
    );
    const execute = vi.fn(async () => 'done');
    const workflow = createWorkflow({ id: 'terminal', inputSchema: z.string(), outputSchema: z.string() })
      .then(createStep({ id: 'finish', inputSchema: z.string(), outputSchema: z.string(), execute }))
      .commit();
    const deliveries: number[] = [];
    const onWorkflowTerminal = vi.fn<NonNullable<OrchestrationWorkerConfig['onWorkflowTerminal']>>(async () => {
      deliveries.push(performance.now());
      if (deliveries.length <= 7) throw new Error('receipt store unavailable');
    });
    const mastra = new Mastra({
      workflows: { workflow },
      storage: new InMemoryStore(),
      pubsub,
      workers: [new OrchestrationWorker({ onWorkflowTerminal })],
      logger: false,
    });
    try {
      await mastra.startWorkers();
      const run = await mastra.getWorkflow('workflow').createRun();
      const result = run.start({ inputData: 'start' });
      await vi.waitFor(() => expect(onWorkflowTerminal).toHaveBeenCalledTimes(8), { timeout: 8_000 });
      for (const [index, previous] of deliveries.slice(0, -1).entries()) {
        const delay = Math.min(1_000, 50 * 2 ** index);
        expect(deliveries[index + 1]! - previous).toBeGreaterThanOrEqual(delay * 0.75 - 5);
      }
      expect(await result).toMatchObject({ status: 'success', result: 'done' });
      expect(execute).toHaveBeenCalledTimes(1);
      for (const [event] of onWorkflowTerminal.mock.calls) {
        expect(event).toMatchObject({ type: 'workflow.end', runId: run.runId });
      }
    } finally {
      await mastra.stopWorkers();
      await pubsub.close();
    }
  },
  10_000,
);

it('retains local terminal retry policy before subscribe finishes', async () => {
  const pubsub = new ValkeyStreamsPubSub({
    url: process.env.VALKEY_URL ?? 'valkey://localhost:6381',
    keyPrefix: randomUUID(),
    blockMs: 50,
    maxDeliveryAttempts: 1,
  });
  const delivered: number[] = [];
  const subscribe = () =>
    pubsub.subscribe('workflows', callback, { group: 'worker', uncappedEventTypes: ['workflow.end'] });
  const callback: Parameters<typeof pubsub.subscribe>[1] = async (event, ack, nack) => {
    delivered.push(event.deliveryAttempt ?? 1);
    if (delivered.length === 1) await nack?.();
    else await ack();
  };
  const subscribed = subscribe();
  try {
    await pubsub.publish('workflows', { type: 'workflow.end', data: {} }, { localOnly: true });
    expect(delivered).toEqual([1]);
    await Promise.all([subscribed, subscribe()]);
    await vi.waitFor(() => expect(delivered).toEqual([1, 2]));
  } finally {
    try {
      await subscribed;
    } finally {
      await pubsub.close();
    }
  }
});
