import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryNotificationsStorage } from '@mastra/core/notifications';
import type { SendNotificationSignalInput } from '@mastra/core/notifications';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { WorkItemSubscription } from '../storage/domains/work-items/base.js';
import { createProviderWorkItemForTests } from '../storage/test-utils.js';
import { deliverFactorySessionNotification } from './deliver.js';
import type { FactoryDeliveryController, FactoryDeliveryTarget } from './deliver.js';
import {
  createEnvironmentBuildNotifier,
  createSessionRunEndReporter,
  createStageChangeNotifier,
  createWorkItemRunEndReporter,
  hasFinalReport,
  reportNotification,
  repeatsLastFailure,
  sendRunEndReport,
} from './reports.js';
import type { FactoryReporting, FactoryRunOutcome } from './reports.js';
import { listSessionNotifications } from './side-sessions.js';

const SENDER = { sessionId: 'session-w', threadId: 'thread-session-w', userId: 'user-1' };
const PARENT = { sessionId: 'session-1', threadId: 'thread-session-1' };

function reporting() {
  const notifications = new InMemoryNotificationsStorage();
  const deliveries: Array<{
    target: FactoryDeliveryTarget;
    notification: Omit<SendNotificationSignalInput, 'source'>;
    options?: { onlyIfLive?: boolean };
  }> = [];
  const value: FactoryReporting = {
    notifications,
    deliver: vi.fn(async (target, notification, options) => {
      deliveries.push({ target, notification, ...(options ? { options } : {}) });
      const record = await notifications.createNotification({
        ...notification,
        source: 'factory-session',
        threadId: target.threadId,
        resourceId: target.sessionId,
      });
      return { notificationId: record.id, delivered: 'woken' as const };
    }),
  };
  const agentReport = (status: 'done' | 'failed' | 'blocked' | 'progress', sender = SENDER, to = PARENT) =>
    notifications.createNotification({
      ...reportNotification({ sender, status, message: `agent ${status}` }),
      source: 'factory-session',
      threadId: to.threadId,
      resourceId: to.sessionId,
    });
  return { notifications, deliveries, reporting: value, agentReport };
}

function subscriber(workItemId: string, sessionId: string): WorkItemSubscription {
  return {
    id: `sub-${sessionId}`,
    orgId: 'org-1',
    factoryProjectId: 'project-1',
    workItemId,
    sessionId,
    threadId: `thread-${sessionId}`,
    resourceId: sessionId,
    userId: 'user-1',
    reason: 'subscribed',
    createdAt: new Date(),
  };
}

describe('reportNotification', () => {
  it('carries the whole report as the summary, since that is all the recipient agent sees', () => {
    const message = `Triage done. ${'verdict '.repeat(100)}`;

    expect(reportNotification({ sender: SENDER, status: 'done', message })).toMatchObject({
      summary: message,
      payload: { message },
    });
  });
});

describe('hasFinalReport', () => {
  it('keeps recent reports visible beyond the oldest hundred records', async () => {
    const env = reporting();
    for (let i = 0; i < 101; i++) {
      await env.notifications.createNotification({
        threadId: PARENT.threadId,
        source: 'factory-session',
        kind: 'done',
        summary: 'old report',
        createdAt: new Date('2020-01-01'),
      });
    }
    const since = new Date(Date.now() - 1000);
    const recent = await env.agentReport('done');
    await expect(
      hasFinalReport(env.notifications, {
        senderSessionId: SENDER.sessionId,
        recipientThreadId: PARENT.threadId,
        since,
        kinds: ['done'],
      }),
    ).resolves.toBe(true);
    const page = await listSessionNotifications(env.notifications, PARENT.threadId);
    expect(page).toHaveLength(100);
    expect(page[0]?.id).toBe(recent.id);
    const failed = await env.notifications.createNotification({
      ...reportNotification({ sender: SENDER, status: 'failed', message: 'agent failed' }),
      source: 'factory-session',
      threadId: PARENT.threadId,
      createdAt: new Date(recent.createdAt.getTime() + 1000),
      attributes: { ...recent.attributes, backstop: 'true' },
    });
    await expect(
      repeatsLastFailure(env.notifications, {
        senderSessionId: SENDER.sessionId,
        recipientThreadId: PARENT.threadId,
        summary: failed.summary,
      }),
    ).resolves.toBe(true);
  });

  it('counts a reply that carries a final status', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await env.notifications.createNotification({
      source: 'factory-session',
      kind: 'reply',
      priority: 'high',
      summary: 'answered and done',
      threadId: PARENT.threadId,
      resourceId: PARENT.sessionId,
      attributes: { 'from-session': SENDER.sessionId, status: 'done' },
    });
    await expect(
      hasFinalReport(env.notifications, {
        senderSessionId: SENDER.sessionId,
        recipientThreadId: PARENT.threadId,
        since,
        kinds: ['done', 'failed'],
      }),
    ).resolves.toBe(true);
  });

  it('finds a final report this sender made since the run started', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await env.agentReport('done');
    await expect(
      hasFinalReport(env.notifications, {
        senderSessionId: SENDER.sessionId,
        recipientThreadId: PARENT.threadId,
        since,
        kinds: ['done', 'failed'],
      }),
    ).resolves.toBe(true);
  });

  it('ignores reports from an earlier run, from other senders, and of other kinds', async () => {
    const env = reporting();
    await env.agentReport('done');
    await env.agentReport('done', { ...SENDER, sessionId: 'session-other' });
    await env.agentReport('progress');
    const laterRun = new Date(Date.now() + 1000);
    const check = (since: Date, kinds: string[]) =>
      hasFinalReport(env.notifications, {
        senderSessionId: SENDER.sessionId,
        recipientThreadId: PARENT.threadId,
        since,
        kinds,
      });
    await expect(check(laterRun, ['done', 'failed'])).resolves.toBe(false);
    await expect(check(new Date(0), ['failed'])).resolves.toBe(false);
  });
});

