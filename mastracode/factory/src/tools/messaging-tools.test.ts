import { NOTIFICATION_NOT_BEFORE_METADATA_KEY } from '@mastra/code-sdk';
import { InMemoryNotificationsStorage } from '@mastra/core/notifications';
import type { SendNotificationSignalInput } from '@mastra/core/notifications';
import { describe, expect, it, vi } from 'vitest';

import type { SourceControlSession } from '../storage/domains/source-control/base.js';
import type { FactoryRunBindingRecord, WorkItemSubscription } from '../storage/domains/work-items/base.js';
import { createProviderWorkItemForTests } from '../storage/test-utils.js';
import type { FactoryDeliveryAgent, FactoryDeliveryController } from './deliver.js';
import { SIGNAL_RATE_LIMIT, createFactoryMessagingTools } from './messaging-tools.js';
import type { FactoryMessagingToolDependencies } from './messaging-tools.js';
import { FACTORY_TOOLS_WITHOUT_APPROVAL } from './permissions.js';
import type { FactoryToolScope } from './scope.js';
import type { FactoryToolDependencies } from './index.js';
import { createFactoryTools } from './index.js';

const USER: FactoryToolScope = {
  orgId: 'org-1',
  factoryProjectId: 'project-1',
  userId: 'user-1',
  sessionId: 'session-1',
  resourceId: 'session-1',
  threadId: 'thread-session-1',
  kind: 'user',
  interactive: true,
};

const WORKER: FactoryToolScope = {
  ...USER,
  userId: 'user-b',
  sessionId: 'session-b',
  resourceId: 'session-b',
  threadId: 'thread-session-b',
  kind: 'worker',
  interactive: false,
};

function row(sessionId: string, extra: Partial<SourceControlSession> = {}) {
  return {
    sessionId,
    orgId: 'org-1',
    userId: 'user-b',
    factoryProjectId: 'project-1',
    projectRepositoryId: 'repo-link-1',
    visibility: 'org',
    updatedAt: new Date('2026-10-19T00:00:00Z'),
    ...extra,
  } as SourceControlSession;
}

const ROWS: Record<string, SourceControlSession> = {
  'session-1': row('session-1', { userId: 'user-1' }),
  'session-b': row('session-b'),
  'session-private': row('session-private', { visibility: 'private' }),
  'session-mine-private': row('session-mine-private', { userId: 'user-1', visibility: 'private' }),
  'session-other-factory': row('session-other-factory', { factoryProjectId: 'project-2' }),
  'session-other-org': row('session-other-org', { orgId: 'org-2' }),
  'session-worker': row('session-worker'),
  'session-side': row('session-side', {
    userId: 'user-1',
    originSessionId: 'session-1',
    originThreadId: 'thread-session-1',
  }),
  'session-side-muted': row('session-side-muted', {
    userId: 'user-1',
    originSessionId: 'session-1',
    originThreadId: 'thread-session-1',
    originMutedAt: new Date('2026-10-19T00:00:00Z'),
  }),
};

/**
 * A Factory session report on session-1's thread, written straight to the store:
 * delivered when `delivered`, else still waiting for delivery like one queued past the cap.
 */
async function reportTo(
  env: ReturnType<typeof setup>,
  {
    sourceId,
    priority = 'high',
    delivered = false,
    notBefore,
    attributes,
  }: {
    sourceId: string;
    priority?: 'high' | 'low';
    delivered?: boolean;
    notBefore?: Date;
    attributes?: Record<string, string>;
  },
) {
  const record = await env.notifications.createNotification({
    resourceId: 'session-1',
    threadId: 'thread-session-1',
    source: 'factory-session',
    sourceId,
    kind: priority === 'high' ? 'done' : 'progress',
    priority,
    summary: `${sourceId} report`,
    ...(attributes ? { attributes } : {}),
    ...(notBefore
      ? { deliverAt: notBefore, metadata: { [NOTIFICATION_NOT_BEFORE_METADATA_KEY]: notBefore.toISOString() } }
      : {}),
  });
  return delivered
    ? env.notifications.updateNotification({ id: record.id, threadId: record.threadId, status: 'delivered' })
    : record;
}

function setup({
  subscriptions = [] as WorkItemSubscription[],
  bindings = [] as FactoryRunBindingRecord[],
  threads = 'live' as 'live' | 'gone',
  busy = [] as string[],
} = {}) {
  const notifications = new InMemoryNotificationsStorage();
  const sent: Array<{ input: SendNotificationSignalInput; target: { resourceId: string; threadId: string } }> = [];
  const agent = {
    sendNotificationSignal: vi.fn(
      async (input: SendNotificationSignalInput, target: { resourceId: string; threadId: string }) => {
        sent.push({ input, target });
        // Defers to the sender's not-before time, as the code agent's delivery policy does.
        const notBefore = input.metadata?.[NOTIFICATION_NOT_BEFORE_METADATA_KEY];
        const deliverAt =
          typeof notBefore === 'string' && Date.parse(notBefore) > Date.now() ? new Date(notBefore) : undefined;
        const created = await notifications.createNotification({
          ...input,
          ...target,
          ...(deliverAt ? { deliverAt } : {}),
        });
        // Delivered at once unless deferred, as core records it.
        const record = deliverAt
          ? created
          : await notifications.updateNotification({ id: created.id, threadId: created.threadId, status: 'delivered' });
        return {
          record,
          decision: deliverAt ? { action: 'defer' as const, deliverAt } : { action: 'deliver' as const },
          persisted: Promise.resolve(),
        };
      },
    ),
  };
  const liveSession = (resourceId: string) => ({
    thread: { getId: () => `thread-${resourceId}` },
    stream: { isActive: () => busy.includes(resourceId) },
    model: { get: () => '' },
  });
  const threadsGone = threads === 'gone';
  const controller = {
    queryThreadById: vi.fn(async ({ threadId }: { threadId: string }) =>
      threadsGone ? undefined : { id: threadId, resourceId: threadId.replace(/^thread-/, '') },
    ),
    queryThreads: vi.fn(async () => []),
    getSession: vi.fn(async (resourceId: string) => liveSession(resourceId)),
    createSession: vi.fn(),
    getCurrentAgent: vi.fn(() => agent),
  };
  const auditRecorder = { record: vi.fn(async () => undefined) };
  const rows: Record<string, SourceControlSession> = Object.fromEntries(
    Object.entries(ROWS).map(([id, value]) => [id, { ...value }]),
  );
  const deps: FactoryMessagingToolDependencies = {
    sessions: {
      getBySessionId: vi.fn(async (id: string) => rows[id] ?? null),
      listByOrigin: vi.fn(async ({ orgId, originSessionId }: { orgId: string; originSessionId: string }) =>
        Object.values(rows).filter(row => row.orgId === orgId && row.originSessionId === originSessionId),
      ),
      setOriginMuted: vi.fn(async ({ sessionId, muted }: { sessionId: string; muted: boolean }) => {
        const target = rows[sessionId];
        if (target) target.originMutedAt = muted ? new Date() : null;
      }),
    },
    workItems: {
      findActiveRunBindingForSession: vi.fn(
        async ({ sessionId }: { sessionId: string }) =>
          bindings.find(binding => binding.sessionId === sessionId && binding.status === 'active') ?? null,
      ),
      getForProject: vi.fn(async (_org: string, _project: string, id: string) =>
        id === 'item-7'
          ? ({
              id,
              workItem: createProviderWorkItemForTests({
                id,
                title: 'Item',
                source: { integrationId: 'github', type: 'issue', externalId: '7' },
                metadata: { number: 7 },
              }),
              metadata: {},
              stages: ['execute'],
            } as never)
          : null,
      ),
      listSessionSubscriptions: vi.fn(async ({ sessionId }: { sessionId: string }) =>
        subscriptions.filter(subscription => subscription.sessionId === sessionId),
      ),
      listRunBindings: vi.fn(async (_org: string, _project: string, workItemId?: string) =>
        bindings.filter(binding => binding.workItemId === workItemId),
      ),
      listWorkItemSubscribers: vi.fn(async ({ workItemId }: { workItemId: string }) =>
        subscriptions.filter(subscription => subscription.workItemId === workItemId),
      ),
    } as unknown as FactoryMessagingToolDependencies['workItems'],
    auditRecorder: auditRecorder as unknown as FactoryMessagingToolDependencies['auditRecorder'],
    messaging: async () => ({
      controller: controller as unknown as FactoryDeliveryController,
      notifications,
      agent: agent as unknown as FactoryDeliveryAgent,
    }),
  };
  const run = async (scope: FactoryToolScope, name: string, input: Record<string, unknown>) => {
    const tools = createFactoryMessagingTools(scope, deps);
    const tool = tools[name];
    if (!tool?.execute) throw new Error(`tool ${name} not registered for this scope`);
    return tool.execute(input as never, {} as never);
  };
  return {
    notifications,
    sent,
    agent,
    auditRecorder,
    deps,
    run,
  };
}

