/**
 * Regression test: a tool approval must be resolved against the run that raised
 * it, not the session's currently-bound thread.
 *
 * `SessionThread.switch()` rebinds the session to the new thread (and
 * `Session.thread.set()` does the same directly) while the run engine is still
 * holding a chunk stream for the *original* thread. The agent locates a
 * suspended run by `threadId` and defaults the resumed run's `memory.thread` to
 * it, so resolving the approval with the newly-bound thread either fails to find
 * the run or resumes it against the wrong thread — stranding the parked call.
 *
 * The engine therefore forwards its own thread/run/resource/agent/abort-signal
 * binding on every resolution path. These tests pin that: the agent must be
 * asked to approve on the run's thread, under the run's resource, through the
 * run's own agent, and with the run's own abort signal — even after the session
 * has moved on.
 */
import { describe, it, expect, vi } from 'vitest';
import { Agent } from '../../agent';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { AgentController } from '../agent-controller';
import { SUSPENDED_RUN_AGENT_KEY, THREAD_OWNER_ID_CONTEXT_KEY } from '../session';
import type { Session } from '../session';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerRequestContext } from '../types';

function createController() {
  const agent = new Agent({
    id: 'approval-binding-agent',
    name: 'approval-binding-agent',
    instructions: 'Test agent.',
    model: { provider: 'openai', name: 'gpt-4o', toolChoice: 'auto' } as any,
  });

  const controller = new AgentController({
    workspace: createMockWorkspace(),
    id: 'approval-binding-controller',
    storage: new InMemoryStore(),
    modes: [{ id: 'default', name: 'Default', default: true, agent }],
  });

  return { controller, agent };
}

function createControllerWithPlanMode() {
  const buildAgent = new Agent({
    id: 'approval-binding-build-agent',
    name: 'approval-binding-build-agent',
    instructions: 'Test agent.',
    model: { provider: 'openai', name: 'gpt-4o', toolChoice: 'auto' } as any,
  });
  const planAgent = new Agent({
    id: 'approval-binding-plan-agent',
    name: 'approval-binding-plan-agent',
    instructions: 'Test agent.',
    model: { provider: 'openai', name: 'gpt-4o', toolChoice: 'auto' } as any,
  });

  const controller = new AgentController({
    workspace: createMockWorkspace(),
    id: 'approval-binding-modes-controller',
    storage: new InMemoryStore(),
    modes: [
      { id: 'default', name: 'Default', default: true, agent: buildAgent },
      { id: 'plan', name: 'Plan', agent: planAgent },
    ],
  });

  return { controller, buildAgent, planAgent };
}

const toolCallApprovalChunk = () => ({
  type: 'tool-call-approval',
  runId: 'run-a',
  payload: { toolCallId: 'tool-call-1', toolName: 'edit_file', args: {} },
});

const finishChunk = () => ({
  type: 'finish',
  runId: 'run-a',
  payload: { stepResult: { reason: 'stop' } },
});

/**
 * Drives `processSubscribedThreadStream` with a scripted chunk list. An entry of
 * the form `{ __effect }` is not yielded — it runs between chunks, which is how
 * these tests simulate the session rebinding to another thread mid-run.
 */
async function processSubscribedChunks(
  session: Session<any>,
  chunks: any[],
  activeRunId = 'run-a',
  requestContext?: RequestContext,
) {
  const subscription = {
    stream: (async function* () {
      for (const chunk of chunks) {
        if (chunk.__effect) {
          await chunk.__effect();
          continue;
        }
        yield chunk;
      }
    })(),
    activeRunId: () => activeRunId,
    __getCurrentRunRequestContext: () => requestContext,
    abort: () => {},
    unsubscribe: () => {},
  };

  session.stream.attach({ subscription: subscription as any, key: 'test-agent:test-resource:thread-a' });
  await session.processSubscribedThreadStream(subscription as any);
}

