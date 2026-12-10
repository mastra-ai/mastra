/**
 * A notification that wakes an idle thread is marked delivered as soon as the wake is accepted.
 * If the woken run then fails before the model finishes a step, the notification goes back in the
 * queue and the retry delivers it.
 *
 * Runs like a deployment on the evented engine: the process that sends the notification runs no
 * workers, and a separate worker runs every step. The processes share storage, pubsub and cache,
 * as they share a database and Redis in production.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { dispatchDueNotifications } from '../../../notifications/dispatcher';
import type { NotificationsStorage } from '../../../notifications/types';
import { InMemoryStore } from '../../../storage';
import { Agent } from '../../agent';

/** Events cross a real transport as JSON, as they do through Redis. */
class SerializingPubSub extends EventEmitterPubSub {
  async publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

const resourceId = 'wake-failure-user';
const threadId = 'wake-failure-thread';
const summary = 'Review verdict for platform#6731: approved';

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 3000): Promise<T> {
  const startedAt = Date.now();
  let value = await read();
  while (!done(value)) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out; last value: ${JSON.stringify(value)}`);
    }
    await new Promise(resolve => setTimeout(resolve, 10));
    value = await read();
  }
  return value;
}

/** Lets the wake-outcome watcher's continuation run after the run it awaited has settled. */
const flushWatcher = () => new Promise(resolve => setImmediate(resolve));

describe('a notification wake on an evented API process with a separate worker', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  async function setup({ failing }: { failing: boolean }) {
    const storage = new InMemoryStore();
    const pubsub = new SerializingPubSub();
    const cache = new InMemoryServerCache();
    const notifications = (await storage.getStore('notifications')) as NotificationsStorage;
    const prompts: string[] = [];
    /** Which process made each model call. */
    const callers: string[] = [];
    const state = { failing };
    const createModel = (process: string) =>
      new MockLanguageModelV2({
        doStream: async ({ prompt }: { prompt: unknown }) => {
          callers.push(process);
          prompts.push(JSON.stringify(prompt));
          if (state.failing) throw new Error('provider unavailable');
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'Noted the verdict.' },
              { type: 'text-end', id: 'text-1' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          };
        },
      });
    const instance = (runsSteps: boolean) => {
      const agent = new Agent({
        id: 'wake-failure-agent',
        name: 'Wake Failure Agent',
        instructions: 'Test',
        model: createModel(runsSteps ? 'worker' : 'api'),
        memory: new MockMemory({ storage }),
        maxRetries: 0,
        durable: { executionEngine: 'evented' },
        notifications: {
          deliveryPolicy: {
            decide: () => ({
              action: 'deliver',
              streamOptions: { memory: { resource: resourceId, thread: threadId } },
            }),
          },
        },
      });
      const mastra = new Mastra({
        agents: { 'wake-failure-agent': agent },
        storage,
        pubsub,
        cache,
        logger: false,
        // The test dispatches due notifications itself.
        notifications: { dispatch: { enabled: false } },
        ...(runsSteps ? {} : { workers: false as const }),
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const api = instance(false);
    await instance(true).startWorkers();
    const agent = api.getAgent('wake-failure-agent');
    const memory = (await agent.getMemory())!;
    await memory.createThread({ threadId, resourceId });

    const getRecord = (id: string) => notifications.getNotification({ threadId, id });
    const signalMessages = async (signalId: string) => {
      const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
      return messages.filter(message => message.id === signalId);
    };
    const replies = async () => {
      const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
      return messages.filter(
        message =>
          message.role === 'assistant' &&
          message.content.parts.some(part => part.type === 'text' && part.text.includes('Noted the verdict.')),
      );
    };
    return { api, agent, notifications, prompts, callers, state, getRecord, signalMessages, replies };
  }

  it('puts the notification back in the queue when the woken run fails, and delivers it once on retry', async () => {
    const { api, agent, notifications, prompts, callers, state, getRecord, signalMessages, replies } = await setup({
      failing: true,
    });

    const result = await agent.sendNotificationSignal(
      { source: 'github', kind: 'review', priority: 'urgent', summary },
      { resourceId, threadId },
    );
    await expect(result.accepted).resolves.toMatchObject({ action: 'wake' });
    const signalId = result.signal!.id;

    // The worker ran the woken run and the model call failed before any step finished.
    await waitFor(
      async () => prompts.length,
      count => count > 0,
    );
    const queued = await waitFor(
      () => getRecord(result.record.id),
      record => record?.status !== 'delivered',
    );
    expect(queued).toMatchObject({ status: 'pending', deliveryAttempts: 1 });
    expect(queued?.lastDeliveryError).toContain('provider unavailable');

    state.failing = false;
    prompts.length = 0;
    const dispatch = await dispatchDueNotifications({
      mastra: api,
      storage: notifications,
      now: new Date(Date.now() + 60_000),
    });
    expect(dispatch.delivered).toHaveLength(1);

    await waitFor(
      async () => prompts.length,
      count => count > 0,
    );
    expect(prompts[0]).toContain(summary);
    const delivered = await waitFor(
      () => getRecord(result.record.id),
      record => record?.status === 'delivered',
    );
    expect(delivered).toMatchObject({ deliveryAttempts: 1 });
    // The retry sends a new signal; the copy saved by the failed wake stays in the thread.
    expect(delivered?.deliveredSignalId).not.toBe(signalId);
    // Both runs ran on the worker; the process that sent the notification ran no steps.
    expect(new Set(callers)).toEqual(new Set(['worker']));
    // The retry run is done once its reply is saved; a successful run is never requeued.
    await waitFor(
      () => replies(),
      messages => messages.length > 0,
    );
    await flushWatcher();
    await expect(signalMessages(signalId)).resolves.toHaveLength(1);
    await expect(signalMessages(delivered!.deliveredSignalId!)).resolves.toHaveLength(1);
    await expect(getRecord(result.record.id)).resolves.toMatchObject({ status: 'delivered', deliveryAttempts: 1 });
  });

  it('leaves a notification whose woken run succeeds delivered once', async () => {
    const { agent, prompts, callers, getRecord, signalMessages } = await setup({ failing: false });

    const result = await agent.sendNotificationSignal(
      { source: 'github', kind: 'review', priority: 'urgent', summary },
      { resourceId, threadId },
    );
    await expect(result.accepted).resolves.toMatchObject({ action: 'wake' });
    const signalId = result.signal!.id;

    await waitFor(
      async () => prompts.length,
      count => count > 0,
    );
    expect(prompts.join('\n')).toContain(summary);
    expect(new Set(callers)).toEqual(new Set(['worker']));
    const accepted = (await result.accepted) as { output: { status: string; _waitUntilFinished: () => Promise<void> } };
    await accepted.output._waitUntilFinished();
    expect(accepted.output.status).toBe('success');
    await flushWatcher();
    await expect(signalMessages(signalId)).resolves.toHaveLength(1);
    await expect(getRecord(result.record.id)).resolves.toMatchObject({
      status: 'delivered',
      deliveredSignalId: signalId,
      deliveryAttempts: 0,
    });
  });
});
