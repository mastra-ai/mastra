import { convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../../agent';
import { LeasePubSub } from '../../agent/__tests__/thread-stream-test-utils';
import { agentThreadStreamRuntime } from '../../agent/thread-stream-runtime';
import { agentThreadStreamTopic } from '../../agent/thread-stream-topic';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { MastraLanguageModelV2Mock } from '../../test-utils/llm-mock';
import { askUserTool } from '../../tools/builtin/ask-user';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';

vi.setConfig({ testTimeout: 30_000 });

const reply = () =>
  new ReadableStream({
    start(controller) {
      controller.enqueue({ type: 'stream-start', warnings: [] });
      controller.enqueue({ type: 'response-metadata', id: 'response-1', modelId: 'mock', timestamp: new Date(0) });
      controller.enqueue({ type: 'text-start', id: 'text-1' });
      controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Done' });
      controller.enqueue({ type: 'text-end', id: 'text-1' });
      controller.enqueue({
        type: 'finish',
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
      controller.close();
    },
  });

describe('AgentController durable run status', () => {
  it('preserves blocking sends and recovers the admitted run status after restart', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    let pubsub = new LeasePubSub();
    pubsub.retain = true;

    let requireTenant = false;
    const createController = async () => {
      const agent = new Agent({
        id: 'run-status-agent',
        name: 'Run status agent',
        instructions: 'Reply when the work is complete.',
        memory: ({ requestContext }) => {
          if (requireTenant && !requestContext.get('tenant')) throw new Error('Missing tenant in memory factory');
          return memory;
        },
        model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: reply() }) }),
      });
      const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
      const registeredAgent = mastra.getAgent('agent');
      const controller = new AgentController({
        id: 'run-status-controller',
        agent: registeredAgent,
        pubsub,
        storage,
        workspace: createMockWorkspace(),
        modes: [{ id: 'default', name: 'Default', default: true, agent: registeredAgent }],
        initialState: { yolo: true } as any,
      });
      await controller.init();
      return controller;
    };

    const controller = await createController();
    const session = await controller.createSession({ id: 'run-status-session', ownerId: 'owner-1' });
    const thread = await session.thread.create({ id: 'run-status-thread' });
    const signalId = 'message-1';
    const liveStatuses: Array<{ runId: string; status: string; failure?: unknown }> = [];
    session.subscribe(
      event => {
        if (event.type === 'run_status') liveStatuses.push(event);
      },
      { withRunStatus: true },
    );

    const defaultEvents: string[] = [];
    session.subscribe(event => {
      defaultEvents.push(event.type);
    });
    const result: void = await session.sendMessage({ content: 'Complete this work', signalId });
    expect(defaultEvents).toContain('message_end');
    expect(defaultEvents).not.toContain('run_status');

    expect(result).toBeUndefined();
    expect(await session.thread.listMessages({ threadId: thread.id })).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: 'assistant' })]),
    );
    const completedStatus = await session.getRunStatus({ signalId });
    expect(completedStatus).toEqual({
      runId: expect.any(String),
      status: 'success',
    });
    const runId = completedStatus!.runId;
    expect(liveStatuses.filter(status => status.runId === runId)).toEqual([
      { type: 'run_status', runId, status: 'running' },
      { type: 'run_status', runId, status: 'success' },
    ]);

    const publish = pubsub.publish.bind(pubsub);
    let rejectedWrites = 0;
    const fault = vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event) => {
      if (event.data?.type === 'user-message-admitted') {
        rejectedWrites++;
        throw new Error('Admission journal unavailable');
      }
      await publish(topic, event);
    });
    try {
      const defaultResult: void = await session.sendMessage({ content: 'Complete another task', signalId: 'fault-id' });
      expect(defaultResult).toBeUndefined();
      expect(rejectedWrites).toBeGreaterThan(0);
      await vi.waitFor(() => {
        expect(liveStatuses.at(-1)).toMatchObject({ status: 'success' });
        expect(liveStatuses.at(-1)?.runId).not.toBe(runId);
      });
    } finally {
      fault.mockRestore();
    }

    session.thread.detachFromCurrent();
    await controller.destroy();
    pubsub = pubsub.restart();
    agentThreadStreamRuntime.resetForTests();

    const restartedController = await createController();
    const restartedSession = await restartedController.createSession({
      id: 'run-status-session-restarted',
      ownerId: 'owner-1',
      createInitialThread: false,
    });
    const replayedStatuses: Array<{ runId: string; status: string; failure?: unknown }> = [];
    restartedSession.subscribe(
      event => {
        if (event.type === 'run_status') replayedStatuses.push(event);
      },
      { withRunStatus: true },
    );
    await restartedSession.thread.switch({ threadId: thread.id });

    await vi.waitFor(() =>
      expect(replayedStatuses).toContainEqual({
        type: 'run_status',
        runId,
        status: 'success',
      }),
    );

    const leaseReads = vi.spyOn(pubsub, 'getLeaseOwner');
    pubsub.delayBacklog = true;
    await expect.soft(restartedSession.getRunStatus({ runId })).resolves.toEqual({
      runId,
      status: 'success',
    });
    expect(leaseReads).not.toHaveBeenCalled();
    leaseReads.mockRestore();
    pubsub.delayBacklog = false;
    requireTenant = true;
    await expect(restartedSession.getRunStatus({ signalId: 'fault-id' })).resolves.toEqual({
      runId: liveStatuses.at(-1)?.runId,
      status: 'success',
    });
    await expect(restartedSession.getRunStatus({ signalId })).resolves.toEqual({
      runId,
      status: 'success',
    });
  });

  it('retrieves a terminal failure by caller-supplied signal id after the blocking send completes', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const pubsub = new LeasePubSub();
    pubsub.retain = true;
    const agent = new Agent({
      id: 'failing-run-status-agent',
      name: 'Failing run status agent',
      instructions: 'Fail this request.',
      memory,
      model: new MastraLanguageModelV2Mock({
        doStream: async () => {
          throw new Error('The model is overloaded, try again later');
        },
      }),
    });
    const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const registeredAgent = mastra.getAgent('agent');
    const controller = new AgentController({
      id: 'failing-run-status-controller',
      agent: registeredAgent,
      pubsub,
      storage,
      workspace: createMockWorkspace(),
      modes: [{ id: 'default', name: 'Default', default: true, agent: registeredAgent }],
      initialState: { yolo: true } as any,
    });
    await controller.init();
    const session = await controller.createSession({ id: 'failing-run-status-session', ownerId: 'owner-1' });
    await session.thread.create({ id: 'failing-run-status-thread' });
    const signalId = 'failed-message';
    const statuses: Array<{ runId: string; status: string; failure?: unknown }> = [];
    session.subscribe(
      event => {
        if (event.type === 'run_status') statuses.push(event);
      },
      { withRunStatus: true },
    );

    await session.sendMessage({ content: 'Fail', signalId });

    const status = await session.getRunStatus({ signalId });
    expect(status).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(status?.failure)).toContain('The model is overloaded, try again later');
    expect(statuses.at(-1)).toMatchObject({ runId: status?.runId, status: 'failed' });
    expect(JSON.stringify(statuses.at(-1)?.failure)).toContain('The model is overloaded, try again later');
  });

  it('reports running and then aborted for the same run', async () => {
    const storage = new InMemoryStore();
    const pubsub = new LeasePubSub();
    pubsub.retain = true;
    let started = false;
    const agent = new Agent({
      id: 'aborted-run-status-agent',
      name: 'Aborted run status agent',
      instructions: 'Wait until stopped.',
      memory: new MockMemory({ storage }),
      model: new MastraLanguageModelV2Mock({
        doStream: async ({ abortSignal }) => {
          started = true;
          await new Promise<void>(resolve => {
            if (abortSignal?.aborted) return resolve();
            abortSignal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { stream: reply() };
        },
      }),
    });
    const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const registeredAgent = mastra.getAgent('agent');
    const controller = new AgentController({
      id: 'aborted-run-status-controller',
      agent: registeredAgent,
      pubsub,
      storage,
      workspace: createMockWorkspace(),
      modes: [{ id: 'default', name: 'Default', default: true, agent: registeredAgent }],
      initialState: { yolo: true } as any,
    });
    await controller.init();
    const session = await controller.createSession({ id: 'aborted-run-status-session', ownerId: 'owner-1' });
    await session.thread.create({ id: 'aborted-run-status-thread' });
    const signalId = 'aborted-message';

    const sending = session.sendMessage({ content: 'Wait', signalId });
    await vi.waitFor(() => expect(started).toBe(true));
    await vi.waitFor(async () => expect(await session.getRunStatus({ signalId })).toMatchObject({ status: 'running' }));
    const running = await session.getRunStatus({ signalId });

    const followUp = session.sendMessage({ content: 'One more thing', signalId: 'follow-up' });
    try {
      await vi.waitFor(async () => expect(await session.getRunStatus({ signalId: 'follow-up' })).toEqual(running));
    } finally {
      await session.abort();
      await Promise.all([sending, followUp]);
    }

    await vi.waitFor(async () =>
      expect(await session.getRunStatus({ runId: running!.runId })).toEqual({
        runId: running!.runId,
        status: 'aborted',
      }),
    );
  });

  it('reports suspension and the later terminal outcome under one run id', async () => {
    const storage = new InMemoryStore();
    const pubsub = new LeasePubSub();
    pubsub.retain = true;
    let modelCalls = 0;
    const agent = new Agent({
      id: 'suspended-run-status-agent',
      name: 'Suspended run status agent',
      instructions: 'Ask for a name, then reply.',
      memory: new MockMemory({ storage }),
      tools: { ask_user: askUserTool },
      model: new MastraLanguageModelV2Mock({
        doStream: async () => {
          modelCalls++;
          if (modelCalls === 1) {
            return {
              stream: convertArrayToReadableStream([
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'name-question',
                  toolName: 'ask_user',
                  input: JSON.stringify({ question: 'What is your name?' }),
                  providerExecuted: false,
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                },
              ]),
            };
          }
          return { stream: reply() };
        },
      }),
    });
    const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const registeredAgent = mastra.getAgent('agent');
    const controller = new AgentController({
      id: 'suspended-run-status-controller',
      agent: registeredAgent,
      pubsub,
      storage,
      workspace: createMockWorkspace(),
      modes: [{ id: 'default', name: 'Default', default: true, agent: registeredAgent }],
      initialState: { yolo: true } as any,
    });
    await controller.init();
    const session = await controller.createSession({ id: 'suspended-run-status-session', ownerId: 'owner-1' });
    await session.thread.create({ id: 'suspended-run-status-thread' });
    let toolCallId: string | undefined;
    const statuses: Array<{ runId: string; status: string }> = [];
    session.subscribe(
      event => {
        if (event.type === 'tool_suspended') toolCallId = event.toolCallId;
        if (event.type === 'run_status') statuses.push(event);
      },
      { withRunStatus: true },
    );

    await session.sendMessage({ content: 'Ask me', signalId: 'suspended-message' });
    await vi.waitFor(() => expect(toolCallId).toBe('name-question'));
    const suspendedStatus = await session.getRunStatus({ signalId: 'suspended-message' });
    expect(suspendedStatus).toEqual({
      runId: expect.any(String),
      status: 'suspended',
    });
    const runId = suspendedStatus!.runId;
    await vi.waitFor(() =>
      expect(statuses.filter(status => status.runId === runId).map(status => status.status)).toEqual([
        'running',
        'suspended',
      ]),
    );

    await session.respondToToolSuspension({ toolCallId: toolCallId!, resumeData: 'Ada' });

    await vi.waitFor(async () =>
      expect(await session.getRunStatus({ signalId: 'suspended-message' })).toEqual({
        runId,
        status: 'success',
      }),
    );
    expect(statuses.filter(status => status.runId === runId).map(status => status.status)).toEqual([
      'running',
      'suspended',
      'running',
      'success',
    ]);
  });

  it.each(['old', 'new'])('preserves parked status until confirmed resume on %s stream', async streamId => {
    const storage = new InMemoryStore();
    const pubsub = new LeasePubSub();
    pubsub.retain = true;
    const agent = new Agent({
      id: 'interrupted-run-status-agent',
      name: 'Interrupted run status agent',
      instructions: 'Reply.',
      memory: new MockMemory({ storage }),
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: reply() }) }),
    });
    const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const registeredAgent = mastra.getAgent('agent');
    const controller = new AgentController({
      id: 'interrupted-run-status-controller',
      agent: registeredAgent,
      pubsub,
      storage,
      workspace: createMockWorkspace(),
      modes: [{ id: 'default', name: 'Default', default: true, agent: registeredAgent }],
      initialState: { yolo: true } as any,
    });
    await controller.init();
    const session = await controller.createSession({ id: 'interrupted-run-status-session', ownerId: 'owner-1' });
    const thread = await session.thread.create({ id: 'interrupted-run-status-thread' });
    const runId = 'interrupted-run';
    const topic = agentThreadStreamTopic(session.identity.getResourceId(), thread.id);
    const publish = (data: Record<string, unknown>) =>
      pubsub.publish(topic, { type: 'agent.thread-stream', runId, data: { ...data, runId } });

    await publish({ type: 'run-registered', streamId: 'old', streamSeq: 1, generation: 1 });
    await publish({ type: 'run-completed', streamId: 'old', status: 'suspended', persisted: true });
    const parked = { runId, status: 'suspended' };
    await expect(session.getRunStatus({ runId })).resolves.toEqual(parked);
    pubsub.owners.set([session.identity.getResourceId(), thread.id].join('\u0000'), runId);
    await publish({ type: 'run-registered', streamId: 'retry', streamSeq: 2, discardable: true });
    await expect.soft(session.getRunStatus({ runId })).resolves.toEqual(parked);
    await publish({ type: 'run-discarded', streamId: 'retry' });
    await expect.soft(session.getRunStatus({ runId })).resolves.toEqual(parked);
    await publish({ type: 'run-registered', streamId, streamSeq: 3, generation: 2 });
    await expect(session.getRunStatus({ runId })).resolves.toEqual({ runId, status: 'running' });
  });

  it('reports interrupted handoff and the recovered terminal outcome under one run id', async () => {
    const storage = new InMemoryStore();
    const pubsub = new LeasePubSub();
    pubsub.retain = true;
    const agent = new Agent({
      id: 'interrupted-run-status-agent',
      name: 'Interrupted run status agent',
      instructions: 'Reply.',
      memory: new MockMemory({ storage }),
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: reply() }) }),
    });
    const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const registeredAgent = mastra.getAgent('agent');
    const controller = new AgentController({
      id: 'interrupted-run-status-controller',
      agent: registeredAgent,
      pubsub,
      storage,
      workspace: createMockWorkspace(),
      modes: [{ id: 'default', name: 'Default', default: true, agent: registeredAgent }],
      initialState: { yolo: true } as any,
    });
    await controller.init();
    const session = await controller.createSession({ id: 'interrupted-run-status-session', ownerId: 'owner-1' });
    const thread = await session.thread.create({ id: 'interrupted-run-status-thread' });
    const runId = 'interrupted-run';
    const topic = agentThreadStreamTopic(session.identity.getResourceId(), thread.id);
    const publish = (data: Record<string, unknown>) =>
      pubsub.publish(topic, { type: 'agent.thread-stream', runId, data: { ...data, runId } });

    await publish({ type: 'run-registered', streamId: 'old', streamSeq: 1, generation: 1 });
    await publish({ type: 'run-completed', streamId: 'old', status: 'interrupted', persisted: false });

    await expect(session.getRunStatus({ runId })).resolves.toEqual({ runId, status: 'interrupted' });

    await publish({ type: 'run-registered', streamId: 'new', streamSeq: 2, generation: 2, supersedes: true });
    await publish({ type: 'run-completed', streamId: 'new', status: 'success', persisted: true });

    await expect(session.getRunStatus({ runId })).resolves.toEqual({ runId, status: 'success' });
  });

  it('validates lookup identity and returns undefined for an unknown run', async () => {
    const storage = new InMemoryStore();
    const pubsub = new LeasePubSub();
    pubsub.retain = true;
    const agent = new Agent({
      id: 'lookup-validation-agent',
      name: 'Lookup validation agent',
      instructions: 'Reply.',
      memory: new MockMemory({ storage }),
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: reply() }) }),
    });
    const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const registeredAgent = mastra.getAgent('agent');
    const controller = new AgentController({
      id: 'lookup-validation-controller',
      agent: registeredAgent,
      pubsub,
      storage,
      workspace: createMockWorkspace(),
      modes: [{ id: 'default', name: 'Default', default: true, agent: registeredAgent }],
      initialState: { yolo: true } as any,
    });
    await controller.init();
    const session = await controller.createSession({ id: 'lookup-validation-session', ownerId: 'owner-1' });
    await session.thread.create({ id: 'lookup-validation-thread' });

    // @ts-expect-error Exactly one lookup identity is required.
    await expect(session.getRunStatus({})).rejects.toThrow('Provide exactly one of runId or signalId');
    // @ts-expect-error Lookup identities are mutually exclusive.
    await expect(session.getRunStatus({ runId: 'run', signalId: 'signal' })).rejects.toThrow(
      'Provide exactly one of runId or signalId',
    );
    await expect(session.getRunStatus({ runId: 'unknown-run' })).resolves.toBeUndefined();
  });
});
