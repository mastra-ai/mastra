import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import type { AgentControllerEvent } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryNotificationsStorage } from '@mastra/core/notifications';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { Workspace } from '@mastra/core/workspace';
import { describe, expect, it, vi } from 'vitest';

import { createProviderWorkItemForTests } from '../storage/test-utils.js';
import { createSessionApprovalNotifier, createSessionRunEndReporter } from './reports.js';
import { observeSessionRunReports, reportsTellingOfWaits } from './run-watch.js';

function fakeSession() {
  const listeners = new Set<(event: AgentControllerEvent) => void>();
  return {
    emit: (event: AgentControllerEvent) => listeners.forEach(listener => listener(event)),
    subscribe: (listener: (event: AgentControllerEvent) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

const end = (reason: 'complete' | 'aborted' | 'error' | 'suspended') =>
  ({ type: 'agent_end', reason }) as AgentControllerEvent;

describe('observeSessionRunReports', () => {
  it('reports every run end of the session, not only the first', async () => {
    const session = fakeSession();
    const report = vi.fn(async () => {});
    observeSessionRunReports(session, report);

    session.emit(end('complete'));
    session.emit(end('error'));

    expect(report.mock.calls.map(([outcome]) => outcome)).toEqual([
      { status: 'done' },
      { status: 'failed', reason: 'the run ended in error.' },
    ]);
  });

  it('reports a run waiting for approval as blocked, naming the tool', () => {
    const session = fakeSession();
    const report = vi.fn(async () => {});
    observeSessionRunReports(session, report);

    session.emit({
      type: 'tool_approval_required',
      toolCallId: 'call-1',
      toolName: 'factory_transition_work_item',
      args: {},
    } as AgentControllerEvent);
    session.emit(end('suspended'));

    expect(report).toHaveBeenCalledWith(
      { status: 'blocked', toolName: 'factory_transition_work_item', toolCallId: 'call-1', approval: true },
      expect.any(Date),
    );
  });

  it('reports a run a memory-model failure stopped as failed, quoting the failure', () => {
    const session = fakeSession();
    const report = vi.fn(async () => {});
    observeSessionRunReports(session, report);

    session.emit({
      type: 'error',
      error: new Error('Observational memory observation run failed: insufficient_quota'),
    } as AgentControllerEvent);
    session.emit({ type: 'agent_end', reason: 'aborted', abortReason: 'memory-failure' } as AgentControllerEvent);
    session.emit({ type: 'agent_end', reason: 'aborted', abortReason: 'thread-lease-lost' } as AgentControllerEvent);

    expect(report.mock.calls.map(([outcome]) => outcome)).toEqual([
      {
        status: 'failed',
        reason: 'the run ended in error: Observational memory observation run failed: insufficient_quota',
      },
    ]);
  });

  it('says nothing for an aborted run, and the next run’s window starts where the aborted one did', () => {
    vi.useFakeTimers({ now: new Date('2026-10-15T12:00:00Z') });
    try {
      const session = fakeSession();
      const report = vi.fn(async () => {});
      observeSessionRunReports(session, report);

      vi.setSystemTime(new Date('2026-10-15T12:01:00Z'));
      session.emit(end('complete'));
      vi.setSystemTime(new Date('2026-10-15T12:02:00Z'));
      session.emit(end('aborted'));
      expect(report).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2026-10-15T12:03:00Z'));
      session.emit(end('complete'));

      expect(report.mock.calls.map(([, since]) => (since as Date).toISOString())).toEqual([
        '2026-10-15T12:00:00.000Z',
        // From the first run's end, so what the agent said during the aborted run still counts.
        '2026-10-15T12:01:00.001Z',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('announces a tool call held for approval as it happens, before the run ends', () => {
    const session = fakeSession();
    const report = vi.fn(async () => {});
    const onApprovalRequested = vi.fn(async () => {});
    observeSessionRunReports(session, report, { onApprovalRequested });

    session.emit({
      type: 'tool_approval_required',
      toolCallId: 'call-1',
      toolName: 'factory_transition_work_item',
      args: { stage: 'done' },
    } as AgentControllerEvent);

    expect(onApprovalRequested).toHaveBeenCalledWith({
      toolName: 'factory_transition_work_item',
      toolCallId: 'call-1',
      args: { stage: 'done' },
    });
    expect(report).not.toHaveBeenCalled();
  });

  it('holds a held call’s blocked run end until its approval notice has gone out', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-15T12:00:00Z') });
    try {
      const session = fakeSession();
      const report = vi.fn(async () => {});
      let releaseNotice: () => void = () => {};
      const noticeInFlight = new Promise<void>(resolve => {
        releaseNotice = resolve;
      });
      const onApprovalRequested = vi.fn(() => noticeInFlight);
      observeSessionRunReports(session, report, { onApprovalRequested });

      // The run opens its window when the session is watched; the gate is requested five minutes in.
      vi.setSystemTime(new Date('2026-10-15T12:05:00Z'));
      session.emit({
        type: 'tool_approval_required',
        toolCallId: 'call-1',
        toolName: 'submit_plan',
        args: {},
      } as AgentControllerEvent);
      session.emit(end('suspended'));

      // The approval notice is still in flight, so the blocked report must not race it.
      await new Promise(resolve => setImmediate(resolve));
      expect(report).not.toHaveBeenCalled();

      releaseNotice();
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      expect(report).toHaveBeenCalledWith(
        { status: 'blocked', toolName: 'submit_plan', toolCallId: 'call-1', approval: true },
        // The window still opens where the run began, not when the gate was announced.
        new Date('2026-10-15T12:00:00.000Z'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('still reports the blocked run end after a rejected approval notice', async () => {
    const session = fakeSession();
    const report = vi.fn(async () => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onApprovalRequested = vi.fn(async () => {
      throw new Error('notice failed');
    });
    observeSessionRunReports(session, report, { onApprovalRequested });

    session.emit({
      type: 'tool_approval_required',
      toolCallId: 'call-1',
      toolName: 'submit_plan',
      args: {},
    } as AgentControllerEvent);
    session.emit(end('suspended'));

    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    expect(report).toHaveBeenCalledWith(
      { status: 'blocked', toolName: 'submit_plan', toolCallId: 'call-1', approval: true },
      expect.any(Date),
    );
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('reports a decision-only wait without waiting on a separate held call', async () => {
    const session = fakeSession();
    const report = vi.fn(async () => {});
    // An approval notice that never settles is in flight; a decision-only wait ignores it.
    const onApprovalRequested = vi.fn(() => new Promise<void>(() => {}));
    observeSessionRunReports(session, report, { onApprovalRequested });

    session.emit({
      type: 'tool_approval_required',
      toolCallId: 'call-1',
      toolName: 'submit_plan',
      args: {},
    } as AgentControllerEvent);
    session.emit({
      type: 'tool_suspended',
      toolCallId: 'call-2',
      toolName: 'ask_user',
      resumeSchema: JSON.stringify({
        properties: { action: { enum: ['approved', 'rejected'] } },
        required: ['action'],
      }),
    } as AgentControllerEvent);
    session.emit(end('suspended'));

    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    expect(report).toHaveBeenCalledWith(
      { status: 'blocked', toolName: 'ask_user', toolCallId: 'call-2', decision: true },
      expect.any(Date),
    );
  });

  it('reports a kickoff run as board-started when it ends after a pause the Factory answered itself', () => {
    const session = fakeSession();
    const report = vi.fn(async () => {});
    observeSessionRunReports(session, report, { answersItself: toolCallId => toolCallId === 'call-1' });

    session.emit({ type: 'agent_start' } as AgentControllerEvent);
    session.emit({
      type: 'message_start',
      message: {
        role: 'signal',
        content: { format: 2, parts: [], metadata: { signal: { metadata: { factoryKickoff: 'decision-1' } } } },
      },
    } as unknown as AgentControllerEvent);
    session.emit({
      type: 'tool_suspended',
      toolCallId: 'call-1',
      toolName: 'submit_plan',
      args: {},
      suspendPayload: {},
    } as AgentControllerEvent);
    session.emit(end('suspended'));
    expect(report).not.toHaveBeenCalled();
    // The approved plan resumes as a run of its own, with no kickoff in it.
    session.emit({ type: 'agent_start' } as AgentControllerEvent);
    session.emit({ type: 'tool_end', toolCallId: 'call-1', result: {}, isError: false } as AgentControllerEvent);
    session.emit(end('complete'));

    expect(report.mock.calls.map(([outcome]) => outcome)).toEqual([{ status: 'done', boardStarted: true }]);
  });

  it("quotes the run's error in a failed report", () => {
    const session = fakeSession();
    const report = vi.fn(async () => {});
    observeSessionRunReports(session, report);

    session.emit({ type: 'error', error: new Error('Sandbox lease lost') } as AgentControllerEvent);
    session.emit(end('error'));
    session.emit(end('error'));

    expect(report.mock.calls.map(([outcome]) => outcome)).toEqual([
      { status: 'failed', reason: 'the run ended in error: Sandbox lease lost' },
      // Each run's error is its own.
      { status: 'failed', reason: 'the run ended in error.' },
    ]);
  });

  function failedReport(error: Error) {
    const session = fakeSession();
    const report = vi.fn(async () => {});
    observeSessionRunReports(session, report);
    // A kickoff whose model call fails: the run carried its prompt and nothing else.
    session.emit({
      type: 'message_start',
      message: { role: 'signal', content: { format: 2, parts: [] } },
    } as unknown as AgentControllerEvent);
    session.emit({ type: 'error', error } as AgentControllerEvent);
    session.emit(end('error'));
    return report.mock.calls.map(([outcome]) => outcome)[0];
  }

  function badRequest(body: unknown) {
    return Object.assign(new Error('Bad Request'), { statusCode: 400, responseBody: JSON.stringify(body) });
  }

  it.each([
    {
      name: 'a usage-limit sentence in the provider body',
      error: badRequest({ error: { message: 'You have exceeded your current quota, please check your plan.' } }),
      reason: 'You have exceeded your current quota, please check your plan.',
    },
    {
      name: 'any other sentence in the provider body',
      error: badRequest({ error: { message: 'Invalid model id' } }),
      reason: 'Invalid model id',
    },
    {
      name: 'a Codex detail sentence',
      error: badRequest({ detail: 'You have exceeded your usage limit for Codex' }),
      reason: 'You have exceeded your usage limit for Codex',
    },
    {
      name: 'a provider sentence behind a wrapping cause',
      error: new Error('Agent stream failed', {
        cause: badRequest({ error: { message: 'prompt is too long: 210345 tokens > 200000 maximum' } }),
      }),
      reason: 'prompt is too long: 210345 tokens > 200000 maximum',
    },
  ])('quotes $name instead of Bad Request', ({ error, reason }) => {
    expect(failedReport(error)).toEqual({ status: 'failed', reason: `the run ended in error: ${reason}` });
  });

  it('quotes at most 400 characters of the provider sentence', () => {
    const sentence = `Your weekly usage limit is reached. ${'x'.repeat(500)}`;
    expect(failedReport(badRequest({ error: { message: sentence } }))).toEqual({
      status: 'failed',
      reason: `the run ended in error: ${sentence.slice(0, 400)}`,
    });
  });

  it('keeps listening when a report fails', async () => {
    const session = fakeSession();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const report = vi.fn<(outcome: unknown, since: Date) => Promise<void>>().mockRejectedValueOnce(new Error('down'));
    report.mockResolvedValue(undefined);
    observeSessionRunReports(session, report);

    session.emit(end('complete'));
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    session.emit(end('complete'));

    expect(report).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('says nothing when a stage-transition note is saved to an idle session, and reports the run that follows', async () => {
    const storage = new InMemoryStore();
    const model = new MastraLanguageModelV2Mock({
      doStream: async () => ({
        stream: new ReadableStream({
          start(stream) {
            stream.enqueue({ type: 'stream-start', warnings: [] });
            stream.enqueue({ type: 'response-metadata', id: 'id-text', modelId: 'mock', timestamp: new Date(0) });
            stream.enqueue({ type: 'text-start', id: 'text-1' });
            stream.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Triaged.' });
            stream.enqueue({ type: 'text-end', id: 'text-1' });
            stream.enqueue({
              type: 'finish',
              finishReason: 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            });
            stream.close();
          },
        }),
      }),
    });
    const agent = new Agent({
      id: 'factory-agent',
      name: 'factory agent',
      instructions: 'You work Factory cards.',
      model,
      memory: new MockMemory({ storage }),
    });
    const mastra = new Mastra({ agents: { 'factory-agent': agent }, logger: false, storage });
    const controller = new AgentController({
      workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
      id: 'code',
      storage,
      modes: [{ id: 'build', name: 'Build', default: true, agent: mastra.getAgent('factory-agent') }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'session-1', resourceId: 'project-1', ownerId: 'user-1' });
    await session.thread.create();

    const reports: Array<{ status: string; since: Date; run?: { id: string } }> = [];
    // Wired as the Factory wires it, so the run id has to pass through the board engine's wrapper too.
    const waits = reportsTellingOfWaits({
      reportRunEnd: async (outcome, since, run) =>
        void reports.push({ status: outcome.status, since, ...(run ? { run } : {}) }),
      notifyApproval: async () => {},
      runPaused: async () => {},
      answersItself: () => false,
    });
    observeSessionRunReports(session, waits.report);
    let runEnds = 0;
    let answeringRunId: string | null = null;
    session.subscribe(event => {
      if (event.type === 'agent_end') runEnds += 1;
      if (event.type === 'message_start' && event.message.role === 'assistant') answeringRunId = session.run.getRunId();
    });

    // What the dispatcher sends ahead of a kickoff when a person moved the card. Core broadcasts
    // a signal saved to an idle thread as a run of its own, which calls no model.
    const noteSentAt = new Date();
    const note = await session.sendNotificationSignal(
      {
        source: 'factory',
        kind: 'stage-transition',
        summary: 'This work was moved to the triage stage.',
        priority: 'medium',
        payload: { message: 'This work was moved to the triage stage.' },
        sourceId: 'decision-1:stage-transition',
        dedupeKey: 'decision-1:stage-transition',
      },
      { ifActive: { behavior: 'deliver' }, ifIdle: { behavior: 'persist' } },
    );
    await Promise.all([note.persisted, note.accepted]);
    await vi.waitFor(() => expect(runEnds).toBe(1), { timeout: 10_000 });
    expect(reports).toEqual([]);

    await session.sendMessage({ content: 'Triage the card.' });
    await vi.waitFor(() => expect(runEnds).toBe(2), { timeout: 10_000 });
    expect(reports.map(report => report.status)).toEqual(['done']);
    // The run's id keys the report, so processes holding the same session send it once (COR-1740).
    expect(answeringRunId).toEqual(expect.any(String));
    expect(reports[0]!.run).toEqual({ id: answeringRunId });
    // The window still opens before the note, so a report the agent made since then counts.
    expect(reports[0]!.since.getTime()).toBeLessThanOrEqual(noteSentAt.getTime());
  });
});

describe('createSessionRunEndReporter', () => {
  it('reports nothing for a session that is neither working an item nor started from another session', async () => {
    const reporting = vi.fn(async () => null);
    const reporter = createSessionRunEndReporter({
      sessions: {
        getBySessionId: async () =>
          ({
            sessionId: 'mine',
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            userId: 'user-1',
            originSessionId: null,
            originThreadId: null,
            title: null,
          }) as never,
      },
      workItems: {
        findActiveRunBindingForSession: async () => null,
        findRunBindingBySession: async () => null,
        listWorkItemSubscribers: vi.fn(),
        getForProject: vi.fn(),
      } as never,
      reporting,
    });

    await reporter({ sessionId: 'mine', threadId: 'thread', outcome: { status: 'done' }, since: new Date() });

    expect(reporting).not.toHaveBeenCalled();
  });

  it("reports a finished run kept on its own resource to its item's followers", async () => {
    const since = new Date('2026-10-01T00:00:00.000Z');
    // A run on untrusted content records its own session id as the binding's resource.
    const findRunBindingBySession = vi.fn(async ({ resourceId }: { resourceId: string }) =>
      resourceId === 'run'
        ? {
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            workItemId: 'item-1',
            role: 'reviewer',
            threadId: 'run',
            revokedAt: new Date('2026-10-01T00:05:00.000Z'),
          }
        : null,
    );
    const listWorkItemSubscribers = vi.fn(async () => []);
    const reporter = createSessionRunEndReporter({
      sessions: {
        getBySessionId: async () =>
          ({
            sessionId: 'run',
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            userId: 'user-1',
            originSessionId: null,
            originThreadId: null,
            title: null,
          }) as never,
      },
      workItems: {
        findActiveRunBindingForSession: async () => null,
        findRunBindingBySession,
        listWorkItemSubscribers,
        getForProject: vi.fn(),
      } as never,
      reporting: async () => ({ deliver: vi.fn(), notifications: new InMemoryNotificationsStorage() }),
    });

    await reporter({ sessionId: 'run', threadId: 'run', outcome: { status: 'done' }, since });

    expect(findRunBindingBySession).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'run' }));
    expect(listWorkItemSubscribers).toHaveBeenCalledWith(expect.objectContaining({ workItemId: 'item-1' }));
  });

  function sideReporter(originMutedAt: Date | null) {
    const deliver = vi.fn(async () => ({ delivered: 'woken' as const, notificationId: 'n-1' }));
    const reporter = createSessionRunEndReporter({
      sessions: {
        getBySessionId: async () =>
          ({
            sessionId: 'side',
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            userId: 'user-1',
            originSessionId: 'origin',
            originThreadId: 'origin-thread',
            originMutedAt,
            title: 'Look into it',
          }) as never,
      },
      workItems: {
        findActiveRunBindingForSession: async () => null,
        findRunBindingBySession: async () => null,
        listWorkItemSubscribers: vi.fn(),
        getForProject: vi.fn(),
      } as never,
      reporting: async () => ({ deliver, notifications: new InMemoryNotificationsStorage() }),
    });
    return { reporter, deliver };
  }

  it("reports a side session's failed run to its origin", async () => {
    const { reporter, deliver } = sideReporter(null);
    await reporter({
      sessionId: 'side',
      threadId: 'side-thread',
      outcome: { status: 'failed', reason: 'usage limit' },
      since: new Date(),
    });
    expect(deliver).toHaveBeenCalledWith({ sessionId: 'origin', threadId: 'origin-thread' }, expect.anything());
  });

  it('sends no finished or failed run-end report once the origin has muted the side session', async () => {
    const { reporter, deliver } = sideReporter(new Date());
    for (const outcome of [{ status: 'failed', reason: 'usage limit' }, { status: 'done' }] as const) {
      await reporter({ sessionId: 'side', threadId: 'side-thread', outcome, since: new Date() });
    }
    expect(deliver).not.toHaveBeenCalled();
  });

  it('still tells a muted side session origin that the session is blocked waiting on a tool', async () => {
    const { reporter, deliver } = sideReporter(new Date());
    await reporter({
      sessionId: 'side',
      threadId: 'side-thread',
      outcome: { status: 'blocked', toolName: 'ask_user' },
      since: new Date(),
    });
    expect(deliver).toHaveBeenCalledWith(
      { sessionId: 'origin', threadId: 'origin-thread' },
      expect.objectContaining({ kind: 'blocked' }),
    );
  });
});

describe('createSessionRunEndReporter for the run that finishes its card', () => {
  const since = new Date('2026-10-15T12:00:00Z');
  function reporter(revokedAt: Date) {
    const deliver = vi.fn(async () => ({ delivered: 'woken' as const, notificationId: 'n-1' }));
    const report = createSessionRunEndReporter({
      sessions: {
        getBySessionId: async () =>
          ({
            sessionId: 'worker',
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            userId: 'user-1',
            originSessionId: null,
            originThreadId: null,
            title: null,
          }) as never,
      },
      workItems: {
        // Moving the card to a finished stage revoked the binding before the run ended.
        findActiveRunBindingForSession: async () => null,
        findRunBindingBySession: async () =>
          ({
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            workItemId: 'item-1',
            role: 'triage',
            threadId: 'worker',
            revokedAt,
          }) as never,
        listWorkItemSubscribers: async () => [{ sessionId: 'follower', threadId: 'follower-thread' }] as never,
        getForProject: async () =>
          ({
            title: 'Fix it',
            externalSource: null,
            metadata: {},
            workItem: createProviderWorkItemForTests({ id: 'item-1', title: 'Fix it', source: null, metadata: null }),
          }) as never,
      },
      reporting: async () => ({ deliver, notifications: { listNotifications: async () => [] } as never }),
    });
    return { report, deliver };
  }

  it("still reports to the item's followers when the run's own move revoked its binding", async () => {
    const { report, deliver } = reporter(new Date('2026-10-15T12:05:00Z'));
    await report({ sessionId: 'worker', threadId: 'worker', outcome: { status: 'done' }, since });
    expect(deliver).toHaveBeenCalledWith(
      { sessionId: 'follower', threadId: 'follower-thread' },
      expect.objectContaining({ kind: 'done', summary: 'The triage session for "Fix it" finished.' }),
    );
  });

  it('reports nothing for a later run of a session whose binding ended before it', async () => {
    const { report, deliver } = reporter(new Date('2026-10-15T11:59:00Z'));
    await report({ sessionId: 'worker', threadId: 'worker', outcome: { status: 'done' }, since });
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe('createSessionApprovalNotifier', () => {
  function notifier(binding: boolean, row: Record<string, unknown> = {}) {
    const deliver = vi.fn(async () => ({ delivered: 'woken' as const, notificationId: 'n-1' }));
    const notify = createSessionApprovalNotifier({
      sessions: {
        getBySessionId: async () =>
          ({
            sessionId: 'worker',
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            userId: 'user-1',
            originSessionId: null,
            originThreadId: null,
            title: null,
            ...row,
          }) as never,
      },
      workItems: {
        findActiveRunBindingForSession: async () =>
          binding
            ? ({
                orgId: 'org-1',
                factoryProjectId: 'project-1',
                workItemId: 'item-1',
                role: 'triage',
                threadId: 'worker-thread',
              } as never)
            : null,
        listWorkItemSubscribers: async () =>
          [
            { sessionId: 'follower', threadId: 'follower-thread' },
            { sessionId: 'worker', threadId: 'worker-thread' },
          ] as never,
        getForProject: async () =>
          ({
            title: 'Fix it',
            externalSource: null,
            metadata: {},
            workItem: createProviderWorkItemForTests({ id: 'item-1', title: 'Fix it', source: null, metadata: null }),
          }) as never,
      },
      reporting: async () => ({ deliver, notifications: {} as never }),
    });
    return { notify, deliver };
  }

  const request = {
    sessionId: 'worker',
    threadId: 'worker-thread',
    toolName: 'factory_transition_work_item',
    toolCallId: 'call-1',
    args: { stage: 'done' },
  };

  it("urgently tells the item's other followers which call to answer, once per call", async () => {
    const { notify, deliver } = notifier(true);
    await notify(request);

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(
      { sessionId: 'follower', threadId: 'follower-thread' },
      expect.objectContaining({
        kind: 'approval',
        priority: 'urgent',
        dedupeKey: 'factory-approval:call-1',
        summary: expect.stringMatching(
          /^The triage session for "Fix it" is waiting for approval to run factory_transition_work_item with \{"stage":"done"\}\. Answer it with factory_answer_approval \(sessionId "worker", toolCallId "call-1"\)/,
        ),
        attributes: expect.objectContaining({
          'waiting-for': 'approval',
          'tool-name': 'factory_transition_work_item',
          'tool-call-id': 'call-1',
          'from-session': 'worker',
        }),
      }),
    );
  });

  it('tells the session that started a side session', async () => {
    const { notify, deliver } = notifier(false, {
      originSessionId: 'origin',
      originThreadId: 'origin-thread',
      title: 'Look into it',
    });
    await notify(request);
    expect(deliver).toHaveBeenCalledWith(
      { sessionId: 'origin', threadId: 'origin-thread' },
      expect.objectContaining({ summary: expect.stringContaining('The side session "Look into it" is waiting') }),
    );
  });

  it("still tells a muted side session's origin about a held approval, since the session cannot go on without it", async () => {
    const { notify, deliver } = notifier(false, {
      originSessionId: 'origin',
      originThreadId: 'origin-thread',
      originMutedAt: new Date(),
      title: 'Look into it',
    });
    await notify(request);
    expect(deliver).toHaveBeenCalledWith(
      { sessionId: 'origin', threadId: 'origin-thread' },
      expect.objectContaining({ kind: 'approval' }),
    );
  });

  it("tells nobody about a person's own session", async () => {
    const { notify, deliver } = notifier(false);
    await notify(request);
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe('reportsTellingOfWaits', () => {
  function held() {
    let release = () => {};
    const told: string[] = [];
    const hold = new Promise<void>(resolve => (release = resolve));
    const session = fakeSession();
    const waits = reportsTellingOfWaits({
      reportRunEnd: async outcome => void told.push(`ended:${outcome.status}`),
      notifyApproval: async request => void told.push(`notice:${request.toolCallId}`),
      runPaused: async () => {
        told.push('engine asked');
        await hold;
        told.push('engine answered');
      },
      answersItself: toolCallId => toolCallId === 'answered-by-factory',
    });
    observeSessionRunReports(session, waits.report, { onApprovalRequested: waits.onApprovalRequested });
    return { session, told, release };
  }
  const approval = (toolCallId: string) =>
    ({ type: 'tool_approval_required', toolCallId, toolName: 'execute_command', args: {} }) as AgentControllerEvent;

  it("sends the approval notice while the board engine still hasn't taken the wait", async () => {
    const { session, told, release } = held();

    session.emit(approval('call-1'));
    await vi.waitFor(() => expect(told).toContain('engine asked'));

    expect(told).toEqual(['notice:call-1', 'engine asked']);
    release();
    await vi.waitFor(() => expect(told).toEqual(['notice:call-1', 'engine asked', 'engine answered']));
  });

  it("reports a run that ended waiting on a person while the board engine still hasn't taken the wait", async () => {
    const { session, told, release } = held();

    session.emit({
      type: 'tool_suspended',
      toolCallId: 'call-2',
      toolName: 'submit_plan',
      resumeSchema: JSON.stringify({
        properties: { action: { enum: ['approved', 'rejected'] } },
        required: ['action'],
      }),
    } as AgentControllerEvent);
    session.emit(end('suspended'));
    await vi.waitFor(() => expect(told).toContain('engine asked'));

    expect(told).toEqual(['ended:blocked', 'engine asked']);
    release();
  });

  it('tells the board engine of no wait for a call Factory answers itself, or a run that just ended', async () => {
    const { session, told } = held();

    session.emit(approval('answered-by-factory'));
    session.emit(end('complete'));

    await vi.waitFor(() => expect(told).toEqual(['notice:answered-by-factory', 'ended:done']));
    await new Promise(resolve => setImmediate(resolve));
    expect(told).not.toContain('engine asked');
  });
});

/**
 * The whole path a held approval takes, as the Factory wires it: the run observer, the wait
 * reports, the session's approval notice and run-end backstop, over a real notification store.
 * Only the last hop, delivery, is replaced, so it is the stored records and the wakeups that
 * are under test.
 */
describe('a held approval call reaches each follower once', () => {
  const heldApproval = () =>
    ({
      type: 'tool_approval_required',
      toolCallId: 'call-1',
      toolName: 'submit_plan',
      args: { action: 'approve' },
    }) as AgentControllerEvent;
  const decisionWait = () =>
    ({
      type: 'tool_suspended',
      toolCallId: 'call-2',
      toolName: 'submit_plan',
      resumeSchema: JSON.stringify({
        properties: { action: { enum: ['approved', 'rejected'] } },
        required: ['action'],
      }),
    }) as AgentControllerEvent;

  function wiring({ row = {}, binding = true, failApprovalDelivery = false } = {}) {
    const notifications = new InMemoryNotificationsStorage();
    const deliveries: Array<{ sessionId: string; threadId: string; kind: string }> = [];
    const deliver = vi.fn(
      async (
        target: { sessionId: string; threadId: string },
        notification: { kind: string } & Record<string, unknown>,
      ) => {
        if (failApprovalDelivery && notification.kind === 'approval') throw new Error('approval delivery failed');
        deliveries.push({ sessionId: target.sessionId, threadId: target.threadId, kind: notification.kind });
        const record = await notifications.createNotification({
          ...(notification as never),
          source: 'factory-session',
          threadId: target.threadId,
          resourceId: target.sessionId,
        });
        return { notificationId: record.id, delivered: 'woken' as const };
      },
    );
    const deps = {
      sessions: {
        getBySessionId: async () =>
          ({
            sessionId: 'worker',
            orgId: 'org-1',
            factoryProjectId: 'project-1',
            userId: 'user-1',
            originSessionId: null,
            originThreadId: null,
            title: null,
            ...row,
          }) as never,
      },
      workItems: {
        findActiveRunBindingForSession: async () =>
          binding
            ? ({
                orgId: 'org-1',
                factoryProjectId: 'project-1',
                workItemId: 'item-1',
                role: 'triage',
                threadId: 'worker-thread',
              } as never)
            : null,
        findRunBindingBySession: async () => null,
        listWorkItemSubscribers: async () =>
          binding
            ? ([
                { sessionId: 'follower', threadId: 'follower-thread' },
                { sessionId: 'worker', threadId: 'worker-thread' },
              ] as never)
            : ([] as never),
        getForProject: async () =>
          ({
            title: 'Fix it',
            externalSource: null,
            metadata: {},
            workItem: createProviderWorkItemForTests({ id: 'item-1', title: 'Fix it', source: null, metadata: null }),
          }) as never,
      },
      reporting: async () => ({ deliver, notifications }),
    };
    const reportRunEnd = createSessionRunEndReporter(deps);
    const notifyApproval = createSessionApprovalNotifier(deps);
    const waits = reportsTellingOfWaits({
      reportRunEnd: (outcome, since, run) =>
        reportRunEnd({
          sessionId: 'worker',
          threadId: 'worker-thread',
          outcome,
          since,
          ...(run ? { runId: run.id } : {}),
        }),
      notifyApproval: request => notifyApproval({ sessionId: 'worker', threadId: 'worker-thread', ...request }),
      runPaused: async () => {},
      answersItself: () => false,
    });
    const session = fakeSession();
    observeSessionRunReports(session, waits.report, { onApprovalRequested: waits.onApprovalRequested });

    // Let the notice, and the run end that waits for it, run to completion.
    const drain = async () => {
      for (let turn = 0; turn < 50; turn += 1) await new Promise(resolve => setImmediate(resolve));
    };
    return { session, notifications, deliveries, deliver, drain };
  }

  const recordsOn = (notifications: InMemoryNotificationsStorage, threadId: string) =>
    notifications.listNotifications({ threadId, source: 'factory-session' });

  it('wakes a work-item follower for the approval alone, not again at the run end', async () => {
    const env = wiring();

    env.session.emit(heldApproval());
    env.session.emit(end('suspended'));
    await vi.waitFor(() => expect(env.deliver).toHaveBeenCalled());
    await env.drain();

    const records = await recordsOn(env.notifications, 'follower-thread');
    expect(records.map(record => record.kind)).toEqual(['approval']);
    expect(records.some(record => record.attributes?.backstop === 'true')).toBe(false);
    expect(env.deliveries.filter(delivery => delivery.threadId === 'follower-thread')).toEqual([
      { sessionId: 'follower', threadId: 'follower-thread', kind: 'approval' },
    ]);
  });

  it('wakes a side session’s origin for the approval alone, not again at the run end', async () => {
    const env = wiring({
      binding: false,
      row: { originSessionId: 'origin', originThreadId: 'origin-thread', title: 'Look into it' },
    });

    env.session.emit(heldApproval());
    env.session.emit(end('suspended'));
    await vi.waitFor(() => expect(env.deliver).toHaveBeenCalled());
    await env.drain();

    const records = await recordsOn(env.notifications, 'origin-thread');
    expect(records.map(record => record.kind)).toEqual(['approval']);
    expect(records.some(record => record.attributes?.backstop === 'true')).toBe(false);
    expect(env.deliveries.filter(delivery => delivery.threadId === 'origin-thread')).toHaveLength(1);
  });

  it('still sends the blocked fallback when the approval notice never reached the follower', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const env = wiring({ failApprovalDelivery: true });

      env.session.emit(heldApproval());
      env.session.emit(end('suspended'));
      await vi.waitFor(() => expect(env.deliver).toHaveBeenCalled());
      await env.drain();

      const records = await recordsOn(env.notifications, 'follower-thread');
      expect(records.map(record => record.kind)).toEqual(['blocked']);
      expect(records[0]!.attributes?.backstop).toBe('true');
      expect(env.deliveries.filter(delivery => delivery.threadId === 'follower-thread')).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('still sends one blocked fallback for a decision-only wait', async () => {
    const env = wiring();

    env.session.emit(decisionWait());
    env.session.emit(end('suspended'));
    await vi.waitFor(() => expect(env.deliver).toHaveBeenCalled());
    await env.drain();

    const records = await recordsOn(env.notifications, 'follower-thread');
    expect(records.map(record => record.kind)).toEqual(['blocked']);
    expect(env.deliveries.filter(delivery => delivery.threadId === 'follower-thread')).toHaveLength(1);
  });
});