describe('sendRunEndReport', () => {
  it('sends exactly one final report when the agent never reported', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: { status: 'done' },
      subject: 'The side session "x"',
    });
    const records = await env.notifications.listNotifications({ threadId: PARENT.threadId });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: 'done',
      priority: 'high',
      summary: 'The side session "x" finished.',
      attributes: { backstop: 'true', 'from-session': SENDER.sessionId },
    });
    expect(records[0]!.coalesceKey).toBeUndefined();
    expect(records[0]!.dedupeKey).toBeUndefined();
  });

  it('skips a recipient that already has the agent’s own final report, and reaches the rest', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    const other = { sessionId: 'session-2', threadId: 'thread-session-2' };
    await env.agentReport('failed');
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT, other],
      since,
      outcome: { status: 'done' },
      subject: 'The work session for #7',
    });
    expect(env.deliveries.map(entry => entry.target)).toEqual([other]);
    expect(await env.notifications.listNotifications({ threadId: PARENT.threadId })).toHaveLength(1);
  });

  it('treats the agent’s own blocked report as final for blocked and done, but not for failed', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await env.agentReport('blocked');
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: { status: 'blocked', toolName: 'ask_user' },
      subject: 'The side session "x"',
    });
    expect(env.deliveries).toHaveLength(0);
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: { status: 'done' },
      subject: 'The side session "x"',
    });
    expect(env.deliveries).toHaveLength(0);
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: { status: 'failed', reason: 'boom' },
      subject: 'The side session "x"',
    });
    expect(env.deliveries.map(entry => entry.notification.kind)).toEqual(['failed']);
  });

  it('reports a failure that keeps repeating once, until something else is reported', async () => {
    // The guard compares creation times; keep each report in its own millisecond.
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    onTestFinished(() => void vi.useRealTimers());
    const tick = () => vi.setSystemTime(Date.now() + 1000);
    const env = reporting();
    const fail = (reason: string) => {
      tick();
      return sendRunEndReport(env.reporting, {
        sender: SENDER,
        recipients: [PARENT],
        since: new Date(),
        outcome: { status: 'failed', reason },
        subject: 'The work session for #7',
      });
    };
    await fail('no authenticated user');
    await fail('no authenticated user');
    await fail('no authenticated user');
    expect(env.deliveries).toHaveLength(1);
    await fail('provider overloaded');
    expect(env.deliveries).toHaveLength(2);
    tick();
    await env.agentReport('progress');
    await fail('provider overloaded');
    expect(env.deliveries).toHaveLength(3);
  });

  it('says a session finished once, not again for each later run that ends with nothing new', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    onTestFinished(() => void vi.useRealTimers());
    const tick = () => vi.setSystemTime(Date.now() + 1000);
    const env = reporting();
    const runEnds = (outcome: FactoryRunOutcome) => {
      tick();
      return sendRunEndReport(env.reporting, {
        sender: SENDER,
        recipients: [PARENT],
        since: new Date(),
        outcome,
        subject: 'The work session for #7',
      });
    };
    // The agent says it opened the PR, then comments, reviews and CI results wake it again.
    tick();
    await env.agentReport('done');
    await runEnds({ status: 'done' });
    await runEnds({ status: 'done' });
    await runEnds({ status: 'done' });
    expect(env.deliveries).toHaveLength(0);
    // A failure still goes out after a "done", and a later "done" goes out after it.
    await runEnds({ status: 'failed', reason: 'boom' });
    await runEnds({ status: 'done' });
    await runEnds({ status: 'done' });
    expect(env.deliveries.map(entry => entry.notification.kind)).toEqual(['failed', 'done']);
  });

  it('says a run the board started finished, whatever the session said before, and stays quiet for wakes', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    onTestFinished(() => void vi.useRealTimers());
    const tick = () => vi.setSystemTime(Date.now() + 1000);
    const env = reporting();
    const runEnds = (outcome: FactoryRunOutcome) => {
      tick();
      return sendRunEndReport(env.reporting, {
        sender: SENDER,
        recipients: [PARENT],
        since: new Date(),
        outcome,
        subject: 'The work session for #7',
      });
    };
    // Planning's agent says it is done. Building runs in the same session.
    tick();
    await env.agentReport('done');
    await runEnds({ status: 'done', boardStarted: true });
    expect(env.deliveries).toHaveLength(1);
    // A comment on the pull request wakes the session, with nothing new to say.
    await runEnds({ status: 'done' });
    expect(env.deliveries).toHaveLength(1);
    // A person sends the card back into the stage, and the board runs it again.
    await runEnds({ status: 'done', boardStarted: true });
    expect(env.deliveries).toHaveLength(2);
    // The agent answers a follower's message with a `done` reply. The next wake has nothing to add.
    tick();
    await env.notifications.createNotification({
      source: 'factory-session',
      kind: 'reply',
      priority: 'high',
      summary: 'Fixed the comment.',
      threadId: PARENT.threadId,
      resourceId: PARENT.sessionId,
      attributes: { 'from-session': SENDER.sessionId, status: 'done' },
    });
    await runEnds({ status: 'done' });
    expect(env.deliveries).toHaveLength(2);
  });

  it('says a session finished again after progress that coalesced into an older report', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    onTestFinished(() => void vi.useRealTimers());
    const tick = () => vi.setSystemTime(Date.now() + 1000);
    const env = reporting();
    // An unread progress report, then "done", then new progress folds into the first record.
    tick();
    await env.agentReport('progress');
    tick();
    await env.agentReport('done');
    tick();
    await env.agentReport('progress');
    tick();
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since: new Date(),
      outcome: { status: 'done' },
      subject: 'The work session for #7',
    });
    expect(env.deliveries.map(entry => entry.notification.kind)).toEqual(['done']);
  });

  it('still reports a repeat failure when the earlier one was read after a newer report', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    onTestFinished(() => void vi.useRealTimers());
    const tick = () => vi.setSystemTime(Date.now() + 1000);
    const env = reporting();
    const fail = () => {
      tick();
      return sendRunEndReport(env.reporting, {
        sender: SENDER,
        recipients: [PARENT],
        since: new Date(),
        outcome: { status: 'failed', reason: 'no authenticated user' },
        subject: 'The work session for #7',
      });
    };
    await fail();
    tick();
    await env.agentReport('progress');
    // Reading the failure moves its `updatedAt` past the progress report.
    tick();
    const failure = (await env.notifications.listNotifications({ threadId: PARENT.threadId })).find(
      r => r.kind === 'failed',
    );
    await env.notifications.updateNotification({ id: failure!.id, threadId: PARENT.threadId, status: 'seen' });
    await fail();
    expect(env.deliveries).toHaveLength(2);
  });

  it('tells a follower how to approve or decline a tool that paused for a yes or no, whatever the tool', async () => {
    const env = reporting();
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since: new Date(Date.now() - 1000),
      outcome: { status: 'blocked', toolName: 'sign_off', toolCallId: 'call-9', decision: true },
      subject: 'The work session for #7',
    });
    expect(env.deliveries[0]!.notification).toMatchObject({
      kind: 'blocked',
      priority: 'urgent',
      summary:
        'The work session for #7 is waiting on sign_off and needs an answer. Approve or decline it with factory_answer_approval (sessionId "session-w", toolCallId "call-9").',
      // What the chat needs to answer it in place: the session that waits, and the call.
      attributes: {
        'parked-tool': 'sign_off',
        'tool-call-id': 'call-9',
        'waiting-for': 'approval',
        'from-session': SENDER.sessionId,
        'from-thread': SENDER.threadId,
      },
    });
  });

  it('sends a question to the session that asked it, with no approval to answer', async () => {
    const env = reporting();
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since: new Date(Date.now() - 1000),
      outcome: { status: 'blocked', toolName: 'ask_user', toolCallId: 'call-9' },
      subject: 'The work session for #7',
    });
    expect(env.deliveries[0]!.notification).toMatchObject({
      summary: 'The work session for #7 is waiting on ask_user and needs an answer.',
    });
    expect(env.deliveries[0]!.notification.attributes).not.toHaveProperty('waiting-for');
  });

  it('names the failure code and the parked tool', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: { status: 'failed', failureCode: 'run_overdue', reason: 'took too long' },
      subject: 'The work session for #7',
    });
    await sendRunEndReport(env.reporting, {
      sender: { ...SENDER, sessionId: 'session-v' },
      recipients: [PARENT],
      since,
      outcome: { status: 'blocked', toolName: 'ask_user' },
      subject: 'The plan session for #7',
    });
    expect(env.deliveries[0]!.notification).toMatchObject({
      kind: 'failed',
      priority: 'urgent',
      summary: 'The work session for #7 failed (run_overdue): took too long',
      attributes: { 'failure-code': 'run_overdue' },
    });
    expect(env.deliveries[1]!.notification).toMatchObject({
      kind: 'blocked',
      priority: 'urgent',
      summary: 'The plan session for #7 is waiting on ask_user and needs an answer.',
      attributes: { 'parked-tool': 'ask_user' },
    });
  });
});