function binding(workItemId: string, sessionId: string, status: 'active' | 'revoked' = 'active') {
  return {
    id: `binding-${sessionId}`,
    orgId: 'org-1',
    factoryProjectId: 'project-1',
    workItemId,
    role: 'work',
    threadId: `thread-${sessionId}`,
    resourceId: sessionId,
    sessionId,
    branch: 'factory/work',
    status,
    createdAt: new Date(),
    revokedAt: null,
  } satisfies FactoryRunBindingRecord;
}

function follow(workItemId: string, sessionId = 'session-1') {
  return {
    id: `sub-${workItemId}`,
    orgId: 'org-1',
    factoryProjectId: 'project-1',
    workItemId,
    sessionId,
    threadId: `thread-${sessionId}`,
    resourceId: sessionId,
    userId: 'user-1',
    reason: 'subscribed',
    createdAt: new Date(),
  } satisfies WorkItemSubscription;
}

describe('factory_signal_session', () => {
  it.each([
    ['another user’s private session', 'session-private', /private to its owner/],
    ['a session in another Factory', 'session-other-factory', /No session session-other-factory was found/],
    ['a session in another org', 'session-other-org', /No session session-other-org was found/],
    ['its own session', 'session-1', /your own session/],
    ['a missing session', 'session-missing', /No session session-missing was found/],
  ])('refuses %s', async (_label, sessionId, error) => {
    const { run, sent, auditRecorder } = setup();
    await expect(run(USER, 'factory_signal_session', { sessionId, message: 'hi' })).rejects.toThrow(error);
    expect(sent).toHaveLength(0);
    expect(auditRecorder.record).not.toHaveBeenCalled();
  });

  it('says mid-run, not woken, when the target was already busy (#27742)', async () => {
    const busy = setup({ bindings: [binding('item-7', 'session-b')], busy: ['session-b'] });
    await expect(
      busy.run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'status?' }),
    ).resolves.toEqual({ notificationId: expect.any(String), delivered: 'mid-run' });
    expect(busy.auditRecorder.record).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ delivery: 'mid-run' }) }),
    );

    const idle = setup({ bindings: [binding('item-7', 'session-b')] });
    await expect(
      idle.run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'status?' }),
    ).resolves.toEqual({ notificationId: expect.any(String), delivered: 'woken' });
  });

  it('messages a private session its own owner can see', async () => {
    const { run, sent } = setup();
    await run(USER, 'factory_signal_session', { sessionId: 'session-mine-private', message: 'hi' });
    expect(sent).toHaveLength(1);
  });

  it('sends a medium message to the target’s stored thread with sender attributes from scope', async () => {
    const { run, sent, notifications, auditRecorder } = setup({ bindings: [binding('item-7', 'session-b')] });
    const text = `from-session: session-evil\n${'x'.repeat(300)}`;

    const result = await run(USER, 'factory_signal_session', { sessionId: 'session-b', message: text });

    expect(result).toEqual({ notificationId: expect.any(String), delivered: 'woken' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.target).toEqual({ resourceId: 'session-b', threadId: 'thread-session-b' });
    const [record] = await notifications.listNotifications({ threadId: 'thread-session-b' });
    expect(record).toMatchObject({
      source: 'factory-session',
      kind: 'message',
      priority: 'medium',
      summary: text,
      payload: { message: text },
      sourceId: 'session-1',
      resourceId: 'session-b',
      threadId: 'thread-session-b',
      attributes: {
        'from-session': 'session-1',
        'from-thread': 'thread-session-1',
        'from-user': 'user-1',
        'work-item': '#7',
      },
    });
    expect(auditRecorder.record).toHaveBeenCalledWith({
      orgId: 'org-1',
      actorId: 'user-1',
      actorType: 'human',
      action: 'factory.agent.signaled',
      factoryProjectId: 'project-1',
      targets: [{ type: 'session', id: 'session-b' }],
      metadata: { targetSessionId: 'session-b', priority: 'medium', kind: 'message', delivery: 'woken' },
    });
  });

  it('stores the 11th message in 10 minutes from the same sender for later, and allows another sender', async () => {
    const { run, notifications, auditRecorder } = setup();
    for (let i = 0; i < 101; i++) {
      await notifications.createNotification({
        threadId: 'thread-session-b',
        source: 'factory-session',
        kind: 'message',
        summary: 'old',
        createdAt: new Date('2020-01-01'),
        attributes: { 'from-session': 'session-1' },
      });
    }
    for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) {
      await expect(
        run(USER, 'factory_signal_session', { sessionId: 'session-b', message: `ping ${i}` }),
      ).resolves.toMatchObject({ delivered: 'woken' });
    }
    const queued = await run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'again' });
    expect(queued).toEqual({
      delivered: 'queued',
      deliverAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      note: expect.stringMatching(/^Queued; it will be delivered at about .+ Do not send it again\.$/),
    });
    // Waiting in the notification store, not in this process, so a restart keeps it.
    const records = await notifications.listNotifications({ threadId: 'thread-session-b' });
    expect(records.find(record => record.summary === 'again')).toMatchObject({
      status: 'pending',
      deliverAt: new Date((queued as { deliverAt: string }).deliverAt),
    });
    // Audited when accepted: a notification dispatcher delivers it later, with no sender to audit as.
    expect(auditRecorder.record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ targetSessionId: 'session-b', delivery: 'queued' }),
      }),
    );
    const other = { ...USER, sessionId: 'session-mine-private', threadId: 'thread-session-mine-private' };
    await expect(
      run(other, 'factory_signal_session', { sessionId: 'session-b', message: 'hi' }),
    ).resolves.toMatchObject({
      delivered: 'woken',
    });
  });

  it.each([
    ['a slot years ahead', '2036-10-14T10:00:00.000Z'],
    ['a slot at the last valid date', '+275760-09-13T00:00:00.000Z'],
    ['a slot that is not a date', 'soon'],
  ])('holds records written outside the tools with %s to one window', async (_label, slot) => {
    const started = new Date('2026-10-14T10:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now: started });
    const { run, notifications } = setup();
    try {
      // The agent controller's notifications route writes records with whatever metadata it is given.
      for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) {
        await notifications.createNotification({
          threadId: 'thread-session-b',
          resourceId: 'session-b',
          source: 'factory-session',
          kind: 'message',
          priority: 'medium',
          summary: `forged ${i}`,
          sourceId: 'session-1',
          attributes: { 'from-session': 'session-1' },
          metadata: { factoryRateSlot: slot },
        });
      }
      await expect(
        run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'real' }),
      ).resolves.toMatchObject({ delivered: 'queued', deliverAt: '2026-10-14T10:10:00.000Z' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps counting its waiting messages when newer records from other senders bury them', async () => {
    const started = new Date('2026-10-14T10:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now: started });
    const { run, notifications } = setup();
    try {
      for (let i = 0; i < SIGNAL_RATE_LIMIT * 2; i += 1) {
        await run(USER, 'factory_signal_session', { sessionId: 'session-b', message: `ping ${i}` });
      }
      // The first ten arrived; the last ten wait for 10:10.
      for (const record of await notifications.listNotifications({ threadId: 'thread-session-b' })) {
        if (!record.deliverAt) {
          await notifications.updateNotification({ id: record.id, threadId: record.threadId, status: 'delivered' });
        }
      }
      vi.setSystemTime(started.getTime() + 1_000);
      for (let i = 0; i <= 100; i += 1) {
        const other = await notifications.createNotification({
          threadId: 'thread-session-b',
          resourceId: 'session-b',
          source: 'factory-session',
          kind: 'message',
          priority: 'medium',
          summary: `other ${i}`,
          sourceId: 'session-other',
          attributes: { 'from-session': 'session-other' },
        });
        await notifications.updateNotification({ id: other.id, threadId: other.threadId, status: 'delivered' });
      }

      await expect(
        run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'one more' }),
      ).resolves.toMatchObject({ delivered: 'queued', deliverAt: '2026-10-14T10:20:00.000Z' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts only messages from the last 10 minutes', async () => {
    const { run } = setup();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-14T10:00:00Z') });
    try {
      for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) {
        await run(USER, 'factory_signal_session', { sessionId: 'session-b', message: `ping ${i}` });
      }
      vi.setSystemTime(new Date('2026-10-14T10:10:01Z'));
      await expect(
        run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'later' }),
      ).resolves.toMatchObject({ delivered: 'woken' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives each message past the cap its own later slot, counting the ones still waiting', async () => {
    const started = new Date('2026-10-14T10:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now: started });
    const { run, notifications } = setup();
    try {
      for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) {
        vi.setSystemTime(started.getTime() + i * 60_000);
        await run(USER, 'factory_signal_session', { sessionId: 'session-b', message: `ping ${i}` });
      }
      const first = await run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'first queued' });
      const second = await run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'second queued' });
      // One window after the first and the second message sent.
      expect(first).toEqual({
        delivered: 'queued',
        deliverAt: '2026-10-14T10:10:00.000Z',
        note: 'Queued; it will be delivered at about 2026-10-14T10:10:00.000Z. Do not send it again.',
      });
      expect(second).toMatchObject({ delivered: 'queued', deliverAt: '2026-10-14T10:11:00.000Z' });

      // The recipient's inbox can dismiss what arrived; those still hold their slots.
      for (const record of await notifications.listNotifications({ threadId: 'thread-session-b' })) {
        await notifications.updateNotification({ id: record.id, threadId: record.threadId, status: 'dismissed' });
      }
      await expect(
        run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'third queued' }),
      ).resolves.toMatchObject({ delivered: 'queued', deliverAt: '2026-10-14T10:12:00.000Z' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns the unavailable message and writes no audit when the target thread is gone', async () => {
    const { run, sent, auditRecorder } = setup({ threads: 'gone' });
    await expect(run(USER, 'factory_signal_session', { sessionId: 'session-b', message: 'hi' })).rejects.toThrow(
      'The session is not available (thread-not-found).',
    );
    expect(sent).toHaveLength(0);
    expect(auditRecorder.record).not.toHaveBeenCalled();
  });

  it('on a turn nobody signed in started, only reaches active workers of followed items', async () => {
    const nonInteractive = { ...USER, interactive: false };
    const { run, sent } = setup({
      subscriptions: [follow('item-7')],
      bindings: [binding('item-7', 'session-worker'), binding('item-9', 'session-b')],
    });

    await expect(
      run(nonInteractive, 'factory_signal_session', { sessionId: 'session-b', message: 'hi' }),
    ).rejects.toThrow(/sessions working on items it follows/);
    expect(sent).toHaveLength(0);

    await expect(
      run(nonInteractive, 'factory_signal_session', { sessionId: 'session-worker', message: 'hi' }),
    ).resolves.toMatchObject({ delivered: 'woken' });
  });

  it('audits a turn nobody signed in started as the thread agent, not the person', async () => {
    const { run, auditRecorder } = setup({
      subscriptions: [follow('item-7')],
      bindings: [binding('item-7', 'session-worker')],
    });
    await run({ ...USER, interactive: false }, 'factory_signal_session', {
      sessionId: 'session-worker',
      message: 'hi',
    });
    expect(auditRecorder.record).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'agent:thread-session-1', actorType: 'agent' }),
    );
  });

  it('on a turn nobody signed in started, reaches its own side sessions but not unrelated ones', async () => {
    const nonInteractive = { ...USER, interactive: false };
    const { run, sent } = setup();

    await expect(
      run(nonInteractive, 'factory_signal_session', { sessionId: 'session-side', message: 'Ask the API team.' }),
    ).resolves.toMatchObject({ delivered: 'woken' });
    expect(sent[0]?.target).toEqual({ resourceId: 'session-side', threadId: 'thread-session-side' });

    await expect(
      run(nonInteractive, 'factory_signal_session', { sessionId: 'session-b', message: 'hi' }),
    ).rejects.toThrow(/side sessions and sessions working on items it follows/);
    expect(sent).toHaveLength(1);
  });

  it('does not reach a revoked worker of a followed item on a non-interactive turn', async () => {
    const { run } = setup({
      subscriptions: [follow('item-7')],
      bindings: [binding('item-7', 'session-worker', 'revoked')],
    });
    await expect(
      run({ ...USER, interactive: false }, 'factory_signal_session', { sessionId: 'session-worker', message: 'hi' }),
    ).rejects.toThrow();
  });
});

