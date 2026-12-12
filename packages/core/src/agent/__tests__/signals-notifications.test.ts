import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { MAX_NOTIFICATION_DELIVERY_ATTEMPTS } from '../../notifications/delivery-policy';
import type { NotificationDeliveryPolicyDecider } from '../../notifications/delivery-policy';
import { dispatchDueNotifications } from '../../notifications/dispatcher';
import { NOTIFICATION_IDEMPOTENCY_GUARD_MS, notificationIdForIdempotencyKey } from '../../notifications/idempotency';
import { InMemoryNotificationsStorage, NotificationsStorage } from '../../notifications/storage';
import { createNotificationInboxTool } from '../../notifications/tool';
import type { CreateNotificationInput, NotificationRecord, UpdateNotificationInput } from '../../notifications/types';
import { RequestContext } from '../../request-context';
import { MastraCompositeStore } from '../../storage/base';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable';
import { createSignal } from '../signals';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import {
  createBlockingFirstTextStreamModel,
  createTextStreamModel,
  nextTick,
  AsyncCallbackPubSub,
  readNextRunWithParts,
  waitForActiveRun,
  waitForCondition,
  withTimeout,
} from './signals-test-utils';

describe('Agent signals: state and notification signals', () => {
  beforeEach(() => {
    agentThreadStreamRuntime.resetForTests();
  });

  async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 2000): Promise<T> {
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

  it('persists external state signals with cache-key tracking', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId: 'state-thread', resourceId: 'state-user' });
    const agent = new Agent({
      id: 'state-agent',
      name: 'State Agent',
      instructions: 'Test',
      model: createTextStreamModel('state response'),
      memory,
    });

    const result = await agent.sendStateSignal(
      {
        id: 'browser',
        cacheKey: 'browser:v1',
        mode: 'snapshot',
        contents: 'Browser is open on https://example.com',
        value: { activeUrl: 'https://example.com' },
      },
      { resourceId: 'state-user', threadId: 'state-thread', ifIdle: { behavior: 'persist' } },
    );
    if (result.skipped) throw new Error('expected state signal to be persisted, not skipped');
    await expect(result.accepted).resolves.toMatchObject({ action: 'persist' });
    expect(result.signal).toBeDefined();

    expect(result.signal).toMatchObject({
      type: 'state',
      tagName: 'state',
      metadata: expect.objectContaining({
        state: expect.objectContaining({ id: 'browser', cacheKey: 'browser:v1', mode: 'snapshot', version: 1 }),
        value: { activeUrl: 'https://example.com' },
      }),
    });
    await expect(
      agent.sendStateSignal(
        { id: 'browser', cacheKey: 'browser:v1', contents: 'unchanged' },
        { resourceId: 'state-user', threadId: 'state-thread', ifIdle: { behavior: 'persist' } },
      ),
    ).resolves.toEqual({ skipped: true, reason: 'unchanged' });
    const thread = await memory.getThreadById({ threadId: 'state-thread' });
    expect(thread?.metadata?.mastra).toEqual(
      expect.objectContaining({
        stateSignals: expect.objectContaining({
          browser: expect.objectContaining({
            currentCacheKey: 'browser:v1',
            version: 1,
            lastSnapshotSignalId: result.signal!.id,
          }),
        }),
      }),
    );
  });

  // The request context still holds a copy of a thread someone deleted: the copy does not show the
  // thread was never stored, so saving it would bring the thread back.
  it('does not recreate a deleted thread from the copy in the request context', async () => {
    const memory = new MockMemory();
    const thread = await memory.createThread({
      threadId: 'deleted-thread',
      resourceId: 'state-user',
      title: 'Before delete',
    });
    await memory.deleteThread('deleted-thread');
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread, resourceId: 'state-user' });
    const agent = new Agent({
      id: 'state-agent',
      name: 'State Agent',
      instructions: 'Test',
      model: createTextStreamModel('state response'),
      memory,
    });

    const result = await agent.sendStateSignal(
      { id: 'browser', cacheKey: 'browser:v1', mode: 'snapshot', contents: 'Browser is open' },
      {
        resourceId: 'state-user',
        threadId: 'deleted-thread',
        ifIdle: { behavior: 'persist', streamOptions: { requestContext } },
      },
    );
    if (!result.skipped) await result.accepted.catch(() => undefined);

    expect(await memory.getThreadById({ threadId: 'deleted-thread' })).toBeNull();
  });

  it('sends notifications from a registered durable agent fork', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'fork-notification-storage', domains: { notifications } });
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'fork-notification-agent',
        name: 'Fork Notification Agent',
        instructions: 'Test',
        model: createTextStreamModel('unused'),
      }),
    });
    const mastra = new Mastra({ agents: { forkNotificationAgent: agent }, storage, logger: false });
    const fork = agent.__fork();

    expect(fork.getMastraInstance()).toBe(mastra);
    const result = await fork.sendNotificationSignal(
      { source: 'github', kind: 'ci-status', summary: 'CI failed on main' },
      { resourceId: 'notification-user', threadId: 'notification-thread', ifIdle: { behavior: 'persist' } },
    );

    expect(result.record).toMatchObject({ agentId: agent.id, status: 'pending' });
    await expect(
      notifications.getNotification({ threadId: 'notification-thread', id: result.record.id }),
    ).resolves.toBeDefined();
  });

  it('uses the wrapped agent notification policy on durable agents and their forks', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'durable-policy-storage', domains: { notifications } });
    const deliverAt = new Date('2100-12-01T12:00:00Z');
    const decide = vi.fn(() => ({ action: 'defer' as const, deliverAt, reason: 'after-hours' }));
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'durable-policy-agent',
        name: 'Durable Policy Agent',
        instructions: 'Test',
        model: createTextStreamModel('unused'),
        notifications: { deliveryPolicy: { decide } },
      }),
    });
    new Mastra({ agents: { durablePolicyAgent: agent }, storage, logger: false });

    for (const target of [agent, agent.__fork()]) {
      const result = await target.sendNotificationSignal(
        { source: 'calendar', kind: 'event-reminder', summary: 'Planning starts tomorrow' },
        { resourceId: 'notification-user', threadId: 'notification-thread' },
      );
      expect(result.decision).toMatchObject({ action: 'defer', reason: 'after-hours' });
      expect(result.record).toMatchObject({ status: 'pending', deliveryReason: 'after-hours' });
      expect(result.signal).toBeUndefined();
    }
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it('delivers medium-priority notification records while idle', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'notification-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'notification-agent',
      name: 'Notification Agent',
      instructions: 'Test',
      model: createTextStreamModel('notification response'),
    });
    new Mastra({ agents: { notificationAgent: agent }, storage, logger: false });

    const subscription = await agent.subscribeToThread({
      threadId: 'notification-thread',
      resourceId: 'notification-user',
    });
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());

    const result = await agent.sendNotificationSignal(
      {
        source: 'github',
        kind: 'ci-status',
        priority: 'medium',
        summary: 'CI failed on main',
        dedupeKey: 'main-ci',
      },
      {
        resourceId: 'notification-user',
        threadId: 'notification-thread',
        ifIdle: { streamOptions: { memory: { resource: 'notification-user', thread: 'notification-thread' } } },
      },
    );

    const subscribedRun = await nextRun;
    expect(result).toEqual(expect.objectContaining({ runId: subscribedRun.value.runId }));
    await expect(result.accepted).resolves.toMatchObject({ action: 'wake', runId: subscribedRun.value.runId });
    expect(result.decision).toMatchObject({ action: 'deliver' });
    expect(result.record).toMatchObject({
      agentId: 'notification-agent',
      resourceId: 'notification-user',
      threadId: 'notification-thread',
      status: 'delivered',
      deliveredSignalId: result.signal?.id,
    });
    const signalPart = subscribedRun.value.parts.find((part: any) => part.type === 'data-signal');
    expect(signalPart?.data).toMatchObject({
      id: result.signal?.id,
      type: 'notification',
      tagName: 'notification',
      contents: 'CI failed on main',
      attributes: { source: 'github', kind: 'ci-status', priority: 'medium', status: 'delivered' },
    });
    await expect(
      notifications.getNotification({ threadId: 'notification-thread', id: result.record.id }),
    ).resolves.toMatchObject({ status: 'delivered', deliveredSignalId: result.signal?.id });

    subscription.unsubscribe();
  });

  it('attaches delivery-policy stream options to immediate idle deliveries', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'notification-storage', domains: { notifications } });
    const streamOptions = { memory: { resource: 'notification-user', thread: 'notification-thread' } };
    const agent = new Agent({
      id: 'notification-agent',
      name: 'Notification Agent',
      instructions: 'Test',
      model: createTextStreamModel('notification response'),
      notifications: { deliveryPolicy: { decide: () => ({ action: 'deliver', streamOptions }) } },
    });
    new Mastra({ agents: { notificationAgent: agent }, storage, logger: false });
    const sendSignalSpy = vi.spyOn(agentThreadStreamRuntime, 'sendSignal');

    const result = await agent.sendNotificationSignal(
      { source: 'github', kind: 'ci-status', priority: 'medium', summary: 'CI failed on main' },
      { resourceId: 'notification-user', threadId: 'notification-thread' },
    );

    await result.accepted;
    expect(sendSignalSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ ifIdle: expect.objectContaining({ streamOptions }) }),
      expect.anything(),
    );
    sendSignalSpy.mockRestore();
  });

  it('never lets caller metadata choose the scopes a deferred delivery starts its run with', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'notification-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'notification-agent',
      name: 'Notification Agent',
      instructions: 'Test',
      model: createTextStreamModel('notification response'),
      notifications: {
        deliveryPolicy: {
          decide: () => ({ action: 'defer' as const, deliverAt: new Date(Date.now() + 60_000) }),
        },
      },
    });
    const mastra = new Mastra({ agents: { notificationAgent: agent }, storage, logger: false });
    const forged = { __mastraNotificationRouting: { scopes: ['org:other'], requireClaimedOwner: true } };

    const sent = await agent.sendNotificationSignal(
      { source: 'github', kind: 'ci-status', priority: 'high', summary: 'CI failed', metadata: forged },
      { resourceId: 'notification-user', threadId: 'notification-thread' },
    );
    const scoped = await agent.sendNotificationSignal(
      { source: 'github', kind: 'ci-status', priority: 'high', summary: 'CI fixed', metadata: forged },
      { resourceId: 'notification-user', threadId: 'notification-thread', scopes: ['request:r1'] },
    );

    expect(sent.record.metadata).not.toHaveProperty('__mastraNotificationRouting');
    expect(scoped.record.metadata).toEqual({ __mastraNotificationRouting: { scopes: ['request:r1'] } });

    await notifications.updateNotification({
      id: sent.record.id,
      threadId: 'notification-thread',
      deliverAt: new Date(0),
    });
    const sendSignalSpy = vi.spyOn(agentThreadStreamRuntime, 'sendSignal');
    await dispatchDueNotifications({ mastra, storage: notifications, now: new Date(1) });

    const targets = sendSignalSpy.mock.calls.map(call => call[2]);
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      expect(target).not.toHaveProperty('scopes');
      expect(target.ifIdle?.requireClaimedOwner).toBeUndefined();
    }
    sendSignalSpy.mockRestore();
  });

  it('keeps a persist-only send from waking the thread when its delivery is deferred past a busy run', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'notification-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'notification-agent',
      name: 'Notification Agent',
      instructions: 'Test',
      model: createTextStreamModel('notification response'),
      notifications: {
        // The thread is busy with a run, so delivery waits until after it ends.
        deliveryPolicy: {
          decide: () => ({ action: 'defer' as const, deliverAt: new Date(Date.now() + 60_000) }),
        },
      },
    });
    const mastra = new Mastra({ agents: { notificationAgent: agent }, storage, logger: false });

    const sent = await agent.sendNotificationSignal(
      { source: 'factory', kind: 'rule-message', priority: 'high', summary: 'New commits on pull request #17.' },
      {
        resourceId: 'notification-user',
        threadId: 'notification-thread',
        ifIdle: { behavior: 'persist' },
      },
    );
    // The record remembers the send never bought a wake.
    expect(sent.record.metadata).toEqual({ __mastraNotificationRouting: { idleBehavior: 'persist' } });

    await notifications.updateNotification({
      id: sent.record.id,
      threadId: 'notification-thread',
      deliverAt: new Date(0),
    });
    const sendSignalSpy = vi.spyOn(agentThreadStreamRuntime, 'sendSignal');
    await dispatchDueNotifications({ mastra, storage: notifications, now: new Date(1) });

    const targets = sendSignalSpy.mock.calls.map(call => call[2]);
    expect(targets.length).toBeGreaterThan(0);
    // The run ended and the deferred delivery goes out — persisted, never a wake.
    for (const target of targets) {
      expect(target.ifIdle?.behavior).toBe('persist');
    }
    sendSignalSpy.mockRestore();
  });

  it('keeps caller-supplied stream options over the delivery policy on immediate deliveries', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'notification-storage', domains: { notifications } });
    const policyOptions = { memory: { resource: 'policy-user', thread: 'policy-thread' } };
    const callerOptions = { memory: { resource: 'notification-user', thread: 'notification-thread' } };
    const agent = new Agent({
      id: 'notification-agent',
      name: 'Notification Agent',
      instructions: 'Test',
      model: createTextStreamModel('notification response'),
      notifications: { deliveryPolicy: { decide: () => ({ action: 'deliver', streamOptions: policyOptions }) } },
    });
    new Mastra({ agents: { notificationAgent: agent }, storage, logger: false });
    const sendSignalSpy = vi.spyOn(agentThreadStreamRuntime, 'sendSignal');

    const result = await agent.sendNotificationSignal(
      { source: 'github', kind: 'ci-status', priority: 'medium', summary: 'CI failed on main' },
      {
        resourceId: 'notification-user',
        threadId: 'notification-thread',
        ifIdle: { streamOptions: callerOptions },
      },
    );

    await result.accepted;
    expect(sendSignalSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ ifIdle: expect.objectContaining({ streamOptions: callerOptions }) }),
      expect.anything(),
    );
    sendSignalSpy.mockRestore();
  });

  it('resolves delivery-policy stream options through a real agent when dispatching deferred notifications', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'notification-storage', domains: { notifications } });
    const streamOptions = { memory: { resource: 'notification-user', thread: 'notification-thread' } };
    const agent = new Agent({
      id: 'notification-agent',
      name: 'Notification Agent',
      instructions: 'Test',
      model: createTextStreamModel('notification response'),
      notifications: { deliveryPolicy: { decide: () => ({ action: 'deliver', streamOptions }) } },
    });
    const mastra = new Mastra({ agents: { notificationAgent: agent }, storage, logger: false });
    const now = new Date();
    await notifications.createNotification({
      id: 'deferred-1',
      agentId: 'notification-agent',
      resourceId: 'notification-user',
      threadId: 'notification-thread',
      source: 'github',
      kind: 'ci-status',
      priority: 'high',
      summary: 'CI failed on main',
      deliverAt: now,
    });
    const sendSignalSpy = vi.spyOn(agent, 'sendSignal');

    const result = await dispatchDueNotifications({ mastra, storage: notifications, now });

    expect(result.failed).toEqual([]);
    expect(result.delivered).toHaveLength(1);
    expect(sendSignalSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ifIdle: { streamOptions } }),
    );
    sendSignalSpy.mockRestore();
  });

  it('delivers batched idle notifications using one initial thread-state decision', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'notification-batch-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'notification-batch-agent',
      name: 'Notification Batch Agent',
      instructions: 'Test',
      model: createTextStreamModel('notification batch response'),
    });
    new Mastra({ agents: { notificationBatchAgent: agent }, storage, logger: false });

    const results = await agent.sendNotificationSignal(
      [
        { source: 'github', kind: 'pull-request-ci-failure', priority: 'high', summary: 'CI failed' },
        { source: 'github', kind: 'pull-request-activity', priority: 'high', summary: 'Devin commented' },
      ],
      { resourceId: 'notification-batch-user', threadId: 'notification-batch-thread' },
    );

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ decision: { action: 'deliver', reason: 'idle-high' } });
    await expect(results[0]?.accepted).resolves.toMatchObject({ action: expect.stringMatching(/wake|deliver/) });
    expect(results[0]?.signal).toMatchObject({ type: 'notification', tagName: 'notification' });
    expect(results[0]?.record).toMatchObject({ status: 'delivered', deliveredSignalId: results[0]?.signal?.id });
    expect(results[1]).toMatchObject({ decision: { action: 'deliver', reason: 'idle-high' } });
    await expect(results[1]?.accepted).resolves.toMatchObject({ action: expect.stringMatching(/wake|deliver/) });
    expect(results[1]?.signal).toMatchObject({ type: 'notification', tagName: 'notification' });
    expect(results[1]?.record).toMatchObject({ status: 'delivered', deliveredSignalId: results[1]?.signal?.id });
  });

  it('wakes idle threads for immediate medium-priority notification summaries', async () => {
    let streamCount = 0;
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'medium-summary-wake-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'medium-summary-wake-agent',
      name: 'Medium Summary Wake Agent',
      instructions: 'Test',
      model: new MockLanguageModelV2({
        doStream: async () => {
          streamCount += 1;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          };
        },
      }),
      notifications: {
        deliveryPolicy: {
          decide: ({ now }) => ({ action: 'summarize', summaryAt: now, reason: 'test-medium-summary-now' }),
        },
      },
    });
    new Mastra({ agents: { mediumSummaryWakeAgent: agent }, storage, logger: false });
    const subscription = await agent.subscribeToThread({
      threadId: 'medium-summary-wake-thread',
      resourceId: 'medium-summary-wake-user',
    });
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());

    const result = await agent.sendNotificationSignal(
      { source: 'github', kind: 'pull-request-activity', priority: 'medium', summary: 'Devin commented' },
      { resourceId: 'medium-summary-wake-user', threadId: 'medium-summary-wake-thread' },
    );
    const subscribedRun = await withTimeout(nextRun, 'Timed out waiting for medium notification summary wake');
    const signalPart = subscribedRun.value.parts.find((part: any) => part.type === 'data-signal');

    expect(result.signal).toMatchObject({ type: 'notification', tagName: 'notification-summary' });
    expect(result.decision).toMatchObject({ action: 'summarize', reason: 'test-medium-summary-now' });
    expect(result.record).toMatchObject({
      status: 'pending',
      summaryAt: undefined,
      summarySignalId: result.signal?.id,
    });
    expect(signalPart?.data).toMatchObject({
      id: result.signal?.id,
      type: 'notification',
      tagName: 'notification-summary',
      contents: 'github: 1',
      attributes: { pending: 1 },
    });
    expect(streamCount).toBe(1);

    subscription.unsubscribe();
  });

  describe('when the woken run fails before the model reads the notification', () => {
    const resourceId = 'wake-failure-user';
    const threadId = 'wake-failure-thread';
    const summary = 'Review verdict: approved';

    // The wake watcher runs detached. With in-memory storage its whole chain is
    // promise-based, so once the run has settled one macrotask lets it finish.
    async function settleWatcher(output?: { _waitUntilFinished(): Promise<void> }) {
      await output?._waitUntilFinished();
      await new Promise(resolve => setImmediate(resolve));
    }

    // A retried notification reaches its next wake already carrying its earlier
    // failed attempts: queue it with those attempts, then send the same key so the
    // send coalesces into it.
    async function sendWithPriorAttempts(notifications: InMemoryNotificationsStorage, agent: Agent, attempts: number) {
      const queued = await notifications.createNotification({
        agentId: agent.id,
        resourceId,
        threadId,
        source: 'github',
        kind: 'review',
        priority: 'urgent',
        summary,
        dedupeKey: 'review-1',
      });
      await notifications.updateNotification({ id: queued.id, threadId, deliveryAttempts: attempts });
      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'review', priority: 'urgent', summary, dedupeKey: 'review-1' },
        { resourceId, threadId },
      );
      expect(result.record.id).toBe(queued.id);
      return result;
    }

    function setup({ onStepFinish }: { onStepFinish?: () => void } = {}) {
      const notifications = new InMemoryNotificationsStorage();
      // Every write that put a record back in the queue.
      const requeues: string[] = [];
      const updateNotification = notifications.updateNotification.bind(notifications);
      notifications.updateNotification = async input => {
        const updated = await updateNotification(input);
        if (input.status === 'pending') requeues.push(input.id);
        return updated;
      };
      const storage = new MastraCompositeStore({ id: 'wake-failure-storage', domains: { notifications } });
      const memory = new MockMemory();
      const prompts: string[] = [];
      const toolCalls: string[] = [];
      const model = {
        failing: true,
        hanging: false,
        // First call finishes a step by calling `recordVerdict`; later calls fail.
        toolCallThenFail: false,
        // When set, a failing call waits for this before throwing.
        failGate: undefined as Promise<void> | undefined,
        model: new MockLanguageModelV2({
          doStream: async ({ prompt, abortSignal }: { prompt: unknown; abortSignal?: AbortSignal }) => {
            prompts.push(JSON.stringify(prompt));
            if (model.toolCallThenFail && prompts.length === 1) {
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                warnings: [],
                stream: convertArrayToReadableStream([
                  { type: 'stream-start', warnings: [] },
                  {
                    type: 'tool-call',
                    toolCallId: 'call-1',
                    toolName: 'recordVerdict',
                    input: JSON.stringify({ verdict: 'approved' }),
                  },
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                  },
                ]),
              };
            }
            if (model.toolCallThenFail) throw new Error('provider unavailable');
            if (model.hanging) {
              // Never produces a step; ends only when the run is aborted.
              return {
                rawCall: { rawPrompt: null, rawSettings: {} },
                warnings: [],
                stream: new ReadableStream({
                  start(controller) {
                    controller.enqueue({ type: 'stream-start', warnings: [] });
                    abortSignal?.addEventListener('abort', () => {
                      const error = new Error('Aborted');
                      error.name = 'AbortError';
                      controller.error(error);
                    });
                  },
                }),
              };
            }
            if (model.failing) {
              await model.failGate;
              throw new Error('provider unavailable');
            }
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
        }),
      };
      const agent = new Agent({
        id: 'wake-failure-agent',
        name: 'Wake Failure Agent',
        instructions: 'Test',
        model: model.model,
        memory,
        maxRetries: 0,
        tools: {
          recordVerdict: createTool({
            id: 'recordVerdict',
            description: 'Record a review verdict',
            inputSchema: z.object({ verdict: z.string() }),
            execute: async ({ verdict }) => {
              toolCalls.push(verdict);
              return { recorded: true };
            },
          }),
        },
        notifications: {
          deliveryPolicy: {
            decide: () => ({
              action: 'deliver',
              streamOptions: { memory: { resource: resourceId, thread: threadId }, onStepFinish },
            }),
          },
        },
      });
      const mastra = new Mastra({ agents: { wakeFailureAgent: agent }, storage, logger: false });
      const getRecord = (id: string) => notifications.getNotification({ threadId, id });
      const signalMessages = async (signalId: string) => {
        const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
        return messages.filter(message => message.id === signalId);
      };
      const savedSignals = async () => {
        const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
        return messages.filter(
          message => JSON.stringify(message.content).includes('Review verdict') && message.role !== 'assistant',
        );
      };
      // The retry's run output isn't exposed by the dispatcher; its saved reply marks the end of the run.
      const waitForReply = () =>
        waitFor(
          async () => (await memory.recall({ threadId, resourceId, perPage: false })).messages,
          messages =>
            messages.some(
              message => message.role === 'assistant' && JSON.stringify(message.content).includes('Noted the verdict.'),
            ),
        ).then(() => settleWatcher());
      return {
        notifications,
        memory,
        prompts,
        toolCalls,
        requeues,
        model,
        agent,
        mastra,
        getRecord,
        signalMessages,
        savedSignals,
        waitForReply,
      };
    }

    it('puts an immediately delivered notification back in the queue and delivers it on retry', async () => {
      const {
        notifications,
        prompts,
        requeues,
        model,
        agent,
        mastra,
        getRecord,
        signalMessages,
        savedSignals,
        waitForReply,
      } = setup();
      await agent.getMemory().then(memory => memory?.createThread({ threadId, resourceId }));

      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'review', priority: 'urgent', summary },
        { resourceId, threadId },
      );
      await expect(result.accepted).resolves.toMatchObject({ action: 'wake' });
      const signalId = result.signal!.id;

      // The wake was accepted, but its run failed before any model step finished.
      const queued = await waitFor(
        () => getRecord(result.record.id),
        record => record?.status !== 'delivered',
      );
      expect(queued).toMatchObject({ status: 'pending', deliveryAttempts: 1 });
      expect(queued?.deliverAt).toBeInstanceOf(Date);
      expect(queued?.lastDeliveryError).toContain('provider unavailable');

      model.failing = false;
      prompts.length = 0;
      const dispatch = await dispatchDueNotifications({
        mastra,
        storage: notifications,
        now: new Date(Date.now() + 60_000),
      });
      expect(dispatch.delivered).toHaveLength(1);

      await waitFor(
        async () => prompts.length,
        count => count > 0,
      );
      expect(prompts.join('\n')).toContain(summary);
      await waitForReply();
      // The content didn't change, so the retry reuses the signal ID and overwrites
      // the copy saved by the failed wake instead of adding another.
      expect(prompts.join('\n').split(summary)).toHaveLength(2);
      const delivered = await getRecord(result.record.id);
      expect(delivered).toMatchObject({ status: 'delivered', deliveryAttempts: 1, deliveredSignalId: signalId });
      await expect(signalMessages(signalId)).resolves.toHaveLength(1);
      await expect(savedSignals()).resolves.toHaveLength(1);
      // Only the failed wake was requeued; the successful retry was not.
      expect(requeues).toHaveLength(1);
    });

    it('wakes the claimed owner again when retrying a failed peer message', async () => {
      const { notifications, prompts, model, agent, mastra, getRecord, waitForReply } = setup();
      await agent.getMemory().then(memory => memory?.createThread({ threadId, resourceId }));
      const claim = await agent.claimThreadOwnership({
        resourceId,
        threadId,
        streamOptions: { memory: { resource: resourceId, thread: threadId } },
      });
      expect(claim.claimed).toBe(true);

      try {
        // A cross-agent message carries a logical identity, which the claimed owner
        // remembers so a sender retry doesn't run the same turn twice.
        const result = await agent.sendNotificationSignal(
          {
            source: 'agent-connection',
            kind: 'peer-signal',
            priority: 'urgent',
            summary,
            attributes: { messageId: 'peer-message-1', sourcePeerId: 'peer-1' },
          },
          { resourceId, threadId, ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
        );
        await expect(result.accepted).resolves.toMatchObject({ action: 'wake' });
        await waitFor(
          () => getRecord(result.record.id),
          record => record?.status === 'pending',
        );

        model.failing = false;
        prompts.length = 0;
        await dispatchDueNotifications({ mastra, storage: notifications, now: new Date(Date.now() + 60_000) });

        // The failed run never reached the model, so the retry must start a new run
        // instead of being answered with the failed run's admission.
        await waitForReply();
        expect(prompts.join('\n')).toContain(summary);
        await expect(getRecord(result.record.id)).resolves.toMatchObject({ status: 'delivered', deliveryAttempts: 1 });
      } finally {
        claim.unsubscribe();
      }
    });

    it('puts a dispatched notification back in the queue when its wake fails', async () => {
      const { notifications, requeues, model, agent, mastra, getRecord, signalMessages, savedSignals, waitForReply } =
        setup();
      const record = await notifications.createNotification({
        agentId: agent.id,
        resourceId,
        threadId,
        source: 'github',
        kind: 'review',
        priority: 'high',
        summary,
        deliverAt: new Date(1),
      });

      const first = await dispatchDueNotifications({ mastra, storage: notifications, now: new Date() });
      expect(first.delivered).toHaveLength(1);
      const queued = await waitFor(
        () => getRecord(record.id),
        current => current?.status === 'pending' && current.deliveryAttempts === 1,
      );
      const signalId = queued!.deliveredSignalId!;
      expect(signalId).toBeDefined();

      model.failing = false;
      const retry = await dispatchDueNotifications({
        mastra,
        storage: notifications,
        now: new Date(Date.now() + 60_000),
      });
      expect(retry.delivered).toHaveLength(1);
      await waitForReply();
      const delivered = await getRecord(record.id);
      expect(delivered).toMatchObject({ status: 'delivered', deliveryAttempts: 1, deliveredSignalId: signalId });
      await expect(signalMessages(signalId)).resolves.toHaveLength(1);
      await expect(savedSignals()).resolves.toHaveLength(1);
      expect(requeues).toHaveLength(1);
    });

    it('keeps one saved copy across repeated failed wakes', async () => {
      const { notifications, prompts, model, agent, mastra, getRecord, savedSignals, waitForReply } = setup();
      const record = await notifications.createNotification({
        agentId: agent.id,
        resourceId,
        threadId,
        source: 'github',
        kind: 'review',
        priority: 'high',
        summary,
        deliverAt: new Date(1),
      });

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await dispatchDueNotifications({
          mastra,
          storage: notifications,
          now: new Date(Date.now() + attempt * 60_000),
        });
        await waitFor(
          () => getRecord(record.id),
          current => current?.status === 'pending' && current.deliveryAttempts === attempt,
        );
      }
      await expect(savedSignals()).resolves.toHaveLength(1);

      model.failing = false;
      prompts.length = 0;
      await dispatchDueNotifications({ mastra, storage: notifications, now: new Date(Date.now() + 10 * 60_000) });
      await waitForReply();
      await expect(getRecord(record.id)).resolves.toMatchObject({ status: 'delivered', deliveryAttempts: 3 });
      await expect(savedSignals()).resolves.toHaveLength(1);
      expect(prompts.join('\n').split(summary)).toHaveLength(2);
    });

    it('delivers the updated summary when a same-key update replaces a notification waiting for retry', async () => {
      const { notifications, prompts, model, agent, mastra, getRecord, savedSignals, waitForReply } = setup();
      const updated = 'Review verdict: changes requested';
      const record = await notifications.createNotification({
        agentId: agent.id,
        resourceId,
        threadId,
        source: 'github',
        kind: 'review',
        priority: 'high',
        summary,
        dedupeKey: 'review-1',
        deliverAt: new Date(1),
      });

      await dispatchDueNotifications({ mastra, storage: notifications, now: new Date() });
      await waitFor(
        () => getRecord(record.id),
        current => current?.status === 'pending' && current.deliveryAttempts === 1,
      );
      // A newer verdict for the same review arrives while the notification waits for its retry.
      const coalesced = await notifications.createNotification({
        agentId: agent.id,
        resourceId,
        threadId,
        source: 'github',
        kind: 'review',
        priority: 'high',
        summary: updated,
        dedupeKey: 'review-1',
        deliverAt: new Date(1),
      });
      expect(coalesced.id).toBe(record.id);

      model.failing = false;
      prompts.length = 0;
      await dispatchDueNotifications({ mastra, storage: notifications, now: new Date(Date.now() + 60_000) });
      await waitForReply();

      // The model reads the newer verdict, after the copy saved by the failed wake.
      const prompt = prompts.join('\n');
      expect(prompt).toContain(updated);
      expect(prompt.lastIndexOf(updated)).toBeGreaterThan(prompt.lastIndexOf(summary));
      const contents = (await savedSignals()).map(message => JSON.stringify(message.content));
      expect(contents.some(content => content.includes(updated))).toBe(true);
    });

    it('leaves a notification delivered when the user stops the woken run before the model reads it', async () => {
      const { notifications, prompts, requeues, model, agent, mastra, getRecord, signalMessages } = setup();
      model.failing = false;
      model.hanging = true;

      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'review', priority: 'urgent', summary },
        { resourceId, threadId },
      );
      const accepted = (await result.accepted) as {
        action: string;
        runId: string;
        output: { status: string; _waitUntilFinished: () => Promise<void> };
      };
      expect(accepted.action).toBe('wake');
      await waitFor(
        async () => prompts.length,
        count => count > 0,
      );

      agent.abortRunStream(accepted.runId);
      await settleWatcher(accepted.output);
      expect(accepted.output.status).toBe('canceled');
      expect(requeues).toHaveLength(0);

      // A Stop is not a delivery failure: the record stays delivered and nothing wakes the thread again.
      // The saved signal stays in the thread for the next turn.
      await expect(getRecord(result.record.id)).resolves.toMatchObject({
        status: 'delivered',
        deliveredSignalId: result.signal!.id,
        deliveryAttempts: 0,
      });
      const dispatch = await dispatchDueNotifications({
        mastra,
        storage: notifications,
        now: new Date(Date.now() + 60_000),
      });
      expect(dispatch.delivered).toHaveLength(0);
      expect(prompts).toHaveLength(1);
      await expect(signalMessages(result.signal!.id)).resolves.toHaveLength(1);
    });

    it('does not redeliver a notification after the model finished a step on it', async () => {
      const { notifications, prompts, toolCalls, requeues, model, agent, mastra, getRecord, signalMessages } = setup();
      model.failing = false;
      model.toolCallThenFail = true;

      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'review', priority: 'urgent', summary },
        { resourceId, threadId },
      );
      const accepted = (await result.accepted) as {
        action: string;
        output: { status: string; _waitUntilFinished: () => Promise<void> };
      };
      expect(accepted.action).toBe('wake');
      await settleWatcher(accepted.output);
      // The first step called the tool; the next model call failed.
      expect(accepted.output.status).toBe('failed');
      expect(toolCalls).toEqual(['approved']);
      expect(requeues).toHaveLength(0);

      // The model already acted on the notification, so a retry would repeat the tool call.
      await expect(getRecord(result.record.id)).resolves.toMatchObject({
        status: 'delivered',
        deliveredSignalId: result.signal!.id,
        deliveryAttempts: 0,
      });
      const dispatch = await dispatchDueNotifications({
        mastra,
        storage: notifications,
        now: new Date(Date.now() + 60_000),
      });
      expect(dispatch.delivered).toHaveLength(0);
      expect(prompts).toHaveLength(2);
      expect(toolCalls).toEqual(['approved']);
      await expect(signalMessages(result.signal!.id)).resolves.toHaveLength(1);
    });

    it('does not redeliver a notification after a goal run finished a step and its next model call failed', async () => {
      // A continuing goal evaluation drops the run's step buffer, so the earlier
      // step must still count after it.
      const storage = new InMemoryStore();
      const notifications = (await storage.getStore('notifications'))!;
      const memory = new MockMemory();
      let calls = 0;
      const model = new MockLanguageModelV2({
        doStream: async () => {
          calls++;
          if (calls > 1) throw new Error('provider unavailable');
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'Merged the approved PR.' },
              { type: 'text-end', id: 'text-1' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          };
        },
      });
      const judge = new MockLanguageModelV2({
        doStream: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'text-1' },
            {
              type: 'text-delta',
              id: 'text-1',
              delta: JSON.stringify({ decision: 'continue', reason: 'keep going' }),
            },
            { type: 'text-end', id: 'text-1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        }),
      });
      const agent = new Agent({
        id: 'goal-wake-agent',
        name: 'Goal Wake Agent',
        instructions: 'Test',
        model,
        memory,
        maxRetries: 0,
        goal: { judge: judge as any, maxRuns: 5 },
        notifications: {
          deliveryPolicy: {
            decide: () => ({
              action: 'deliver',
              streamOptions: { memory: { resource: resourceId, thread: threadId } },
            }),
          },
        },
      });
      const mastra = new Mastra({ agents: { goalWakeAgent: agent }, storage, logger: false });
      await agent.setObjective('Ship the reviewed PR', { threadId, resourceId });

      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'review', priority: 'urgent', summary },
        { resourceId, threadId },
      );
      const accepted = (await result.accepted) as {
        action: string;
        output: { status: string; _waitUntilFinished: () => Promise<void> };
      };
      expect(accepted.action).toBe('wake');
      await accepted.output._waitUntilFinished();
      // The first turn answered, the judge continued the goal, and the next model call failed.
      expect(accepted.output.status).toBe('failed');
      expect(calls).toBe(2);
      await new Promise(resolve => setImmediate(resolve));

      await expect(notifications.getNotification({ threadId, id: result.record.id })).resolves.toMatchObject({
        status: 'delivered',
        deliveredSignalId: result.signal!.id,
        deliveryAttempts: 0,
      });
      const dispatch = await dispatchDueNotifications({
        mastra,
        storage: notifications,
        now: new Date(Date.now() + 60_000),
      });
      expect(dispatch.delivered).toHaveLength(0);
    });

    it('does not redeliver a notification when onStepFinish throws after the model finished a step', async () => {
      const { notifications, prompts, requeues, model, agent, mastra, getRecord } = setup({
        onStepFinish: () => {
          throw new Error('step hook failed');
        },
      });
      model.failing = false;
      await agent.getMemory().then(memory => memory?.createThread({ threadId, resourceId }));

      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'review', priority: 'urgent', summary },
        { resourceId, threadId },
      );
      const accepted = (await result.accepted) as {
        action: string;
        output: { status: string; _waitUntilFinished: () => Promise<void> };
      };
      expect(accepted.action).toBe('wake');
      await accepted.output._waitUntilFinished();
      // The model read the notification; only the step hook failed afterwards.
      expect(accepted.output.status).toBe('failed');
      expect(prompts).toHaveLength(1);
      await settleWatcher();
      expect(requeues).toHaveLength(0);

      await expect(getRecord(result.record.id)).resolves.toMatchObject({
        status: 'delivered',
        deliveredSignalId: result.signal!.id,
        deliveryAttempts: 0,
      });
      const dispatch = await dispatchDueNotifications({
        mastra,
        storage: notifications,
        now: new Date(Date.now() + 60_000),
      });
      expect(dispatch.delivered).toHaveLength(0);
      expect(prompts).toHaveLength(1);
    });

    it('leaves a notification seen when it is read through the inbox before its failed wake settles', async () => {
      const { notifications, prompts, requeues, model, agent, mastra, getRecord } = setup();
      let releaseFailure!: () => void;
      model.failGate = new Promise(resolve => {
        releaseFailure = resolve;
      });

      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'review', priority: 'urgent', summary },
        { resourceId, threadId },
      );
      const accepted = (await result.accepted) as {
        action: string;
        output: { status: string; _waitUntilFinished: () => Promise<void> };
      };
      expect(accepted.action).toBe('wake');
      await waitFor(
        async () => prompts.length,
        count => count > 0,
      );

      const inbox = createNotificationInboxTool({ storage: notifications });
      await expect(
        inbox.execute?.({ action: 'read', id: result.record.id }, {
          agent: { agentId: agent.id, threadId, resourceId },
          mastra,
        } as any),
      ).resolves.toMatchObject({ markedSeen: 1 });

      releaseFailure();
      await settleWatcher(accepted.output);
      expect(accepted.output.status).toBe('failed');
      expect(requeues).toHaveLength(0);

      await expect(getRecord(result.record.id)).resolves.toMatchObject({
        status: 'seen',
        deliveredSignalId: result.signal!.id,
        deliveryAttempts: 0,
      });
    });

    it('marks a notification failed when its last attempt fails and nothing else read it', async () => {
      const { notifications, prompts, model, agent, getRecord } = setup();
      let releaseFailure!: () => void;
      model.failGate = new Promise(resolve => {
        releaseFailure = resolve;
      });

      const result = await sendWithPriorAttempts(notifications, agent, 4);
      const accepted = (await result.accepted) as { output: { _waitUntilFinished: () => Promise<void> } };
      await waitFor(
        async () => prompts.length,
        count => count > 0,
      );

      releaseFailure();
      await settleWatcher(accepted.output);
      await expect(getRecord(result.record.id)).resolves.toMatchObject({
        status: 'failed',
        deliveryAttempts: 5,
        lastDeliveryError: expect.stringContaining('provider unavailable'),
      });
    });

    it.each([
      ['returns nothing', () => null],
      ['still has the pre-delivery pending copy', (stale: any) => ({ ...stale, deliveryAttempts: 0 })],
    ] as const)('retries a failed wake when a lagging read replica %s', async (_label, replicaView) => {
      const { notifications, prompts, requeues, model, agent, getRecord } = setup();
      let releaseFailure!: () => void;
      model.failGate = new Promise(resolve => {
        releaseFailure = resolve;
      });

      const result = await sendWithPriorAttempts(notifications, agent, 2);
      const accepted = (await result.accepted) as { output: { _waitUntilFinished: () => Promise<void> } };
      await waitFor(
        async () => prompts.length,
        count => count > 0,
      );

      // From here on, reads come from a replica that hasn't seen the delivery.
      const stale = { ...result.record, status: 'pending' as const, deliveredSignalId: undefined };
      const read = notifications.getNotification.bind(notifications);
      notifications.getNotification = async () => replicaView(stale) as any;

      releaseFailure();
      await settleWatcher(accepted.output);
      notifications.getNotification = read;
      expect(requeues).toEqual([result.record.id]);
      await expect(getRecord(result.record.id)).resolves.toMatchObject({
        status: 'pending',
        deliveredSignalId: result.signal!.id,
        deliveryAttempts: 3,
      });
    });

    it('leaves a notification delivered when the woken run completes', async () => {
      const { requeues, model, agent, getRecord, signalMessages } = setup();
      model.failing = false;

      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'review', priority: 'urgent', summary },
        { resourceId, threadId },
      );
      await expect(result.accepted).resolves.toMatchObject({ action: 'wake' });
      const output = (await result.accepted) as { output?: { _waitUntilFinished(): Promise<void> } };
      await settleWatcher(output.output);
      expect(requeues).toHaveLength(0);

      await expect(getRecord(result.record.id)).resolves.toMatchObject({
        status: 'delivered',
        deliveredSignalId: result.signal!.id,
        deliveryAttempts: 0,
      });
      await expect(signalMessages(result.signal!.id)).resolves.toHaveLength(1);
    });
  });

  it('keeps immediate notification records pending when runtime rejects delivery', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'rejected-notification-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'rejected-notification-agent',
      name: 'Rejected Notification Agent',
      instructions: 'Test',
      model: createTextStreamModel('unused'),
    });
    new Mastra({ agents: { rejectedNotificationAgent: agent }, storage, logger: false });
    const rejectedAccepted = Promise.reject(new Error('signal rejected'));
    // Attach a no-op catch so the rejection is considered handled and never surfaces as an
    // unhandled rejection; the dispatcher attaches its own awaiting handler in try/catch.
    rejectedAccepted.catch(() => {});
    const sendSignal = vi.spyOn(agentThreadStreamRuntime, 'sendSignal').mockReturnValue({
      accepted: rejectedAccepted,
      signal: createSignal({ type: 'notification', tagName: 'notification', contents: 'Rejected' }),
    } as any);

    try {
      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'ci-status', priority: 'medium', summary: 'Rejected notification' },
        { resourceId: 'notification-user', threadId: 'notification-thread' },
      );

      expect(result.accepted).toBeUndefined();
      expect(result.record).toMatchObject({
        status: 'pending',
        deliveryAttempts: 1,
        lastDeliveryError: 'signal rejected',
      });
      expect(result.record.deliveredSignalId).toBeUndefined();
      const stored = await notifications.getNotification({ threadId: 'notification-thread', id: result.record.id });
      expect(stored).toMatchObject({ status: 'pending', deliveryAttempts: 1 });
      expect(stored?.deliveredSignalId).toBeUndefined();
    } finally {
      sendSignal.mockRestore();
    }
  });

  it('schedules a notification for retry when the delivery policy throws at send time', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'throwing-policy-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'throwing-policy-agent',
      name: 'Throwing Policy Agent',
      instructions: 'Test',
      model: createTextStreamModel('unused'),
      notifications: {
        deliveryPolicy: {
          decide: () => {
            throw new Error('owner unavailable');
          },
        },
      },
    });
    const mastra = new Mastra({ agents: { throwingPolicyAgent: agent }, storage, logger: false });
    const ensureDispatch = vi.spyOn(mastra, '__ensureNotificationDispatchReady').mockResolvedValue(undefined as any);
    const sendSignal = vi.spyOn(agentThreadStreamRuntime, 'sendSignal');

    try {
      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'ci-status', priority: 'high', summary: 'Policy throws' },
        { resourceId: 'notification-user', threadId: 'notification-thread' },
      );

      expect(sendSignal).not.toHaveBeenCalled();
      expect(result.signal).toBeUndefined();
      expect(result.record).toMatchObject({
        status: 'pending',
        deliveryAttempts: 1,
        lastDeliveryError: 'owner unavailable',
      });
      expect(result.record.deliverAt).toBeInstanceOf(Date);
      expect(ensureDispatch).toHaveBeenCalled();
      const due = await notifications.listDueNotifications({ now: new Date(Date.now() + 1000) });
      expect(due.map(record => record.id)).toContain(result.record.id);
    } finally {
      sendSignal.mockRestore();
      ensureDispatch.mockRestore();
    }
  });

  it('keeps a rejected notification summary due for retry', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'rejected-summary-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'rejected-summary-agent',
      name: 'Rejected Summary Agent',
      instructions: 'Test',
      model: createTextStreamModel('unused'),
      notifications: {
        deliveryPolicy: {
          decide: ({ now }) => ({ action: 'summarize', summaryAt: now, reason: 'test-summary-now' }),
        },
      },
    });
    const mastra = new Mastra({ agents: { rejectedSummaryAgent: agent }, storage, logger: false });
    const rejectedAccepted = Promise.reject(new Error('summary rejected'));
    rejectedAccepted.catch(() => {});
    const sendSignal = vi.spyOn(agentThreadStreamRuntime, 'sendSignal').mockReturnValue({
      accepted: rejectedAccepted,
      signal: createSignal({ type: 'notification', tagName: 'notification-summary', contents: 'Rejected' }),
    } as any);

    try {
      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'ci-status', priority: 'medium', summary: 'Rejected summary' },
        { resourceId: 'summary-user', threadId: 'summary-thread' },
      );

      expect(result.record).toMatchObject({
        status: 'pending',
        deliveryAttempts: 1,
        lastDeliveryError: 'summary rejected',
      });
      const stored = await notifications.getNotification({ threadId: 'summary-thread', id: result.record.id });
      expect(stored?.summaryAt).toBeInstanceOf(Date);
      await expect(notifications.listDueNotifications({ now: new Date() })).resolves.toMatchObject([
        { id: result.record.id },
      ]);

      for (let attempt = 2; attempt <= MAX_NOTIFICATION_DELIVERY_ATTEMPTS; attempt++) {
        await dispatchDueNotifications({ mastra, storage: notifications, now: new Date() });
        await expect(
          notifications.getNotification({ threadId: 'summary-thread', id: result.record.id }),
        ).resolves.toMatchObject({ deliveryAttempts: attempt });
      }

      await expect(
        notifications.getNotification({ threadId: 'summary-thread', id: result.record.id }),
      ).resolves.toMatchObject({ status: 'failed', deliveryAttempts: MAX_NOTIFICATION_DELIVERY_ATTEMPTS });
      await expect(notifications.listDueNotifications({ now: new Date() })).resolves.toEqual([]);

      await dispatchDueNotifications({ mastra, storage: notifications, now: new Date() });
      expect(sendSignal).toHaveBeenCalledTimes(MAX_NOTIFICATION_DELIVERY_ATTEMPTS);
    } finally {
      sendSignal.mockRestore();
    }
  });

  it('defers an immediate notification whose signal is blocked, without counting a delivery attempt', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'blocked-notification-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'blocked-notification-agent',
      name: 'Blocked Notification Agent',
      instructions: 'Test',
      model: createTextStreamModel('unused'),
    });
    const mastra = new Mastra({ agents: { blockedNotificationAgent: agent }, storage, logger: false });
    const ensureDispatch = vi.spyOn(mastra, '__ensureNotificationDispatchReady').mockResolvedValue(undefined as any);
    const sendSignal = vi.spyOn(agentThreadStreamRuntime, 'sendSignal').mockImplementation(
      (_agent, signal) =>
        ({
          accepted: Promise.resolve({ action: 'blocked', reason: 'thread-blocked', runId: 'other-run' }),
          signal,
        }) as any,
    );

    try {
      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'ci-status', priority: 'urgent', summary: 'Blocked notification' },
        { resourceId: 'notification-user', threadId: 'notification-thread' },
      );

      const stored = await notifications.getNotification({ threadId: 'notification-thread', id: result.record.id });
      expect(stored).toMatchObject({ status: 'pending' });
      expect(stored?.deliveredSignalId).toBeUndefined();
      expect(stored?.deliveryAttempts ?? 0).toBe(0);
      expect(stored?.lastDeliveryError).toBeUndefined();
      // The thread was not reachable: the record stays due so the dispatcher retries it.
      expect(stored?.deliverAt).toBeInstanceOf(Date);
      expect(ensureDispatch).toHaveBeenCalled();
      await expect(notifications.listDueNotifications({ now: new Date(Date.now() + 1000) })).resolves.toMatchObject([
        { id: result.record.id },
      ]);
    } finally {
      sendSignal.mockRestore();
      ensureDispatch.mockRestore();
    }
  });

  it('keeps a notification summary due when its signal is blocked, without counting a delivery attempt', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'blocked-summary-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'blocked-summary-agent',
      name: 'Blocked Summary Agent',
      instructions: 'Test',
      model: createTextStreamModel('unused'),
      notifications: {
        deliveryPolicy: {
          decide: ({ now }) => ({ action: 'summarize', summaryAt: now, reason: 'test-summary-now' }),
        },
      },
    });
    const mastra = new Mastra({ agents: { blockedSummaryAgent: agent }, storage, logger: false });
    const ensureDispatch = vi.spyOn(mastra, '__ensureNotificationDispatchReady').mockResolvedValue(undefined as any);
    const sendSignal = vi.spyOn(agentThreadStreamRuntime, 'sendSignal').mockImplementation(
      (_agent, signal) =>
        ({
          accepted: Promise.resolve({ action: 'blocked', reason: 'thread-blocked', runId: 'other-run' }),
          signal,
        }) as any,
    );

    try {
      const result = await agent.sendNotificationSignal(
        { source: 'github', kind: 'ci-status', priority: 'medium', summary: 'Blocked summary' },
        { resourceId: 'summary-user', threadId: 'summary-thread' },
      );

      const stored = await notifications.getNotification({ threadId: 'summary-thread', id: result.record.id });
      expect(stored).toMatchObject({ status: 'pending' });
      expect(stored?.summarySignalId).toBeUndefined();
      expect(stored?.deliveryAttempts ?? 0).toBe(0);
      expect(stored?.summaryAt).toBeInstanceOf(Date);
      expect(ensureDispatch).toHaveBeenCalled();
      await expect(notifications.listDueNotifications({ now: new Date(Date.now() + 1000) })).resolves.toMatchObject([
        { id: result.record.id },
      ]);
    } finally {
      sendSignal.mockRestore();
      ensureDispatch.mockRestore();
    }
  });

  it('batches active high notifications for full delivery and active medium or low notifications for summaries', async () => {
    let releaseFirst!: () => void;
    const firstFinished = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let streamCount = 0;
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({
      id: 'active-priority-notification-storage',
      domains: { notifications },
    });
    const responseText = 'active response';
    const model = new MockLanguageModelV2({
      doStream: async () => {
        streamCount += 1;
        const currentStream = streamCount;
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'text-start', id: `text-${currentStream}` });
              controller.enqueue({ type: 'text-delta', id: `text-${currentStream}`, delta: responseText });
              controller.enqueue({ type: 'text-end', id: `text-${currentStream}` });
              if (currentStream === 1) await firstFinished;
              controller.enqueue({
                type: 'finish',
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              });
              controller.close();
            },
          }),
        };
      },
    });
    const agent = new Agent({
      id: 'active-priority-notification-agent',
      name: 'Active Priority Notification Agent',
      instructions: 'Test',
      model,
    });
    new Mastra({ agents: { activePriorityNotificationAgent: agent }, storage, logger: false });
    const subscription = await agent.subscribeToThread({
      threadId: 'active-priority-notification-thread',
      resourceId: 'active-priority-notification-user',
    });

    const stream = await agent.stream('Hello', {
      memory: { thread: 'active-priority-notification-thread', resource: 'active-priority-notification-user' },
    });
    await expect(waitForActiveRun(subscription)).resolves.toBe(stream.runId);
    await waitForCondition(() => stream._getImmediateText() === 'active response');

    const high = await agent.sendNotificationSignal(
      { source: 'github', kind: 'ci-status', priority: 'high', summary: 'CI failed' },
      { resourceId: 'active-priority-notification-user', threadId: 'active-priority-notification-thread' },
    );
    const medium = await agent.sendNotificationSignal(
      { source: 'slack', kind: 'mention', priority: 'medium', summary: 'Jane mentioned you' },
      { resourceId: 'active-priority-notification-user', threadId: 'active-priority-notification-thread' },
    );
    const low = await agent.sendNotificationSignal(
      { source: 'calendar', kind: 'event-reminder', priority: 'low', summary: 'Standup starts soon' },
      { resourceId: 'active-priority-notification-user', threadId: 'active-priority-notification-thread' },
    );

    expect(high.signal).toMatchObject({ type: 'notification', tagName: 'notification-summary' });
    expect(high.decision).toMatchObject({ action: 'summarize', reason: 'active-high-summary-then-full' });
    expect(high.record).toMatchObject({
      status: 'pending',
      deliveryReason: 'active-high-summary-then-full',
      summarySignalId: high.signal?.id,
    });
    expect(high.record.summaryAt).toBeUndefined();
    expect(high.record.deliverAt).toBeInstanceOf(Date);
    expect(medium.signal).toMatchObject({ type: 'notification', tagName: 'notification-summary' });
    expect(medium.decision).toMatchObject({ action: 'summarize', reason: 'active-batch-summary' });
    expect(medium.record).toMatchObject({
      status: 'pending',
      deliveryReason: 'active-batch-summary',
      summarySignalId: medium.signal?.id,
    });
    expect(medium.record.summaryAt).toBeUndefined();
    expect(low.signal).toBeUndefined();
    expect(low.decision).toMatchObject({ action: 'summarize', reason: 'active-batch-summary' });
    expect(low.record).toMatchObject({ status: 'pending', deliveryReason: 'active-batch-summary' });
    expect(low.record.summaryAt).toBeInstanceOf(Date);

    releaseFirst();
    // The high-priority summary signal is delivered to the active run, which the
    // agentic loop picks up and processes with an additional model iteration.
    await expect(stream.text).resolves.toBe('active responseactive response');
    expect(streamCount).toBe(2);
    subscription.unsubscribe();
  });

  it('summarizes active high-priority notifications immediately, then delivers full notifications when idle', async () => {
    let releaseFirst!: () => void;
    const firstFinished = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let streamCount = 0;
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'high-active-integration-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'high-active-integration-agent',
      name: 'High Active Integration Agent',
      instructions: 'Test',
      model: new MockLanguageModelV2({
        doStream: async () => {
          streamCount += 1;
          const responseText = `response ${streamCount}`;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: 'text-1' });
                controller.enqueue({ type: 'text-delta', id: 'text-1', delta: responseText });
                controller.enqueue({ type: 'text-end', id: 'text-1' });
                if (streamCount === 1) {
                  await firstFinished;
                }
                controller.enqueue({
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                });
                controller.close();
              },
            }),
          };
        },
      }),
    });
    const mastra = new Mastra({ agents: { highActiveIntegrationAgent: agent }, storage, logger: false });
    const subscription = await agent.subscribeToThread({
      threadId: 'high-active-thread',
      resourceId: 'high-active-user',
    });
    const iterator = subscription.stream[Symbol.asyncIterator]();
    const firstRun = readNextRunWithParts(iterator);

    const stream = await agent.stream('Hello', {
      memory: { thread: 'high-active-thread', resource: 'high-active-user' },
    });
    const streamText = stream.text;
    await expect(waitForActiveRun(subscription)).resolves.toBe(stream.runId);
    await waitForCondition(() => stream._getImmediateText() === 'response 1');

    const result = await agent.sendNotificationSignal(
      { source: 'github', kind: 'ci-status', priority: 'high', summary: 'CI failed on main' },
      { resourceId: 'high-active-user', threadId: 'high-active-thread' },
    );

    expect(result.signal).toMatchObject({ type: 'notification', tagName: 'notification-summary' });
    expect(result.decision).toMatchObject({ action: 'summarize', reason: 'active-high-summary-then-full' });
    expect(result.record).toMatchObject({
      status: 'pending',
      summarySignalId: result.signal?.id,
      deliveryReason: 'active-high-summary-then-full',
    });
    expect(result.record.summaryAt).toBeUndefined();
    expect(result.record.deliverAt).toBeInstanceOf(Date);

    releaseFirst();
    const subscribedSummary = await withTimeout(firstRun, 'Timed out waiting for high-priority summary signal');
    const summaryPart = subscribedSummary.value.parts.find((part: any) => part.type === 'data-signal');
    expect(summaryPart?.data).toMatchObject({
      id: result.signal?.id,
      type: 'notification',
      tagName: 'notification-summary',
      contents: 'github: 1',
      attributes: { pending: 1 },
    });
    // The summary signal is delivered to the active run, triggering an additional model iteration.
    expect(streamCount).toBe(2);
    await expect(
      notifications.getNotification({ threadId: 'high-active-thread', id: result.record.id }),
    ).resolves.toMatchObject({
      status: 'pending',
      summarySignalId: result.signal?.id,
      summaryAt: undefined,
      deliverAt: result.record.deliverAt,
    });

    const deliveryRun = readNextRunWithParts(iterator);
    const dispatchResult = await dispatchDueNotifications({ mastra, storage: notifications, now: new Date() });
    const subscribedDelivery = await withTimeout(deliveryRun, 'Timed out waiting for full high-priority delivery');
    const deliveryPart = subscribedDelivery.value.parts.find((part: any) => part.type === 'data-signal');

    expect(dispatchResult.failed).toEqual([]);
    expect(dispatchResult.signals[0]).toMatchObject({ type: 'notification', tagName: 'notification' });
    expect(deliveryPart?.data).toMatchObject({
      id: dispatchResult.signals[0]?.id,
      type: 'notification',
      tagName: 'notification',
      contents: 'CI failed on main',
      attributes: { source: 'github', kind: 'ci-status', priority: 'high', status: 'delivered' },
    });
    await expect(
      notifications.getNotification({ threadId: 'high-active-thread', id: result.record.id }),
    ).resolves.toMatchObject({
      status: 'delivered',
      deliveredSignalId: dispatchResult.signals[0]?.id,
    });
    await streamText;

    subscription.unsubscribe();
  });

  it('plans due notifications by thread so medium summaries cannot starve high full delivery', async () => {
    let releaseRun!: () => void;
    const runFinished = new Promise<void>(resolve => {
      releaseRun = resolve;
    });
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'priority-dispatch-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'priority-dispatch-agent',
      name: 'Priority Dispatch Agent',
      instructions: 'Test',
      model: new MockLanguageModelV2({
        doStream: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'text-start', id: 'text-1' });
              controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'notification response' });
              controller.enqueue({ type: 'text-end', id: 'text-1' });
              await runFinished;
              controller.enqueue({
                type: 'finish',
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              });
              controller.close();
            },
          }),
        }),
      }),
    });
    const mastra = new Mastra({ agents: { priorityDispatchAgent: agent }, storage, logger: false });
    const dueAt = new Date('2026-06-05T22:56:00Z');
    await notifications.createNotification({
      id: 'medium-ci-pending',
      agentId: 'priority-dispatch-agent',
      resourceId: 'priority-dispatch-user',
      threadId: 'priority-dispatch-thread',
      source: 'github',
      kind: 'pull-request-ci-pending',
      priority: 'medium',
      summary: 'CI is still pending',
      summaryAt: dueAt,
      createdAt: new Date('2026-06-05T22:55:00Z'),
    });
    const high = await notifications.createNotification({
      id: 'high-comment',
      agentId: 'priority-dispatch-agent',
      resourceId: 'priority-dispatch-user',
      threadId: 'priority-dispatch-thread',
      source: 'github',
      kind: 'pull-request-activity',
      priority: 'high',
      summary: 'Devin commented',
      deliverAt: dueAt,
      deliveryReason: 'active-high-summary-then-full',
      createdAt: new Date('2026-06-05T22:55:01Z'),
    });
    await notifications.updateNotification({
      id: high.id,
      threadId: high.threadId,
      summarySignalId: 'previous-summary-signal',
    });

    const dispatchResult = await dispatchDueNotifications({ mastra, storage: notifications, now: dueAt });

    expect(dispatchResult.failed).toEqual([]);
    expect(dispatchResult.signals.map(signal => signal.contents)).toEqual(['Devin commented', 'github: 1']);
    await expect(
      notifications.getNotification({ threadId: 'priority-dispatch-thread', id: 'high-comment' }),
    ).resolves.toMatchObject({
      status: 'delivered',
      deliveredSignalId: dispatchResult.signals[0]?.id,
    });
    await expect(
      notifications.getNotification({ threadId: 'priority-dispatch-thread', id: 'medium-ci-pending' }),
    ).resolves.toMatchObject({
      status: 'pending',
      summaryAt: undefined,
      summarySignalId: dispatchResult.signals[1]?.id,
    });

    releaseRun();
    await nextTick();
  });

  it('dispatches medium-priority active summaries through agent subscriptions without marking records delivered', async () => {
    let releaseFirst!: () => void;
    const firstFinished = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let streamCount = 0;
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'medium-active-dispatch-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'medium-active-dispatch-agent',
      name: 'Medium Active Dispatch Agent',
      instructions: 'Test',
      model: new MockLanguageModelV2({
        doStream: async () => {
          streamCount += 1;
          const responseText = `medium response ${streamCount}`;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: 'text-1' });
                controller.enqueue({ type: 'text-delta', id: 'text-1', delta: responseText });
                controller.enqueue({ type: 'text-end', id: 'text-1' });
                if (streamCount === 1) await firstFinished;
                controller.enqueue({
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                });
                controller.close();
              },
            }),
          };
        },
      }),
    });
    const mastra = new Mastra({ agents: { mediumActiveDispatchAgent: agent }, storage, logger: false });
    const subscription = await agent.subscribeToThread({
      threadId: 'medium-active-thread',
      resourceId: 'medium-active-user',
    });
    const iterator = subscription.stream[Symbol.asyncIterator]();
    const firstRun = readNextRunWithParts(iterator);

    await notifications.createNotification({
      id: 'medium-active-notification',
      agentId: 'medium-active-dispatch-agent',
      resourceId: 'medium-active-user',
      threadId: 'medium-active-thread',
      source: 'slack',
      kind: 'mention',
      priority: 'medium',
      summary: 'Jane mentioned you',
      summaryAt: new Date('2026-05-30T12:00:00Z'),
    });
    const stream = await agent.stream('Hello', {
      memory: { thread: 'medium-active-thread', resource: 'medium-active-user' },
    });
    const streamText = stream.text;
    await expect(waitForActiveRun(subscription)).resolves.toBe(stream.runId);
    await waitForCondition(() => stream._getImmediateText() === 'medium response 1');

    const dispatchResult = await dispatchDueNotifications({
      mastra,
      storage: notifications,
      now: new Date('2026-05-30T12:00:01Z'),
    });
    expect(dispatchResult.failed).toEqual([]);
    expect(dispatchResult.signals[0]).toMatchObject({ type: 'notification', tagName: 'notification-summary' });

    releaseFirst();
    const subscribedSummary = await withTimeout(firstRun, 'Timed out waiting for medium active summary signal');
    const summaryPart = subscribedSummary.value.parts.find((part: any) => part.type === 'data-signal');
    expect(summaryPart?.data).toMatchObject({
      id: dispatchResult.signals[0]?.id,
      type: 'notification',
      tagName: 'notification-summary',
      contents: 'slack: 1',
      attributes: { pending: 1 },
    });
    // The summary signal is delivered to the active run, triggering an additional model iteration.
    expect(streamCount).toBe(2);
    await expect(
      notifications.getNotification({ threadId: 'medium-active-thread', id: 'medium-active-notification' }),
    ).resolves.toMatchObject({
      status: 'pending',
      summaryAt: undefined,
      summarySignalId: dispatchResult.signals[0]?.id,
    });
    await streamText;

    subscription.unsubscribe();
  });

  it('saves and dispatches low-priority idle notification summaries through agent subscriptions without starting a run', async () => {
    let streamCount = 0;
    const pubsub = new AsyncCallbackPubSub();
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'low-priority-notification-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'low-priority-notification-agent',
      name: 'Low Priority Notification Agent',
      instructions: 'Test',
      model: new MockLanguageModelV2({
        doStream: async () => {
          streamCount += 1;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }]),
          };
        },
      }),
    });
    const mastra = new Mastra({ agents: { lowPriorityNotificationAgent: agent }, storage, logger: false, pubsub });
    const subscription = await agent.subscribeToThread({
      threadId: 'notification-thread',
      resourceId: 'notification-user',
    });

    const result = await agent.sendNotificationSignal(
      { source: 'mastracode', kind: 'manual', priority: 'low', summary: 'Read when you have time' },
      { resourceId: 'notification-user', threadId: 'notification-thread' },
    );

    await nextTick();
    expect(streamCount).toBe(0);
    expect(result.signal).toBeUndefined();
    expect(result.accepted).toBeUndefined();
    expect(result).toMatchObject({
      decision: { action: 'summarize', reason: 'idle-low-summary' },
      record: { status: 'pending', deliveryReason: 'idle-low-summary' },
    });
    expect(result.record.deliverAt).toBeUndefined();
    expect(result.record.summaryAt).toBeInstanceOf(Date);

    const dispatchNow = new Date((result.record.summaryAt?.getTime() ?? Date.now()) + 1);
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
    const dispatchResult = await dispatchDueNotifications({ mastra, storage: notifications, now: dispatchNow });
    const subscribedRun = await withTimeout(
      nextRun,
      'Timed out waiting for low-priority notification summary broadcast',
    );

    expect(dispatchResult.failed).toEqual([]);
    expect(dispatchResult.signals[0]).toMatchObject({ type: 'notification', tagName: 'notification-summary' });
    expect(streamCount).toBe(0);
    const signalPart = subscribedRun.value.parts.find((part: any) => part.type === 'data-signal');
    expect(signalPart?.data).toMatchObject({
      id: dispatchResult.signals[0]?.id,
      type: 'notification',
      tagName: 'notification-summary',
      contents: 'mastracode: 1',
      attributes: { pending: 1 },
    });
    await expect(
      notifications.getNotification({ threadId: 'notification-thread', id: result.record.id }),
    ).resolves.toMatchObject({
      status: 'pending',
      summaryAt: undefined,
      summarySignalId: dispatchResult.signals[0]?.id,
    });

    subscription.unsubscribe();
  });

  it('notification inbox read injects a real notification signal through agent subscriptions', async () => {
    let streamCount = 0;
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'inbox-read-delivery-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'inbox-read-delivery-agent',
      name: 'Inbox Read Delivery Agent',
      instructions: 'Test',
      model: new MockLanguageModelV2({
        doStream: async () => {
          streamCount += 1;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          };
        },
      }),
    });
    const mastra = new Mastra({ agents: { inboxReadDeliveryAgent: agent }, storage, logger: false });
    const tool = createNotificationInboxTool({ storage: notifications });
    await notifications.createNotification({
      id: 'inbox-read-notification',
      agentId: 'inbox-read-delivery-agent',
      resourceId: 'inbox-read-user',
      threadId: 'inbox-read-thread',
      source: 'github',
      kind: 'ci-status',
      priority: 'medium',
      summary: 'CI failed on main',
    });
    const subscription = await agent.subscribeToThread({
      threadId: 'inbox-read-thread',
      resourceId: 'inbox-read-user',
    });
    const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());

    const result = await tool.execute?.({ action: 'read', id: 'inbox-read-notification' }, {
      agent: { agentId: 'inbox-read-delivery-agent', threadId: 'inbox-read-thread', resourceId: 'inbox-read-user' },
      mastra,
    } as any);
    const subscribedRun = await withTimeout(nextRun, 'Timed out waiting for inbox read notification delivery');
    const signalPart = subscribedRun.value.parts.find((part: any) => part.type === 'data-signal');

    expect(result).toMatchObject({ message: '1 notification will now be delivered.', delivered: 1 });
    expect(signalPart?.data).toMatchObject({
      type: 'notification',
      tagName: 'notification',
      contents: 'CI failed on main',
      attributes: { source: 'github', kind: 'ci-status', priority: 'medium', status: 'delivered' },
    });
    expect(streamCount).toBe(1);
    await expect(
      notifications.getNotification({ threadId: 'inbox-read-thread', id: 'inbox-read-notification' }),
    ).resolves.toMatchObject({
      status: 'seen',
      deliveredSignalId: signalPart?.data.id,
    });

    subscription.unsubscribe();
  });

  it('notification inbox read marks already-delivered notifications seen without injecting another signal', async () => {
    let streamCount = 0;
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({
      id: 'inbox-read-already-delivered-storage',
      domains: { notifications },
    });
    const agent = new Agent({
      id: 'inbox-read-already-delivered-agent',
      name: 'Inbox Read Already Delivered Agent',
      instructions: 'Test',
      model: new MockLanguageModelV2({
        doStream: async () => {
          streamCount += 1;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }]),
          };
        },
      }),
    });
    const mastra = new Mastra({ agents: { inboxReadAlreadyDeliveredAgent: agent }, storage, logger: false });
    const tool = createNotificationInboxTool({ storage: notifications });
    await notifications.createNotification({
      id: 'already-delivered-notification',
      agentId: 'inbox-read-already-delivered-agent',
      resourceId: 'already-delivered-user',
      threadId: 'already-delivered-thread',
      source: 'github',
      kind: 'ci-status',
      priority: 'high',
      summary: 'CI failed earlier',
    });
    await notifications.updateNotification({
      threadId: 'already-delivered-thread',
      id: 'already-delivered-notification',
      status: 'delivered',
      deliveredSignalId: 'existing-signal-id',
    });

    const result = await tool.execute?.({ action: 'read', id: 'already-delivered-notification' }, {
      agent: {
        agentId: 'inbox-read-already-delivered-agent',
        threadId: 'already-delivered-thread',
        resourceId: 'already-delivered-user',
      },
      mastra,
    } as any);

    expect(result).toMatchObject({ delivered: 0, markedSeen: 1, message: 'No unread notifications needed delivery.' });
    expect(streamCount).toBe(0);
    await expect(
      notifications.getNotification({ threadId: 'already-delivered-thread', id: 'already-delivered-notification' }),
    ).resolves.toMatchObject({
      status: 'seen',
      deliveredSignalId: 'existing-signal-id',
    });
  });

  it('dispatches low-priority idle notification summaries without subscribers', async () => {
    let streamCount = 0;
    const pubsub = new AsyncCallbackPubSub();
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'no-subscriber-notification-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'no-subscriber-notification-agent',
      name: 'No Subscriber Notification Agent',
      instructions: 'Test',
      model: new MockLanguageModelV2({
        doStream: async () => {
          streamCount += 1;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }]),
          };
        },
      }),
    });
    const mastra = new Mastra({ agents: { noSubscriberNotificationAgent: agent }, storage, logger: false, pubsub });

    const result = await agent.sendNotificationSignal(
      { source: 'mastracode', kind: 'manual', priority: 'low', summary: 'No one is watching' },
      { resourceId: 'notification-user', threadId: 'notification-thread' },
    );
    const dispatchNow = new Date((result.record.summaryAt?.getTime() ?? Date.now()) + 1);
    const dispatchResult = await withTimeout(
      dispatchDueNotifications({ mastra, storage: notifications, now: dispatchNow }),
      'Timed out dispatching low-priority notification summary without subscribers',
    );

    expect(dispatchResult.failed).toEqual([]);
    expect(dispatchResult.signals[0]).toMatchObject({ type: 'notification', tagName: 'notification-summary' });
    expect(streamCount).toBe(0);
    await expect(
      notifications.getNotification({ threadId: 'notification-thread', id: result.record.id }),
    ).resolves.toMatchObject({
      status: 'pending',
      summaryAt: undefined,
      summarySignalId: dispatchResult.signals[0]?.id,
    });
  });

  it('defers notification records without starting an idle run', async () => {
    let streamCount = 0;
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'deferred-notification-storage', domains: { notifications } });
    const deliverAt = new Date('2026-05-30T12:00:00Z');
    const agent = new Agent({
      id: 'deferred-notification-agent',
      name: 'Deferred Notification Agent',
      instructions: 'Test',
      model: new MockLanguageModelV2({
        doStream: async () => {
          streamCount += 1;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }]),
          };
        },
      }),
      notifications: {
        deliveryPolicy: {
          decide: () => ({ action: 'defer', deliverAt, reason: 'after-hours' }),
        },
      },
    });
    new Mastra({ agents: { deferredNotificationAgent: agent }, storage, logger: false });

    const result = await agent.sendNotificationSignal(
      {
        source: 'calendar',
        kind: 'event-reminder',
        summary: 'Planning starts tomorrow',
      },
      { resourceId: 'notification-user', threadId: 'notification-thread' },
    );

    await nextTick();
    expect(streamCount).toBe(0);
    expect(result).toMatchObject({
      decision: { action: 'defer', reason: 'after-hours' },
      record: { status: 'pending', deliveryReason: 'after-hours' },
    });
    expect(result.signal).toBeUndefined();
    expect(result.accepted).toBeUndefined();
    expect(result.record.deliverAt?.toISOString()).toBe(deliverAt.toISOString());
  });

  it('coalesces pending notification records through sendNotificationSignal', async () => {
    const notifications = new InMemoryNotificationsStorage();
    const storage = new MastraCompositeStore({ id: 'coalesced-notification-storage', domains: { notifications } });
    const agent = new Agent({
      id: 'coalesced-notification-agent',
      name: 'Coalesced Notification Agent',
      instructions: 'Test',
      model: createTextStreamModel('notification response'),
      notifications: {
        deliveryPolicy: {
          default: { action: 'summarize', summaryAt: new Date('2026-05-30T12:00:00Z') },
        },
      },
    });
    new Mastra({ agents: { coalescedNotificationAgent: agent }, storage, logger: false });

    const first = await agent.sendNotificationSignal(
      {
        source: 'github',
        kind: 'ci-status',
        summary: 'CI failed: one test',
        dedupeKey: 'main-ci',
      },
      { resourceId: 'notification-user', threadId: 'notification-thread' },
    );
    const second = await agent.sendNotificationSignal(
      {
        source: 'github',
        kind: 'ci-status',
        summary: 'CI failed: three tests',
        dedupeKey: 'main-ci',
      },
      { resourceId: 'notification-user', threadId: 'notification-thread' },
    );

    expect(second.record.id).toBe(first.record.id);
    expect(second.record).toMatchObject({ status: 'pending', summary: 'CI failed: three tests', coalescedCount: 2 });
    await expect(notifications.listNotifications({ threadId: 'notification-thread' })).resolves.toHaveLength(1);
  });

  // Two processes that report the same event pass the same key: the thread gets one row and one wake. (COR-1740)
  describe('when senders pass an idempotency key', () => {
    const resourceId = 'idempotent-user';
    const threadId = 'idempotent-thread';
    const report = {
      source: 'factory',
      kind: 'run-end',
      priority: 'medium' as const,
      summary: 'The work session for #13 finished.',
    };
    const target = (thread = threadId) => ({
      resourceId,
      threadId: thread,
      ifIdle: { streamOptions: { memory: { resource: resourceId, thread } } },
    });

    function setup({
      notifications = new InMemoryNotificationsStorage(),
      decide,
    }: {
      notifications?: NotificationsStorage;
      decide?: NotificationDeliveryPolicyDecider;
    } = {}) {
      const storage = new MastraCompositeStore({ id: 'idempotent-storage', domains: { notifications } });
      const memory = new MockMemory();
      let modelCalls = 0;
      const agent = new Agent({
        id: 'idempotent-agent',
        name: 'Idempotent Agent',
        instructions: 'Test',
        model: new MockLanguageModelV2({
          doStream: async () => {
            modelCalls += 1;
            return {
              rawCall: { rawPrompt: null, rawSettings: {} },
              warnings: [],
              stream: convertArrayToReadableStream([
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 'text-1' },
                { type: 'text-delta', id: 'text-1', delta: 'Noted.' },
                { type: 'text-end', id: 'text-1' },
                { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
              ]),
            };
          },
        }),
        memory,
        ...(decide ? { notifications: { deliveryPolicy: { decide } } } : {}),
      });
      const mastra = new Mastra({ agents: { idempotentAgent: agent }, storage, logger: false });
      const savedReports = async (thread = threadId) => {
        const { messages } = await memory.recall({ threadId: thread, resourceId, perPage: false });
        return messages.filter(
          message => message.role !== 'assistant' && JSON.stringify(message.content).includes(report.summary),
        );
      };
      // The woken run's saved reply marks its end.
      const waitForReplies = (count: number, thread = threadId) =>
        waitFor(
          async () => (await memory.recall({ threadId: thread, resourceId, perPage: false })).messages,
          messages => messages.filter(message => message.role === 'assistant').length >= count,
        );
      return { notifications, memory, agent, mastra, modelCalls: () => modelCalls, savedReports, waitForReplies };
    }

    it('wakes the thread once when two senders report the same event at the same time', async () => {
      const { notifications, memory, agent, modelCalls } = setup();
      await memory.createThread({ threadId, resourceId });

      const results = await Promise.all([
        agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:1:done' }, target()),
        agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:1:done' }, target()),
      ]);

      const sent = results.filter(result => !result.duplicate);
      expect(sent).toHaveLength(1);
      expect(results.filter(result => result.duplicate)).toHaveLength(1);
      const accepted = await sent[0]!.accepted;
      if (accepted?.action !== 'wake') throw new Error(`expected a wake, got ${accepted?.action}`);
      await accepted.output._waitUntilFinished();
      expect(modelCalls()).toBe(1);
      await expect(notifications.listNotifications({ threadId })).resolves.toHaveLength(1);
    });

    it('returns the delivered notification without waking the thread when the event is reported again', async () => {
      const { memory, agent, waitForReplies } = setup();
      await memory.createThread({ threadId, resourceId });
      const first = await agent.sendNotificationSignal(
        { ...report, idempotencyKey: 'factory:run-end:2:done' },
        target(),
      );
      await first.accepted;
      await waitForReplies(1);

      const again = await agent.sendNotificationSignal(
        { ...report, summary: 'Session #13 is done.', idempotencyKey: 'factory:run-end:2:done' },
        target(),
      );

      expect(again).toMatchObject({
        duplicate: true,
        decision: { action: 'persist', reason: 'duplicate' },
        record: { id: first.record.id, status: 'delivered', summary: report.summary },
      });
      expect(again.signal).toBeUndefined();
      expect(again.accepted).toBeUndefined();
    });

    it('delivers the same key to each thread it is sent to', async () => {
      const { memory, agent, waitForReplies } = setup();
      await memory.createThread({ threadId: 'idempotent-thread-a', resourceId });
      await memory.createThread({ threadId: 'idempotent-thread-b', resourceId });

      const a = await agent.sendNotificationSignal(
        { ...report, idempotencyKey: 'factory:run-end:3:done' },
        target('idempotent-thread-a'),
      );
      const b = await agent.sendNotificationSignal(
        { ...report, idempotencyKey: 'factory:run-end:3:done' },
        target('idempotent-thread-b'),
      );

      expect([a.duplicate, b.duplicate]).toEqual([undefined, undefined]);
      await expect(a.accepted).resolves.toMatchObject({ action: 'wake' });
      await expect(b.accepted).resolves.toMatchObject({ action: 'wake' });
      await waitForReplies(1, 'idempotent-thread-a');
      await waitForReplies(1, 'idempotent-thread-b');
      expect([a.record.status, b.record.status]).toEqual(['delivered', 'delivered']);
    });

    // Stands in for a sender whose process exits right after its insert committed: the row is
    // stored, and nothing after the insert runs.
    class ExitsAfterInsert extends InMemoryNotificationsStorage {
      override async createNotificationOnce(input: CreateNotificationInput & { id: string }) {
        await super.createNotificationOnce(input);
        throw new Error('process exited');
      }
    }
    const afterGuard = () => new Date(Date.now() + NOTIFICATION_IDEMPOTENCY_GUARD_MS + 1000);
    // A policy call the test finishes by hand, to run a dispatch pass while it is pending.
    function heldDecision(decision: Awaited<ReturnType<NotificationDeliveryPolicyDecider>>) {
      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let calls = 0;
      return {
        decide: async () => {
          calls += 1;
          if (calls === 1) await released;
          return decision;
        },
        release,
        started: () =>
          waitFor(
            async () => calls,
            count => count > 0,
          ),
      };
    }

    // The row is inserted with a guard `deliverAt`, so the dispatcher sends what a sender that
    // exited before sending never sent.
    it('delivers a notification once through the dispatcher when its sender exits after storing it', async () => {
      const streamOptions = { memory: { resource: resourceId, thread: threadId } };
      const { notifications, memory, agent, mastra, modelCalls, savedReports, waitForReplies } = setup({
        notifications: new ExitsAfterInsert(),
        decide: () => ({ action: 'deliver', streamOptions }),
      });
      await memory.createThread({ threadId, resourceId });

      await expect(
        agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:4:done' }, target()),
      ).rejects.toThrow('process exited');

      const [stored] = await notifications.listNotifications({ threadId });
      expect(stored).toMatchObject({ status: 'pending' });
      expect(stored!.deliverAt!.getTime()).toBeGreaterThan(Date.now());
      expect(modelCalls()).toBe(0);

      const dispatch = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });

      expect(dispatch.delivered).toHaveLength(1);
      await waitForReplies(1);
      await expect(savedReports()).resolves.toHaveLength(1);
      await expect(notifications.getNotification({ threadId, id: stored!.id })).resolves.toMatchObject({
        status: 'delivered',
      });
    });

    // The row carries the summary time its decision chose, so the dispatcher finishes the
    // summary and has no due time for a full delivery.
    it('emits only the summary through the dispatcher when a summarizing sender exits after storing it', async () => {
      const streamOptions = { memory: { resource: resourceId, thread: threadId } };
      const { notifications, memory, agent, mastra } = setup({
        notifications: new ExitsAfterInsert(),
        decide: ({ now }) => ({ action: 'summarize', summaryAt: now, reason: 'busy', streamOptions }),
      });
      await memory.createThread({ threadId, resourceId });

      await expect(
        agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:10:done' }, target()),
      ).rejects.toThrow('process exited');

      const dispatch = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });

      expect(dispatch.signals.map(signal => signal.tagName)).toEqual(['notification-summary']);
      const [stored] = await notifications.listNotifications({ threadId });
      expect(stored?.status).toBe('pending');
      expect(stored?.deliverAt).toBeUndefined();
    });

    // The summary branch's first write keeps the guard `summaryAt`, so a sender that exits after
    // it and before the summary signal goes out leaves a row the dispatcher still summarizes.
    it('emits the summary once through the dispatcher when a sender exits before sending it', async () => {
      class ExitsAfterFirstUpdate extends InMemoryNotificationsStorage {
        #exited = false;
        override async updateNotification(input: UpdateNotificationInput) {
          const updated = await super.updateNotification(input);
          if (!this.#exited) {
            this.#exited = true;
            throw new Error('process exited');
          }
          return updated;
        }
      }
      const streamOptions = { memory: { resource: resourceId, thread: threadId } };
      const { notifications, memory, agent, mastra } = setup({
        notifications: new ExitsAfterFirstUpdate(),
        decide: ({ now }) => ({ action: 'summarize', summaryAt: now, reason: 'busy', streamOptions }),
      });
      await memory.createThread({ threadId, resourceId });

      await expect(
        agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:14:done' }, target()),
      ).rejects.toThrow('process exited');

      const dispatch = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });
      const again = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });

      expect(dispatch.signals.map(signal => signal.tagName)).toEqual(['notification-summary']);
      expect(again.signals).toEqual([]);
    });

    it('lets the dispatcher pick up a notification whose policy threw when the sender exits after storing it', async () => {
      const streamOptions = { memory: { resource: resourceId, thread: threadId } };
      let calls = 0;
      const { notifications, memory, agent, mastra } = setup({
        notifications: new ExitsAfterInsert(),
        // Throws at send time only; the dispatcher's own policy call succeeds.
        decide: () => {
          calls += 1;
          if (calls === 1) throw new Error('policy unavailable');
          return { action: 'deliver', streamOptions };
        },
      });
      await memory.createThread({ threadId, resourceId });

      await expect(
        agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:15:done' }, target()),
      ).rejects.toThrow('process exited');

      const dispatch = await dispatchDueNotifications({
        mastra,
        storage: notifications,
        now: new Date(Date.now() + 1000),
      });

      expect(dispatch.delivered).toHaveLength(1);
    });

    it('delivers nothing while a slow policy runs, then discards the notification as it decided', async () => {
      const held = heldDecision({ action: 'discard', reason: 'muted' });
      const { notifications, memory, agent, mastra, modelCalls, savedReports } = setup({ decide: held.decide });
      await memory.createThread({ threadId, resourceId });

      const sending = agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:11:done' }, target());
      await held.started();
      const dispatch = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });

      expect(dispatch.delivered).toEqual([]);
      await expect(notifications.listNotifications({ threadId })).resolves.toEqual([]);

      held.release();
      const result = await sending;

      expect(result.record.status).toBe('discarded');
      expect(modelCalls()).toBe(0);
      await expect(savedReports()).resolves.toEqual([]);
    });

    it('delivers nothing while a slow policy runs, then persists the notification as it decided', async () => {
      const held = heldDecision({ action: 'persist', reason: 'quiet' });
      const { notifications, memory, agent, mastra, modelCalls } = setup({ decide: held.decide });
      await memory.createThread({ threadId, resourceId });

      const sending = agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:12:done' }, target());
      await held.started();
      const dispatch = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });

      expect(dispatch.delivered).toEqual([]);
      held.release();
      const result = await sending;

      const stored = await notifications.getNotification({ threadId, id: result.record.id });
      expect(stored?.status).toBe('pending');
      expect(stored?.deliverAt).toBeUndefined();
      expect(modelCalls()).toBe(0);
    });

    // A batch inserts every keyed row before it acts on any. While a later item's policy runs,
    // an earlier row's guard can pass and a dispatcher delivers it; the sender's claim on that
    // row then fails, so it does not deliver the row a second time.
    it('does not deliver a batch row again after the dispatcher delivered it during a slow policy', async () => {
      const streamOptions = { memory: { resource: resourceId, thread: threadId } };
      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let secondPolicyStarted = false;
      const { notifications, memory, agent, mastra, modelCalls, waitForReplies } = setup({
        decide: async ({ record }) => {
          if (record.summary !== 'second') return { action: 'deliver', streamOptions };
          if (!secondPolicyStarted) {
            secondPolicyStarted = true;
            await released;
          }
          return { action: 'persist' };
        },
      });
      await memory.createThread({ threadId, resourceId });

      const sending = agent.sendNotificationSignal(
        [
          { ...report, summary: 'first', idempotencyKey: 'factory:run-end:16:first' },
          { ...report, summary: 'second', idempotencyKey: 'factory:run-end:16:second' },
        ],
        target(),
      );
      await waitFor(
        async () => secondPolicyStarted,
        started => started,
      );
      const dispatch = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });
      expect(dispatch.delivered.map(record => record.summary)).toEqual(['first']);
      await waitForReplies(1);
      release();
      const [first] = await sending;

      expect(first?.signal).toBeUndefined();
      expect(first?.accepted).toBeUndefined();
      expect(first?.runId).toBeUndefined();
      expect(first?.decision).toMatchObject({ action: 'defer', reason: 'claimed-by-dispatcher' });
      expect(first?.record.status).toBe('delivered');
      expect(modelCalls()).toBe(1);
    });

    // The clearing pass runs after the whole batch. A schedule written to a row in between, here
    // standing in for the requeue of a failed wake, must survive it.
    it('keeps a schedule written to a batch row after the sender acted on it', async () => {
      const firstId = notificationIdForIdempotencyKey('factory:run-end:17:first');
      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let secondWriteHeld = false;
      class HoldsSecondWrite extends InMemoryNotificationsStorage {
        override async updateNotification(input: UpdateNotificationInput) {
          if (input.deliveryReason === 'quiet') {
            secondWriteHeld = true;
            await released;
          }
          return super.updateNotification(input);
        }
      }
      const { notifications, memory, agent } = setup({
        notifications: new HoldsSecondWrite(),
        decide: ({ record }) =>
          record.summary === 'second' ? { action: 'persist', reason: 'quiet' } : { action: 'deliver' },
      });
      await memory.createThread({ threadId, resourceId });

      const sending = agent.sendNotificationSignal(
        [
          { ...report, summary: 'first', idempotencyKey: 'factory:run-end:17:first' },
          { ...report, summary: 'second', idempotencyKey: 'factory:run-end:17:second' },
        ],
        // The idle thread is asked to persist, so the first row's signal is stored without a run
        // and the row stays pending with its guard.
        { ...target(), ifIdle: { behavior: 'persist' as const } },
      );
      await waitFor(
        async () => secondWriteHeld,
        held => held,
      );
      const requeuedAt = new Date(Date.now() + 5_000);
      await notifications.updateNotification({ threadId, id: firstId, deliverAt: requeuedAt });
      release();
      await sending;

      const stored = await notifications.getNotification({ threadId, id: firstId });
      expect(stored?.status).toBe('pending');
      expect(stored?.deliverAt?.getTime()).toBe(requeuedAt.getTime());
    });

    it('does not overwrite a row the dispatcher delivered after its policy threw', async () => {
      const streamOptions = { memory: { resource: resourceId, thread: threadId } };
      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let firstCalls = 0;
      let secondPolicyStarted = false;
      const { notifications, memory, agent, mastra, waitForReplies } = setup({
        decide: async ({ record }) => {
          if (record.summary === 'first') {
            firstCalls += 1;
            // Throws at send time only; the dispatcher's own policy call succeeds.
            if (firstCalls === 1) throw new Error('policy unavailable');
            return { action: 'deliver', streamOptions };
          }
          if (!secondPolicyStarted) {
            secondPolicyStarted = true;
            await released;
          }
          return { action: 'persist' };
        },
      });
      await memory.createThread({ threadId, resourceId });

      const sending = agent.sendNotificationSignal(
        [
          { ...report, summary: 'first', idempotencyKey: 'factory:run-end:18:first' },
          { ...report, summary: 'second', idempotencyKey: 'factory:run-end:18:second' },
        ],
        target(),
      );
      await waitFor(
        async () => secondPolicyStarted,
        started => started,
      );
      const dispatch = await dispatchDueNotifications({
        mastra,
        storage: notifications,
        now: new Date(Date.now() + 1000),
      });
      expect(dispatch.delivered.map(record => record.summary)).toEqual(['first']);
      await waitForReplies(1);
      release();
      const [first] = await sending;

      expect(first?.record.status).toBe('delivered');
      expect(first?.decision).toMatchObject({ action: 'defer', reason: 'claimed-by-dispatcher' });
      const stored = await notifications.getNotification({ threadId, id: first!.record.id });
      expect(stored).toMatchObject({ status: 'delivered', deliveryAttempts: 0 });
      expect(stored?.lastDeliveryError).toBeUndefined();
    });

    // A keyed `defer` is not claimed while its time is ahead. If the time passes before the
    // sender records its decision and a dispatcher claims the row meanwhile, the sender's write
    // must not put the passed time back over the claim, or a second pass sends the row again.
    it('sends a deferred row once when a dispatcher claims it while the sender records its decision', async () => {
      const streamOptions = { memory: { resource: resourceId, thread: threadId } };
      const deliverAt = new Date(Date.now() + 60_000);
      const afterDeliverAt = new Date(deliverAt.getTime() + 1000);
      const gate = () => {
        let resolve!: () => void;
        const promise = new Promise<void>(done => {
          resolve = done;
        });
        return { promise, resolve };
      };
      const gates = { reason: gate(), delivered: gate() };
      const reached = { reason: false, delivered: false };
      class HoldsTwoWrites extends InMemoryNotificationsStorage {
        override async updateNotification(input: UpdateNotificationInput) {
          if (input.deliveryReason === 'later') {
            reached.reason = true;
            await gates.reason.promise;
          }
          if (input.status === 'delivered') {
            reached.delivered = true;
            await gates.delivered.promise;
          }
          return super.updateNotification(input);
        }
      }
      const { notifications, memory, agent, mastra } = setup({
        notifications: new HoldsTwoWrites(),
        decide: () => ({ action: 'defer', deliverAt, reason: 'later', streamOptions }),
      });
      await memory.createThread({ threadId, resourceId });

      const sending = agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:19:done' }, target());
      await waitFor(
        async () => reached.reason,
        held => held,
      );
      // The first pass claims the row and sends it, then waits on its `delivered` write.
      const firstPass = dispatchDueNotifications({ mastra, storage: notifications, now: afterDeliverAt });
      await waitFor(
        async () => reached.delivered,
        held => held,
      );
      gates.reason.resolve();
      await sending;
      const secondPass = await dispatchDueNotifications({ mastra, storage: notifications, now: afterDeliverAt });
      gates.delivered.resolve();
      const first = await firstPass;

      expect(first.signals.length + secondPass.signals.length).toBe(1);
    });

    // The built-in policy summarizes a high-priority notification on an active thread now and
    // delivers it in full later. A keyed row holds the full delivery behind the first summary, so
    // no dispatch pass sends the full notification before that summary is handled.
    describe('when a high-priority notification reaches an active thread', () => {
      function setupActiveThread(notifications: InMemoryNotificationsStorage) {
        const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('busy', 'later');
        const storage = new MastraCompositeStore({ id: 'idempotent-high-storage', domains: { notifications } });
        const agent = new Agent({ id: 'idempotent-high-agent', name: 'High Agent', instructions: 'Test', model });
        const mastra = new Mastra({ agents: { idempotentHighAgent: agent }, storage, logger: false });
        const start = async () => {
          const subscription = await agent.subscribeToThread({ threadId, resourceId });
          const stream = await agent.stream('Hello', { memory: { thread: threadId, resource: resourceId } });
          await expect(waitForActiveRun(subscription)).resolves.toBe(stream.runId);
          await waitForCondition(() => stream._getImmediateText() === 'busy');
          // Ends the run, so the thread is idle for the passes that follow.
          const finish = async () => {
            releaseFirst();
            await stream.text;
            subscription.unsubscribe();
          };
          return finish;
        };
        return { agent, mastra, start, modelRuns: getStreamCount };
      }
      const highReport = { ...report, priority: 'high' as const };
      const tags = (pass: { signals: Array<{ tagName?: string }> }) => pass.signals.map(signal => signal.tagName);

      it('sends no full notification while the sender is held right after its insert', async () => {
        let release!: () => void;
        const released = new Promise<void>(resolve => {
          release = resolve;
        });
        let inserted = false;
        class HoldsAfterInsert extends InMemoryNotificationsStorage {
          override async createNotificationOnce(input: CreateNotificationInput & { id: string }) {
            const result = await super.createNotificationOnce(input);
            inserted = true;
            await released;
            return result;
          }
        }
        const notifications = new HoldsAfterInsert();
        const { agent, mastra, start } = setupActiveThread(notifications);
        const finish = await start();

        const sending = agent.sendNotificationSignal(
          { ...highReport, idempotencyKey: 'factory:run-end:20:done' },
          { resourceId, threadId },
        );
        await waitFor(
          async () => inserted,
          done => done,
        );
        const soon = await dispatchDueNotifications({
          mastra,
          storage: notifications,
          now: new Date(Date.now() + 1000),
        });
        const later = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });

        expect([...tags(soon), ...tags(later)]).not.toContain('notification');
        release();
        await sending;
        await finish();
      });

      it('sends the summary before the full notification when the sender exits after its insert', async () => {
        const notifications = new ExitsAfterInsert();
        const { agent, mastra, start, modelRuns } = setupActiveThread(notifications);
        const finish = await start();

        await expect(
          agent.sendNotificationSignal(
            { ...highReport, idempotencyKey: 'factory:run-end:21:done' },
            { resourceId, threadId },
          ),
        ).rejects.toThrow('process exited');
        await finish();

        const soon = await dispatchDueNotifications({
          mastra,
          storage: notifications,
          now: new Date(Date.now() + 1000),
        });
        const summary = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });
        // The summary woke the thread; full delivery waits until that run is over.
        await waitFor(
          async () => ({
            runs: modelRuns(),
            state: agentThreadStreamRuntime.getThreadState({ resourceId, threadId }, agent.getPubSub()),
          }),
          ({ runs, state }) => runs >= 2 && state === 'idle',
        );
        const full = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });

        expect([...tags(soon), ...tags(summary), ...tags(full)]).toEqual(['notification-summary', 'notification']);
      });

      // Two processes dispatch the dead sender's row. While pass A is still sending the summary,
      // pass B must not send the full notification: no summary id is stored yet to hold it back.
      it('sends no full notification from a second pass while the first is sending the summary', async () => {
        let release!: () => void;
        const released = new Promise<void>(resolve => {
          release = resolve;
        });
        let summaryWriteHeld = false;
        class HoldsSummaryRecord extends ExitsAfterInsert {
          override async updateNotification(input: UpdateNotificationInput) {
            if (input.summarySignalId) {
              summaryWriteHeld = true;
              await released;
            }
            return super.updateNotification(input);
          }
        }
        const notifications = new HoldsSummaryRecord();
        const { agent, mastra, start, modelRuns } = setupActiveThread(notifications);
        const finish = await start();
        await expect(
          agent.sendNotificationSignal(
            { ...highReport, idempotencyKey: 'factory:run-end:23:done' },
            { resourceId, threadId },
          ),
        ).rejects.toThrow('process exited');
        await finish();
        const now = afterGuard();

        const passA = dispatchDueNotifications({ mastra, storage: notifications, now });
        await waitFor(
          async () => summaryWriteHeld,
          held => held,
        );
        const passB = await dispatchDueNotifications({ mastra, storage: notifications, now });
        release();
        const first = await passA;

        expect(tags(first)).toEqual(['notification-summary']);
        expect(tags(passB)).toEqual([]);
        await waitFor(
          async () => ({
            runs: modelRuns(),
            state: agentThreadStreamRuntime.getThreadState({ resourceId, threadId }, agent.getPubSub()),
          }),
          ({ runs, state }) => runs >= 2 && state === 'idle',
        );
        const later = await dispatchDueNotifications({ mastra, storage: notifications, now });
        expect(tags(later)).toEqual(['notification']);
      });

      // The summary claim holds a due full delivery only while the summary is in flight.
      it('leaves the full delivery time a dispatched summary found', async () => {
        const notifications = new ExitsAfterInsert();
        const { agent, mastra, start } = setupActiveThread(notifications);
        const finish = await start();
        await expect(
          agent.sendNotificationSignal(
            { ...highReport, idempotencyKey: 'factory:run-end:24:done' },
            { resourceId, threadId },
          ),
        ).rejects.toThrow('process exited');
        await finish();
        const [before] = await notifications.listNotifications({ threadId });

        const summary = await dispatchDueNotifications({ mastra, storage: notifications, now: afterGuard() });

        expect(tags(summary)).toEqual(['notification-summary']);
        const after = await notifications.getNotification({ threadId, id: before!.id });
        expect(after?.summarySignalId).toBe(summary.signals[0]?.id);
        expect(after?.deliverAt?.getTime()).toBe(before!.deliverAt?.getTime());
      });

      // The summary claim lasts two minutes. A full delivery due a few seconds after the claim
      // comes due while the summary is in flight, and a second pass must not send it then.
      describe('with a full delivery that comes due while the summary is in flight', () => {
        const gate = () => {
          let open!: () => void;
          const opened = new Promise<void>(resolve => {
            open = resolve;
          });
          return { opened, open };
        };
        // Holds the first summary claim right after it is stored, before the summary is emitted.
        class HoldsSummaryClaim extends InMemoryNotificationsStorage {
          held = false;
          readonly gate = gate();
          override async claimNotificationSchedule(
            input: Parameters<InMemoryNotificationsStorage['claimNotificationSchedule']>[0],
          ) {
            const claimed = await super.claimNotificationSchedule(input);
            if (claimed && !this.held && input.next.summaryAt && input.expected.summaryAt) {
              this.held = true;
              await this.gate.opened;
            }
            return claimed;
          }
        }
        const dueRow = async (notifications: InMemoryNotificationsStorage, agentId: string, deliverAt: Date) =>
          notifications.createNotification({
            ...highReport,
            id: 'summary-then-full',
            agentId,
            resourceId,
            threadId,
            summaryAt: new Date(Date.now() - 1000),
            deliverAt,
          });

        it('sends nothing from a second pass and keeps the full delivery time', async () => {
          const notifications = new HoldsSummaryClaim();
          const { agent, mastra, memory } = setup({ notifications });
          await memory.createThread({ threadId, resourceId });
          const deliverAt = new Date(Date.now() + 5_000);
          await dueRow(notifications, agent.id, deliverAt);

          const passA = dispatchDueNotifications({ mastra, storage: notifications, now: new Date() });
          await waitFor(
            async () => notifications.held,
            held => held,
          );
          const passB = await dispatchDueNotifications({
            mastra,
            storage: notifications,
            now: new Date(deliverAt.getTime() + 1000),
          });
          notifications.gate.open();
          const first = await passA;

          expect(tags(first)).toEqual(['notification-summary']);
          expect(tags(passB)).toEqual([]);
          const stored = await notifications.getNotification({ threadId, id: 'summary-then-full' });
          expect(stored?.deliverAt?.getTime()).toBe(deliverAt.getTime());
        });

        it('keeps the full delivery time when the summary is rejected', async () => {
          const notifications = new InMemoryNotificationsStorage();
          const storage = new MastraCompositeStore({ id: 'rejected-summary-storage', domains: { notifications } });
          // The woken run cannot start, so the summary signal is rejected.
          const agent = new Agent({
            id: 'unstartable-agent',
            name: 'Unstartable Agent',
            instructions: 'Test',
            model: () => {
              throw new Error('no model for this thread');
            },
          });
          const mastra = new Mastra({ agents: { unstartableAgent: agent }, storage, logger: false });
          const deliverAt = new Date(Date.now() + 5_000);
          await dueRow(notifications, agent.id, deliverAt);

          const dispatch = await dispatchDueNotifications({ mastra, storage: notifications, now: new Date() });

          expect(dispatch.failed.map(failure => failure.record.id)).toEqual(['summary-then-full']);
          const stored = await notifications.getNotification({ threadId, id: 'summary-then-full' });
          expect(stored?.summarySignalId).toBeUndefined();
          expect(stored?.deliverAt?.getTime()).toBe(deliverAt.getTime());
        });

        it('keeps the full delivery time when the summary is blocked', async () => {
          const notifications = new InMemoryNotificationsStorage();
          const { agent, mastra } = setup({ notifications });
          const deliverAt = new Date(Date.now() + 5_000);
          await dueRow(notifications, agent.id, deliverAt);
          // Stubbed: a real block needs a run of another agent, owned by another process, on this thread.
          const sendSignal = vi.spyOn(agentThreadStreamRuntime, 'sendSignal').mockImplementation(
            (_agent, signal) =>
              ({
                accepted: Promise.resolve({ action: 'blocked', reason: 'thread-blocked', runId: 'other-run' }),
                signal,
              }) as any,
          );

          try {
            await dispatchDueNotifications({ mastra, storage: notifications, now: new Date() });
          } finally {
            sendSignal.mockRestore();
          }

          const stored = await notifications.getNotification({ threadId, id: 'summary-then-full' });
          expect(stored?.summarySignalId).toBeUndefined();
          expect(stored?.deliverAt?.getTime()).toBe(deliverAt.getTime());
        });

        // A decided `deliverAt` just past the insert guard is not held at insert, but falls
        // inside the guard the sender claims a moment later for its summary.
        it('sends no full notification while a keyed sender is sending its summary', async () => {
          // Only `Date` is faked, so the timers `waitFor` uses stay real.
          vi.useFakeTimers({ toFake: ['Date'] });
          try {
            const summaryWrite = gate();
            let summaryWriteHeld = false;
            let atInsert: NotificationRecord | undefined;
            let atClaim: NotificationRecord | null = null;
            class HoldsSender extends InMemoryNotificationsStorage {
              override async createNotificationOnce(input: CreateNotificationInput & { id: string }) {
                const result = await super.createNotificationOnce(input);
                atInsert = result.record;
                // A minute passes before the sender claims the row, so its claim uses a later guard.
                vi.setSystemTime(Date.now() + 60_000);
                return result;
              }
              // The summary branch's first write, made after the sender's claim and before it emits.
              override async updateNotification(input: UpdateNotificationInput) {
                if (input.deliveryReason === 'busy' && !summaryWriteHeld) {
                  summaryWriteHeld = true;
                  atClaim = await this.getNotification({ threadId: input.threadId, id: input.id });
                  await summaryWrite.opened;
                }
                return super.updateNotification(input);
              }
            }
            const notifications = new HoldsSender();
            let deliverAt!: Date;
            const { agent, mastra, memory } = setup({
              notifications,
              // Past the insert guard, so the insert stores it as decided. The dispatcher calls the
              // policy again at delivery time; the send's time is the first.
              decide: ({ now }) => {
                deliverAt ??= new Date(Date.now() + NOTIFICATION_IDEMPOTENCY_GUARD_MS + 30_000);
                return { action: 'summarize', summaryAt: now, deliverAt, reason: 'busy' };
              },
            });
            await memory.createThread({ threadId, resourceId });

            const sending = agent.sendNotificationSignal(
              { ...highReport, idempotencyKey: 'factory:run-end:25:done' },
              { resourceId, threadId },
            );
            await waitFor(
              async () => summaryWriteHeld,
              held => held,
            );
            const claimGuard = atClaim!.summaryAt!;
            // The insert stored the decided time, and the sender's claim held it at its guard.
            expect(atInsert?.deliverAt?.getTime()).toBe(deliverAt.getTime());
            expect(claimGuard.getTime()).toBeGreaterThan(deliverAt.getTime());
            expect(atClaim!.deliverAt?.getTime()).toBe(claimGuard.getTime());
            // After the decided time and before the sender's summary guard, so only the full
            // delivery could be due.
            const pass = await dispatchDueNotifications({
              mastra,
              storage: notifications,
              now: new Date(deliverAt.getTime() + 1000),
            });
            summaryWrite.open();
            const result = await sending;

            expect(tags(pass)).not.toContain('notification');
            expect(result.signal).toMatchObject({ tagName: 'notification-summary' });
            // The idle thread persisted the summary, and the full delivery keeps its decided time.
            const stored = await notifications.getNotification({ threadId, id: result.record.id });
            expect(stored?.status).toBe('pending');
            expect(stored?.summaryAt).toBeUndefined();
            expect(stored?.deliverAt?.getTime()).toBe(deliverAt.getTime());
          } finally {
            vi.useRealTimers();
          }
        });
      });

      // The same outcome an unkeyed send gets ("summarizes active high-priority notifications
      // immediately, then delivers full notifications when idle").
      it('summarizes now and delivers in full when idle, like an unkeyed send', async () => {
        const notifications = new InMemoryNotificationsStorage();
        const { agent, mastra, start } = setupActiveThread(notifications);
        const finish = await start();

        const result = await agent.sendNotificationSignal(
          { ...highReport, idempotencyKey: 'factory:run-end:22:done' },
          { resourceId, threadId },
        );

        expect(result.signal).toMatchObject({ tagName: 'notification-summary' });
        expect(result.decision).toMatchObject({ action: 'summarize', reason: 'active-high-summary-then-full' });
        const stored = await notifications.getNotification({ threadId, id: result.record.id });
        expect(stored).toMatchObject({ status: 'pending', summarySignalId: result.signal?.id, summaryAt: undefined });
        expect(stored?.deliverAt?.getTime()).toBe(result.decision.deliverAt?.getTime());
        await finish();

        const dispatch = await dispatchDueNotifications({ mastra, storage: notifications, now: new Date() });

        expect(tags(dispatch)).toEqual(['notification']);
        await expect(notifications.getNotification({ threadId, id: result.record.id })).resolves.toMatchObject({
          status: 'delivered',
        });
      });
    });

    // Two processes run their dispatch pass at the same moment on one store. Each claims the due
    // row before sending it, so only one sends.
    it('delivers a due notification once when two dispatch passes race', async () => {
      const streamOptions = { memory: { resource: resourceId, thread: threadId } };
      const { notifications, memory, agent, mastra, modelCalls, waitForReplies } = setup({
        decide: () => ({ action: 'deliver', streamOptions }),
      });
      await memory.createThread({ threadId, resourceId });
      await notifications.createNotification({
        ...report,
        id: 'due-for-two-passes',
        agentId: agent.id,
        resourceId,
        threadId,
        deliverAt: new Date(Date.now() - 1000),
      });

      const passes = await Promise.all([
        dispatchDueNotifications({ mastra, storage: notifications }),
        dispatchDueNotifications({ mastra, storage: notifications }),
      ]);

      expect(passes.flatMap(pass => pass.delivered)).toHaveLength(1);
      expect(passes.flatMap(pass => pass.failed)).toEqual([]);
      await waitForReplies(1);
      expect(modelCalls()).toBe(1);
    });

    it('lets a second sender deliver while the policy of the first sender is still running', async () => {
      // `undefined` falls back to the built-in policy, which delivers a medium notification to an idle thread.
      const held = heldDecision(undefined);
      const { memory, agent } = setup({ decide: held.decide });
      await memory.createThread({ threadId, resourceId });

      const first = agent.sendNotificationSignal({ ...report, idempotencyKey: 'factory:run-end:13:done' }, target());
      await held.started();
      const second = await agent.sendNotificationSignal(
        { ...report, idempotencyKey: 'factory:run-end:13:done' },
        target(),
      );
      held.release();

      expect(second.duplicate).toBeUndefined();
      await expect(second.accepted).resolves.toMatchObject({ action: 'wake' });
      await expect(first).resolves.toMatchObject({ duplicate: true, record: { id: second.record.id } });
    });

    it('does not deliver summarized notifications in full once the guard time passes', async () => {
      const { model, releaseFirst } = createBlockingFirstTextStreamModel('busy', 'later');
      const notifications = new InMemoryNotificationsStorage();
      const storage = new MastraCompositeStore({ id: 'idempotent-summary-storage', domains: { notifications } });
      const agent = new Agent({ id: 'idempotent-summary-agent', name: 'Summary Agent', instructions: 'Test', model });
      const mastra = new Mastra({ agents: { idempotentSummaryAgent: agent }, storage, logger: false });
      const subscription = await agent.subscribeToThread({ threadId, resourceId });
      const stream = await agent.stream('Hello', { memory: { thread: threadId, resource: resourceId } });
      await expect(waitForActiveRun(subscription)).resolves.toBe(stream.runId);
      await waitForCondition(() => stream._getImmediateText() === 'busy');

      const medium = await agent.sendNotificationSignal(
        { ...report, idempotencyKey: 'factory:run-end:5:medium' },
        { resourceId, threadId },
      );
      const low = await agent.sendNotificationSignal(
        { ...report, priority: 'low', idempotencyKey: 'factory:run-end:5:low' },
        { resourceId, threadId },
      );
      expect(medium.decision).toMatchObject({ action: 'summarize' });
      expect(low.decision).toMatchObject({ action: 'summarize' });
      // The medium summary went to the active run during the send, and the row records it.
      expect(medium.signal).toMatchObject({ type: 'notification', tagName: 'notification-summary' });
      await expect(medium.accepted).resolves.toMatchObject({ action: 'deliver', runId: stream.runId });
      await expect(notifications.getNotification({ threadId, id: medium.record.id })).resolves.toMatchObject({
        summarySignalId: medium.signal?.id,
      });
      releaseFirst();
      await stream.text;

      const dispatch = await dispatchDueNotifications({
        mastra,
        storage: notifications,
        now: new Date(Date.now() + NOTIFICATION_IDEMPOTENCY_GUARD_MS + 60_000),
      });

      expect(dispatch.signals.filter(signal => signal.tagName === 'notification')).toEqual([]);
      // The medium summary already went out during the send, so its guard `summaryAt` was cleared.
      const summarizedIds = dispatch.signals.flatMap(signal => (signal.metadata?.notificationIds as string[]) ?? []);
      expect(summarizedIds).not.toContain(medium.record.id);
      for (const id of [medium.record.id, low.record.id]) {
        const stored = await notifications.getNotification({ threadId, id });
        expect(stored?.status).toBe('pending');
        expect(stored?.deliverAt).toBeUndefined();
      }
      subscription.unsubscribe();
    });

    it('stores a persisted notification without a delivery time', async () => {
      const { notifications, agent } = setup({ decide: () => ({ action: 'persist' }) });

      const result = await agent.sendNotificationSignal(
        { ...report, idempotencyKey: 'factory:run-end:6:done' },
        target(),
      );

      expect(result.record.deliverAt).toBeUndefined();
      const stored = await notifications.getNotification({ threadId, id: result.record.id });
      expect(stored?.deliverAt).toBeUndefined();
    });

    it('rejects a key that is not a string before storing any notification of the batch', async () => {
      const { notifications, agent } = setup();

      await expect(
        agent.sendNotificationSignal(
          // A JS or JSON caller can pass any value where the type says string.
          [report, { ...report, idempotencyKey: 42 as unknown as string }],
          target(),
        ),
      ).rejects.toThrow('idempotencyKey must be a non-empty string');
      // Two different lone surrogates encode to the same UTF-8 bytes, so they would share an id.
      await expect(
        agent.sendNotificationSignal([report, { ...report, idempotencyKey: '\uD800' }], target()),
      ).rejects.toThrow('idempotencyKey must be well-formed Unicode');
      await expect(notifications.listNotifications({ threadId })).resolves.toEqual([]);
    });

    it('rejects a key combined with dedupeKey or coalesceKey, or an empty key, before storing anything', async () => {
      const { notifications, agent } = setup();

      await expect(
        agent.sendNotificationSignal(
          [report, { ...report, idempotencyKey: 'factory:run-end:7:done', coalesceKey: 'run-end' }],
          target(),
        ),
      ).rejects.toThrow('cannot be combined with dedupeKey or coalesceKey');
      await expect(
        agent.sendNotificationSignal(
          { ...report, idempotencyKey: 'factory:run-end:7:done', dedupeKey: 'run-end' },
          target(),
        ),
      ).rejects.toThrow('cannot be combined with dedupeKey or coalesceKey');
      await expect(agent.sendNotificationSignal({ ...report, idempotencyKey: '' }, target())).rejects.toThrow(
        'must be a non-empty string',
      );
      await expect(notifications.listNotifications({ threadId })).resolves.toEqual([]);
    });

    it('returns batch results in input order when keyed and unkeyed notifications are mixed', async () => {
      const { agent } = setup({ decide: () => ({ action: 'persist' }) });

      const results = await agent.sendNotificationSignal(
        [
          { ...report, summary: 'first' },
          { ...report, summary: 'second', idempotencyKey: 'factory:run-end:8:done' },
          { ...report, summary: 'second, again', idempotencyKey: 'factory:run-end:8:done' },
          { ...report, summary: 'third' },
        ],
        target(),
      );

      expect(results.map(result => result.record.summary)).toEqual(['first', 'second', 'second', 'third']);
      expect(results.map(result => result.duplicate)).toEqual([undefined, undefined, true, undefined]);
    });

    it('stores one notification for a repeated key on a store without its own createNotificationOnce', async () => {
      // Stands in for an adapter published before createNotificationOnce existed.
      class PublishedEarlierStorage extends InMemoryNotificationsStorage {
        override createNotificationOnce(input: CreateNotificationInput & { id: string }) {
          return NotificationsStorage.prototype.createNotificationOnce.call(this, input);
        }
      }
      const { notifications, agent } = setup({
        notifications: new PublishedEarlierStorage(),
        decide: () => ({ action: 'persist' }),
      });

      const first = await agent.sendNotificationSignal(
        { ...report, idempotencyKey: 'factory:run-end:9:done' },
        target(),
      );
      const second = await agent.sendNotificationSignal(
        { ...report, idempotencyKey: 'factory:run-end:9:done' },
        target(),
      );

      expect([first.duplicate, second.duplicate]).toEqual([undefined, true]);
      await expect(notifications.listNotifications({ threadId })).resolves.toHaveLength(1);
    });
  });

  it('throws a clear error when notification storage is missing', async () => {
    const agent = new Agent({
      id: 'missing-notification-storage-agent',
      name: 'Missing Notification Storage Agent',
      instructions: 'Test',
      model: createTextStreamModel('notification response'),
    });

    await expect(
      agent.sendNotificationSignal(
        { source: 'github', kind: 'ci-status', summary: 'CI failed' },
        { resourceId: 'notification-user', threadId: 'notification-thread' },
      ),
    ).rejects.toThrow('sendNotificationSignal requires a notifications storage domain');
  });
});