describe('tool approvals resolve against the run that raised them', () => {
  it('approves on the run thread when the session switched thread mid-run', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('allow');
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    await processSubscribedChunks(session, [
      { type: 'start', runId: 'run-a' },
      { __effect: () => session.thread.set({ threadId: 'thread-b' }) },
      toolCallApprovalChunk(),
      finishChunk(),
    ]);

    // The session really did move on to another thread...
    expect(session.thread.getId()).toBe('thread-b');
    // ...but the approval is still routed to the thread that owns the run.
    expect(sendToolApproval).toHaveBeenCalledTimes(1);
    expect(sendToolApproval.mock.calls[0]?.[0].threadId).toBe('thread-a');
    expect(sendToolApproval.mock.calls[0]?.[0].approved).toBe(true);
  });

  it('preserves the run owner snapshot when approval resumes after an ownership transfer', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'owner-a' });
    const streamOptions = await session.machinery.buildStreamOptions({});
    const runRequestContext = streamOptions.requestContext as RequestContext;
    expect(runRequestContext.getRaw(THREAD_OWNER_ID_CONTEXT_KEY)).toBe('owner-a');

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('allow');
    vi.spyOn(agent, '__getSuspendedRunRequestContextValue').mockResolvedValue(undefined);
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    await processSubscribedChunks(
      session,
      [
        { type: 'start', runId: 'run-a' },
        {
          __effect: () =>
            session.thread.transferOwnership({
              toOwnerId: 'owner-b',
            }),
        },
        toolCallApprovalChunk(),
        finishChunk(),
      ],
      'run-a',
      runRequestContext,
    );

    const approvalContext = sendToolApproval.mock.calls[0]?.[0].requestContext?.get('controller') as
      | AgentControllerRequestContext
      | undefined;
    expect(approvalContext?.threadOwnerId).toBe('owner-a');
    await expect(session.thread.getOwner()).resolves.toBe('owner-b');
  });

  it('ignores a caller-supplied owner when a legacy approval has no persisted snapshot', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'legacy-owner-session', ownerId: 'owner-a' });
    const threadId = session.thread.getId()!;
    await session.thread.transferOwnership({ toOwnerId: 'owner-b' });

    vi.spyOn(agent, '__getSuspendedRunRequestContextValue').mockResolvedValue(undefined);
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({
      accepted: true,
      runId: 'legacy-run',
    });
    const callerContext = new RequestContext();
    callerContext.setRaw(THREAD_OWNER_ID_CONTEXT_KEY, 'spoofed-owner');
    callerContext.set('controller', { threadOwnerId: 'spoofed-owner' } as AgentControllerRequestContext);

    await session.approveToolCall({
      toolCallId: 'legacy-tool-call',
      runId: 'legacy-run',
      threadId,
      resourceId: session.identity.getResourceId(),
      agent,
      requestContext: callerContext,
    });

    const approvalRequestContext = sendToolApproval.mock.calls[0]?.[0].requestContext;
    const approvalContext = approvalRequestContext?.get('controller') as AgentControllerRequestContext | undefined;
    expect(approvalContext?.threadOwnerId).toBe('owner-b');
    expect(approvalRequestContext?.getRaw(THREAD_OWNER_ID_CONTEXT_KEY)).toBe('owner-b');
  });

  it('resolves a parked gate on the run thread after the session switched thread', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('ask');
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    let responded = false;
    session.subscribe(event => {
      if (event.type !== 'tool_approval_required' || responded) return;
      responded = true;
      // The user answers the dialog after navigating to a different thread.
      session.thread.set({ threadId: 'thread-b' });
      session.respondToToolApproval({ decision: 'approve', toolCallId: event.toolCallId });
    });

    await processSubscribedChunks(session, [{ type: 'start', runId: 'run-a' }, toolCallApprovalChunk(), finishChunk()]);

    expect(responded).toBe(true);
    expect(session.thread.getId()).toBe('thread-b');
    expect(sendToolApproval).toHaveBeenCalledTimes(1);
    expect(sendToolApproval.mock.calls[0]?.[0].threadId).toBe('thread-a');
    expect(sendToolApproval.mock.calls[0]?.[0].runId).toBe('run-a');
    expect(sendToolApproval.mock.calls[0]?.[0].toolCallId).toBe('tool-call-1');
    expect(sendToolApproval.mock.calls[0]?.[0].approved).toBe(true);
  });

  it('resolves a parked gate under the run resource after the session was re-scoped', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });
    const runResourceId = session.identity.getResourceId();

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('ask');
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    let responded = false;
    session.subscribe(event => {
      if (event.type !== 'tool_approval_required' || responded) return;
      responded = true;
      // The host re-scopes the session to another resource while the gate is
      // still parked. The production path tears the subscription down and resets
      // the run tracker, but does not abort the run, so the engine still has to
      // settle this call afterwards.
      void controller
        .setResourceId(session, { resourceId: 'resource-b' })
        .then(() => session.respondToToolApproval({ decision: 'approve', toolCallId: event.toolCallId }));
    });

    await processSubscribedChunks(session, [{ type: 'start', runId: 'run-a' }, toolCallApprovalChunk(), finishChunk()]);

    expect(responded).toBe(true);
    // The session really did move on to another resource...
    expect(session.identity.getResourceId()).toBe('resource-b');
    // ...but the approval is still filed under the resource that owns the run,
    // so the agent finds the suspended run and resumes its memory scope there.
    expect(sendToolApproval).toHaveBeenCalledTimes(1);
    expect(sendToolApproval.mock.calls[0]?.[0].resourceId).toBe(runResourceId);
    expect(sendToolApproval.mock.calls[0]?.[0].threadId).toBe('thread-a');
    expect(sendToolApproval.mock.calls[0]?.[0].memory).toEqual({
      thread: 'thread-a',
      resource: runResourceId,
    });
  });

  it('resolves a parked gate through the agent that owns the run after a mode switch', async () => {
    const { controller, buildAgent, planAgent } = createControllerWithPlanMode();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('ask');
    const buildApproval = vi
      .spyOn(buildAgent, 'sendToolApproval')
      .mockResolvedValue({ accepted: true, runId: 'run-a' });
    const planApproval = vi.spyOn(planAgent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    let responded = false;
    session.subscribe(event => {
      if (event.type !== 'tool_approval_required' || responded) return;
      responded = true;
      // A mode switch replaces `machinery.getAgent()` while the gate stays
      // parked, but only the agent holding this run's snapshot can reclaim it.
      void session.mode
        .switch({ modeId: 'plan' })
        .then(() => session.respondToToolApproval({ decision: 'approve', toolCallId: event.toolCallId }));
    });

    await processSubscribedChunks(session, [{ type: 'start', runId: 'run-a' }, toolCallApprovalChunk(), finishChunk()]);

    expect(responded).toBe(true);
    // The session really did move to the other mode...
    expect(session.mode.get()).toBe('plan');
    // ...but the approval went to the agent that owns the run.
    expect(buildApproval).toHaveBeenCalledTimes(1);
    expect(planApproval).not.toHaveBeenCalled();
  });

  it('settles a parked gate with the signal of the run that parked it', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('ask');
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    let parkedSignal: AbortSignal | undefined;
    let successorSignal: AbortSignal | undefined;
    let responded = false;
    session.subscribe(event => {
      if (event.type !== 'tool_approval_required' || responded) return;
      responded = true;
      // A successor run takes over the session's run tracker — minting a fresh
      // controller — while this run's gate is still parked.
      session.run.reset();
      successorSignal = session.run.ensureAbortController().signal;
      session.respondToToolApproval({ decision: 'approve', toolCallId: event.toolCallId });
    });

    await processSubscribedChunks(session, [
      { type: 'start', runId: 'run-a' },
      { __effect: () => void (parkedSignal = session.run.ensureAbortController().signal) },
      toolCallApprovalChunk(),
      finishChunk(),
    ]);

    expect(responded).toBe(true);
    expect(parkedSignal).toBeDefined();
    expect(successorSignal).toBeDefined();
    // The tracker really did hand out a different signal...
    expect(parkedSignal).not.toBe(successorSignal);
    // ...but the parked run is resumed with its own.
    expect(sendToolApproval).toHaveBeenCalledTimes(1);
    expect(sendToolApproval.mock.calls[0]?.[0].abortSignal).toBe(parkedSignal);
  });

  it('resumes a parked gate through the agent recorded on the run scope', async () => {
    const { controller, buildAgent, planAgent } = createControllerWithPlanMode();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });

    // The run scope is the ownership record the suspension/resume path reads. Seed
    // it with the plan agent while the session's current mode stays on the build
    // agent, so the two disagree and only the scope's record can win.
    const mastra = controller.getMastra();
    expect(mastra).toBeDefined();
    mastra!.__createRunScope('run-a').set(SUSPENDED_RUN_AGENT_KEY, planAgent);

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('ask');
    const buildApproval = vi
      .spyOn(buildAgent, 'sendToolApproval')
      .mockResolvedValue({ accepted: true, runId: 'run-a' });
    const planApproval = vi.spyOn(planAgent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    let responded = false;
    session.subscribe(event => {
      if (event.type !== 'tool_approval_required' || responded) return;
      responded = true;
      session.respondToToolApproval({ decision: 'approve', toolCallId: event.toolCallId });
    });

    await processSubscribedChunks(session, [{ type: 'start', runId: 'run-a' }, toolCallApprovalChunk(), finishChunk()]);

    expect(responded).toBe(true);
    // The run scope — not the session's current mode — decides the owning agent.
    expect(planApproval).toHaveBeenCalledTimes(1);
    expect(buildApproval).not.toHaveBeenCalled();
  });

  it('records the owning agent on the run scope when an approval gate is armed', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });

    const mastra = controller.getMastra();
    expect(mastra).toBeDefined();

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('ask');
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    let responded = false;
    session.subscribe(event => {
      if (event.type !== 'tool_approval_required' || responded) return;
      responded = true;
      session.respondToToolApproval({ decision: 'approve', toolCallId: event.toolCallId });
    });

    await processSubscribedChunks(session, [
      { type: 'start', runId: 'run-a' },
      // The scope exists before the gate arms, so the arm-time record has
      // somewhere to land.
      { __effect: () => void mastra!.__createRunScope('run-a') },
      toolCallApprovalChunk(),
      finishChunk(),
    ]);

    expect(responded).toBe(true);
    expect(sendToolApproval).toHaveBeenCalledTimes(1);
    // Approval-gated calls never emit `tool-call-suspended`, so the ownership
    // invariant must be recorded when the gate is armed — that is what a resume
    // reads back.
    expect(mastra!.__getRunScope('run-a')?.get(SUSPENDED_RUN_AGENT_KEY)).toBe(agent);
  });

  it('does not let a successor run cancel a parked continuation', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('ask');
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    let parkedSignal: AbortSignal | undefined;
    let successorSignal: AbortSignal | undefined;
    let responded = false;
    session.subscribe(event => {
      if (event.type !== 'tool_approval_required' || responded) return;
      responded = true;
      // A successor run takes over the session's tracker and is aborted. The
      // session has also moved to another thread, so the parked gate (owned by
      // thread-a) must neither block the response nor follow the successor's
      // abort signal.
      session.run.reset();
      successorSignal = session.run.ensureAbortController().signal;
      session.thread.set({ threadId: 'thread-b' });
      session.abort();
      session.respondToToolApproval({ decision: 'approve', toolCallId: event.toolCallId });
    });

    await processSubscribedChunks(session, [
      { type: 'start', runId: 'run-a' },
      { __effect: () => void (parkedSignal = session.run.ensureAbortController().signal) },
      toolCallApprovalChunk(),
      finishChunk(),
    ]);

    expect(responded).toBe(true);
    expect(parkedSignal).toBeDefined();
    expect(successorSignal).toBeDefined();
    // The successor's abort really fired...
    expect(successorSignal?.aborted).toBe(true);
    // ...yet the parked gate still resolves — approved, not cancelled — and keeps
    // its own signal.
    expect(sendToolApproval).toHaveBeenCalledTimes(1);
    expect(sendToolApproval.mock.calls[0]?.[0].approved).toBe(true);
    expect(sendToolApproval.mock.calls[0]?.[0].abortSignal).toBe(parkedSignal);
  });
});