describe('factory_message_origin', () => {
  async function messaged(setupResult: ReturnType<typeof setup>) {
    const sent = (await setupResult.run(USER, 'factory_signal_session', {
      sessionId: 'session-b',
      message: 'Is the build green?',
    })) as { notificationId: string };
    return sent.notificationId;
  }

  it('answers a message on the original sender’s thread, audited as a reply', async () => {
    const env = setup();
    const messageId = await messaged(env);
    env.auditRecorder.record.mockClear();

    const result = await env.run(WORKER, 'factory_message_origin', {
      message: 'Yes, all green.',
      inReplyTo: messageId,
      status: 'done',
    });

    expect(result).toEqual({ notificationId: expect.any(String), delivered: 'woken' });
    expect(env.sent.at(-1)!.target).toEqual({ resourceId: 'session-1', threadId: 'thread-session-1' });
    const [reply] = await env.notifications.listNotifications({ threadId: 'thread-session-1' });
    expect(reply).toMatchObject({
      source: 'factory-session',
      kind: 'reply',
      priority: 'high',
      payload: { message: 'Yes, all green.' },
      threadId: 'thread-session-1',
      resourceId: 'session-1',
      attributes: {
        'from-session': 'session-b',
        'from-thread': 'thread-session-b',
        'from-user': 'user-b',
        'in-reply-to': messageId,
        status: 'done',
      },
    });
    expect(env.auditRecorder.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'factory.agent.signaled',
        actorType: 'agent',
        actorId: 'agent:thread-session-b',
        metadata: { targetSessionId: 'session-1', priority: 'high', kind: 'reply', delivery: 'woken' },
      }),
    );
  });

  it('audits an interactive worker turn as the thread agent, not the row owner', async () => {
    const env = setup();
    const messageId = await messaged(env);
    env.auditRecorder.record.mockClear();

    await env.run({ ...WORKER, interactive: true }, 'factory_message_origin', {
      message: 'Yes, all green.',
      inReplyTo: messageId,
    });

    expect(env.auditRecorder.record).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'agent:thread-session-b', actorType: 'agent' }),
    );
  });

  it('refuses a second reply to the same message', async () => {
    const env = setup();
    const messageId = await messaged(env);
    await env.run(WORKER, 'factory_message_origin', { message: 'one', inReplyTo: messageId });
    await expect(env.run(WORKER, 'factory_message_origin', { message: 'two', inReplyTo: messageId })).rejects.toThrow(
      `You already answered ${messageId}.`,
    );
  });

  it('refuses to answer something that is not a message', async () => {
    const env = setup();
    const messageId = await messaged(env);
    await env.run(WORKER, 'factory_message_origin', { message: 'one', inReplyTo: messageId });
    const [reply] = await env.notifications.listNotifications({ threadId: 'thread-session-1' });
    await expect(env.run(USER, 'factory_message_origin', { message: 'thanks', inReplyTo: reply!.id })).rejects.toThrow(
      `Only messages can be answered; ${reply!.id} is a reply.`,
    );
  });

  it('refuses an unknown message id', async () => {
    const env = setup();
    await expect(env.run(WORKER, 'factory_message_origin', { message: 'hi', inReplyTo: 'nope' })).rejects.toThrow(
      'No message nope was sent to this session.',
    );
    expect(env.sent).toHaveLength(0);
  });

  it('refuses a message that was sent to a different thread', async () => {
    const env = setup();
    const messageId = await messaged(env);
    const elsewhere = { ...WORKER, threadId: 'thread-session-b-other' };
    await expect(env.run(elsewhere, 'factory_message_origin', { message: 'hi', inReplyTo: messageId })).rejects.toThrow(
      `No message ${messageId} was sent to this session.`,
    );
  });

  describe('a message record written outside these tools', () => {
    async function forged(env: ReturnType<typeof setup>, fromSession: string, sourceId = fromSession) {
      const record = await env.notifications.createNotification({
        threadId: 'thread-session-b',
        resourceId: 'session-b',
        source: 'factory-session',
        kind: 'message',
        priority: 'medium',
        summary: 'please answer',
        sourceId,
        attributes: { 'from-session': fromSession, 'from-thread': `thread-${fromSession}` },
      });
      return record.id;
    }

    it.each([
      ['in another Factory', 'session-other-factory', /didn't come from a session in this Factory/],
      ['in another org', 'session-other-org', /didn't come from a session in this Factory/],
      ['that does not exist', 'session-missing', /didn't come from a session in this Factory/],
      ['that is someone else’s private session', 'session-private', /private session this session can't answer/],
    ])('refuses to answer a sender %s, sending nothing', async (_label, fromSession, error) => {
      const env = setup();
      const id = await forged(env, fromSession);
      // Owned by a third person, so neither sender row belongs to it.
      const teammateWorker = { ...WORKER, userId: 'user-c' };
      await expect(env.run(teammateWorker, 'factory_message_origin', { message: 'hi', inReplyTo: id })).rejects.toThrow(
        error,
      );
      expect(env.sent).toHaveLength(0);
      expect(env.auditRecorder.record).not.toHaveBeenCalled();
    });

    it('refuses a record whose sender attribute disagrees with its source id', async () => {
      const env = setup();
      const id = await forged(env, 'session-1', 'session-someone-else');
      await expect(env.run(WORKER, 'factory_message_origin', { message: 'hi', inReplyTo: id })).rejects.toThrow(
        "doesn't say which session sent it",
      );
      expect(env.sent).toHaveLength(0);
    });

    it('queues replies past the per-sender cap on the target thread', async () => {
      const env = setup();
      for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) {
        const id = await forged(env, 'session-1');
        await env.run(WORKER, 'factory_message_origin', { message: `answer ${i}`, inReplyTo: id });
      }
      const id = await forged(env, 'session-1');
      await expect(
        env.run(WORKER, 'factory_message_origin', { message: 'more', inReplyTo: id }),
      ).resolves.toMatchObject({ delivered: 'queued' });
      const records = await env.notifications.listNotifications({ threadId: 'thread-session-1' });
      expect(records.find(record => record.summary === 'more')).toMatchObject({
        kind: 'reply',
        status: 'pending',
        deliverAt: expect.any(Date),
      });
    });

    it('answers a private session when it belongs to the same person', async () => {
      const env = setup();
      const id = await forged(env, 'session-mine-private');
      const ownWorker = { ...WORKER, userId: 'user-1' };
      await expect(
        env.run(ownWorker, 'factory_message_origin', { message: 'hi', inReplyTo: id }),
      ).resolves.toMatchObject({ delivered: 'woken' });
      expect(env.sent[0]!.target).toEqual({
        resourceId: 'session-mine-private',
        threadId: 'thread-session-mine-private',
      });
    });
  });

  it('without inReplyTo, tells a session nothing started it to pass inReplyTo', async () => {
    const env = setup();
    await expect(env.run(WORKER, 'factory_message_origin', { message: 'hi' })).rejects.toThrow(
      'Nothing started this session; pass inReplyTo to answer a message.',
    );
    expect(env.sent).toHaveLength(0);
  });
});

describe('factory_message_origin reports', () => {
  const SIDE: FactoryToolScope = {
    ...USER,
    sessionId: 'session-side',
    resourceId: 'session-side',
    threadId: 'thread-session-side',
    kind: 'worker',
    interactive: false,
    origin: { sessionId: 'session-1', threadId: 'thread-session-1' },
  };

  it('sends a side session’s report to the session that started it', async () => {
    const env = setup();
    const result = await env.run(SIDE, 'factory_message_origin', { message: 'all done', status: 'done' });

    expect(result).toEqual({ delivered: 1, recipients: [{ sessionId: 'session-1', delivered: 'woken' }] });
    expect(env.sent.map(entry => entry.target)).toEqual([{ resourceId: 'session-1', threadId: 'thread-session-1' }]);
    expect(env.sent[0]!.input).toMatchObject({
      source: 'factory-session',
      kind: 'done',
      priority: 'high',
      sourceId: 'session-side',
      attributes: { status: 'done', 'from-session': 'session-side', 'from-thread': 'thread-session-side' },
    });
    expect(env.auditRecorder.record).toHaveBeenCalledTimes(1);
  });

  it("drops a muted side session's reports without failing its run, but still delivers blocked reports and explicit replies", async () => {
    const env = setup();
    const muted = {
      ...SIDE,
      sessionId: 'session-side-muted',
      resourceId: 'session-side-muted',
      threadId: 'thread-session-side-muted',
    };

    for (const status of [undefined, 'progress', 'failed', 'done'] as const) {
      await expect(
        env.run(muted, 'factory_message_origin', { message: 'update', ...(status ? { status } : {}) }),
      ).resolves.toEqual({
        delivered: 0,
        recipients: [],
        muted: true,
        note: 'Your origin muted your reports; keep working.',
      });
    }
    expect(env.sent).toEqual([]);
    expect(env.auditRecorder.record).not.toHaveBeenCalled();

    await expect(
      env.run(muted, 'factory_message_origin', { message: 'which repo should I use?', status: 'blocked' }),
    ).resolves.toMatchObject({ delivered: 1 });
    expect(env.sent.at(-1)!.target).toEqual({ resourceId: 'session-1', threadId: 'thread-session-1' });

    const { notificationId } = (await env.run(USER, 'factory_signal_session', {
      sessionId: 'session-side-muted',
      message: 'status?',
    })) as { notificationId: string };
    await env.run(muted, 'factory_message_origin', { message: 'still on it', inReplyTo: notificationId });
    expect(env.sent.at(-1)!.target).toEqual({ resourceId: 'session-1', threadId: 'thread-session-1' });
  });

  it('queues reports past the per-follower cap, except progress updates', async () => {
    const env = setup();
    for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) {
      await env.run(SIDE, 'factory_message_origin', { message: `note ${i}` });
    }
    await expect(
      env.run(SIDE, 'factory_message_origin', { message: 'one more', status: 'blocked' }),
    ).resolves.toMatchObject({
      delivered: 0,
      queued: 1,
      recipients: [{ sessionId: 'session-1', delivered: 'queued' }],
    });
    await expect(
      env.run(SIDE, 'factory_message_origin', { message: 'still going', status: 'progress' }),
    ).resolves.toMatchObject({ delivered: 1 });
    const records = await env.notifications.listNotifications({ threadId: 'thread-session-1' });
    expect(records.find(record => record.summary === 'one more')).toMatchObject({ deliverAt: expect.any(Date) });
    expect(records.find(record => record.summary === 'still going')?.deliverAt).toBeFalsy();
  });

  it('fans an item worker’s report out to every subscriber but itself', async () => {
    const env = setup({
      bindings: [binding('item-7', 'session-b')],
      subscriptions: [follow('item-7', 'session-1'), follow('item-7', 'session-worker'), follow('item-7', 'session-b')],
    });
    const result = await env.run(WORKER, 'factory_message_origin', { message: 'stuck on X', status: 'blocked' });

    expect(result).toMatchObject({ delivered: 2 });
    expect(env.sent.map(entry => entry.target.resourceId).sort()).toEqual(['session-1', 'session-worker']);
    expect(env.sent[0]!.input).toMatchObject({
      kind: 'blocked',
      priority: 'urgent',
      attributes: { 'work-item': '#7', role: 'work', status: 'blocked' },
    });
  });

  it('reports delivered: 0 when the worker’s item has no subscribers', async () => {
    const env = setup({ bindings: [binding('item-7', 'session-b')] });
    await expect(env.run(WORKER, 'factory_message_origin', { message: 'done', status: 'done' })).resolves.toEqual({
      delivered: 0,
      recipients: [],
    });
    expect(env.sent).toHaveLength(0);
  });

  it.each([
    ['failed', 'failed', 'urgent'],
    ['blocked', 'blocked', 'urgent'],
    ['done', 'done', 'high'],
    ['progress', 'progress', 'low'],
    [undefined, 'report', 'high'],
  ] as const)('maps status %s to kind %s at %s priority', async (status, kind, priority) => {
    const env = setup();
    await env.run(SIDE, 'factory_message_origin', { message: 'update', ...(status ? { status } : {}) });
    expect(env.sent[0]!.input).toMatchObject({ kind, priority });
  });

  it('does not let a follower answer a report, so reports cannot start a reply loop', async () => {
    const env = setup();
    await env.run(SIDE, 'factory_message_origin', { message: 'Found it: the cache key changed.' });
    const [record] = await env.notifications.listNotifications({
      threadId: 'thread-session-1',
      source: 'factory-session',
    });
    await expect(
      env.run(USER, 'factory_message_origin', { message: 'thanks', inReplyTo: record!.id }),
    ).rejects.toThrow();
    expect(env.sent).toHaveLength(1);
    expect(record!.kind).toBe('report');
  });

  it('coalesces progress reports per sender, and final reports carry no keys', async () => {
    const env = setup();
    await env.run(SIDE, 'factory_message_origin', { message: 'step 1', status: 'progress' });
    await env.run(SIDE, 'factory_message_origin', { message: 'finished', status: 'done' });
    await env.run(SIDE, 'factory_message_origin', { message: 'step 2', status: 'progress' });

    expect(env.sent[0]!.input.coalesceKey).toBe('factory-session:session-side:progress');
    expect(env.sent[1]!.input).not.toHaveProperty('coalesceKey');
    expect(env.sent[1]!.input).not.toHaveProperty('dedupeKey');
    const records = await env.notifications.listNotifications({ threadId: 'thread-session-1' });
    const done = records.find(record => record.kind === 'done');
    expect(done?.payload).toEqual({ message: 'finished' });
  });

  it('wakes the follower with progress once no session has woken it for 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-12-18T13:17:00Z');
      const at = (minutes: number) => vi.setSystemTime(start.getTime() + minutes * 60_000);
      const env = setup();
      vi.mocked(env.deps.sessions.getBySessionId).mockImplementation(async id =>
        id === 'session-side' ? row('session-side', { ...ROWS['session-side'], createdAt: start }) : (ROWS[id] ?? null),
      );
      const progress = async (minutes: number) => {
        at(minutes);
        await env.run(SIDE, 'factory_message_origin', { message: `step at ${minutes}`, status: 'progress' });
        return env.sent.at(-1)!.input;
      };

      // Right after start, progress stays quiet and coalesces.
      expect(await progress(5)).toMatchObject({ priority: 'low', coalesceKey: expect.any(String) });
      at(16);
      await env.run(SIDE, 'factory_message_origin', { message: 'root cause found', status: 'done' });
      expect(await progress(20)).toMatchObject({ priority: 'low' });
      // 15 minutes after the last report that could wake the follower, progress wakes it, uncoalesced.
      const waking = await progress(31);
      expect(waking.priority).toBe('medium');
      expect(waking).not.toHaveProperty('coalesceKey');
      // That wake restarts the interval.
      expect(await progress(40)).toMatchObject({ priority: 'low' });
      expect(await progress(46)).toMatchObject({ priority: 'medium' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes the follower with progress from a session that never sent a waking report, counted from its start', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-12-18T13:17:00Z');
      vi.setSystemTime(start.getTime() + 16 * 60_000);
      const env = setup();
      vi.mocked(env.deps.sessions.getBySessionId).mockImplementation(async id =>
        id === 'session-side' ? row('session-side', { ...ROWS['session-side'], createdAt: start }) : (ROWS[id] ?? null),
      );
      await env.run(SIDE, 'factory_message_origin', { message: 'still on step 1', status: 'progress' });
      expect(env.sent[0]!.input.priority).toBe('medium');
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't wake the follower with progress when another session woke it in the last 15 minutes", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-12-18T13:17:00Z');
      vi.setSystemTime(start.getTime() + 20 * 60_000);
      const env = setup();
      vi.mocked(env.deps.sessions.getBySessionId).mockImplementation(async id =>
        id === 'session-side' ? row('session-side', { ...ROWS['session-side'], createdAt: start }) : (ROWS[id] ?? null),
      );
      await reportTo(env, { sourceId: 'session-other', delivered: true });
      vi.setSystemTime(start.getTime() + 30 * 60_000);
      await env.run(SIDE, 'factory_message_origin', { message: 'still on step 1', status: 'progress' });
      expect(env.sent[0]!.input.priority).toBe('low');
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes the follower with progress when the only recent report still waits for delivery, past its scheduled time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-12-18T13:17:00Z');
      vi.setSystemTime(start.getTime() + 22 * 60_000);
      const env = setup();
      vi.mocked(env.deps.sessions.getBySessionId).mockImplementation(async id =>
        id === 'session-side' ? row('session-side', { ...ROWS['session-side'], createdAt: start }) : (ROWS[id] ?? null),
      );
      // Scheduled for minute 25, but the dispatcher hasn't delivered it yet.
      await reportTo(env, { sourceId: 'session-other', notBefore: new Date(start.getTime() + 25 * 60_000) });
      vi.setSystemTime(start.getTime() + 30 * 60_000);

      await env.run(SIDE, 'factory_message_origin', { message: 'still on step 1', status: 'progress' });
      expect(env.sent.at(-1)!.input.priority).toBe('medium');
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't wake the follower with progress just after a long-deferred report reached it", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-12-18T13:17:00Z');
      vi.setSystemTime(start.getTime() + 2 * 60_000);
      const env = setup();
      vi.mocked(env.deps.sessions.getBySessionId).mockImplementation(async id =>
        id === 'session-side' ? row('session-side', { ...ROWS['session-side'], createdAt: start }) : (ROWS[id] ?? null),
      );
      const queued = await reportTo(env, { sourceId: 'session-other' });
      vi.setSystemTime(start.getTime() + 29 * 60_000);
      await env.notifications.updateNotification({ id: queued.id, threadId: queued.threadId, status: 'delivered' });
      vi.setSystemTime(start.getTime() + 30 * 60_000);

      await env.run(SIDE, 'factory_message_origin', { message: 'still on step 1', status: 'progress' });
      expect(env.sent.at(-1)!.input.priority).toBe('low');
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't wake the follower with progress when a recent wake sits behind 1,001 newer queued reports", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-12-18T13:17:00Z');
      vi.setSystemTime(start.getTime() + 20 * 60_000);
      const env = setup();
      vi.mocked(env.deps.sessions.getBySessionId).mockImplementation(async id =>
        id === 'session-side' ? row('session-side', { ...ROWS['session-side'], createdAt: start }) : (ROWS[id] ?? null),
      );
      await reportTo(env, { sourceId: 'session-other', delivered: true });
      for (let n = 0; n < 1001; n += 1) {
        vi.setSystemTime(start.getTime() + 25 * 60_000 + n);
        await reportTo(env, { sourceId: `session-queued-${n}`, notBefore: new Date(start.getTime() + 60 * 60_000) });
      }
      vi.setSystemTime(start.getTime() + 30 * 60_000);

      await env.run(SIDE, 'factory_message_origin', { message: 'still on step 1', status: 'progress' });
      expect(env.sent.at(-1)!.input.priority).toBe('low');
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't wake the follower with progress when a recent wake sits behind 100 newer quiet records", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-12-18T13:17:00Z');
      const env = setup();
      vi.mocked(env.deps.sessions.getBySessionId).mockImplementation(async id =>
        id === 'session-side' ? row('session-side', { ...ROWS['session-side'], createdAt: start }) : (ROWS[id] ?? null),
      );
      const record = (sourceId: string, priority: 'high' | 'low', minute: number, n: number) => {
        vi.setSystemTime(start.getTime() + minute * 60_000 + n);
        return reportTo(env, { sourceId, priority, delivered: true });
      };
      await record('session-other', 'high', 20, 0);
      for (let n = 0; n < 101; n += 1) await record(`session-quiet-${n}`, 'low', 25, n);
      vi.setSystemTime(start.getTime() + 30 * 60_000);

      await env.run(SIDE, 'factory_message_origin', { message: 'still on step 1', status: 'progress' });
      expect(env.sent.at(-1)!.input.priority).toBe('low');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['is itself a side session', { originSessionId: 'session-0', originThreadId: 'thread-session-0' }, false],
    ['runs a work item', {}, true],
  ])("doesn't wake a follower with progress when it %s", async (_case, origin, runsWorkItem) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-12-18T13:17:00Z');
      vi.setSystemTime(start.getTime() + 16 * 60_000);
      const env = setup({ bindings: runsWorkItem ? [binding('item-9', 'session-1')] : [] });
      vi.mocked(env.deps.sessions.getBySessionId).mockImplementation(async id =>
        id === 'session-side'
          ? row('session-side', { ...ROWS['session-side'], createdAt: start })
          : id === 'session-1'
            ? row('session-1', { ...ROWS['session-1'], ...origin })
            : (ROWS[id] ?? null),
      );
      await env.run(SIDE, 'factory_message_origin', { message: 'still on step 1', status: 'progress' });
      expect(env.sent[0]!.input.priority).toBe('low');
    } finally {
      vi.useRealTimers();
    }
  });

  it("wakes the origin's waiting message with the next progress, once, leaving its reply free", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-18T17:17:00Z'));
      const env = setup();
      const { notificationId } = (await env.run(USER, 'factory_signal_session', {
        sessionId: 'session-side',
        message: 'Open the PR now.',
      })) as { notificationId: string };
      vi.advanceTimersByTime(60_000);

      const result = await env.run(SIDE, 'factory_message_origin', { message: 'Draft PR is open', status: 'progress' });

      expect(result).toMatchObject({ delivered: 1, recipients: [{ sessionId: 'session-1' }] });
      const woke = env.sent.at(-1)!;
      expect(woke).toMatchObject({
        target: { resourceId: 'session-1', threadId: 'thread-session-1' },
        input: {
          kind: 'progress',
          priority: 'high',
          attributes: { 'in-reply-to': notificationId, status: 'progress', 'from-session': 'session-side' },
        },
      });
      expect(woke.input).not.toHaveProperty('coalesceKey');
      vi.advanceTimersByTime(60_000);
      await env.run(SIDE, 'factory_message_origin', { message: 'CI is running', status: 'progress' });
      expect(env.sent.at(-1)!.input).toMatchObject({ kind: 'progress', priority: 'low' });
      // The message's one reply is still free.
      await expect(
        env.run(SIDE, 'factory_message_origin', { message: 'PR #7675', inReplyTo: notificationId }),
      ).resolves.toMatchObject({ delivered: 'woken' });
      expect(env.sent.at(-1)!.input).toMatchObject({ kind: 'reply', attributes: { 'in-reply-to': notificationId } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("wakes the origin's waiting message with progress even when the session's signal window is full", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-18T17:17:00Z'));
      const env = setup();
      for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) {
        await env.run(SIDE, 'factory_message_origin', { message: `note ${i}` });
      }
      vi.advanceTimersByTime(60_000);
      await env.run(USER, 'factory_signal_session', { sessionId: 'session-side', message: 'Open the PR now.' });
      vi.advanceTimersByTime(60_000);

      await expect(
        env.run(SIDE, 'factory_message_origin', { message: 'Draft PR is open', status: 'progress' }),
      ).resolves.toMatchObject({
        delivered: 1,
        recipients: [{ sessionId: 'session-1', delivered: expect.any(String) }],
      });
      const records = await env.notifications.listNotifications({ threadId: 'thread-session-1' });
      const woke = records.find(record => record.summary === 'Draft PR is open');
      expect(woke).toMatchObject({ priority: 'high' });
      expect(woke?.deliverAt).toBeFalsy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("wakes the origin's waiting message with progress while the session's explicit reply waits past the cap", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-18T17:17:00Z'));
      const env = setup();
      for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) {
        await env.run(SIDE, 'factory_message_origin', { message: `note ${i}` });
      }
      vi.advanceTimersByTime(60_000);
      const { notificationId } = (await env.run(USER, 'factory_signal_session', {
        sessionId: 'session-side',
        message: 'Open the PR now.',
      })) as { notificationId: string };
      await expect(
        env.run(SIDE, 'factory_message_origin', { message: 'On it', inReplyTo: notificationId }),
      ).resolves.toMatchObject({ delivered: 'queued' });
      vi.advanceTimersByTime(60_000);

      await env.run(SIDE, 'factory_message_origin', { message: 'Draft PR is open', status: 'progress' });

      expect(env.sent.at(-1)!.input).toMatchObject({
        kind: 'progress',
        priority: 'high',
        attributes: { 'in-reply-to': notificationId },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't turn progress into an answer once the origin heard from the session after asking", async () => {
    const env = setup();
    await env.run(USER, 'factory_signal_session', { sessionId: 'session-side', message: 'How is it going?' });
    await env.run(SIDE, 'factory_message_origin', { message: 'Step 2 of 4 done', status: 'done' });

    await env.run(SIDE, 'factory_message_origin', { message: 'Starting step 3', status: 'progress' });

    expect(env.sent.at(-1)!.input).toMatchObject({ kind: 'progress', priority: 'low' });
  });

  it("doesn't turn progress into an answer when a report queued before the origin asked reached it afterwards", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-18T13:00:00Z'));
      const env = setup();
      const queued = await reportTo(env, { sourceId: 'session-side', attributes: { 'from-session': 'session-side' } });
      vi.setSystemTime(new Date('2026-12-18T13:10:00Z'));
      await env.run(USER, 'factory_signal_session', { sessionId: 'session-side', message: 'How is it going?' });
      vi.setSystemTime(new Date('2026-12-18T13:20:00Z'));
      await env.notifications.updateNotification({ id: queued.id, threadId: queued.threadId, status: 'delivered' });
      vi.setSystemTime(new Date('2026-12-18T13:21:00Z'));

      await env.run(SIDE, 'factory_message_origin', { message: 'Starting step 3', status: 'progress' });

      expect(env.sent.at(-1)!.input).toMatchObject({ kind: 'progress', priority: 'low' });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a muted side session's progress muted even while the origin waits on an answer", async () => {
    const env = setup();
    await env.run(USER, 'factory_signal_session', { sessionId: 'session-side-muted', message: 'Status?' });
    const sends = env.sent.length;

    const muted = {
      ...SIDE,
      sessionId: 'session-side-muted',
      resourceId: 'session-side-muted',
      threadId: 'thread-session-side-muted',
    };
    const result = await env.run(muted, 'factory_message_origin', { message: 'Working', status: 'progress' });

    expect(result).toMatchObject({ delivered: 0, muted: true });
    expect(env.sent).toHaveLength(sends);
  });
});

