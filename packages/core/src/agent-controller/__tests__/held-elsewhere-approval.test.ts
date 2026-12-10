/**
 * A session reopened on another process offers an approval replayed from a run
 * that process holds. The call can be answered on the holding process instead:
 * the run's continuation then reaches this session's stream and must release the
 * offer here. An answer there that fails before the run starts sends nothing,
 * so the call stays offered here. (COR-1692)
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

const storedApproval = {
  runs: [{ runId: 'run-a', toolCalls: [{ toolCallId: 'call-1', toolName: 'edit_file', requiresApproval: true }] }],
};
const approvalChunk = {
  type: 'tool-call-approval',
  runId: 'run-a',
  payload: { toolCallId: 'call-1', toolName: 'edit_file', args: {} },
};
/** What the holding process streams once the call is answered there. */
const continuation = [
  {
    type: 'tool-call-resumed',
    runId: 'run-a',
    payload: { toolCallId: 'call-1', toolName: 'edit_file', kind: 'approval', args: {} },
  },
  { type: 'tool-result', runId: 'run-a', payload: { toolCallId: 'call-1', toolName: 'edit_file', result: 'ok' } },
];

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
  vi.spyOn(agent, 'listSuspendedRuns').mockResolvedValue(storedApproval as never);
  const events: Array<{ type: string }> = [];
  session.subscribe(event => void events.push(event as { type: string }));
  const offers = () => events.filter(event => event.type === 'tool_approval_required').length;
  return { agent, session, events, offers };
}

/** A thread stream the test feeds chunk by chunk, as the holding process would. */
function liveSubscription() {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const subscription = {
    stream: (async function* () {
      while (true) {
        if (queue.length) {
          yield queue.shift();
          continue;
        }
        if (ended) return;
        await new Promise<void>(resolve => (wake = resolve));
      }
    })(),
    activeRunId: () => 'run-a',
    __getCurrentRunRequestContext: () => undefined,
    abort: () => {},
    unsubscribe: vi.fn(),
  };
  const push = (...chunks: unknown[]) => {
    queue.push(...chunks);
    wake?.();
  };
  const end = () => {
    ended = true;
    wake?.();
  };
  return { subscription, push, end, consumed: () => queue.length === 0 };
}

function replay(session: Session<any>, threadId = 'thread-a') {
  const live = liveSubscription();
  session.stream.attach({
    subscription: live.subscription as never,
    key: `held-elsewhere-agent:resource:${threadId}`,
    resourceId: session.identity.getResourceId(),
    threadId,
  });
  const done = session.processSubscribedThreadStream(live.subscription as never);
  return { ...live, done };
}