describe('prompt-derived authority is scoped to the gate owner', () => {
  it('grants an always_allow_category to the gate thread, not the current one', async () => {
    const { controller } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.setCategoryResolver(() => 'execute');
    // The user is on thread B...
    session.thread.set({ threadId: 'thread-b' });

    // ...while a gate owned by thread A is parked, and the answer arrives here.
    void session.approval.arm({ toolName: 'execute_command', toolCallId: 'call-a', threadId: 'thread-a' });
    session.respondToToolApproval({ decision: 'always_allow_category', toolCallId: 'call-a' });

    // The grant belongs to the gate's thread...
    expect(session.hasCategoryGrant('execute', 'thread-a')).toBe(true);
    // ...and must not widen the thread the user is actually on.
    expect(session.hasCategoryGrant('execute')).toBe(false);
    expect(session.resolveToolApproval('execute_command')).toBe('ask');
  });

  it('keeps a thread-less grant session-wide', async () => {
    const { controller } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });

    // An embedder grant made without a thread context still applies everywhere.
    session.grantTool('read_file');

    expect(session.hasToolGrant('read_file')).toBe(true);
    expect(session.hasToolGrant('read_file', 'thread-b')).toBe(true);
    expect(session.resolveToolApproval('read_file', 'thread-b')).toBe('allow');
  });
});