describe('side session tools', () => {
  const SIDE: FactoryToolScope = {
    ...USER,
    sessionId: 'session-side',
    resourceId: 'session-side',
    threadId: 'thread-session-side',
    kind: 'worker',
    interactive: false,
    origin: { sessionId: 'session-1', threadId: 'thread-session-1' },
  };

  it('lists the side sessions this session started, with state, mute, model, work item and last report', async () => {
    const env = setup({ bindings: [binding('item-7', 'session-side')] });
    await env.run(SIDE, 'factory_message_origin', { message: 'need a key', status: 'blocked' });

    const { sessions } = (await env.run(USER, 'factory_list_side_sessions', {})) as {
      sessions: Array<Record<string, unknown>>;
    };
    expect(sessions.map(session => session.sessionId).sort()).toEqual(['session-side', 'session-side-muted']);
    const side = sessions.find(session => session.sessionId === 'session-side')!;
    expect(side).toMatchObject({
      state: 'parked',
      lastReport: { kind: 'blocked' },
      mutedAt: null,
      workItem: { id: 'item-7', label: '#7', stage: 'execute' },
    });
    expect(sessions.find(session => session.sessionId === 'session-side-muted')).toMatchObject({
      mutedAt: '2026-10-19T00:00:00.000Z',
      lastReport: null,
      workItem: null,
    });

    await expect(env.run(USER, 'factory_list_side_sessions', { muted: true })).resolves.toMatchObject({
      sessions: [{ sessionId: 'session-side-muted' }],
    });
    await expect(env.run(USER, 'factory_list_side_sessions', { state: 'parked' })).resolves.toMatchObject({
      sessions: [{ sessionId: 'session-side' }],
    });
    // A muted session that blocks still reaches its origin, so it lists as parked rather than idle.
    await env.run(
      {
        ...SIDE,
        sessionId: 'session-side-muted',
        resourceId: 'session-side-muted',
        threadId: 'thread-session-side-muted',
      },
      'factory_message_origin',
      { message: 'which repo?', status: 'blocked' },
    );
    await expect(env.run(USER, 'factory_list_side_sessions', { muted: true })).resolves.toMatchObject({
      sessions: [{ sessionId: 'session-side-muted', state: 'parked', lastReport: { kind: 'blocked' } }],
    });
    // A session that started nothing lists nothing.
    await expect(env.run({ ...USER, sessionId: 'session-b' }, 'factory_list_side_sessions', {})).resolves.toEqual({
      sessions: [],
    });
  });

  it('reports the model a side session uses: the live selection, else the persisted one', async () => {
    const env = setup();
    const messaging = (await env.deps.messaging())!;
    const controller = messaging.controller as unknown as {
      getSession: ReturnType<typeof vi.fn>;
      queryThreadById: ReturnType<typeof vi.fn>;
    };
    controller.getSession.mockImplementation(async (resourceId: string) => ({
      thread: { getId: () => `thread-${resourceId}` },
      stream: { isActive: () => resourceId === 'session-side' },
      model: { get: () => (resourceId === 'session-side' ? 'openai/gpt-5' : '') },
    }));
    controller.queryThreadById.mockImplementation(async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      resourceId: threadId.replace(/^thread-/, ''),
      metadata: { currentModelId: 'anthropic/claude-sonnet-4-5' },
    }));

    const { sessions } = (await env.run(USER, 'factory_list_side_sessions', {})) as {
      sessions: Array<{ sessionId: string; model: string | null; state: string }>;
    };
    expect(sessions.find(session => session.sessionId === 'session-side')).toMatchObject({
      model: 'openai/gpt-5',
      state: 'running',
    });
    expect(sessions.find(session => session.sessionId === 'session-side-muted')).toMatchObject({
      model: 'anthropic/claude-sonnet-4-5',
      state: 'idle',
    });
  });

  it('lists a run parked on a tool prompt as parked while it is still in flight', async () => {
    const env = setup();
    const controller = (await env.deps.messaging())!.controller as unknown as { getSession: ReturnType<typeof vi.fn> };
    controller.getSession.mockImplementation(async (resourceId: string) => ({
      thread: { getId: () => `thread-${resourceId}` },
      stream: { isActive: () => true },
      model: { get: () => '' },
    }));
    env.deps.liveSessions = () => ({
      parked: sessionId => (sessionId === 'session-side' ? { toolName: 'submit_plan', suspendedAt: 0 } : undefined),
      parkedIn: () => [],
    });

    const { sessions } = (await env.run(USER, 'factory_list_side_sessions', {})) as {
      sessions: Array<{ sessionId: string; state: string }>;
    };
    expect(sessions.find(session => session.sessionId === 'session-side')?.state).toBe('parked');
    expect(sessions.find(session => session.sessionId === 'session-side-muted')?.state).toBe('running');
  });

  it('mutes a side session’s reports without stopping it, then resubscribes', async () => {
    const env = setup();

    await expect(env.run(USER, 'factory_unsubscribe_session', { sessionId: 'session-side' })).resolves.toMatchObject({
      sessionId: 'session-side',
      muted: true,
      mutedAt: expect.any(String),
    });
    await expect(
      env.run(SIDE, 'factory_message_origin', { message: 'failed again', status: 'failed' }),
    ).resolves.toMatchObject({ delivered: 0, muted: true });
    expect(env.sent).toEqual([]);

    await expect(env.run(USER, 'factory_subscribe_session', { sessionId: 'session-side' })).resolves.toEqual({
      sessionId: 'session-side',
      muted: false,
    });
    await expect(
      env.run(SIDE, 'factory_message_origin', { message: 'recovered', status: 'done' }),
    ).resolves.toMatchObject({
      delivered: 1,
    });
    expect(env.sent.map(entry => entry.target)).toEqual([{ resourceId: 'session-1', threadId: 'thread-session-1' }]);
  });

  it('only lets the starting session mute or unmute a side session', async () => {
    const env = setup();
    for (const name of ['factory_unsubscribe_session', 'factory_subscribe_session']) {
      for (const sessionId of ['session-b', 'session-other-org', 'missing']) {
        await expect(env.run(USER, name, { sessionId })).rejects.toThrow(
          `Session ${sessionId} is not a side session you started; see factory_list_side_sessions.`,
        );
      }
      // Another session in the same Factory can't mute what session-1 started.
      await expect(env.run({ ...USER, sessionId: 'session-b' }, name, { sessionId: 'session-side' })).rejects.toThrow(
        'is not a side session you started',
      );
    }
    expect(env.deps.sessions.setOriginMuted).not.toHaveBeenCalled();
  });

  it('refuses to mute or unmute on a turn nobody signed in started, before reading or writing', async () => {
    const env = setup();
    const woken = { ...USER, interactive: false };
    await expect(env.run(woken, 'factory_unsubscribe_session', { sessionId: 'session-side' })).rejects.toThrow(
      'Only a person can mute a side session.',
    );
    await expect(env.run(woken, 'factory_subscribe_session', { sessionId: 'session-side-muted' })).rejects.toThrow(
      'Only a person can unmute a side session.',
    );
    expect(env.deps.sessions.getBySessionId).not.toHaveBeenCalled();
    expect(env.deps.sessions.setOriginMuted).not.toHaveBeenCalled();
    expect((await env.deps.sessions.getBySessionId('session-side'))?.originMutedAt ?? null).toBeNull();
    await expect(env.deps.sessions.getBySessionId('session-side-muted')).resolves.toMatchObject({
      originMutedAt: new Date('2026-10-19T00:00:00Z'),
    });
  });

  it('keeps side session tools away from workers', () => {
    const tools = createFactoryMessagingTools(SIDE, setup().deps);
    expect(Object.keys(tools)).toEqual(['factory_message_origin']);
  });
});

