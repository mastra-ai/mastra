import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { isUndispatched } from './helpers';
import { createStep, createWorkflow } from './index';

/**
 * An evented `start()` that rejects before its `workflow.start` event goes out reached no worker, so a caller that
 * leaves the run's end to the workers (an evented durable agent) has to end the run itself. The rejection says so
 * whatever it is: a frozen error, or one thrown before the dispatch was attempted. One that rejects after the
 * dispatch is the workers' to end.
 */

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A one-step evented workflow taking `{ city: string }`, registered on a Mastra whose bus `pubsub` is. */
async function host(pubsub: EventEmitterPubSub) {
  const step = createStep({
    id: 'echo',
    inputSchema: z.object({ city: z.string() }),
    outputSchema: z.object({ city: z.string() }),
    execute: async ({ inputData }) => inputData,
  });
  const workflow = createWorkflow({
    id: 'undispatched',
    inputSchema: z.object({ city: z.string() }),
    outputSchema: z.object({ city: z.string() }),
  })
    .then(step)
    .commit();
  const mastra = new Mastra({
    logger: false,
    storage: new InMemoryStore(),
    pubsub,
    workflows: { undispatched: workflow },
  });
  cleanups.push(() => mastra.stopWorkers());
  await mastra.startWorkers();
  // Wrapped: a workflow has a `then` builder, so awaiting it bare would treat it as a promise.
  return { workflow: mastra.getWorkflow('undispatched') };
}

/** The rejection of `promise`, which must reject. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the start to reject');
}

describe('an evented start that rejects before its dispatch', () => {
  it('marks a frozen error the broker refused the dispatch with', async () => {
    const pubsub = new EventEmitterPubSub();
    const { workflow } = await host(pubsub);
    const refusal = Object.freeze(new Error('offline'));
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event, options) => {
      if (topic === 'workflows' && event.type === 'workflow.start') throw refusal;
      return publish(topic, event, options);
    };

    const run = await workflow.createRun();
    const error = await rejectionOf(run.start({ inputData: { city: 'Paris' } }));
    expect(error).toBe(refusal);
    expect(isUndispatched(error)).toBe(true);
  });

  // A value that cannot carry the mark is wrapped in an Error that keeps it as its cause.
  it('marks a string the broker refused the dispatch with', async () => {
    const pubsub = new EventEmitterPubSub();
    const { workflow } = await host(pubsub);
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event, options) => {
      if (topic === 'workflows' && event.type === 'workflow.start') throw 'offline';
      return publish(topic, event, options);
    };

    const run = await workflow.createRun();
    const error = await rejectionOf(run.start({ inputData: { city: 'Paris' } }));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('offline');
    expect((error as Error).cause).toBe('offline');
    expect(isUndispatched(error)).toBe(true);
  });

  it('marks a failure before the dispatch was attempted', async () => {
    const { workflow } = await host(new EventEmitterPubSub());
    const run = await workflow.createRun();
    const error = await rejectionOf(run.start({ inputData: { city: 42 } as never }));
    expect(isUndispatched(error)).toBe(true);
  });
});
