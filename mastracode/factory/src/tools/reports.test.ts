import { EventEmitterPubSub, NoopLeaseProvider } from '@mastra/core/events';
import type { LeaseProvider } from '@mastra/core/events';
import { InMemoryNotificationsStorage } from '@mastra/core/notifications';
import type { SendNotificationSignalInput } from '@mastra/core/notifications';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { WorkItemSubscription } from '../storage/domains/work-items/base.js';
import { createProviderWorkItemForTests } from '../storage/test-utils.js';
import type { FactoryDeliveryTarget } from './deliver.js';
import { createReportClaim } from './report-claim.js';
import {
  createEnvironmentBuildNotifier,
  createSessionRunEndReporter,
  createStageChangeNotifier,
  createWorkItemRunEndReporter,
  hasFinalReport,
  reportNotification,
  sendRunEndReport,
} from './reports.js';
import type { FactoryReporting, FactoryRunOutcome } from './reports.js';

const SENDER = { sessionId: 'session-w', threadId: 'thread-session-w', userId: 'user-1' };
const PARENT = { sessionId: 'session-1', threadId: 'thread-session-1' };

/** One Factory process's reporting. Pass another's `notifications` and one `leases` to stand in for a second process. */
function reporting({
  notifications = new InMemoryNotificationsStorage(),
  leases,
}: { notifications?: InMemoryNotificationsStorage; leases?: LeaseProvider } = {}) {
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
      // As a real send leaves it: a delivered report no longer takes a later write with its dedupe key.
      await notifications.updateNotification({ id: record.id, threadId: target.threadId, status: 'delivered' });
      return { notificationId: record.id, delivered: 'woken' as const };
    }),
    // A process that loses a claim asks once more, after the in-flight window; sends are awaited, so
    // assertions follow that ask.
    ...(leases ? { claim: createReportClaim(leases, { inFlightMs: 100, retryAfterMs: 150 }) } : {}),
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

  it('does not tell a follower again when a reloaded session replays a run end it already reported', async () => {
    // One process with no leases: only the delivered report itself says it went out.
    const env = reporting();
    const stageEnd = {
      sender: SENDER,
      recipients: [PARENT],
      since: new Date(Date.now() - 1000),
      outcome: { status: 'done', boardStarted: true },
      subject: 'The work session for #7',
      runId: 'run-1',
    } as const;
    await sendRunEndReport(env.reporting, stageEnd);
    await sendRunEndReport(env.reporting, stageEnd);
    expect(env.deliveries).toHaveLength(1);
    expect(await env.notifications.listNotifications({ threadId: PARENT.threadId })).toHaveLength(1);
  });
});

