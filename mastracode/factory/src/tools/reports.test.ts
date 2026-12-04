import { randomUUID } from 'node:crypto';

import { InMemoryNotificationsStorage } from '@mastra/core/notifications';
import type { SendNotificationSignalInput } from '@mastra/core/notifications';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { WorkItemSubscription } from '../storage/domains/work-items/base.js';
import { createProviderWorkItemForTests } from '../storage/test-utils.js';
import type { FactoryDeliveryTarget } from './deliver.js';
import {
  createEnvironmentBuildNotifier,
  createStageChangeNotifier,
  createWorkItemRunEndReporter,
  reportNotification,
  reportsOfRun,
  sendRunEndReport,
} from './reports.js';
import type { FactoryReporting, FactoryRunOutcome } from './reports.js';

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
  /** A report the agent made itself, during run `run`. */
  const agentReport = (
    status: 'done' | 'failed' | 'blocked' | 'progress',
    sender = SENDER,
    to = PARENT,
    run = 'run-agent',
  ) => {
    const report = reportNotification({ sender, status, message: `agent ${status}` });
    return notifications.createNotification({
      ...report,
      attributes: { ...report.attributes, run },
      source: 'factory-session',
      threadId: to.threadId,
      resourceId: to.sessionId,
    });
  };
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

describe('reportsOfRun', () => {
  it("finds this sender's reports to this recipient made during that run, replies included", async () => {
    const env = reporting();
    await env.agentReport('done', SENDER, PARENT, 'run-1');
    await env.notifications.createNotification({
      source: 'factory-session',
      kind: 'reply',
      priority: 'high',
      summary: 'answered and done',
      threadId: PARENT.threadId,
      resourceId: PARENT.sessionId,
      attributes: { 'from-session': SENDER.sessionId, status: 'done', run: 'run-1' },
    });
    // Another run, another sender, another recipient.
    await env.agentReport('done', SENDER, PARENT, 'run-2');
    await env.agentReport('done', { ...SENDER, sessionId: 'session-other' }, PARENT, 'run-1');
    await env.agentReport('done', SENDER, { sessionId: 'session-2', threadId: 'thread-session-2' }, 'run-1');

    const found = await reportsOfRun(env.notifications, {
      senderSessionId: SENDER.sessionId,
      recipientThreadId: PARENT.threadId,
      runId: 'run-1',
    });
    expect(found.map(record => record.kind).sort()).toEqual(['done', 'reply']);
  });
});

