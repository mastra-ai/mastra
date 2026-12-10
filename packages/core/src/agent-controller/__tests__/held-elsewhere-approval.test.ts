/**
 * A session reopened on another process offers an approval replayed from a run
 * that process holds. Storage reads about that call can fail or outlast a
 * thread switch: a failed read must not release the offer, and an answer that
 * fails after the session moved on must not tear down the new thread. (COR-1692)
 */
import { describe, it, expect, vi } from 'vitest';
import { Agent } from '../../agent';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { InMemoryStore } from '../../storage/mock';
import { AgentController } from '../agent-controller';
import type { Session } from '../session';
import { createMockWorkspace } from '../test-utils';

/** A bus that reports reaching other processes, as Redis Streams does. */
class SharedBus extends EventEmitterPubSub {
  override get deliversAcrossProcesses(): boolean {
    return true;
  }
}

async function setup() {
  const agent = new Agent({
    id: 'held-elsewhere-agent',
    name: 'held-elsewhere-agent',
    instructions: 'Test agent.',
    model: { provider: 'openai', name: 'gpt-4o', toolChoice: 'auto' } as any,
  });
  const controller = new AgentController({
    workspace: createMockWorkspace(),
    id: 'held-elsewhere-controller',
    storage: new InMemoryStore(),
    modes: [{ id: 'default', name: 'Default', default: true, agent }],
  });
  await controller.init();
  const session = await controller.createSession({ id: 'held-elsewhere-session', ownerId: 'owner' });
  session.thread.set({ threadId: 'thread-a' });
  vi.spyOn(agent, 'getPubSub').mockReturnValue(new SharedBus() as never);
  const events: Array<{ type: string }> = [];
  session.subscribe(event => void events.push(event as { type: string }));
  const workflows = (await agent.getMastraInstance()!.getStorage()!.getStore('workflows'))!;
  return { agent, session, events, workflows };
}

/** Stores run-a's agentic loop with whatever status `status()` reports at the time. */
function storeRunStatus(
  workflows: { getWorkflowRunById: (...args: any[]) => Promise<unknown> },
  status: () => string,
  loopWorkflowName = 'agentic-loop',
) {
  return vi
    .spyOn(workflows, 'getWorkflowRunById')
    .mockImplementation(async ({ runId, workflowName }) =>
      runId === 'run-a' && workflowName === loopWorkflowName
        ? { runId, workflowName, snapshot: { status: status() }, createdAt: new Date(), updatedAt: new Date() }
        : null,
    );
}

function subscriptionOf(chunks: unknown[]) {
  return {
    stream: (async function* () {
      for (const chunk of chunks) yield chunk;
    })(),
    activeRunId: () => 'run-a',
    __getCurrentRunRequestContext: () => undefined,
    abort: () => {},
    unsubscribe: vi.fn(),
  };
}

async function replay(session: Session<any>, chunk: Record<string, unknown>) {
  const subscription = subscriptionOf([{ type: 'start', runId: 'run-a' }, chunk]);
  session.stream.attach({
    subscription: subscription as never,
    key: 'held-elsewhere-agent:resource:thread-a',
    resourceId: session.identity.getResourceId(),
    threadId: 'thread-a',
  });
  await session.processSubscribedThreadStream(subscription as never);
  return subscription;
}