// COR-1740: one session can be live in two Factory processes, and each sees the run end.
describe('sendRunEndReport from two processes holding the same session', () => {
  const twoProcesses = (leases: LeaseProvider = new EventEmitterPubSub()) => {
    const first = reporting({ leases });
    const second = reporting({ leases, notifications: first.notifications });
    return { first, second, notifications: first.notifications };
  };
  const backstops = async (notifications: InMemoryNotificationsStorage) =>
    (await notifications.listNotifications({ threadId: PARENT.threadId })).filter(
      record => record.attributes?.backstop === 'true',
    );
  const runEnd = (outcome: FactoryRunOutcome, runId = 'run-1') => ({
    sender: SENDER,
    recipients: [PARENT],
    since: new Date(Date.now() - 1000),
    outcome,
    subject: 'The side session "x"',
    runId,
  });

  it('tells a follower once when both report the same finished run at the same moment', async () => {
    const { first, second, notifications } = twoProcesses();
    await Promise.all([
      sendRunEndReport(first.reporting, runEnd({ status: 'done' })),
      sendRunEndReport(second.reporting, runEnd({ status: 'done' })),
    ]);
    expect((await backstops(notifications)).map(record => record.summary)).toEqual(['The side session "x" finished.']);
  });

  it('tells a follower once that a run waits on a question, however late the second process reports it', async () => {
    const { first, second, notifications } = twoProcesses();
    const blocked = { status: 'blocked', toolName: 'ask_user', toolCallId: 'call-1' } as const;
    await sendRunEndReport(first.reporting, runEnd(blocked));
    // The second asks again only after the first's in-flight window, so it stays quiet because the first kept the claim.
    await sendRunEndReport(second.reporting, runEnd(blocked));
    expect(await backstops(notifications)).toHaveLength(1);
  });

  it('still tells a follower a stage finished when the process that would stay quiet reports first', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 });
    onTestFinished(() => void vi.useRealTimers());
    const { first, second, notifications } = twoProcesses();
    // The previous stage's own `done` is on record.
    vi.setSystemTime(1000);
    await first.agentReport('done');
    vi.setSystemTime(3000);
    // The second process loaded the session after the kickoff, so to it this looks like a wake.
    await sendRunEndReport(second.reporting, runEnd({ status: 'done' }));
    await sendRunEndReport(first.reporting, runEnd({ status: 'done', boardStarted: true }));
    expect((await backstops(notifications)).map(record => record.summary)).toEqual(['The side session "x" finished.']);
  });

  it('tells a follower of both questions when one run asks the person twice with the same tool', async () => {
    const { first, second, notifications } = twoProcesses();
    const asks = (toolCallId: string) => runEnd({ status: 'blocked', toolName: 'ask_user', toolCallId });
    await sendRunEndReport(first.reporting, asks('call-1'));
    await sendRunEndReport(second.reporting, asks('call-1'));
    await sendRunEndReport(first.reporting, asks('call-2'));
    expect((await backstops(notifications)).map(record => record.attributes?.['tool-call-id']).sort()).toEqual([
      'call-1',
      'call-2',
    ]);
  });

  it('does not tell a follower again when a reloaded session replays the same run end', async () => {
    const leases = new EventEmitterPubSub();
    const env = reporting({ leases });
    await sendRunEndReport(env.reporting, runEnd({ status: 'done', boardStarted: true }));
    await sendRunEndReport(env.reporting, runEnd({ status: 'done', boardStarted: true }));
    await sendRunEndReport(env.reporting, runEnd({ status: 'done', boardStarted: true }, 'run-2'));
    expect(await backstops(env.notifications)).toHaveLength(2);
  });

  it.each([
    ['fails', async () => Promise.reject(new Error('connection lost'))],
    // A closed Redis pubsub answers this way.
    ['cannot say who holds the report', async () => ({ acquired: false })],
  ] as const)('still tells a follower when the lease backend %s', async (_label, acquireLease) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const env = reporting({ leases: { ...NoopLeaseProvider, acquireLease } });
    await sendRunEndReport(env.reporting, runEnd({ status: 'done' }));
    expect(await backstops(env.notifications)).toHaveLength(1);
  });

  it('still tells a follower when the lease backend never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const env = reporting({ leases: { ...NoopLeaseProvider, acquireLease: () => new Promise(() => {}) } });
    const sent = sendRunEndReport(env.reporting, runEnd({ status: 'done' }));
    // The claim times out, then so does keeping it after the send.
    await vi.advanceTimersByTimeAsync(10_000);
    await sent;
    expect(await backstops(env.notifications)).toHaveLength(1);
  });

  it('still tells a follower when the process that claimed the report fails to send it', async () => {
    const { first, second, notifications } = twoProcesses();
    const unreachable = vi.fn(async () => Promise.reject(new Error('session not reachable')));
    const [claimer, other] = await Promise.allSettled([
      sendRunEndReport({ ...first.reporting, deliver: unreachable }, runEnd({ status: 'done' })),
      sendRunEndReport(second.reporting, runEnd({ status: 'done' })),
    ]);
    expect(unreachable).toHaveBeenCalledTimes(1);
    expect(claimer.status).toBe('rejected');
    expect(other.status).toBe('fulfilled');
    expect(await backstops(notifications)).toHaveLength(1);
  });

  it('still tells a follower when the process that claimed the report exits before sending it', async () => {
    const { first, second, notifications } = twoProcesses();
    const neverSends = vi.fn(() => new Promise<never>(() => {}));
    void sendRunEndReport({ ...first.reporting, deliver: neverSends }, runEnd({ status: 'done' }));
    await vi.waitFor(() => expect(neverSends).toHaveBeenCalled());
    await sendRunEndReport(second.reporting, runEnd({ status: 'done' }));
    expect(await backstops(notifications)).toHaveLength(1);
  });

  it('leaves a follower one report when the claimer stored it and then failed to deliver it', async () => {
    const { first, second, notifications } = twoProcesses();
    const storedThenFailed = vi.fn<FactoryReporting['deliver']>(async (target, notification) => {
      await notifications.createNotification({
        ...notification,
        source: 'factory-session',
        threadId: target.threadId,
        resourceId: target.sessionId,
      });
      throw new Error('signal not sent');
    });
    // A stage's end: a plain `done` would already be skipped on the stored row.
    const stageEnd = runEnd({ status: 'done', boardStarted: true });
    await expect(sendRunEndReport({ ...first.reporting, deliver: storedThenFailed }, stageEnd)).rejects.toThrow(
      'signal not sent',
    );
    const { deliveries } = await sendRunEndReport(second.reporting, stageEnd);
    const records = await backstops(notifications);
    expect(records).toHaveLength(1);
    expect(deliveries?.map(delivery => delivery.notificationId)).toEqual([records[0]!.id]);
  });

  // These two report a stage's end: a plain `done` would already be skipped on the delivered record.
  it('tells a follower once when the process that sent the report exits before it could keep its claim', async () => {
    const { first, second, notifications } = twoProcesses();
    const claim = first.reporting.claim!;
    const exitsAfterSending = {
      ...first.reporting,
      claim: async (key: string) => ({ ...(await claim(key)), keep: async () => {} }),
    };
    const stageEnd = runEnd({ status: 'done', boardStarted: true });
    await sendRunEndReport(exitsAfterSending, stageEnd);
    // Asks again after the in-flight window, wins the lapsed claim, and finds the report delivered.
    await sendRunEndReport(second.reporting, stageEnd);
    const records = await backstops(notifications);
    expect(records).toHaveLength(1);
    expect(records[0]!.coalescedCount ?? 1).toBe(1);
    expect(second.deliveries).toEqual([]);
  });

  it('tells a follower once when the send fails after the report was delivered', async () => {
    const { first, second, notifications } = twoProcesses();
    const deliveredThenFailed = vi.fn<FactoryReporting['deliver']>(async (target, notification) => {
      const record = await notifications.createNotification({
        ...notification,
        source: 'factory-session',
        threadId: target.threadId,
        resourceId: target.sessionId,
      });
      await notifications.updateNotification({ id: record.id, threadId: target.threadId, status: 'delivered' });
      throw new Error('result not persisted');
    });
    const stageEnd = runEnd({ status: 'done', boardStarted: true });
    await expect(sendRunEndReport({ ...first.reporting, deliver: deliveredThenFailed }, stageEnd)).rejects.toThrow(
      'result not persisted',
    );
    await sendRunEndReport(second.reporting, stageEnd);
    const records = await backstops(notifications);
    expect(records).toHaveLength(1);
    expect(records[0]!.coalescedCount ?? 1).toBe(1);
    expect(second.deliveries).toEqual([]);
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

  // COR-1740: the run id travels from the session reporter down to each follower's claim.
  it("tells each of a work item's followers once when two processes report the same run end", async () => {
    const leases = new EventEmitterPubSub();
    const first = reporting({ leases });
    const second = reporting({ leases, notifications: first.notifications });
    const deps = {
      sessions: {
        getBySessionId: async () =>
          ({
            sessionId: SENDER.sessionId,
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            userId: SENDER.userId,
            originSessionId: null,
            originThreadId: null,
            title: null,
          }) as never,
      },
      workItems: {
        ...workItems([subscriber('item-7', 'session-1'), subscriber('item-7', 'session-2')]),
        findActiveRunBindingForSession: async () =>
          ({
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            workItemId: 'item-7',
            role: 'work',
            threadId: SENDER.threadId,
          }) as never,
        findRunBindingBySession: async () => null,
      },
    };
    const runEnd = { sessionId: SENDER.sessionId, threadId: SENDER.threadId, outcome: { status: 'done' } } as const;
    const since = new Date(Date.now() - 1000);
    await Promise.all([
      createSessionRunEndReporter({ ...deps, reporting: async () => first.reporting })({
        ...runEnd,
        since,
        runId: 'run-1',
      }),
      createSessionRunEndReporter({ ...deps, reporting: async () => second.reporting })({
        ...runEnd,
        since,
        runId: 'run-1',
      }),
    ]);
    for (const threadId of ['thread-session-1', 'thread-session-2']) {
      const records = await first.notifications.listNotifications({ threadId });
      expect(records.filter(record => record.attributes?.backstop === 'true')).toHaveLength(1);
    }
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
