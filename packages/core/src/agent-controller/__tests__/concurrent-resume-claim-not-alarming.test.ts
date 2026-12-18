/**
 * Regression tests for #30462: two continuations answering a parked tool call
 * at the same moment (a person answering an approval while the board
 * auto-approves it) must resume the call once, and the one that loses must not
 * be reported as a failure.
 *
 * A lost claim (`AGENT_RESUME_ALREADY_CLAIMED`) is quiet only when another
 * continuation is known to have taken the call: storage no longer holds it and
 * the claim was not refused because recovery of a stale claim was skipped.
 * Without that evidence the loss is reported and the prompt stays answerable.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../../agent';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { MastraLanguageModelV2Mock } from '../../test-utils/llm-mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent } from '../types';

vi.setConfig({ testTimeout: 30_000 });

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function stream(chunks: unknown[]) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: 'stream-start', warnings: [] });
      controller.enqueue({ type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) });
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function toolCallStream(callIds: string[]) {
  return stream([
    ...callIds.map(toolCallId => ({
      type: 'tool-call',
      toolCallId,
      toolName: 'confirmAction',
      input: JSON.stringify({ action: `deploy ${toolCallId}` }),
      providerExecuted: false,
    })),
    { type: 'finish', finishReason: 'tool-calls', usage },
  ]);
}

function textStream(text = 'Deployed successfully.') {
  return stream([
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: text },
    { type: 'text-end', id: 'text-1' },
    { type: 'finish', finishReason: 'stop', usage },
  ]);
}

/**
 * A tool that parks itself the first time it runs and finishes when the call is
 * resumed, so a resumed call that runs again is visible in `executions`.
 */