describe('an approval replayed from a run another process holds', () => {
  it('stops offering it once the run continues after an answer on that process', async () => {
    const { session } = await setup();
    // Snapshots share live maps, so record what each one showed when it was sent.
    const cardShown: boolean[] = [];
    session.subscribe(event => {
      if (event.type === 'display_state_changed') cardShown.push(event.displayState.pendingApprovals.has('call-1'));
    });
    const approve = vi.spyOn(session, 'approveToolCall');
    const stream = replay(session);
    stream.push({ type: 'start', runId: 'run-a' }, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));
    expect(session.displayState.get().pendingApprovals.has('call-1')).toBe(true);

    // The offer does not hold up the stream: the continuation is read while it stands.
    stream.push(continuation[0]);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(false));
    expect(session.displayState.get().pendingApprovals.has('call-1')).toBe(false);
    // Subscribers see the card go as soon as the call resumes, before its result.
    expect(cardShown.at(-1)).toBe(false);
    stream.push(continuation[1]);
    expect(approve).not.toHaveBeenCalled();
    stream.end();
    await stream.done;
  });

  it('keeps offering it when an answer there rolls back before its run starts, and takes an answer here', async () => {
    const { session } = await setup();
    const approve = vi.spyOn(session, 'approveToolCall').mockResolvedValue(undefined as never);
    const stream = replay(session);
    stream.push({ type: 'start', runId: 'run-a' }, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));

    // A rolled-back answer streams nothing: the stream goes quiet.
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(session.approval.isArmed({ toolCallId: 'call-1', runId: 'run-a' })).toBe(true);

    expect(session.respondToToolApproval({ toolCallId: 'call-1', decision: 'approve' })).toEqual({ accepted: true });
    await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    expect(approve.mock.calls[0]![0]).toMatchObject({ toolCallId: 'call-1', runId: 'run-a', threadId: 'thread-a' });
    stream.end();
    await stream.done;
  });

  it('stops offering it once answered there while the session was briefly on another thread', async () => {
    const { session, offers } = await setup();
    const first = replay(session);
    first.push({ type: 'start', runId: 'run-a' }, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));

    session.thread.set({ threadId: 'thread-b' });
    session.thread.set({ threadId: 'thread-a' });
    // Returning replays the run: the call, then the continuation the holding
    // process streamed while the session was away.
    const back = replay(session);
    back.push({ type: 'start', runId: 'run-a' }, approvalChunk, ...continuation);
    await vi.waitFor(() =>
      expect(session.approval.isArmed({ toolCallId: 'call-1', threadId: 'thread-a' })).toBe(false),
    );
    expect(session.displayState.get().pendingApprovals.has('call-1')).toBe(false);
    expect(offers()).toBe(1);
    first.end();
    back.end();
    await Promise.all([first.done, back.done]);
  });

  it('stops offering it once answered there after a failed answer here offered it again', async () => {
    const { session, offers } = await setup();
    const approve = vi.spyOn(session, 'approveToolCall').mockImplementation(async (_args, onDispatch) => {
      onDispatch?.();
      throw new Error('resume failed');
    });
    const stream = replay(session);
    stream.push({ type: 'start', runId: 'run-a' }, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));

    expect(session.respondToToolApproval({ toolCallId: 'call-1', decision: 'approve' })).toEqual({ accepted: true });
    await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(offers()).toBe(2));
    expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true);

    stream.push(...continuation);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(false));
    expect(session.displayState.get().pendingApprovals.has('call-1')).toBe(false);
    stream.end();
    await stream.done;
  });

  it('does not offer it again when Stop lands while a failed answer here is checked', async () => {
    const { session, offers } = await setup();
    const approve = vi.spyOn(session, 'approveToolCall').mockImplementation(async (_args, onDispatch) => {
      onDispatch?.();
      // The replayed run has no run controller here to fire, only the abort request.
      session.run.requestAbort();
      throw new Error('resume failed');
    });
    const stream = replay(session);
    stream.push({ type: 'start', runId: 'run-a' }, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));

    expect(session.respondToToolApproval({ toolCallId: 'call-1', decision: 'approve' })).toEqual({ accepted: true });
    await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(false);
    expect(offers()).toBe(1);
    stream.end();
    await stream.done;
  });

  it("leaves another thread's pending card with the same call id", async () => {
    const { session } = await setup();
    const stream = replay(session);
    stream.push({ type: 'start', runId: 'run-a' }, approvalChunk);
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

    // The resumed call alone: a tool result clears a card by call id on its own.
    stream.push(continuation[0]);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1', runId: 'run-a' })).toBe(false));
    expect(session.approval.isArmed({ toolCallId: 'call-1', runId: 'run-b' })).toBe(true);
    expect(session.displayState.get().pendingApprovals.has('call-1')).toBe(true);
    stream.end();
    await stream.done;
  });
});

describe('a failed answer to an approval replayed from a run another process holds', () => {
  it('does not tear down the thread the session switched to while checking storage', async () => {
    const { agent, session, events } = await setup();
    const threadB = liveSubscription();
    let switched = false;
    vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(async () => {
      if (!session.approval.isArmed({ toolCallId: 'call-1' }) && events.some(e => e.type === 'error') && !switched) {
        switched = true;
        session.thread.set({ threadId: 'thread-b' });
        session.stream.attach({
          subscription: threadB.subscription as never,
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

    const stream = replay(session);
    stream.push({ type: 'start', runId: 'run-a' }, approvalChunk);
    await vi.waitFor(() => expect(session.approval.isArmed({ toolCallId: 'call-1' })).toBe(true));
    expect(session.respondToToolApproval({ toolCallId: 'call-1', decision: 'approve' })).toEqual({ accepted: true });
    await vi.waitFor(() => expect(switched).toBe(true));
    stream.end();
    await stream.done;
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(session.thread.getId()).toBe('thread-b');
    expect(session.run.getRunId()).toBe('run-b');
    expect(session.stream.isCurrent({ subscription: threadB.subscription as never })).toBe(true);
    expect(events.map(event => event.type)).not.toContain('agent_end');
    threadB.end();
  });
});