describe('an approval replayed from a run another process holds, while storage reads fail', () => {
  it('keeps offering it until a read confirms it was answered', async () => {
    const { agent, session } = await setup();
    const stored = {
      runs: [{ runId: 'run-a', toolCalls: [{ toolCallId: 'call-1', toolName: 'edit_file', requiresApproval: true }] }],
    };
    let failing = false;
    let answered = false;
    let failedReads = 0;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(async () => {
      if (failing) {
        failedReads++;
        throw new Error('storage unavailable');
      }
      return (answered ? { runs: [] } : stored) as never;
    });

    const replaying = replay(session, {
      type: 'tool-call-approval',
      runId: 'run-a',
      payload: { toolCallId: 'call-1', toolName: 'edit_file', args: {} },
    });
    await vi.waitFor(() => expect(session.approval.list().map(gate => gate.toolCallId)).toEqual(['call-1']));

    failing = true;
    await vi.waitFor(() => expect(failedReads).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    expect(session.approval.list().map(gate => gate.toolCallId)).toEqual(['call-1']);

    failing = false;
    answered = true;
    await vi.waitFor(() => expect(session.approval.list()).toEqual([]), { timeout: 5_000 });
    await replaying;
  });
});

const storedApproval = {
  runs: [{ runId: 'run-a', toolCalls: [{ toolCallId: 'call-1', toolName: 'edit_file', requiresApproval: true }] }],
};
const approvalChunk = {
  type: 'tool-call-approval',
  runId: 'run-a',
  payload: { toolCallId: 'call-1', toolName: 'edit_file', args: {} },
};

describe('an approval replayed from a run another process holds, answered on that process', () => {
  it('offers it again when the answer rolls back before its run starts', async () => {
    const { agent, session, events, workflows } = await setup();
    let listed = true;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(
      async () => (listed ? storedApproval : { runs: [] }) as never,
    );
    // The claim holds the run as `pending` until it rolls back to `suspended`.
    storeRunStatus(workflows, () => (listed ? 'suspended' : 'pending'));
    const approve = vi.spyOn(session, 'approveToolCall').mockResolvedValue(undefined as never);
    const offers = () => events.filter(event => event.type === 'tool_approval_required').length;

    const replaying = replay(session, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));

    // The holding process claims the run to resume it: storage stops listing the call.
    listed = false;
    await vi.waitFor(() => expect(session.approval.list()).toEqual([]), { timeout: 5_000 });
    await replaying;
    expect(session.displayState.get().pendingApprovals.has('call-1')).toBe(false);

    // Preparing the resume failed and the claim rolled back: the call is parked again.
    listed = true;
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1', runId: 'run-a' })).toBe(true), {
      timeout: 5_000,
    });
    expect(offers()).toBe(2);
    expect(session.displayState.get().pendingApprovals.has('call-1')).toBe(true);

    expect(session.respondToToolApproval({ toolCallId: 'call-1', decision: 'approve' })).toEqual({ accepted: true });
    await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    expect(approve.mock.calls[0]![0]).toMatchObject({ toolCallId: 'call-1', runId: 'run-a', threadId: 'thread-a' });
  });

  it('offers it again when the answer rolls back after the claim went stale', async () => {
    const { agent, session, workflows } = await setup();
    let listed = true;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(
      async () => (listed ? storedApproval : { runs: [] }) as never,
    );
    const statusReads = storeRunStatus(workflows, () => (listed ? 'suspended' : 'pending'));
    const pendingReads = async () => {
      let count = 0;
      for (const result of statusReads.mock.results) {
        if (((await result.value) as { snapshot?: { status?: string } } | null)?.snapshot?.status === 'pending')
          count++;
      }
      return count;
    };

    const replaying = replay(session, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));
    listed = false;
    await vi.waitFor(() => expect(session.approval.list()).toEqual([]), { timeout: 5_000 });
    await replaying;

    // The claim stays unstarted past the point another resume could take it over,
    // and the watcher keeps reading it as claimed...
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 2 * 60_000);
    try {
      await vi.waitFor(async () => expect(await pendingReads()).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
      // ...then rolls back.
      listed = true;
      await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1', runId: 'run-a' })).toBe(true), {
        timeout: 5_000,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('stops offering it once answered there while the session is on another thread', async () => {
    const { agent, session, workflows } = await setup();
    let listed = true;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(
      async () => (listed ? storedApproval : { runs: [] }) as never,
    );
    storeRunStatus(workflows, () => (listed ? 'suspended' : 'running'));

    const replaying = replay(session, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));

    session.thread.set({ threadId: 'thread-b' });
    listed = false;
    await vi.waitFor(
      () => expect(session.approval.isArmed({ toolCallId: 'call-1', threadId: 'thread-a' })).toBe(false),
      {
        timeout: 5_000,
      },
    );
    await replaying;
  });

  it('offers it again when the run is stored under a namespaced loop name', async () => {
    const { agent, session, workflows } = await setup();
    // A durable wrapper from another engine stores its loop under its own name.
    agent.__setThreadRuntimeAgent(
      Object.assign(Object.create(agent), { durableLoopWorkflowName: 'inngest:durable-agentic-loop' }),
    );
    let listed = true;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(
      async () => (listed ? storedApproval : { runs: [] }) as never,
    );
    storeRunStatus(workflows, () => (listed ? 'suspended' : 'pending'), 'inngest:durable-agentic-loop');

    const replaying = replay(session, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));
    listed = false;
    await vi.waitFor(() => expect(session.approval.list()).toEqual([]), { timeout: 5_000 });
    await replaying;

    await new Promise(resolve => setTimeout(resolve, 1_500));
    listed = true;
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1', runId: 'run-a' })).toBe(true), {
      timeout: 5_000,
    });
  });

  it('does not offer it again after Stop when the answer rolls back', async () => {
    const { agent, session, events, workflows } = await setup();
    let listed = true;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(
      async () => (listed ? storedApproval : { runs: [] }) as never,
    );
    const statusReads = storeRunStatus(workflows, () => (listed ? 'suspended' : 'pending'));
    const offers = () => events.filter(event => event.type === 'tool_approval_required').length;

    const replaying = replay(session, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));
    listed = false;
    await vi.waitFor(() => expect(session.approval.list()).toEqual([]), { timeout: 5_000 });
    await replaying;
    await vi.waitFor(() => expect(statusReads).toHaveBeenCalled(), { timeout: 5_000 });

    session.abort();
    listed = true;
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(false);
    expect(offers()).toBe(1);
  });

  it('stops offering it once answered there after a failed answer here offered it again', async () => {
    const { agent, session } = await setup();
    let listed = true;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(
      async () => (listed ? storedApproval : { runs: [] }) as never,
    );
    // The resume takes long enough for the watcher to see the gate released, then fails.
    const approve = vi.spyOn(session, 'approveToolCall').mockImplementation(async (_args, onDispatch) => {
      onDispatch?.();
      await new Promise(resolve => setTimeout(resolve, 1_500));
      throw new Error('resume failed');
    });

    const replaying = replay(session, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));
    expect(session.respondToToolApproval({ toolCallId: 'call-1', decision: 'approve' })).toEqual({ accepted: true });
    await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    // The failed answer offers the call again.
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true), { timeout: 15_000 });

    listed = false;
    await vi.waitFor(() => expect(session.approval.list()).toEqual([]), { timeout: 5_000 });
    await replaying;
  });

  it('does not offer it again when Stop lands while a failed answer to its re-offer is checked', async () => {
    const { agent, session, events, workflows } = await setup();
    let listed = true;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(
      async () => (listed ? storedApproval : { runs: [] }) as never,
    );
    storeRunStatus(workflows, () => (listed ? 'suspended' : 'pending'));
    const approve = vi.spyOn(session, 'approveToolCall').mockImplementation(async (_args, onDispatch) => {
      onDispatch?.();
      // Stop is pressed while the resume fails. The replayed run has ended, so
      // there is no run controller left to fire, only the abort request.
      session.run.requestAbort();
      throw new Error('resume failed');
    });
    const offers = () => events.filter(event => event.type === 'tool_approval_required').length;

    const replaying = replay(session, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));
    listed = false;
    await vi.waitFor(() => expect(session.approval.list()).toEqual([]), { timeout: 5_000 });
    await replaying;
    // The answer elsewhere rolls back, and the call is offered here again.
    listed = true;
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true), { timeout: 5_000 });

    expect(session.respondToToolApproval({ toolCallId: 'call-1', decision: 'approve' })).toEqual({ accepted: true });
    await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(false);
    expect(offers()).toBe(2);
  });

  it("leaves another thread's pending card with the same call id", async () => {
    const { agent, session } = await setup();
    let listed = true;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(
      async () => (listed ? storedApproval : { runs: [] }) as never,
    );

    const replaying = replay(session, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));

    // Thread B parks a call with the same id; its card replaces thread A's under that id.
    void session.approval.arm({ toolName: 'edit_file', toolCallId: 'call-1', threadId: 'thread-b', runId: 'run-b' });
    session.emit({
      type: 'tool_approval_required',
      threadId: 'thread-b',
      toolCallId: 'call-1',
      toolName: 'edit_file',
      args: {},
    });

    listed = false;
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1', runId: 'run-a' })).toBe(false), {
      timeout: 5_000,
    });
    await replaying;
    expect(session.approval.isArmed({ toolCallId: 'call-1', runId: 'run-b' })).toBe(true);
    expect(session.displayState.get().pendingApprovals.has('call-1')).toBe(true);
  });
});