// COR-1740: one session can be live in two Factory processes, and each reports the run end it saw.
describe('sendRunEndReport from every process that holds the session', () => {
  /**
   * Reports land through the real delivery helper and a real agent with the in-memory store,
   * so a report that goes out starts a run on the follower's thread and calls its model.
   */
  async function follower() {
    const storage = new InMemoryStore();
    let modelCalls = 0;
    const model = new MastraLanguageModelV2Mock({
      doStream: async () => {
        modelCalls += 1;
        return {
          stream: new ReadableStream({
            start(stream) {
              stream.enqueue({ type: 'stream-start', warnings: [] });
              stream.enqueue({ type: 'text-start', id: 'text-1' });
              stream.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Noted.' });
              stream.enqueue({ type: 'text-end', id: 'text-1' });
              stream.enqueue({
                type: 'finish',
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              });
              stream.close();
            },
          }),
        };
      },
    });
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'factory-agent',
      name: 'factory agent',
      instructions: 'Follow cards.',
      model,
      memory,
    });
    new Mastra({ agents: { agent }, storage, logger: false });
    await memory.createThread({ threadId: PARENT.threadId, resourceId: 'project-1' });
    const controller = {
      queryThreadById: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        resourceId: 'project-1',
        metadata: { factorySessionId: PARENT.sessionId },
      }),
      queryThreads: async () => [],
      getSession: async () => ({ thread: { getId: () => PARENT.threadId }, stream: { isActive: () => false } }),
      createSession: async () => {
        throw new Error('The follower is live.');
      },
      getCurrentAgent: () => agent,
    };
    const notifications = (await storage.getStore('notifications'))!;
    // Each process builds its own reporting over the shared store, as each Factory process does over Postgres.
    const factoryProcess = (): FactoryReporting => ({
      notifications,
      deliver: (target, notification, options) =>
        deliverFactorySessionNotification({
          controller: controller as unknown as FactoryDeliveryController,
          sessions: {
            getBySessionId: async () =>
              ({
                sessionId: PARENT.sessionId,
                orgId: 'org-1',
                userId: 'user-1',
                factoryProjectId: 'project-1',
              }) as never,
          },
          runs: { hasRunBindingForSession: async () => true },
          target,
          notification,
          ...options,
        }),
    });
    const backstops = async () =>
      (await notifications.listNotifications({ threadId: PARENT.threadId })).filter(
        record => record.attributes?.backstop === 'true',
      );
    // Once the woken runs are done, a second wake, if one went out, gets time to reach the model too.
    const wakes = async () => {
      await vi.waitFor(() => expect(modelCalls).toBeGreaterThan(0), { timeout: 10_000 });
      await vi.waitFor(() => expect(agent.listActiveThreadRuns()).toEqual([]), { timeout: 10_000 });
      await new Promise(resolve => setTimeout(resolve, 1_000));
      return modelCalls;
    };
    return { notifications, factoryProcess, backstops, wakes };
  }

  const runEnd = (outcome: FactoryRunOutcome, extra: { runId?: string; subject?: string } = {}) => ({
    sender: SENDER,
    recipients: [PARENT],
    since: new Date(Date.now() - 1000),
    outcome,
    subject: extra.subject ?? 'The side session "x"',
    ...(extra.runId ? { runId: extra.runId } : {}),
  });

  it('tells a follower once when two processes word the same finished run differently', async () => {
    const env = await follower();
    const [first, second] = await Promise.all([
      sendRunEndReport(env.factoryProcess(), runEnd({ status: 'done' }, { runId: 'run-1' })),
      sendRunEndReport(
        env.factoryProcess(),
        runEnd({ status: 'done' }, { runId: 'run-1', subject: 'The side session x' }),
      ),
    ]);

    expect([...first.deliveries!, ...second.deliveries!].map(delivery => delivery.delivered).sort()).toEqual([
      'skipped',
      'woken',
    ]);
    expect([...first.deliveries!, ...second.deliveries!]).toContainEqual(
      expect.objectContaining({ delivered: 'skipped', reason: 'duplicate' }),
    );
    expect(await env.backstops()).toHaveLength(1);
    expect(await env.wakes()).toBe(1);
  });

  it('tells a follower of each tool call a run paused on in turn', async () => {
    const env = await follower();
    const paused = (toolCallId: string) =>
      runEnd({ status: 'blocked', toolName: 'ask_user', toolCallId }, { runId: 'run-1' });
    await sendRunEndReport(env.factoryProcess(), paused('call-1'));
    expect(await env.wakes()).toBe(1);
    await sendRunEndReport(env.factoryProcess(), paused('call-2'));

    expect((await env.backstops()).map(record => record.attributes?.['tool-call-id']).sort()).toEqual([
      'call-1',
      'call-2',
    ]);
    expect(await env.wakes()).toBe(2);
  });

  it('tells a follower each time one call of a run waits again, even the same way', async () => {
    const env = await follower();
    // A resumed run keeps its id: the call waits for approval, runs, then asks the person, and asks again.
    const asks: FactoryRunOutcome = {
      status: 'blocked',
      toolName: 'submit_plan',
      toolCallId: 'call-1',
      decision: true,
    };
    const pauses: FactoryRunOutcome[] = [
      { status: 'blocked', toolName: 'submit_plan', toolCallId: 'call-1', approval: true },
      asks,
      asks,
    ];
    const woken: number[] = [];
    // Each pause ends a run, so the follower is idle again before the next report.
    for (const outcome of pauses) {
      await sendRunEndReport(env.factoryProcess(), runEnd(outcome, { runId: 'run-1' }));
      woken.push(await env.wakes());
    }

    expect(await env.backstops()).toHaveLength(3);
    expect(woken).toEqual([1, 2, 3]);
  });

  it('tells a follower of a pause from every process that holds the session, as before', async () => {
    const env = await follower();
    // Nothing every process sees tells this pause from a later one on the same call, so it is not keyed.
    const paused = runEnd({ status: 'blocked', toolName: 'ask_user', toolCallId: 'call-1' }, { runId: 'run-1' });
    await Promise.all([sendRunEndReport(env.factoryProcess(), paused), sendRunEndReport(env.factoryProcess(), paused)]);

    expect(await env.backstops()).toHaveLength(2);
  });

  it('tells a follower again when an earlier report of the same run end gave up delivering', async () => {
    const env = await follower();
    const finished = runEnd({ status: 'done' }, { runId: 'run-1' });
    await sendRunEndReport(env.factoryProcess(), finished);
    expect(await env.wakes()).toBe(1);
    // What core leaves once delivery ran out of attempts; the follower may never have seen it.
    const [record] = await env.backstops();
    await env.notifications.updateNotification({ id: record!.id, threadId: PARENT.threadId, status: 'failed' });

    const { deliveries } = await sendRunEndReport(env.factoryProcess(), finished);

    expect(deliveries).toEqual([expect.objectContaining({ delivered: 'woken', notificationId: record!.id })]);
    expect(await env.backstops()).toHaveLength(1);
    expect(await env.wakes()).toBe(2);
  });

  it("does not say again that a session finished when the follower's wake for it failed", async () => {
    const env = await follower();
    await sendRunEndReport(env.factoryProcess(), runEnd({ status: 'done' }, { runId: 'run-1' }));
    expect(await env.wakes()).toBe(1);
    // The follower's woken run failed before its first model step; it still holds the report.
    const [record] = await env.backstops();
    await env.notifications.updateNotification({ id: record!.id, threadId: PARENT.threadId, status: 'failed' });

    // A later wake of the sender ends with nothing new to say.
    const { deliveries } = await sendRunEndReport(env.factoryProcess(), runEnd({ status: 'done' }, { runId: 'run-2' }));

    expect(deliveries).toEqual([]);
    expect(await env.backstops()).toHaveLength(1);
  });

  it('reports a failure that keeps repeating once, also after the follower could not take the first report', async () => {
    const env = await follower();
    const failed = (runId: string) => runEnd({ status: 'failed', reason: 'no model credentials' }, { runId });
    await sendRunEndReport(env.factoryProcess(), failed('run-1'));
    expect(await env.wakes()).toBe(1);
    const [record] = await env.backstops();
    await env.notifications.updateNotification({ id: record!.id, threadId: PARENT.threadId, status: 'failed' });

    // Each restart is a new run that fails the same way.
    const { deliveries } = await sendRunEndReport(env.factoryProcess(), failed('run-2'));

    expect(deliveries).toEqual([]);
    expect(await env.backstops()).toHaveLength(1);
  });

  // The card-subscriber path, which COR-1740 was filed for.
  it("tells a work item's follower once when two processes report the same run end", async () => {
    const env = await follower();
    const deps = {
      sessions: {
        getBySessionId: async () =>
          ({
            sessionId: SENDER.sessionId,
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            userId: SENDER.userId,
          }) as never,
      },
      workItems: {
        findActiveRunBindingForSession: async () =>
          ({
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            workItemId: 'item-7',
            role: 'work',
            threadId: SENDER.threadId,
          }) as never,
        findRunBindingBySession: async () => null,
        listWorkItemSubscribers: async () => [subscriber('item-7', PARENT.sessionId)],
        getForProject: async () => null,
      },
    };
    const reportFrom = () => createSessionRunEndReporter({ ...deps, reporting: async () => env.factoryProcess() });
    const ended = {
      sessionId: SENDER.sessionId,
      threadId: SENDER.threadId,
      outcome: { status: 'done' },
      since: new Date(Date.now() - 1000),
      runId: 'run-1',
    } as const;
    await Promise.all([reportFrom()(ended), reportFrom()(ended)]);

    expect(await env.backstops()).toHaveLength(1);
    expect(await env.wakes()).toBe(1);
  });

  it('tells a follower of both failures when a run fails twice for different reasons', async () => {
    const env = await follower();
    // The session that lost its thread lease fails the run, then the process that took it over fails it again.
    await sendRunEndReport(
      env.factoryProcess(),
      runEnd({ status: 'failed', reason: 'lost the thread' }, { runId: 'run-1' }),
    );
    expect(await env.wakes()).toBe(1);
    await sendRunEndReport(
      env.factoryProcess(),
      runEnd({ status: 'failed', reason: 'model refused' }, { runId: 'run-1' }),
    );

    expect((await env.backstops()).map(record => record.summary).sort()).toEqual([
      'The side session "x" failed: lost the thread',
      'The side session "x" failed: model refused',
    ]);
    expect(await env.wakes()).toBe(2);
  });

  it('tells a follower again when a run fails the same way after the session reported something else', async () => {
    const env = await follower();
    // One process loses the thread's lease, the process that takes the run over reports progress, then loses it too.
    const leaseLost = runEnd(
      { status: 'failed', reason: 'the run ended in error: Thread run run-1 lost its lease' },
      { runId: 'run-1' },
    );
    await sendRunEndReport(env.factoryProcess(), leaseLost);
    expect(await env.wakes()).toBe(1);
    await env.notifications.createNotification({
      ...reportNotification({ sender: SENDER, status: 'progress', message: 'Retrying the build.' }),
      source: 'factory-session',
      threadId: PARENT.threadId,
      resourceId: 'project-1',
    });
    await sendRunEndReport(env.factoryProcess(), leaseLost);

    expect(await env.backstops()).toHaveLength(2);
  });

  it('still tells a follower when the run end has no id', async () => {
    const env = await follower();
    const { deliveries } = await sendRunEndReport(env.factoryProcess(), runEnd({ status: 'done' }));

    expect(deliveries).toEqual([expect.objectContaining({ delivered: 'woken' })]);
    expect(await env.backstops()).toHaveLength(1);
    expect(await env.wakes()).toBe(1);
  });
});