describe('parked approval policy reconciliation', () => {
  const suspendedRun = {
    runs: [
      {
        runId: 'run-a',
        toolCalls: [{ toolCallId: 'call-a', toolName: 'execute_command', requiresApproval: true }],
      },
    ],
  } as any;

  it('retries a stored approval when the first policy dispatch fails', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });
    session.permissions.setForTool({ toolName: 'execute_command', policy: 'allow' });
    await session.applyToolPolicyToParkedApprovals();

    vi.spyOn(agent, 'listSuspendedRuns').mockResolvedValue(suspendedRun);
    const sendToolApproval = vi
      .spyOn(agent, 'sendToolApproval')
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValue({ accepted: true, runId: 'run-a' });

    await session.applyToolPolicyToParkedApprovals();
    await session.applyToolPolicyToParkedApprovals();

    expect(sendToolApproval).toHaveBeenCalledTimes(2);
  });

  it('does not apply another thread policy after suspended-run discovery', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });
    session.permissions.setForTool({ toolName: 'execute_command', policy: 'deny' });
    await session.applyToolPolicyToParkedApprovals();

    const discovery = Promise.withResolvers<typeof suspendedRun>();
    vi.spyOn(agent, 'listSuspendedRuns').mockReturnValue(discovery.promise);
    const approveToolCall = vi.spyOn(session, 'approveToolCall').mockResolvedValue(undefined);

    const recheck = session.applyToolPolicyToParkedApprovals();
    await vi.waitFor(() => expect(agent.listSuspendedRuns).toHaveBeenCalled());
    session.thread.set({ threadId: 'thread-b' });
    await session.state.set({
      permissionRules: { categories: {}, tools: { execute_command: 'allow' } },
    });
    discovery.resolve(suspendedRun);
    await recheck;

    expect(approveToolCall).not.toHaveBeenCalled();
  });

  it('stops processing stored approvals when the thread changes during a dispatch', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });
    session.permissions.setForTool({ toolName: 'execute_command', policy: 'allow' });
    await session.applyToolPolicyToParkedApprovals();

    vi.spyOn(agent, 'listSuspendedRuns').mockResolvedValue({
      runs: [
        {
          runId: 'run-a',
          toolCalls: [
            { toolCallId: 'call-a', toolName: 'execute_command', requiresApproval: true },
            { toolCallId: 'call-b', toolName: 'execute_command', requiresApproval: true },
          ],
        },
      ],
    } as any);
    const firstDispatch = Promise.withResolvers<void>();
    const approveToolCall = vi
      .spyOn(session, 'approveToolCall')
      .mockImplementationOnce(() => firstDispatch.promise)
      .mockResolvedValue(undefined);

    const recheck = session.applyToolPolicyToParkedApprovals();
    await vi.waitFor(() => expect(approveToolCall).toHaveBeenCalledTimes(1));
    session.thread.set({ threadId: 'thread-b' });
    await session.state.set({
      permissionRules: { categories: {}, tools: { execute_command: 'allow' } },
    });
    firstDispatch.resolve();
    await recheck;

    expect(approveToolCall).toHaveBeenCalledTimes(1);
  });

  it('continues reconciling later stored approvals after one dispatch fails', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });
    session.permissions.setForTool({ toolName: 'execute_command', policy: 'allow' });
    await session.applyToolPolicyToParkedApprovals();

    vi.spyOn(agent, 'listSuspendedRuns').mockResolvedValue({
      runs: [
        {
          runId: 'run-a',
          toolCalls: [
            { toolCallId: 'call-a', toolName: 'execute_command', requiresApproval: true },
            { toolCallId: 'call-b', toolName: 'execute_command', requiresApproval: true },
          ],
        },
      ],
    } as any);
    const sendToolApproval = vi
      .spyOn(agent, 'sendToolApproval')
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValue({ accepted: true, runId: 'run-a' });

    await session.applyToolPolicyToParkedApprovals();
    expect(sendToolApproval).toHaveBeenCalledTimes(2);

    await session.applyToolPolicyToParkedApprovals();
    expect(sendToolApproval).toHaveBeenCalledTimes(3);
  });
});