describe('a failed answer to an approval replayed from a run another process holds', () => {
  it('does not tear down the thread the session switched to while checking storage', async () => {
    const { agent, session, events } = await setup();
    const threadB = subscriptionOf([]);
    let switched = false;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(async () => {
      if (!session.approval.isArmed({ toolCallId: 'call-1' }) && events.some(e => e.type === 'error') && !switched) {
        switched = true;
        session.thread.set({ threadId: 'thread-b' });
        session.stream.attach({
          subscription: threadB as never,
          key: 'held-elsewhere-agent:resource:thread-b',
          resourceId: session.identity.getResourceId(),
          threadId: 'thread-b',
        });
        session.run.setRunId({ runId: 'run-b' });
        throw new Error('storage read failed');
      }
      return storedApproval as never;
    });
    vi.spyOn(session, 'approveToolCall').mockImplementation(async (_args, onDispatch) => {
      onDispatch?.();
      session.emit({ type: 'error', error: new Error('resume failed') });
      throw new Error('resume failed');
    });

    const replaying = replay(session, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));
    expect(session.respondToToolApproval({ toolCallId: 'call-1', decision: 'approve' })).toEqual({ accepted: true });
    await replaying;

    expect(switched).toBe(true);
    expect(session.thread.getId()).toBe('thread-b');
    expect(session.run.getRunId()).toBe('run-b');
    expect(session.stream.isCurrent({ subscription: threadB as never })).toBe(true);
    expect(events.map(event => event.type)).not.toContain('agent_end');
  });
});