describe('sendRunEndReport', () => {
  it('sends exactly one final report when the agent never reported', async () => {
    const env = reporting();
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      runId: 'run-1',
      outcome: { status: 'done' },
      subject: 'The side session "x"',
    });
    const records = await env.notifications.listNotifications({ threadId: PARENT.threadId });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: 'done',
      priority: 'high',
      summary: 'The side session "x" finished.',
      attributes: { backstop: 'true', 'from-session': SENDER.sessionId, run: 'run-1' },
    });
    expect(records[0]!.coalesceKey).toBeUndefined();
    expect(records[0]!.dedupeKey).toBe('factory-run-end:session-w:run-1:done');
  });

  it('skips a recipient that already has the agent’s own final report, and reaches the rest', async () => {
    const env = reporting();
    const other = { sessionId: 'session-2', threadId: 'thread-session-2' };
    await env.agentReport('failed', SENDER, PARENT, 'run-1');
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT, other],
      runId: 'run-1',
      outcome: { status: 'done' },
      subject: 'The work session for #7',
    });
    expect(env.deliveries.map(entry => entry.target)).toEqual([other]);
    expect(await env.notifications.listNotifications({ threadId: PARENT.threadId })).toHaveLength(1);
  });

  it('treats the agent’s own blocked report as final for blocked and done, but not for failed', async () => {
    const env = reporting();
    await env.agentReport('blocked', SENDER, PARENT, 'run-1');
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      runId: 'run-1',
      outcome: { status: 'blocked', toolName: 'ask_user' },
      subject: 'The side session "x"',
    });
    expect(env.deliveries).toHaveLength(0);
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      runId: 'run-1',
      outcome: { status: 'done' },
      subject: 'The side session "x"',
    });
    expect(env.deliveries).toHaveLength(0);
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      runId: 'run-1',
      outcome: { status: 'failed', reason: 'boom' },
      subject: 'The side session "x"',
    });
    expect(env.deliveries.map(entry => entry.notification.kind)).toEqual(['failed']);
  });

  // Two processes watching the run, or a run recovered after a restart, end it twice.
  it('reports a run once however many times its end is seen, but each parked tool call and the end after it', async () => {
    const env = reporting();
    const runEnds = (outcome: FactoryRunOutcome) =>
      sendRunEndReport(env.reporting, {
        sender: SENDER,
        recipients: [PARENT],
        runId: 'run-1',
        outcome,
        subject: 'The work session for #7',
      });
    await runEnds({ status: 'blocked', toolName: 'ask_user', toolCallId: 'call-1' });
    await runEnds({ status: 'blocked', toolName: 'ask_user', toolCallId: 'call-1' });
    await runEnds({ status: 'blocked', toolName: 'ask_user', toolCallId: 'call-2' });
    await runEnds({ status: 'done' });
    await runEnds({ status: 'done' });
    expect(env.deliveries.map(entry => entry.notification.kind)).toEqual(['blocked', 'blocked', 'done']);
  });

  it("does not count the agent's report from another run as this run's", async () => {
    const env = reporting();
    await env.agentReport('done', SENDER, PARENT, 'run-1');
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      runId: 'run-2',
      outcome: { status: 'failed', reason: 'boom' },
      subject: 'The work session for #7',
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
        runId: `run-${Date.now()}`,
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
        runId: `run-${Date.now()}`,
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
      runId: `run-${Date.now()}`,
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
        runId: `run-${Date.now()}`,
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
      runId: 'run-1',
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
      runId: 'run-1',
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
    await sendRunEndReport(env.reporting, {
      sender: SENDER,
      recipients: [PARENT],
      runId: 'run-1',
      outcome: { status: 'failed', failureCode: 'run_overdue', reason: 'took too long' },
      subject: 'The work session for #7',
    });
    await sendRunEndReport(env.reporting, {
      sender: { ...SENDER, sessionId: 'session-v' },
      recipients: [PARENT],
      runId: 'run-1',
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
    getDeferredDecision: vi.fn(async () => null),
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
      runId: 'run-1',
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
      runId: 'run-1',
      outcome: { status: 'failed', reason: 'sandbox crashed' },
    } as const;
    await report(input);
    expect(onRunEnd).toHaveBeenCalledWith(input);
    expect(order).toEqual(['hook', 'reporting']);
  });

  it('still reports a run end when what started the run cannot be read', async () => {
    const env = reporting();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const report = createWorkItemRunEndReporter({
      workItems: {
        ...workItems([subscriber('item-7', 'session-1')]),
        getDeferredDecision: vi.fn(async () => {
          throw new Error('storage unavailable');
        }),
      },
      reporting: async () => env.reporting,
    });
    await report({
      orgId: 'org-1',
      factoryProjectId: 'project-1',
      workItemId: 'item-7',
      role: 'review',
      sender: SENDER,
      runId: 'run-1',
      signalIds: [randomUUID()],
      outcome: { status: 'failed', reason: 'the run ended in error.' },
    });
    expect(env.deliveries.map(entry => entry.notification.summary)).toEqual([
      'The review session for #7 failed: the run ended in error.',
    ]);
    expect(warn).toHaveBeenCalledWith(
      '[Factory reports] Unable to read what started this run; reporting without it.',
      expect.any(Error),
    );
  });

  /** A card in real decision storage, whose role starts are released by a person or run on their own. */
  async function cardWithDecisions() {
    const backend = new LibSQLFactoryStorage({ id: `reports-${randomUUID()}`, url: ':memory:' });
    const storage = backend.registerDomain(new WorkItemsStorage());
    await backend.init();
    const scope = { orgId: 'org-1', factoryProjectId: 'project-1' };
    const { item } = await storage.upsert({
      ...scope,
      userId: 'user-1',
      input: { title: 'Item', stages: ['pr-review'], sessions: {}, metadata: {} },
    });
    let starts = 0;
    /** Queues a start of `role` and returns its decision id: released by `approvedBy`, or automatic when null. */
    const start = async (role: string, approvedBy: string | null) => {
      const key = `start-${starts++}`;
      const current = await storage.get({ orgId: scope.orgId, id: item.id });
      await storage.commitRuleEvaluation({
        ...scope,
        workItemId: item.id,
        ingress: { identity: key },
        expectedRevision: current!.revision,
        actor: { type: 'system', id: 'rules' },
        outcome: { status: 'accepted' },
        decisions: [{ type: 'invokeSkill', role, skillName: `factory-${role}`, idempotencyKey: key }],
        causalChain: [],
        now: new Date(),
      });
      const claimed = (
        await storage.claimDeferredDecisions({
          ownerId: 'dispatcher',
          now: new Date(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
          limit: 50,
        })
      ).find(record => record.decision.type === 'invokeSkill' && record.decision.idempotencyKey === key);
      if (!claimed) throw new Error(`Expected the ${key} decision`);
      if (approvedBy === null) return claimed.id;
      const lease = { id: claimed.id, ...scope, ownerId: 'dispatcher' };
      await storage.proposeDeferredDecision(lease, new Date());
      const approved = await storage.approveDeferredDecision(
        scope.orgId,
        scope.factoryProjectId,
        claimed.id,
        new Date(),
        approvedBy,
      );
      if (!approved) throw new Error(`Expected ${key} to be approved`);
      return approved.id;
    };
    const env = reporting();
    const report = createWorkItemRunEndReporter({
      workItems: {
        ...workItems([subscriber(item.id, 'session-1')]),
        getDeferredDecision: storage.getDeferredDecision.bind(storage),
      },
      reporting: async () => env.reporting,
    });
    let runs = 0;
    /** A review run's end; `signalIds` are what reached the run, a kickoff's id among them when it carried one. */
    const runEnded = (outcome: FactoryRunOutcome, signalIds: string[] = [randomUUID()]) =>
      report({
        ...scope,
        workItemId: item.id,
        role: 'review',
        sender: SENDER,
        runId: `run-${++runs}`,
        signalIds,
        outcome,
      });
    return { start, runEnded, env };
  }

  it('reports a repeat failure again when a person starts the stage again, not for retries or automatic starts', async () => {
    const { start, runEnded, env } = await cardWithDecisions();
    const failed = { status: 'failed', reason: 'the run ended in error: Anthropic sign-in expired.' } as const;

    const first = await start('review', 'user-1');
    await runEnded(failed, [first]);
    // Retried deliveries of the same start, and a run it resumed, fail the same way.
    await runEnded(failed, [`${first}:retry:1`]);
    await runEnded(failed, [`${first}:retry:1:resume:2`]);
    expect(env.deliveries).toHaveLength(1);

    // Someone reruns the review; its runs fail the same way.
    const rerun = await start('review', 'user-1');
    await runEnded(failed, [rerun]);
    await runEnded(failed, [`${rerun}:retry:1`]);
    expect(env.deliveries).toHaveLength(2);
    expect(env.deliveries[1]!.notification).toMatchObject({
      summary: 'The review session for #7 failed: the run ended in error: Anthropic sign-in expired.',
      attributes: { kickoff: rerun },
    });

    // A rule starts the review again on a push: the same failure isn't news.
    await runEnded(failed, [await start('review', null)]);
    // Nor is a person's start of another role on the card.
    await runEnded(failed, [await start('work', 'user-1')]);
    expect(env.deliveries).toHaveLength(2);
  });

  it('says a review finished again when a person reruns it, but not when its PR wakes it', async () => {
    const { start, runEnded, env } = await cardWithDecisions();
    const done = { status: 'done' } as const;

    await runEnded(done, [await start('review', 'user-1')]);
    // Comments and CI results on the PR wake the session; nothing new to say.
    await runEnded(done);
    expect(env.deliveries).toHaveLength(1);

    // The person asks for the review again. A PR wake is running when they do, and ends first.
    const onceAgain = await start('review', 'user-1');
    await runEnded(done);
    await runEnded(done, [onceAgain]);
    // Again, and this time the kickoff lands in the wake's run, which does the review.
    const oneMoreTime = await start('review', 'user-1');
    await runEnded(done, [randomUUID(), oneMoreTime]);
    expect(env.deliveries.map(entry => entry.notification.summary)).toEqual([
      'The review session for #7 finished.',
      'The review session for #7 finished.',
      'The review session for #7 finished.',
    ]);
    // Each from the run that did the asked-for review, not the wake that ended first.
    expect(env.deliveries.map(entry => entry.notification.attributes?.run)).toEqual(['run-1', 'run-4', 'run-5']);

    // The agent posts its own verdict, then a wake ends with nothing new.
    await env.agentReport('done', SENDER, { sessionId: 'session-1', threadId: 'thread-session-1' });
    await runEnded(done);
    // A rule restarts the review on a push: that is not a person asking.
    await runEnded(done, [await start('review', null)]);
    expect(env.deliveries).toHaveLength(3);
  });

  it('announces a rerun however many decisions the card made after it', async () => {
    const { start, runEnded, env } = await cardWithDecisions();
    await runEnded({ status: 'done' }, [await start('review', 'user-1')]);

    const rerun = await start('review', 'user-1');
    // Rules keep deciding for the card while the rerun waits for its session.
    for (let i = 0; i < 25; i++) await start('work', null);
    await runEnded({ status: 'done' }, [rerun]);

    expect(env.deliveries.map(entry => entry.notification.attributes?.kickoff)).toEqual([expect.any(String), rerun]);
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
        runId: `run-${Date.now()}`,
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
