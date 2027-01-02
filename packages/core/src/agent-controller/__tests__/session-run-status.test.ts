import { convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../../agent';
import { LeasePubSub } from '../../agent/__tests__/thread-stream-test-utils';
import { createDurableAgent, createEventedAgent } from '../../agent/durable';
import { agentThreadStreamRuntime } from '../../agent/thread-stream-runtime';
import { InMemoryServerCache } from '../../cache';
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
  it('preserves blocking sends and recovers the requested run status after restart', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    let pubsub = new LeasePubSub();
    pubsub.retain = true;

    const createController = async () => {
      const agent = new Agent({
        id: 'run-status-agent',
        name: 'Run status agent',
        instructions: 'Reply when the work is complete.',
        memory,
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
    const runId = 'message-1';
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
    const result: void = await session.sendMessage({ content: 'Complete this work', runId });
    expect(defaultEvents).toContain('message_end');
    expect(defaultEvents).not.toContain('run_status');

    expect(result).toBeUndefined();
    expect(await session.thread.listMessages({ threadId: thread.id })).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: 'assistant' })]),
    );
    expect(liveStatuses.filter(status => status.runId === runId)).toEqual([
      { type: 'run_status', runId, status: 'running' },
      { type: 'run_status', runId, status: 'success' },
    ]);

    await session.sendMessage({ content: 'Complete another task' });
    await vi.waitFor(() => {
      expect(liveStatuses.at(-1)).toMatchObject({ status: 'success' });
      expect(liveStatuses.at(-1)?.runId).not.toBe(runId);
    });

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
  });

  it('emits a terminal failure with the caller-supplied run ID', async () => {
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
    const runId = 'failed-message';
    const statuses: Array<{ runId: string; status: string; failure?: unknown }> = [];
    session.subscribe(
      event => {
        if (event.type === 'run_status') statuses.push(event);
      },
      { withRunStatus: true },
    );

    await session.sendMessage({ content: 'Fail', runId });

    await vi.waitFor(() => expect(statuses.at(-1)).toMatchObject({ runId, status: 'failed' }));
    expect(JSON.stringify(statuses.at(-1)?.failure)).toContain('The model is overloaded, try again later');
  });

  it.each(['normal', 'durable', 'evented'])('distinguishes admission from persistence (%s)', async engine => {
    const durable = engine !== 'normal';
    const wrap = engine === 'evented' ? createEventedAgent : createDurableAgent;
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
    const mastra = new Mastra({
      agents: {
        agent: durable
          ? wrap({ agent, shouldPersistSnapshot: () => true, cache: new InMemoryServerCache(), pubsub })
          : agent,
      },
      storage,
      pubsub,
      logger: false,
      recovery: { durableAgents: 'auto' },
    });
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
    const runId = 'aborted-message';

    const observed: string[] = [];
    session.subscribe(
      e => {
        if (e.type === 'run_status' && e.runId === runId) observed.push(e.status);
      },
      { withRunStatus: true },
    );
    const sending = session.sendMessage({ content: 'Wait', runId }, { returnResult: true });
    await expect(sending.accepted).resolves.toMatchObject({ runId });
    expect(sending.persisted).toBeInstanceOf(Promise);
    await vi.waitFor(() => expect(started).toBe(true));
    await vi.waitFor(() => expect(observed).toEqual(['running']));

    const followUp = session.sendMessage({ content: 'One more thing', runId: 'follow-up' }, { returnResult: true });
    try {
      if (durable) await expect(sending.persisted).resolves.toBeUndefined();
      await expect(followUp.accepted).resolves.toMatchObject({ runId });
      await followUp;
      if (engine === 'evented') await expect(followUp.persisted).resolves.toBeUndefined();
      else await expect(followUp.persisted).rejects.toThrow('persistence could not be confirmed');
    } finally {
      await session.abort();
      await Promise.all([sending, followUp]);
    }

    if (!durable) await expect(sending.persisted).rejects.toThrow('persistence could not be confirmed');
    await vi.waitFor(() => expect(observed).toEqual(['running', 'aborted']));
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

    await session.sendMessage({ content: 'Ask me', runId: 'suspended-message' });
    await vi.waitFor(() => expect(toolCallId).toBe('name-question'));
    const runId = 'suspended-message';
    await vi.waitFor(() =>
      expect(statuses.filter(status => status.runId === runId).map(status => status.status)).toEqual([
        'running',
        'suspended',
      ]),
    );

    await session.respondToToolSuspension({ toolCallId: toolCallId!, resumeData: 'Ada' });

    await vi.waitFor(() => expect(statuses.at(-1)).toMatchObject({ runId, status: 'success' }));
    expect(statuses.filter(status => status.runId === runId).map(status => status.status)).toEqual([
      'running',
      'suspended',
      'running',
      'success',
    ]);
  });
});