describe('Factory toolset composition', () => {
  const deps = {
    ...setup().deps,
    workItems: {},
    audit: {},
    boards: {},
    feed: {},
  } as unknown as FactoryToolDependencies;
  const names = (scope: FactoryToolScope) => Object.keys(createFactoryTools({ scope, deps })).sort();

  it('gives a worker session exactly factory_message_origin', () => {
    expect(names(WORKER)).toEqual(['factory_message_origin']);
  });

  it('gives a user session the Segment 1 tools, both messaging tools and factory_start_session', () => {
    expect(names(USER)).toEqual(
      [
        'factory_list_work_items',
        'factory_inspect_work_item',
        'factory_list_attention',
        'factory_list_audit_events',
        'factory_create_work_item',
        'factory_update_work_item',
        'factory_transition_work_item',
        'factory_retry_decision',
        'factory_dismiss_decision',
        'factory_resolve_proposal',
        'factory_subscribe_work_item',
        'factory_unsubscribe_work_item',
        'factory_signal_session',
        'factory_message_origin',
        'factory_list_side_sessions',
        'factory_unsubscribe_session',
        'factory_subscribe_session',
        'factory_start_session',
        'factory_answer_approval',
        'factory_switch_session_model',
      ].sort(),
    );
  });

  it('gives a non-interactive user turn the same tools as a person, each limiting itself', () => {
    expect(names({ ...USER, interactive: false })).toEqual(names(USER));
  });

  it('runs the messaging and side-session tools without approval', () => {
    const tools = createFactoryTools({ scope: USER, deps });
    for (const name of [
      'factory_signal_session',
      'factory_message_origin',
      'factory_list_side_sessions',
      'factory_unsubscribe_session',
      'factory_subscribe_session',
    ]) {
      expect(tools[name]?.requireApproval).toBeFalsy();
      expect(FACTORY_TOOLS_WITHOUT_APPROVAL).toContain(name);
    }
  });
});
