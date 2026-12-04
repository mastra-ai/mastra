/**
 * A session reopened on another process offers a replayed approval or
 * suspension only after storage shows the holder saved the run. That storage
 * lookup can still be pending when the session switches to another thread. A
 * result that arrives for the old binding must not register the call, offer
 * it, or end the new thread's run. (COR-1692)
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
  return { agent, session, events };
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

/**
 * Storage first reports nothing stored and, while answering, the session moves
 * to thread B on a new subscription; every later lookup lists the old call.
 */
function storageThatSwitchesThread(agent: Agent, session: Session<any>, call: Record<string, unknown>) {
  let lookups = 0;
  const listSuspendedRuns = vi.spyOn(agent, 'listSuspendedRuns').mockImplementation(async () => {
    lookups++;
    if (lookups === 1) {
      session.thread.set({ threadId: 'thread-b' });
      session.stream.attach({
        subscription: subscriptionOf([]) as never,
        key: 'held-elsewhere-agent:resource:thread-b',
        resourceId: session.identity.getResourceId(),
        threadId: 'thread-b',
      });
      session.run.setRunId({ runId: 'run-b' });
      return { runs: [] } as never;
    }
    return { runs: [{ runId: 'run-a', toolCalls: [{ toolCallId: 'call-1', ...call }] }] } as never;
  });
  return listSuspendedRuns;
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

describe('a call replayed from a run another process holds, when the thread switches while storage is checked', () => {
  it('does not offer the old suspension or end the new thread run', async () => {
    const { agent, session, events } = await setup();
    const lookups = storageThatSwitchesThread(agent, session, { toolName: 'submit_plan' });

    const subscription = await replay(session, {
      type: 'tool-call-suspended',
      runId: 'run-a',
      payload: { toolCallId: 'call-1', toolName: 'submit_plan', args: {}, suspendPayload: {} },
    });

    expect(lookups).toHaveBeenCalledTimes(1);
    expect(session.thread.getId()).toBe('thread-b');
    expect(session.run.getRunId()).toBe('run-b');
    expect(session.suspensions.resolve({ toolCallId: 'call-1' })).toBeUndefined();
    expect(events.map(event => event.type)).not.toContain('tool_suspended');
    expect(events.map(event => event.type)).not.toContain('agent_end');
    expect(subscription.unsubscribe).toHaveBeenCalled();
  });

  it('does not offer the old approval', async () => {
    const { agent, session, events } = await setup();
    const lookups = storageThatSwitchesThread(agent, session, { toolName: 'edit_file', requiresApproval: true });

    await replay(session, {
      type: 'tool-call-approval',
      runId: 'run-a',
      payload: { toolCallId: 'call-1', toolName: 'edit_file', args: {} },
    });

    expect(lookups.mock.calls.length).toBeLessThanOrEqual(2);
    expect(session.run.getRunId()).toBe('run-b');
    expect(session.approval.list()).toEqual([]);
    expect(events.map(event => event.type)).not.toContain('tool_approval_required');
    expect(events.map(event => event.type)).not.toContain('agent_end');
  });
});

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