async function createHarness(id: string, callIds = ['call-1']) {
  const executions: string[] = [];
  const confirmTool = createTool({
    id: 'confirm-action',
    description: 'Confirms an action with the user',
    inputSchema: z.object({ action: z.string() }),
    execute: async (input: { action: string }, context?: any) => {
      const resumeData = context?.resumeData ?? context?.agent?.resumeData ?? context?.workflow?.resumeData;
      if (resumeData) {
        executions.push(input.action);
        return { result: `Action "${input.action}" confirmed` };
      }
      const suspend = context?.suspend ?? context?.agent?.suspend;
      if (!suspend) throw new Error('suspend not available in context');
      await suspend({ action: input.action });
      return { result: `Action "${input.action}" confirmed` };
    },
  });

  let modelCalls = 0;
  const agent = new Agent({
    id: `${id}-agent`,
    name: `${id} agent`,
    instructions: 'You confirm actions.',
    model: new MastraLanguageModelV2Mock({
      doStream: async () => {
        modelCalls++;
        return { stream: modelCalls === 1 ? toolCallStream(callIds) : textStream() };
      },
    }),
    tools: { confirmAction: confirmTool },
  });

  const storage = new InMemoryStore();
  const mastra = new Mastra({ agents: { [`${id}-agent`]: agent }, logger: false, storage });
  const registeredAgent = mastra.getAgent(`${id}-agent`);
  const controller = new AgentController({
    workspace: createMockWorkspace(),
    id: `${id}-controller`,
    storage,
    modes: [{ id: 'default', name: 'Default', default: true, agent: registeredAgent }],
    initialState: { yolo: true } as any,
  });
  await controller.init();
  const session = await controller.createSession({ id: `${id}-session`, ownerId: 'owner-1' });
  await session.thread.create();

  const events: AgentControllerEvent[] = [];
  session.subscribe(event => {
    events.push(event);
  });

  return { session, agent: registeredAgent, events, executions };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

/** Run the message that parks `confirmAction`, and return the parked address of `toolCallId`. */
async function park(harness: Harness, toolCallId = 'call-1') {
  const { session, events } = harness;
  await session.sendMessage({ content: 'Deploy to production' });
  expect(events.filter(event => event.type === 'agent_end').map(event => event.reason)).toEqual(['suspended']);

  let address: ReturnType<typeof session.suspensions.resolveAddress>;
  await vi.waitFor(() => {
    address = session.suspensions.resolveAddress({ toolCallId });
    expect(address).toBeDefined();
  });
  return address!;
}

/** The agent's verdict that another resume claimed the run. */
function lostClaimError(details: Record<string, string> = {}) {
  return new MastraError({
    id: 'AGENT_RESUME_ALREADY_CLAIMED',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text: 'Agent "confirm" cannot resume run "run-1" because another resume of it already claimed it.',
    details,
  });
}

/** Make storage report which calls of the parked run the agent still holds. */
function storageHolds(harness: Harness, runId: string, toolCallIds: string[]) {
  return vi.spyOn(harness.agent, 'listSuspendedRuns').mockResolvedValue({
    runs: toolCallIds.length ? [{ runId, toolCalls: toolCallIds.map(toolCallId => ({ toolCallId })) }] : [],
  } as any);
}

const errorsSince = (events: AgentControllerEvent[], from: number) =>
  events.slice(from).filter(event => event.type === 'error');

describe('two continuations answering one parked tool call (#30462)', () => {
  it('Given one parked call, When two answers arrive together, Then the call resumes once and neither answer reports a failure', async () => {
    const harness = await createHarness('two-answers');
    const { session, agent, events, executions } = harness;
    await park(harness);
    const from = events.length;
    const sendStreamResume = vi.spyOn(agent, 'sendStreamResume');

    const answers = await Promise.allSettled([
      session.respondToToolSuspension({ toolCallId: 'call-1', resumeData: { confirmed: true } }),
      session.respondToToolSuspension({ toolCallId: 'call-1', resumeData: { confirmed: true } }),
    ]);

    expect(answers.map(answer => answer.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(sendStreamResume).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(events.slice(from).some(event => event.type === 'agent_end' && event.reason === 'complete')).toBe(true),
    );
    expect(executions).toEqual(['deploy call-1']);
    expect(errorsSince(events, from)).toEqual([]);
    expect(session.suspensions.hasPending()).toBe(false);
    expect(session.run.isRunning()).toBe(false);
  });

  it('Given two parked calls on one run, When both are answered together, Then neither answer is lost or reported as a failure', async () => {
    const harness = await createHarness('two-calls', ['call-1', 'call-2']);
    const { session, events, executions } = harness;
    await park(harness, 'call-1');
    // Both calls park in the same step.
    await vi.waitFor(() => expect(session.suspensions.resolveAddress({ toolCallId: 'call-2' })).toBeDefined());
    const from = events.length;

    const answers = await Promise.allSettled([
      session.respondToToolSuspension({ toolCallId: 'call-1', resumeData: { confirmed: true } }),
      session.respondToToolSuspension({ toolCallId: 'call-2', resumeData: { confirmed: true } }),
    ]);

    expect(answers.map(answer => answer.status)).toEqual(['fulfilled', 'fulfilled']);
    await vi.waitFor(() =>
      expect(events.slice(from).some(event => event.type === 'agent_end' && event.reason === 'complete')).toBe(true),
    );
    expect(errorsSince(events, from)).toEqual([]);
    expect([...executions].sort()).toEqual(['deploy call-1', 'deploy call-2']);
    expect(session.suspensions.hasPending()).toBe(false);
    expect(session.run.isRunning()).toBe(false);
  });

  it('Given a parked call, When its resume loses the claim to a continuation that took the call, Then the loss is not reported and the prompt is not restored', async () => {
    const harness = await createHarness('lost-claim');
    const { session, agent, events } = harness;
    const parked = await park(harness);
    const from = events.length;
    vi.spyOn(agent, 'sendStreamResume').mockRejectedValueOnce(lostClaimError());
    storageHolds(harness, parked.runId, []);

    await expect(
      session.respondToToolSuspension({ toolCallId: parked.toolCallId, resumeData: { confirmed: true } }),
    ).resolves.toBeUndefined();

    expect(errorsSince(events, from)).toEqual([]);
    expect(events.slice(from).some(event => event.type === 'agent_end')).toBe(false);
    expect(session.suspensions.has(parked)).toBe(false);
    expect(session.displayState.get().pendingSuspensions.size).toBe(0);
    expect(session.run.isRunning()).toBe(false);
  });

  it('Given a parked call, When its resume loses the claim but storage still holds the call, Then the loss is reported and the call stays answerable', async () => {
    const harness = await createHarness('lost-claim-held');
    const { session, agent, events, executions } = harness;
    const parked = await park(harness);
    const from = events.length;
    const resume = vi.spyOn(agent, 'sendStreamResume').mockRejectedValueOnce(lostClaimError());
    const stored = storageHolds(harness, parked.runId, [parked.toolCallId]);

    await session.respondToToolSuspension({ toolCallId: parked.toolCallId, resumeData: { confirmed: true } });

    expect(errorsSince(events, from).map(event => (event as any).error.id)).toEqual(['AGENT_RESUME_ALREADY_CLAIMED']);
    expect(session.suspensions.has(parked)).toBe(true);
    expect(session.displayState.get().pendingSuspensions.size).toBe(1);

    resume.mockRestore();
    stored.mockRestore();
    await session.respondToToolSuspension({ toolCallId: parked.toolCallId, resumeData: { confirmed: true } });
    await vi.waitFor(() => expect(executions).toEqual(['deploy call-1']));
  });

  it('Given a parked call, When its resume loses the claim and storage cannot say who holds the call, Then the loss is reported and the call stays answerable', async () => {
    const harness = await createHarness('lost-claim-unknown');
    const { session, agent, events } = harness;
    const parked = await park(harness);
    const from = events.length;
    vi.spyOn(agent, 'sendStreamResume').mockRejectedValueOnce(lostClaimError());
    vi.spyOn(agent, 'listSuspendedRuns').mockRejectedValue(new Error('storage unavailable'));

    await session.respondToToolSuspension({ toolCallId: parked.toolCallId, resumeData: { confirmed: true } });

    expect(errorsSince(events, from).map(event => (event as any).error.id)).toEqual(['AGENT_RESUME_ALREADY_CLAIMED']);
    expect(session.suspensions.has(parked)).toBe(true);
    expect(session.displayState.get().pendingSuspensions.size).toBe(1);
  });

  it('Given a parked call, When its resume is refused because recovery of a stale claim was skipped, Then the loss is reported and the call stays answerable', async () => {
    const harness = await createHarness('lost-claim-recovery-skipped');
    const { session, agent, events } = harness;
    const parked = await park(harness);
    const from = events.length;
    vi.spyOn(agent, 'sendStreamResume').mockRejectedValueOnce(
      lostClaimError({ reason: 'recovery-timeout', retryAt: new Date(0).toISOString() }),
    );
    // The stale claim leaves the run `running`, so storage no longer lists the call.
    storageHolds(harness, parked.runId, []);

    await session.respondToToolSuspension({ toolCallId: parked.toolCallId, resumeData: { confirmed: true } });

    expect(errorsSince(events, from).map(event => (event as any).error.id)).toEqual(['AGENT_RESUME_ALREADY_CLAIMED']);
    expect(session.suspensions.has(parked)).toBe(true);
    expect(session.displayState.get().pendingSuspensions.size).toBe(1);
  });

  it('Given two answers arriving together, When the winning resume later fails, Then that failure is reported once and the call stays answerable', async () => {
    const harness = await createHarness('winner-fails');
    const { session, agent, events, executions } = harness;
    const parked = await park(harness);
    const from = events.length;
    const held = Promise.withResolvers<void>();
    const resume = vi.spyOn(agent, 'sendStreamResume').mockImplementationOnce(async () => {
      await held.promise;
      throw new Error('resume failed');
    });

    const first = session.respondToToolSuspension({ toolCallId: parked.toolCallId, resumeData: { confirmed: true } });
    const second = session.respondToToolSuspension({ toolCallId: parked.toolCallId, resumeData: { confirmed: true } });
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    held.resolve();
    const answers = await Promise.allSettled([first, second]);

    expect(answers.map(answer => answer.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(errorsSince(events, from).map(event => (event as any).error.message)).toEqual(['resume failed']);
    expect(session.suspensions.has(parked)).toBe(true);
    expect(session.displayState.get().pendingSuspensions.size).toBe(1);
    expect(session.run.isRunning()).toBe(false);

    resume.mockRestore();
    await session.respondToToolSuspension({ toolCallId: parked.toolCallId, resumeData: { confirmed: true } });
    await vi.waitFor(() => expect(executions).toEqual(['deploy call-1']));
  });

  it('Given a parked call, When the resume fails for any other reason, Then the failure is still reported and the call is parked again', async () => {
    const harness = await createHarness('other-failure');
    const { session, agent, events } = harness;
    const parked = await park(harness);
    const from = events.length;
    vi.spyOn(agent, 'sendStreamResume').mockRejectedValueOnce(new Error('dispatch failed'));

    await session.respondToToolSuspension({ toolCallId: parked.toolCallId, resumeData: { confirmed: true } });

    expect(errorsSince(events, from).map(event => (event as any).error.message)).toEqual(['dispatch failed']);
    expect(session.suspensions.has(parked)).toBe(true);
  });
});