describe('createWorkItemRunEndReporter', () => {
  const workItems = (subscribers: WorkItemSubscription[]) => ({
    listWorkItemSubscribers: vi.fn(async () => subscribers),
    getForProject: vi.fn(
      async () =>
        ({
          id: 'item-7',
          title: 'Item',
          workItem: createProviderWorkItemForTests({
            id: 'item-7',
            title: 'Item',
            source: { integrationId: 'github', type: 'issue', externalId: '7' },
            metadata: { number: 7 },
          }),
          metadata: {},
        }) as never,
    ),
  });

  it('reports to every subscriber but the sender, labelled with the item and role', async () => {
    const env = reporting();
    const report = createWorkItemRunEndReporter({
      workItems: workItems([subscriber('item-7', 'session-1'), subscriber('item-7', SENDER.sessionId)]),
      reporting: async () => env.reporting,
    });
    await report({
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      workItemId: 'item-7',
      role: 'work',
      sender: SENDER,
      since: new Date(Date.now() - 1000),
      outcome: { status: 'done' },
    });
    expect(env.deliveries.map(entry => entry.target.sessionId)).toEqual(['session-1']);
    expect(env.deliveries[0]!.notification).toMatchObject({
      summary: 'The work session for #7 finished.',
      attributes: { 'work-item': '#7', role: 'work' },
    });
  });

  it('tells the run-end hook first, with the same input', async () => {
    const env = reporting();
    const order: string[] = [];
    const onRunEnd = vi.fn(async () => void order.push('hook'));
    const report = createWorkItemRunEndReporter({
      workItems: workItems([subscriber('item-7', 'session-1')]),
      reporting: async () => (order.push('reporting'), env.reporting),
      onRunEnd,
    });
    const input = {
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      workItemId: 'item-7',
      role: 'work',
      sender: SENDER,
      since: new Date(),
      outcome: { status: 'failed', reason: 'sandbox crashed' },
    } as const;
    await report(input);
    expect(onRunEnd).toHaveBeenCalledWith(input);
    expect(order).toEqual(['hook', 'reporting']);
  });

  it('never throws when delivery fails', async () => {
    const env = reporting();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const report = createWorkItemRunEndReporter({
      workItems: workItems([subscriber('item-7', 'session-1')]),
      reporting: async () => ({ ...env.reporting, deliver: async () => Promise.reject(new Error('boom')) }),
    });
    await expect(
      report({
        orgId: 'org-1',
        factoryProjectId: 'project-1',
        workItemId: 'item-7',
        role: 'work',
        sender: SENDER,
        since: new Date(),
        outcome: { status: 'done' },
      }),
    ).resolves.toEqual({ waiting: false });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('createStageChangeNotifier', () => {
  it('sends a low, coalescing stage notice to each subscriber, live sessions only', async () => {
    const env = reporting();
    const notify = createStageChangeNotifier({
      workItems: {
        listWorkItemSubscribers: vi.fn(async () => [
          subscriber('item-7', 'session-1'),
          subscriber('item-7', 'session-2'),
        ]),
        getForProject: vi.fn(
          async () =>
            ({
              id: 'item-7',
              title: 'Item',
              workItem: createProviderWorkItemForTests({
                id: 'item-7',
                title: 'Item',
                source: { integrationId: 'github', type: 'issue', externalId: '7' },
                metadata: { number: 7 },
              }),
              metadata: {},
            }) as never,
        ),
      },
      reporting: async () => env.reporting,
    });
    await notify({
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      workItemId: 'item-7',
      fromStage: 'plan',
      toStage: 'work',
    });

    expect(env.deliveries).toHaveLength(2);
    for (const delivery of env.deliveries) {
      expect(delivery.options).toEqual({ onlyIfLive: true });
      expect(delivery.notification).toMatchObject({
        kind: 'stage',
        priority: 'low',
        summary: '#7 moved from plan to work.',
        coalesceKey: 'factory-stage:item-7',
        attributes: { 'work-item': '#7', 'from-stage': 'plan', 'to-stage': 'work' },
      });
    }
  });

  it('names both boards when the card changed board, even into a same-named phase', async () => {
    const env = reporting();
    const notify = createStageChangeNotifier({
      workItems: {
        listWorkItemSubscribers: vi.fn(async () => [subscriber('item-7', 'session-1')]),
        getForProject: vi.fn(
          async () =>
            ({
              id: 'item-7',
              title: 'Item',
              workItem: createProviderWorkItemForTests({
                id: 'item-7',
                title: 'Item',
                source: { integrationId: 'github', type: 'issue', externalId: '7' },
                metadata: { number: 7 },
              }),
              metadata: {},
            }) as never,
        ),
      },
      reporting: async () => env.reporting,
    });
    await notify({
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      workItemId: 'item-7',
      fromStage: 'triage',
      toStage: 'triage',
      fromBoard: 'work',
      toBoard: 'preview',
    });

    expect(env.deliveries).toHaveLength(1);
    expect(env.deliveries[0]!.notification).toMatchObject({
      summary: '#7 moved from triage on the work board to triage on the preview board.',
      attributes: { 'work-item': '#7', 'from-board': 'work', 'to-board': 'preview' },
    });
  });

  it('does nothing for an item nobody follows', async () => {
    const reportingFn = vi.fn();
    const notify = createStageChangeNotifier({
      workItems: { listWorkItemSubscribers: vi.fn(async () => []), getForProject: vi.fn() },
      reporting: reportingFn,
    });
    await notify({
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      workItemId: 'item-7',
      fromStage: 'plan',
      toStage: 'work',
    });
    expect(reportingFn).not.toHaveBeenCalled();
  });
});

describe('createEnvironmentBuildNotifier', () => {
  it('tells the waiter on the thread its session is on when the build ends', async () => {
    const env = reporting();
    const notify = createEnvironmentBuildNotifier({
      reporting: async () => env.reporting,
      currentThreadId: async sessionId => (sessionId === 'session-1' ? 'thread-current' : undefined),
      logger: { info: vi.fn() },
    });

    await notify({ sessionId: 'session-1' }, 'The environment build finished.');

    expect(env.deliveries).toEqual([
      {
        target: { sessionId: 'session-1', threadId: 'thread-current' },
        notification: {
          kind: 'environment-build',
          priority: 'medium',
          summary: 'The environment build finished.',
          payload: { message: 'The environment build finished.' },
          sourceId: 'session-1',
        },
      },
    ]);
  });

  it('sends nothing and logs why when the session is not live', async () => {
    const env = reporting();
    const logger = { info: vi.fn() };
    const notify = createEnvironmentBuildNotifier({
      reporting: async () => env.reporting,
      currentThreadId: async () => undefined,
      logger,
    });

    await notify({ sessionId: 'session-1' }, 'The environment build finished.');

    expect(env.deliveries).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith('[Mastra Factory] environment build waiter not told', {
      sessionId: 'session-1',
      reason: 'no-thread',
    });
  });
});

describe('sendRunEndReport for a run that ended on a held approval', () => {
  const blockedFor = (toolCallId = 'call-1') =>
    ({ status: 'blocked', toolName: 'submit_plan', toolCallId, approval: true }) as FactoryRunOutcome;

  /** The approval notice the session's notifier delivers, on the recipient's own thread. */
  const approvalNotice = (
    env: ReturnType<typeof reporting>,
    {
      sender = SENDER,
      to = PARENT,
      toolCallId = 'call-1',
      createdAt,
      failed = false,
    }: {
      sender?: typeof SENDER;
      to?: FactoryDeliveryTarget;
      toolCallId?: string;
      createdAt?: Date;
      failed?: boolean;
    } = {},
  ) =>
    env.notifications
      .createNotification({
        ...reportNotification({
          sender,
          message: 'The triage session for "Fix it" is waiting for approval to run submit_plan.',
          attributes: { 'waiting-for': 'approval', 'tool-name': 'submit_plan', 'tool-call-id': toolCallId },
        }),
        kind: 'approval',
        source: 'factory-session',
        threadId: to.threadId,
        resourceId: to.sessionId,
        ...(createdAt ? { createdAt } : {}),
      })
      .then(record =>
        failed
          ? env.notifications.updateNotification({ id: record.id, threadId: record.threadId, status: 'failed' })
          : record,
      );

  const sideSession = { sessionId: 'session-origin', threadId: 'thread-origin' };

  it('sends no blocked backstop to a follower whose current approval notice covers this call', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await approvalNotice(env);

    const result = await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: blockedFor(),
      subject: 'The side session "x"',
    });

    expect(result).toEqual({ waiting: true, deliveries: [] });
    const records = await env.notifications.listNotifications({ threadId: PARENT.threadId });
    expect(records.map(record => record.kind)).toEqual(['approval']);
    expect(env.deliveries).toEqual([]);
  });

  it('still tells a follower the run is blocked when no approval notice reached them', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);

    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: blockedFor(),
      subject: 'The side session "x"',
    });

    const records = await env.notifications.listNotifications({ threadId: PARENT.threadId });
    expect(records.map(record => record.kind)).toEqual(['blocked']);
    expect(records[0]!.attributes).toMatchObject({ backstop: 'true', 'waiting-for': 'approval' });
    expect(env.deliveries).toHaveLength(1);
  });

  it('still tells a follower when the approval notice failed to deliver', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await approvalNotice(env, { failed: true });

    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: blockedFor(),
      subject: 'The side session "x"',
    });

    expect(env.deliveries).toHaveLength(1);
    const records = await env.notifications.listNotifications({ threadId: PARENT.threadId });
    expect(records.filter(record => record.kind === 'blocked')).toHaveLength(1);
  });

  it('still tells a follower whose notice is from another session or another call', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await approvalNotice(env, { sender: { ...SENDER, sessionId: 'session-other' } });
    await approvalNotice(env, { toolCallId: 'call-9' });

    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: blockedFor(),
      subject: 'The side session "x"',
    });

    expect(env.deliveries).toHaveLength(1);
  });

  it('still tells a follower whose approval notice belongs to an earlier run', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-15T12:00:00Z') });
    onTestFinished(() => vi.useRealTimers());
    const env = reporting();
    await approvalNotice(env);

    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since: new Date('2026-10-15T12:05:00Z'),
      outcome: blockedFor(),
      subject: 'The side session "x"',
    });

    expect(env.deliveries).toHaveLength(1);
  });

  it('does not let an old notice hide a later wait on the same call', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-15T12:00:00Z') });
    onTestFinished(() => vi.useRealTimers());
    const env = reporting();
    await approvalNotice(env);
    const send = (since: Date) =>
      sendRunEndReport(env.reporting, {
        sender: SENDER,
        recipients: [PARENT],
        since,
        outcome: blockedFor(),
        subject: 'The side session "x"',
      });

    // The run that was announced and ended on the same call: the notice already covers it.
    await send(new Date('2026-10-15T12:00:00Z'));
    expect(env.deliveries).toEqual([]);

    // The run resumes and waits on that call again, in a window the old notice does not cover.
    vi.setSystemTime(new Date('2026-10-15T13:00:00Z'));
    await send(new Date('2026-10-15T13:00:00Z'));
    expect(env.deliveries).toHaveLength(1);
  });

  it('still tells a follower about a wait that needs no approval, even with a notice on record', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await approvalNotice(env);

    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: { status: 'blocked', toolName: 'submit_plan', toolCallId: 'call-1', decision: true },
      subject: 'The side session "x"',
    });

    expect(env.deliveries).toHaveLength(1);
  });

  it('suppresses only the follower that got the notice, and still reaches the other', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await approvalNotice(env);

    const result = await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT, sideSession],
      since,
      outcome: blockedFor(),
      subject: 'The side session "x"',
    });

    expect(result.waiting).toBe(true);
    expect(env.deliveries.map(delivery => delivery.target)).toEqual([sideSession]);
    expect(
      (await env.notifications.listNotifications({ threadId: sideSession.threadId })).map(record => record.kind),
    ).toEqual(['blocked']);
  });

  it('leaves the done and failed backstops untouched by an approval notice', async () => {
    const env = reporting();
    const since = new Date(Date.now() - 1000);
    await approvalNotice(env);

    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      since,
      outcome: { status: 'done' },
      subject: 'The side session "x"',
    });

    expect(env.deliveries).toHaveLength(1);
    expect(env.deliveries[0]!.notification.kind).toBe('done');
  });
});