describe('tool approvals keep the run step budget', () => {
  // Regression: approve/decline resumed the run without maxSteps, so it fell back
  // to the agent's default (~5 steps) and ended mid-task as "complete".
  it.each([
    ['approve', (session: Session<any>) => session.approveToolCall({ toolCallId: 'tool-call-1', runId: 'run-a' })],
    ['decline', (session: Session<any>) => session.declineToolCall({ toolCallId: 'tool-call-1', runId: 'run-a' })],
  ])('forwards maxSteps when the user chooses %s', async (_decision, resolve) => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    await resolve(session);

    expect(sendToolApproval).toHaveBeenCalledTimes(1);
    expect(sendToolApproval.mock.calls[0]?.[0].streamOptions?.maxSteps).toBe(1000);
    expect(sendToolApproval.mock.calls[0]?.[0].streamOptions?.savePerStep).toBe(false);
  });
});

describe('a user message that interrupts a parked approval', () => {
  // Regression (#28342): a run reattached from storage has no request context of
  // its own, so the decline continuation that a new user message triggers ran
  // without the sender's `user`. Tenant credential resolution then failed with
  // "the request has no authenticated user" on every message.
  it('declines the gate with the sender request context', async () => {
    const { controller, agent } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    session.thread.set({ threadId: 'thread-a' });
    const resourceId = session.identity.getResourceId();

    vi.spyOn(session, 'resolveToolApproval').mockReturnValue('ask');
    vi.spyOn(session.thread, 'getById').mockResolvedValue({ id: 'thread-a', resourceId } as any);
    vi.spyOn(agent, 'sendSignal').mockReturnValue({
      accepted: Promise.resolve({ action: 'deliver', runId: 'run-a' }),
      persisted: Promise.resolve(),
      signal: {},
    } as any);
    const sendToolApproval = vi.spyOn(agent, 'sendToolApproval').mockResolvedValue({ accepted: true, runId: 'run-a' });

    const senderContext = new RequestContext();
    senderContext.set('user', { id: 'user-1', workosId: 'user-1' });

    let sent: Promise<unknown> | undefined;
    session.subscribe(event => {
      if (event.type !== 'tool_approval_required' || sent) return;
      sent = session.sendSignal({ content: 'do something else instead' }, { requestContext: senderContext }).accepted;
    });

    // A run reattached after a restart or reload: it has no request context.
    const chunks = [{ type: 'start', runId: 'run-a' }, toolCallApprovalChunk(), finishChunk()];
    const subscription = {
      stream: (async function* () {
        yield* chunks;
      })(),
      activeRunId: () => 'run-a',
      __getCurrentRunRequestContext: () => undefined,
      abort: () => {},
      unsubscribe: () => {},
    };
    session.stream.attach({
      subscription: subscription as any,
      agent,
      key: `${agent.id}:${resourceId}:thread-a`,
      resourceId,
      threadId: 'thread-a',
    });
    await session.processSubscribedThreadStream(subscription as any);
    await sent;

    expect(sendToolApproval).toHaveBeenCalledTimes(1);
    const call = sendToolApproval.mock.calls[0]?.[0];
    expect(call?.approved).toBe(false);
    expect(call?.declineContext?.reason).toBe('interrupted_by_user_message');
    expect(call?.requestContext?.get('user')).toEqual({ id: 'user-1', workosId: 'user-1' });
  });
});
