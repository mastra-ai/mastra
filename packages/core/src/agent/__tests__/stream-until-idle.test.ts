import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildContinuationOpts,
  releaseContinuationToolCallIds,
  resolveScope,
} from '../../loop/shared/stream-until-idle-helpers';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory';
import {
  MASTRA_CONTINUATION_TOOL_CALL_IDS_KEY,
  MASTRA_RESOURCE_ID_KEY,
  MASTRA_THREAD_ID_KEY,
  RequestContext,
} from '../../request-context';
import { MockStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';
import { createEventedAgent } from '../durable/create-evented-agent';
import { resolveAgentScopes } from '../scopes';

/**
 * Helper: build a mock model whose streaming response is controlled by the
 * caller. Each call to stream() pulls the next scripted response.
 */
function makeScriptedModel(scripts: Array<(abortSignal?: AbortSignal) => ReadableStream<any>>) {
  let calls = 0;
  const model = new MockLanguageModelV2({
    doGenerate: async () => {
      throw new Error('doGenerate not used in these tests');
    },
    doStream: async ({ abortSignal }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: scripts[calls++]!(abortSignal),
    }),
  });
  return { model, getCallCount: () => calls };
}

function textResponse(text: string) {
  return () =>
    convertArrayToReadableStream([
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: text },
      { type: 'text-end', id: 't' },
      {
        type: 'finish',
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
    ]);
}

function abortableTextResponse(text: string, tail: string) {
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => {
    markStarted = resolve;
  });
  let aborted = false;

  return {
    started,
    wasAborted: () => aborted,
    response: (abortSignal?: AbortSignal) =>
      new ReadableStream<any>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({ type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) });
          controller.enqueue({ type: 'text-start', id: 't' });
          controller.enqueue({ type: 'text-delta', id: 't', delta: text });
          markStarted();

          abortSignal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              controller.close();
            },
            { once: true },
          );

          setTimeout(() => {
            if (abortSignal?.aborted) return;
            controller.enqueue({ type: 'text-delta', id: 't', delta: tail });
            controller.enqueue({ type: 'text-end', id: 't' });
            controller.enqueue({
              type: 'finish',
              finishReason: 'stop',
              usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
            });
            controller.close();
          }, 500);
        },
      }),
  };
}

function toolCallResponse(toolName: string) {
  return () =>
    convertArrayToReadableStream([
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
      { type: 'tool-call', toolCallId: 'approval', toolName, input: '{}' },
      {
        type: 'finish',
        finishReason: 'tool-calls',
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
    ]);
}

async function drain(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader();
  const chunks: any[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
}

function publishTaskEvent(mastra: Mastra, agentId: string, threadId: string, type: 'task.running' | 'task.completed') {
  return (mastra.backgroundTaskManager as any).publishLifecycleEvent(type, {
    id: `${agentId}-task`,
    toolName: 'dummy',
    toolCallId: `${agentId}-task`,
    runId: 'background-run',
    agentId,
    threadId,
    resourceId: 'user-1',
    status: type.split('.')[1],
    result: {},
    retryCount: 0,
    maxRetries: 0,
    timeoutMs: 1000,
    createdAt: new Date(),
    args: {},
  });
}

const textDeltas = (chunks: any[]) =>
  chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text);

describe('Agent.streamUntilIdle', () => {
  const storage = new MockStore();

  it('passes completion directives as execution-only system context', () => {
    const options = buildContinuationOpts({}, undefined, [
      {
        type: 'background-task-completed',
        payload: { taskId: 'task-1', toolCallId: 'call-1', toolName: 'view' },
      },
    ]);

    expect(options.context).toEqual([
      {
        role: 'system',
        content:
          'IMPORTANT: These tool calls ran as background tasks. Their authoritative results may now look like ordinary tool results after reconciliation; do not reinterpret them as foreground calls. IMPORTANT: The following tool-call IDs completed successfully: call-1 (view), background task task-1. Their results are now in the conversation. Do not call the same tool again — the result is already available.',
      },
    ]);
    expect(options.requestContext.get(MASTRA_CONTINUATION_TOOL_CALL_IDS_KEY)).toEqual(['call-1']);
  });

  it('shares the caller request context with continuations', () => {
    const requestContext = new RequestContext();
    const options = buildContinuationOpts({ requestContext }, undefined, [
      { type: 'background-task-completed', payload: { taskId: 'task-1', toolCallId: 'call-1', toolName: 'view' } },
    ]);
    expect(options.requestContext).toBe(requestContext);
    expect(requestContext.get(MASTRA_CONTINUATION_TOOL_CALL_IDS_KEY)).toEqual(['call-1']);
  });

  it('keeps overlapping continuation IDs isolated on a shared request context', () => {
    const requestContext = new RequestContext();
    const first = buildContinuationOpts({ requestContext }, undefined, [
      { type: 'background-task-completed', payload: { taskId: 'task-1', toolCallId: 'call-1', toolName: 'view' } },
    ]);
    buildContinuationOpts({ requestContext }, undefined, [
      { type: 'background-task-completed', payload: { taskId: 'task-2', toolCallId: 'call-2', toolName: 'view' } },
    ]);
    expect(requestContext.get(MASTRA_CONTINUATION_TOOL_CALL_IDS_KEY)).toEqual(['call-1', 'call-2']);
    releaseContinuationToolCallIds(requestContext, first.continuationToolCallIds);
    expect(requestContext.get(MASTRA_CONTINUATION_TOOL_CALL_IDS_KEY)).toEqual(['call-2']);
    releaseContinuationToolCallIds(requestContext, ['call-2']);
    expect(requestContext.has(MASTRA_CONTINUATION_TOOL_CALL_IDS_KEY)).toBe(false);
  });

  let mastra: Mastra;

  beforeEach(async () => {
    mastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
    });
    // Wire up the workflow event processor's pubsub subscriptions.
    await mastra.startEventEngine();
  });

  afterEach(async () => {
    await mastra.backgroundTaskManager?.shutdown();
    await mastra.stopEventEngine();
    const bgStore = await storage.getStore('backgroundTasks');
    await bgStore?.dangerouslyClearAll();
    // Run IDs restart in every test, so a durable run's claim left behind must not collide with the next test's.
    const workflowsStore = await storage.getStore('workflows');
    await workflowsStore?.dangerouslyClearAll();
  });

  it('falls through to a plain stream when no bg manager or memory is configured', async () => {
    // Build a Mastra without background tasks enabled — no manager exists.
    const plainMastra = new Mastra({ logger: false, storage, backgroundTasks: { enabled: false } });
    expect(plainMastra.backgroundTaskManager).toBeUndefined();

    const { model } = makeScriptedModel([textResponse('plain')]);
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'test',
      model,
    });
    plainMastra.addAgent(agent, 'a');

    const result = await agent.streamUntilIdle('hi');
    const chunks = await drain(result.fullStream as ReadableStream<any>);

    // We got chunks from a single turn (no continuation because no memory).
    const textChunks = chunks.filter(c => c?.type?.includes('text')).length;
    expect(textChunks).toBeGreaterThan(0);
  });

  it('closes after the initial turn when no background tasks were dispatched', async () => {
    const memory = new MockMemory();
    const { model, getCallCount } = makeScriptedModel([textResponse('hello')]);

    const agent = new Agent({
      id: 'a1',
      name: 'a1',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'a1');

    const result = await agent.streamUntilIdle('hi', {
      memory: { thread: 'thread-1', resource: 'user-1' },
    });
    await drain(result.fullStream as ReadableStream<any>);

    // Only the initial turn ran — one LLM call, no continuations.
    expect(getCallCount()).toBe(1);
  });

  it('does not recurse when untilIdle comes from static defaultOptions (no bg manager)', async () => {
    const plainMastra = new Mastra({ logger: false, storage, backgroundTasks: { enabled: false } });
    const { model, getCallCount } = makeScriptedModel([textResponse('ok')]);
    const agent = new Agent({ id: 'd1', name: 'd1', instructions: 'test', model, defaultOptions: { untilIdle: true } });
    plainMastra.addAgent(agent, 'd1');

    const result = await agent.stream('hi');
    const chunks = await drain(result.fullStream as ReadableStream<any>);

    expect(chunks.some(c => c?.type === 'error')).toBe(false);
    expect(getCallCount()).toBe(1);
  });

  it('does not recurse when untilIdle comes from dynamic defaultOptions with memory and a bg manager', async () => {
    const memory = new MockMemory();
    const { model, getCallCount } = makeScriptedModel([textResponse('ok')]);
    let defaultsRead = 0;
    const agent = new Agent({
      id: 'd2',
      name: 'd2',
      instructions: 'test',
      model,
      memory,
      defaultOptions: () => {
        if (++defaultsRead > 20) throw new Error('untilIdle recursively re-entered defaultOptions');
        return { untilIdle: true };
      },
    });
    mastra.addAgent(agent, 'd2');

    const result = await agent.stream('hi', { memory: { thread: 'thread-d2', resource: 'user-1' } });
    await drain(result.fullStream as ReadableStream<any>);

    expect(getCallCount()).toBe(1);
    expect(defaultsRead).toBeLessThan(5);
  });

  it.each(['stream({ untilIdle })', 'streamUntilIdle()'] as const)(
    '%s watches the thread named by the default request context',
    async call => {
      const memory = new MockMemory();
      const { model, getCallCount } = makeScriptedModel([
        textResponse('first response'),
        textResponse('continuation response'),
      ]);
      const id = call === 'streamUntilIdle()' ? 'default-context-wrapper' : 'default-context-option';
      const threadId = `${id}-thread`;
      const agent = new Agent({
        id,
        name: id,
        instructions: 'test',
        model,
        memory,
        defaultOptions: {
          requestContext: new RequestContext([
            [MASTRA_THREAD_ID_KEY, threadId],
            [MASTRA_RESOURCE_ID_KEY, 'user-1'],
          ]),
        },
      });
      mastra.addAgent(agent, id);

      const publishEvent = (type: string) =>
        (mastra.backgroundTaskManager as any).publishLifecycleEvent(type, {
          id: `${id}-task`,
          toolName: 'dummy',
          toolCallId: `${id}-task`,
          runId: 'background-run',
          agentId: id,
          threadId,
          resourceId: 'user-1',
          status: type.split('.')[1],
          result: {},
          retryCount: 0,
          maxRetries: 0,
          timeoutMs: 1000,
          createdAt: new Date(),
          args: {},
        });

      const result =
        call === 'streamUntilIdle()'
          ? await agent.streamUntilIdle('hi')
          : await agent.stream('hi', { untilIdle: true });
      await publishEvent('task.running');
      await new Promise(r => setTimeout(r, 50));
      await publishEvent('task.completed');
      const chunks = await drain(result.fullStream as ReadableStream<any>);

      expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).toEqual([
        'first response',
        'continuation response',
      ]);
      expect(getCallCount()).toBe(2);
    },
  );

  it.each([
    ['regular', 'stream({ untilIdle })'],
    ['regular', 'streamUntilIdle()'],
    ['durable', 'stream({ untilIdle })'],
    ['durable', 'streamUntilIdle()'],
    ['evented', 'stream({ untilIdle })'],
    ['evented', 'streamUntilIdle()'],
  ] as const)('%s agent %s continuations use the current defaultOptions', async (engine, call) => {
    let version = 'v1';
    const { model } = makeScriptedModel([textResponse('first response'), textResponse('continuation response')]);
    const id = `fresh-defaults-${engine}-${call === 'streamUntilIdle()' ? 'wrapper' : 'option'}`;
    const threadId = `${id}-thread`;
    const base = new Agent({
      id,
      name: id,
      instructions: 'test',
      model,
      memory: new MockMemory(),
      defaultOptions: () => ({ instructions: `instructions-${version}` }),
    });
    // Durable wrappers narrow stream()'s result type; every engine is driven through the Agent API here.
    const agent = (
      engine === 'durable'
        ? createDurableAgent({ agent: base })
        : engine === 'evented'
          ? createEventedAgent({ agent: base })
          : base
    ) as Agent;
    mastra.addAgent(agent, id);

    const publishEvent = (type: string) =>
      (mastra.backgroundTaskManager as any).publishLifecycleEvent(type, {
        id: `${id}-task`,
        toolName: 'dummy',
        toolCallId: `${id}-task`,
        runId: 'background-run',
        agentId: id,
        threadId,
        resourceId: 'user-1',
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    const memoryOptions = { thread: threadId, resource: 'user-1' };
    const result =
      call === 'streamUntilIdle()'
        ? await agent.streamUntilIdle('hi', { memory: memoryOptions })
        : await agent.stream('hi', { memory: memoryOptions, untilIdle: true });
    await publishEvent('task.running');
    version = 'v2';
    await new Promise(r => setTimeout(r, 50));
    await publishEvent('task.completed');
    await drain(result.fullStream as ReadableStream<any>);

    const systemPrompts = model.doStreamCalls.map(callOptions =>
      callOptions.prompt
        .filter(message => message.role === 'system')
        .map(message => message.content)
        .join('\n'),
    );
    expect(systemPrompts).toHaveLength(2);
    expect(systemPrompts[0]).toContain('instructions-v1');
    expect(systemPrompts[1]).toContain('instructions-v2');
    expect(systemPrompts[1]).not.toContain('instructions-v1');
  });

  it.each(['stream({ untilIdle })', 'streamUntilIdle()'] as const)(
    '%s stops when the default abort signal aborts',
    async call => {
      const controller = new AbortController();
      const { model, getCallCount } = makeScriptedModel([
        textResponse('first response'),
        textResponse('continuation response'),
      ]);
      const id = call === 'streamUntilIdle()' ? 'default-abort-wrapper' : 'default-abort-option';
      const threadId = `${id}-thread`;
      const agent = new Agent({
        id,
        name: id,
        instructions: 'test',
        model,
        memory: new MockMemory(),
        defaultOptions: { abortSignal: controller.signal },
      });
      mastra.addAgent(agent, id);

      const memoryOptions = { thread: threadId, resource: 'user-1' };
      const result =
        call === 'streamUntilIdle()'
          ? await agent.streamUntilIdle('hi', { memory: memoryOptions })
          : await agent.stream('hi', { memory: memoryOptions, untilIdle: true });
      const drained = drain(result.fullStream as ReadableStream<any>);
      await publishTaskEvent(mastra, id, threadId, 'task.running');
      await new Promise(r => setTimeout(r, 50));
      controller.abort();
      await publishTaskEvent(mastra, id, threadId, 'task.completed');
      await drained;
      await new Promise(r => setTimeout(r, 50));

      expect(getCallCount()).toBe(1);
    },
  );

  it.each(['stream({ untilIdle })', 'streamUntilIdle()'] as const)(
    '%s continues on the thread it watches after the default thread changes',
    async call => {
      const id = call === 'streamUntilIdle()' ? 'default-thread-wrapper' : 'default-thread-option';
      const threadId = `${id}-thread`;
      let defaultThread = threadId;
      const { model, getCallCount } = makeScriptedModel([
        textResponse('first response'),
        textResponse('continuation response'),
      ]);
      const agent = new Agent({
        id,
        name: id,
        instructions: 'test',
        model,
        memory: new MockMemory(),
        defaultOptions: () => ({ memory: { thread: defaultThread, resource: 'user-1' } }),
      });
      mastra.addAgent(agent, id);

      const result =
        call === 'streamUntilIdle()'
          ? await agent.streamUntilIdle('hi')
          : await agent.stream('hi', { untilIdle: true });
      await publishTaskEvent(mastra, id, threadId, 'task.running');
      defaultThread = `${id}-other-thread`;
      await new Promise(r => setTimeout(r, 50));
      await publishTaskEvent(mastra, id, threadId, 'task.completed');
      const chunks = await drain(result.fullStream as ReadableStream<any>);

      expect(textDeltas(chunks)).toEqual(['first response', 'continuation response']);
      expect(getCallCount()).toBe(2);
      const memory = (await agent.getMemory())!;
      const thread = await memory.recall({ threadId, resourceId: 'user-1' });
      expect(JSON.stringify(thread.messages)).toContain('continuation response');
      expect(await memory.getThreadById({ threadId: `${id}-other-thread` })).toBeNull();
    },
  );

  it.each(['stream({ untilIdle })', 'streamUntilIdle()'] as const)(
    '%s keeps continuations on the run’s thread after the default thread scope changes',
    async call => {
      const id = call === 'streamUntilIdle()' ? 'default-scope-wrapper' : 'default-scope-option';
      const threadId = `${id}-thread`;
      let scopedThread = threadId;
      const { model, getCallCount } = makeScriptedModel([
        textResponse('first response'),
        textResponse('continuation response'),
      ]);
      const agent = new Agent({
        id,
        name: id,
        instructions: 'test',
        model,
        memory: new MockMemory(),
        defaultOptions: () => ({ scopes: [`thread:${scopedThread}`, 'resource:user-1'] }),
      });
      mastra.addAgent(agent, id);

      const result =
        call === 'streamUntilIdle()'
          ? await agent.streamUntilIdle('hi')
          : await agent.stream('hi', { untilIdle: true });
      await publishTaskEvent(mastra, id, threadId, 'task.running');
      scopedThread = `${id}-other-thread`;
      await new Promise(r => setTimeout(r, 50));
      await publishTaskEvent(mastra, id, threadId, 'task.completed');
      const chunks = await drain(result.fullStream as ReadableStream<any>);

      expect(chunks.some(chunk => chunk.type === 'error')).toBe(false);
      expect(textDeltas(chunks)).toEqual(['first response', 'continuation response']);
      expect(getCallCount()).toBe(2);
      const memory = (await agent.getMemory())!;
      const thread = await memory.recall({ threadId, resourceId: 'user-1' });
      expect(JSON.stringify(thread.messages)).toContain('continuation response');
      expect(await memory.getThreadById({ threadId: `${id}-other-thread` })).toBeNull();
    },
  );

  describe.each(['resumeStream({ untilIdle })', 'resumeStreamUntilIdle()'] as const)(
    '%s keeps what the suspended run recorded over defaultOptions',
    call => {
      function suspendingAgent(
        id: string,
        defaultOptions: () => Record<string, unknown>,
        texts = ['resumed', 'continuation response'],
      ) {
        const { model, getCallCount } = makeScriptedModel([
          toolCallResponse('approval'),
          ...texts.map(text => textResponse(text)),
        ]);
        const agent = new Agent({
          id,
          name: id,
          instructions: 'test',
          model,
          memory: new MockMemory(),
          defaultOptions,
          tools: {
            approval: createTool({
              id: 'approval',
              description: 'Request approval',
              inputSchema: z.object({}),
              suspendSchema: z.object({ question: z.string() }),
              resumeSchema: z.object({ approved: z.boolean() }),
              execute: async (_, context) => {
                if (!context?.agent?.resumeData) return context?.agent?.suspend({ question: 'Continue?' });
                return context.agent.resumeData;
              },
            }),
          },
        });
        mastra.addAgent(agent, id);
        return { agent, getCallCount };
      }

      const resume = (agent: Agent<any, any, any, any>, options: Record<string, unknown>) =>
        call === 'resumeStreamUntilIdle()'
          ? agent.resumeStreamUntilIdle({ approved: true }, options)
          : agent.resumeStream({ approved: true }, { ...options, untilIdle: true });

      it('does not treat scopes added by defaultOptions as the resume call’s own', async () => {
        let defaultScopes: string[] | undefined;
        const id = call === 'resumeStreamUntilIdle()' ? 'resume-scopes-wrapper' : 'resume-scopes-option';
        const { agent, getCallCount } = suspendingAgent(id, () => (defaultScopes ? { scopes: defaultScopes } : {}));
        const memoryOptions = { thread: `${id}-thread`, resource: 'user-1' };
        const initial = await agent.stream('start', { memory: memoryOptions });
        const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
        expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

        defaultScopes = ['project:next'];
        const resumed = await resume(agent, { runId: initial.runId, toolCallId: 'approval', memory: memoryOptions });
        const chunks = await drain(resumed.fullStream as ReadableStream<any>);

        expect(chunks.some(chunk => chunk.type === 'error')).toBe(false);
        expect(getCallCount()).toBe(2);
      });

      it('watches and continues on the run’s thread after the default thread changes', async () => {
        let defaults: Record<string, unknown> = {};
        const id = call === 'resumeStreamUntilIdle()' ? 'resume-thread-wrapper' : 'resume-thread-option';
        const threadId = `${id}-thread`;
        const { agent, getCallCount } = suspendingAgent(id, () => defaults);
        const initial = await agent.stream('start', { memory: { thread: threadId, resource: 'user-1' } });
        const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
        expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

        defaults = { memory: { thread: `${id}-other-thread`, resource: 'user-1' } };
        const resumed = await resume(agent, { runId: initial.runId, toolCallId: 'approval' });
        const publishEvent = (type: string) =>
          (mastra.backgroundTaskManager as any).publishLifecycleEvent(type, {
            id: `${id}-task`,
            toolName: 'dummy',
            toolCallId: `${id}-task`,
            runId: 'background-run',
            agentId: id,
            threadId,
            resourceId: 'user-1',
            status: type.split('.')[1],
            result: {},
            retryCount: 0,
            maxRetries: 0,
            timeoutMs: 1000,
            createdAt: new Date(),
            args: {},
          });
        await publishEvent('task.running');
        await new Promise(r => setTimeout(r, 50));
        await publishEvent('task.completed');
        const chunks = await drain(resumed.fullStream as ReadableStream<any>);

        expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).toEqual([
          'resumed',
          'continuation response',
        ]);
        expect(getCallCount()).toBe(3);
        const thread = await agent.getMemory().then(memory => memory!.recall({ threadId, resourceId: 'user-1' }));
        expect(JSON.stringify(thread.messages)).toContain('continuation response');
      });

      it('keeps the run’s returnScorerData over the default', async () => {
        const id = call === 'resumeStreamUntilIdle()' ? 'resume-scorer-wrapper' : 'resume-scorer-option';
        const { agent } = suspendingAgent(id, () => ({ returnScorerData: true }));
        const memoryOptions = { thread: `${id}-thread`, resource: 'user-1' };
        const initial = await agent.stream('start', { memory: memoryOptions, returnScorerData: false });
        const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
        expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

        const resumed = await resume(agent, { runId: initial.runId, toolCallId: 'approval', memory: memoryOptions });
        await drain(resumed.fullStream as ReadableStream<any>);

        expect((await resumed.getFullOutput()).scoringData).toBeUndefined();
      });

      it('reads defaultOptions once for the resumed turn', async () => {
        let defaultsRead = 0;
        const id = call === 'resumeStreamUntilIdle()' ? 'resume-defaults-once-wrapper' : 'resume-defaults-once-option';
        const { agent, getCallCount } = suspendingAgent(id, () => {
          defaultsRead++;
          return {};
        });
        const memoryOptions = { thread: `${id}-thread`, resource: 'user-1' };
        const initial = await agent.stream('start', { memory: memoryOptions });
        const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
        expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

        defaultsRead = 0;
        const resumed = await resume(agent, { runId: initial.runId, toolCallId: 'approval', memory: memoryOptions });
        await drain(resumed.fullStream as ReadableStream<any>);

        expect(getCallCount()).toBe(2);
        expect(defaultsRead).toBe(1);
      });

      it('keeps continuations on the run’s thread after the default thread scope changes', async () => {
        const id = call === 'resumeStreamUntilIdle()' ? 'resume-scope-wrapper' : 'resume-scope-option';
        const threadId = `${id}-thread`;
        let scopedThread = threadId;
        const { agent, getCallCount } = suspendingAgent(id, () => ({
          scopes: [`thread:${scopedThread}`, 'resource:user-1'],
        }));
        const initial = await agent.stream('start');
        const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
        expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

        scopedThread = `${id}-other-thread`;
        const resumed = await resume(agent, { runId: initial.runId, toolCallId: 'approval' });
        await publishTaskEvent(mastra, id, threadId, 'task.running');
        await new Promise(r => setTimeout(r, 50));
        await publishTaskEvent(mastra, id, threadId, 'task.completed');
        const chunks = await drain(resumed.fullStream as ReadableStream<any>);

        expect(chunks.some(chunk => chunk.type === 'error')).toBe(false);
        expect(textDeltas(chunks)).toEqual(['resumed', 'continuation response']);
        expect(getCallCount()).toBe(3);
        const thread = await agent.getMemory().then(memory => memory!.recall({ threadId, resourceId: 'user-1' }));
        expect(JSON.stringify(thread.messages)).toContain('continuation response');
      });

      it('watches the thread the caller resumes the run onto', async () => {
        const id = call === 'resumeStreamUntilIdle()' ? 'resume-moved-wrapper' : 'resume-moved-option';
        const movedThread = `${id}-moved-thread`;
        const { agent, getCallCount } = suspendingAgent(id, () => ({}));
        const initial = await agent.stream('start', { memory: { thread: `${id}-thread`, resource: 'user-1' } });
        const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
        expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

        const resumed = await resume(agent, {
          runId: initial.runId,
          toolCallId: 'approval',
          memory: { thread: movedThread, resource: 'user-1' },
        });
        await publishTaskEvent(mastra, id, movedThread, 'task.running');
        await new Promise(r => setTimeout(r, 50));
        await publishTaskEvent(mastra, id, movedThread, 'task.completed');
        const chunks = await drain(resumed.fullStream as ReadableStream<any>);

        expect(textDeltas(chunks)).toEqual(['resumed', 'continuation response']);
        expect(getCallCount()).toBe(3);
        const thread = await agent
          .getMemory()
          .then(memory => memory!.recall({ threadId: movedThread, resourceId: 'user-1' }));
        expect(JSON.stringify(thread.messages)).toContain('continuation response');
      });

      it('resumes the run named by defaultOptions', async () => {
        let defaults: Record<string, unknown> = {};
        const id = call === 'resumeStreamUntilIdle()' ? 'resume-default-run-wrapper' : 'resume-default-run-option';
        const { agent, getCallCount } = suspendingAgent(id, () => defaults);
        const memoryOptions = { thread: `${id}-thread`, resource: 'user-1' };
        const initial = await agent.stream('start', { memory: memoryOptions });
        const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
        expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

        defaults = { runId: initial.runId };
        const resumed = await resume(agent, { toolCallId: 'approval', memory: memoryOptions });
        const chunks = await drain(resumed.fullStream as ReadableStream<any>);

        expect(chunks.some(chunk => chunk.type === 'error')).toBe(false);
        expect(textDeltas(chunks)).toEqual(['resumed']);
        expect(getCallCount()).toBe(2);
      });

      it('leaves another wrapper on the run’s thread open when the resume is rejected', async () => {
        const id = call === 'resumeStreamUntilIdle()' ? 'resume-rejected-wrapper' : 'resume-rejected-option';
        const threadId = `${id}-thread`;
        const { agent, getCallCount } = suspendingAgent(id, () => ({}), ['other response', 'continuation response']);
        const initial = await agent.stream('start', { scopes: [`thread:${threadId}`, 'resource:user-1'] });
        const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
        expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

        const other = await agent.stream('other', {
          memory: { thread: threadId, resource: 'user-1' },
          untilIdle: true,
        });
        const otherChunks = drain(other.fullStream as ReadableStream<any>);
        await publishTaskEvent(mastra, id, threadId, 'task.running');
        await new Promise(r => setTimeout(r, 50));

        await expect(
          resume(agent, {
            runId: initial.runId,
            toolCallId: 'approval',
            memory: { thread: `${id}-moved-thread`, resource: 'user-1' },
          }),
        ).rejects.toMatchObject({ id: 'AGENT_SCOPES_CONFLICT' });
        await publishTaskEvent(mastra, id, threadId, 'task.completed');

        expect(textDeltas(await otherChunks)).toEqual(['other response', 'continuation response']);
        expect(getCallCount()).toBe(3);
      });
    },
  );

  it('keeps a caller runId on the initial turn but not autonomous continuations', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('first response'), textResponse('continuation response')]);
    const agent = new Agent({
      id: 'run-id-options',
      name: 'run-id-options',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'run-id-options');
    const streamSpy = vi.spyOn(agent, 'stream');

    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: 'task-1',
        toolName: 'dummy',
        toolCallId: 'task-1',
        runId: 'background-run',
        agentId: 'run-id-options',
        threadId: 'run-id-thread',
        resourceId: 'user-1',
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    const result = await agent.streamUntilIdle('hi', {
      runId: 'caller-run-id',
      memory: { thread: 'run-id-thread', resource: 'user-1' },
    });
    await publishEvent('task.running');
    await new Promise(r => setTimeout(r, 50));
    await publishEvent('task.completed');
    await drain(result.fullStream as ReadableStream<any>);

    // The deprecated wrapper delegates to stream({ untilIdle }), which runs the initial turn and the continuation.
    expect(streamSpy).toHaveBeenCalledTimes(3);
    expect(streamSpy.mock.calls[0]?.[1]).toMatchObject({ runId: 'caller-run-id', untilIdle: true });
    expect(streamSpy.mock.calls[1]?.[1]).toMatchObject({ runId: 'caller-run-id' });
    expect(streamSpy.mock.calls[2]?.[1]).not.toHaveProperty('runId');
  });

  it.each([
    { abortBy: 'run' as const, callerRunId: true },
    { abortBy: 'thread' as const, callerRunId: true },
    { abortBy: 'run' as const, callerRunId: false },
    { abortBy: 'thread' as const, callerRunId: false },
  ])('aborts the initial segment through the $abortBy handle (caller runId: $callerRunId)', async testCase => {
    const { abortBy, callerRunId } = testCase;
    const memory = new MockMemory();
    const initial = abortableTextResponse('initial started', 'initial tail');
    const { model } = makeScriptedModel([initial.response]);
    const id = `initial-abort-${abortBy}-${callerRunId ? 'caller' : 'generated'}`;
    const agent = new Agent({
      id,
      name: id,
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, id);

    const suppliedRunId = callerRunId ? `caller-initial-abort-${abortBy}` : undefined;
    const threadId = `initial-abort-thread-${abortBy}-${callerRunId ? 'caller' : 'generated'}`;
    const resourceId = 'user-1';
    const result = await agent.stream('hi', {
      ...(suppliedRunId ? { runId: suppliedRunId } : {}),
      memory: { thread: threadId, resource: resourceId },
      untilIdle: true,
    });
    await initial.started;

    const runId = result.runId;
    const aborted =
      abortBy === 'run'
        ? agent.abortRunStream(runId)
        : agent.abortThreadStream({ threadId, resourceId, expectedRunId: callerRunId ? runId : undefined });
    expect(aborted).toBe(true);

    const chunks = await drain(result.fullStream as ReadableStream<any>);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(initial.wasAborted()).toBe(true);
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).not.toContain(
      'initial tail',
    );
  });

  it.each(['run', 'thread'] as const)(
    'keeps the caller runId as a %s abort handle during continuations',
    async abortBy => {
      const memory = new MockMemory();
      const continuation = abortableTextResponse('continuation started', 'continuation tail');
      const { model } = makeScriptedModel([textResponse('initial response'), continuation.response]);
      const agent = new Agent({
        id: `abort-${abortBy}`,
        name: `abort-${abortBy}`,
        instructions: 'test',
        model,
        memory,
      });
      mastra.addAgent(agent, `abort-${abortBy}`);

      const runId = `caller-abort-${abortBy}`;
      const threadId = `abort-thread-${abortBy}`;
      const resourceId = 'user-1';
      const result = await agent.stream('hi', {
        runId,
        memory: { thread: threadId, resource: resourceId },
        untilIdle: true,
      });
      const drainPromise = drain(result.fullStream as ReadableStream<any>);

      await (mastra.backgroundTaskManager as any).publishLifecycleEvent('task.completed', {
        id: `abort-task-${abortBy}`,
        toolName: 'dummy',
        toolCallId: `abort-task-${abortBy}`,
        runId: 'background-run',
        agentId: `abort-${abortBy}`,
        threadId,
        resourceId,
        status: 'completed',
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });
      await continuation.started;

      const aborted =
        abortBy === 'run'
          ? agent.abortRunStream(runId)
          : agent.abortThreadStream({ threadId, resourceId, expectedRunId: runId });
      expect(aborted).toBe(true);

      const chunks = await drainPromise;
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(continuation.wasAborted()).toBe(true);
      expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).not.toContain(
        'continuation tail',
      );
    },
  );

  it('aborts a continuation while its stream is being created', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('initial response')]);
    const agent = new Agent({
      id: 'abort-pending-continuation',
      name: 'abort-pending-continuation',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'abort-pending-continuation');

    const originalStream = agent.stream.bind(agent);
    let markCreationStarted!: () => void;
    const creationStarted = new Promise<void>(resolve => {
      markCreationStarted = resolve;
    });
    let creationWasAborted = false;
    vi.spyOn(agent, 'stream').mockImplementation((messages: any, options: any) => {
      // The wrapper's own stream() call and the initial turn carry the caller's runId; continuations drop it.
      if (options?.runId) return originalStream(messages, options) as any;

      return new Promise((_, reject) => {
        markCreationStarted();
        const abort = () => {
          creationWasAborted = true;
          reject(new Error('Continuation creation aborted'));
        };
        if (options.abortSignal.aborted) abort();
        else options.abortSignal.addEventListener('abort', abort, { once: true });
      }) as any;
    });

    const runId = 'pending-continuation-run';
    const threadId = 'pending-continuation-thread';
    const resourceId = 'user-1';
    const result = await agent.streamUntilIdle('hi', {
      runId,
      memory: { thread: threadId, resource: resourceId },
    });
    const drainPromise = drain(result.fullStream as ReadableStream<any>);
    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: 'pending-continuation-task',
        toolName: 'dummy',
        toolCallId: 'pending-continuation-task',
        runId: 'background-run',
        agentId: 'abort-pending-continuation',
        threadId,
        resourceId,
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    await publishEvent('task.running');
    await new Promise(resolve => setTimeout(resolve, 50));
    await publishEvent('task.completed');
    await creationStarted;

    expect(agent.abortRunStream(runId)).toBe(true);
    await drainPromise;
    expect(creationWasAborted).toBe(true);
  });

  it('aborts a pending continuation when the combined stream reader cancels', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('initial response')]);
    const agent = new Agent({
      id: 'cancel-pending-continuation',
      name: 'cancel-pending-continuation',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'cancel-pending-continuation');

    const originalStream = agent.stream.bind(agent);
    let markCreationStarted!: () => void;
    const creationStarted = new Promise<void>(resolve => {
      markCreationStarted = resolve;
    });
    let creationWasAborted = false;
    vi.spyOn(agent, 'stream').mockImplementation((messages: any, options: any) => {
      // The wrapper's own stream() call and the initial turn carry the caller's runId; continuations drop it.
      if (options?.runId) return originalStream(messages, options) as any;

      return new Promise((_, reject) => {
        markCreationStarted();
        const abort = () => {
          creationWasAborted = true;
          reject(new Error('Continuation creation aborted'));
        };
        if (options.abortSignal.aborted) abort();
        else options.abortSignal.addEventListener('abort', abort, { once: true });
      }) as any;
    });

    const threadId = 'cancel-pending-continuation-thread';
    const resourceId = 'user-1';
    const result = await agent.streamUntilIdle('hi', {
      runId: 'cancel-pending-continuation-run',
      memory: { thread: threadId, resource: resourceId },
    });
    const reader = (result.fullStream as ReadableStream<any>).getReader();
    const consumePromise = (async () => {
      while (!(await reader.read()).done) {
        // Keep reading until cancellation closes the combined stream.
      }
    })();
    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: 'cancel-pending-continuation-task',
        toolName: 'dummy',
        toolCallId: 'cancel-pending-continuation-task',
        runId: 'background-run',
        agentId: 'cancel-pending-continuation',
        threadId,
        resourceId,
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    await publishEvent('task.running');
    await new Promise(resolve => setTimeout(resolve, 50));
    await publishEvent('task.completed');
    await creationStarted;

    await reader.cancel();
    await consumePromise;
    expect(creationWasAborted).toBe(true);
  });

  it('aborts a continuation created after the wrapper is aborted', async () => {
    const memory = new MockMemory();
    const lateContinuation = abortableTextResponse('late continuation', 'late tail');
    const { model, getCallCount } = makeScriptedModel([textResponse('initial response'), lateContinuation.response]);
    const agent = new Agent({
      id: 'late-pending-continuation',
      name: 'late-pending-continuation',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'late-pending-continuation');

    const originalStream = agent.stream.bind(agent);
    let markCreationStarted!: () => void;
    const creationStarted = new Promise<void>(resolve => {
      markCreationStarted = resolve;
    });
    let releaseCreation!: () => void;
    const creationGate = new Promise<void>(resolve => {
      releaseCreation = resolve;
    });
    let onAbortCalled = false;
    let onFinishCalled = false;
    let lateDrainPromise: Promise<any[]> | undefined;
    vi.spyOn(agent, 'stream').mockImplementation(async (messages: any, options: any) => {
      // The wrapper's own stream() call and the initial turn carry the caller's runId; continuations drop it.
      if (options?.runId) return originalStream(messages, options) as any;

      markCreationStarted();
      await creationGate;
      const { abortSignal: _abortSignal, ...lateOptions } = options;
      const inner = await originalStream(messages, {
        ...lateOptions,
        onAbort: () => {
          onAbortCalled = true;
        },
        onFinish: () => {
          onFinishCalled = true;
        },
      });
      lateDrainPromise = drain(inner.fullStream as ReadableStream<any>);
      await lateContinuation.started;
      return inner as any;
    });

    const runId = 'late-pending-continuation-run';
    const threadId = 'late-pending-continuation-thread';
    const resourceId = 'user-1';
    const result = await agent.streamUntilIdle('hi', {
      runId,
      memory: { thread: threadId, resource: resourceId },
    });
    const drainPromise = drain(result.fullStream as ReadableStream<any>);
    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: 'late-pending-continuation-task',
        toolName: 'dummy',
        toolCallId: 'late-pending-continuation-task',
        runId: 'background-run',
        agentId: 'late-pending-continuation',
        threadId,
        resourceId,
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    await publishEvent('task.running');
    await new Promise(resolve => setTimeout(resolve, 50));
    await publishEvent('task.completed');
    await creationStarted;

    expect(agent.abortRunStream(runId)).toBe(true);
    await drainPromise;
    releaseCreation();
    await lateContinuation.started;
    await vi.waitFor(() => expect(lateContinuation.wasAborted()).toBe(true));
    await lateDrainPromise;

    expect(getCallCount()).toBe(2);
    expect(onAbortCalled).toBe(true);
    expect(onFinishCalled).toBe(false);
  });

  it('does not recurse when resumeStream inherits untilIdle from defaultOptions', async () => {
    const memory = new MockMemory();
    const { model, getCallCount } = makeScriptedModel([toolCallResponse('approval'), textResponse('resumed')]);
    let defaultsRead = 0;
    let untilIdleDefault = false;
    const agent = new Agent({
      id: 'resume-default-until-idle',
      name: 'resume-default-until-idle',
      instructions: 'test',
      model,
      memory,
      defaultOptions: () => {
        if (untilIdleDefault && ++defaultsRead > 20) {
          throw new Error('untilIdle recursively re-entered defaultOptions');
        }
        return untilIdleDefault ? { untilIdle: true } : {};
      },
      tools: {
        approval: createTool({
          id: 'approval',
          description: 'Request approval',
          inputSchema: z.object({}),
          suspendSchema: z.object({ question: z.string() }),
          resumeSchema: z.object({ approved: z.boolean() }),
          execute: async (_, context) => {
            if (!context?.agent?.resumeData) return context?.agent?.suspend({ question: 'Continue?' });
            return context.agent.resumeData;
          },
        }),
      },
    });
    mastra.addAgent(agent, 'resume-default-until-idle');

    const memoryOptions = { thread: 'resume-default-thread', resource: 'user-1' };
    const initial = await agent.stream('start', { memory: memoryOptions });
    const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
    expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

    untilIdleDefault = true;
    const resumed = await agent.resumeStream(
      { approved: true },
      { runId: initial.runId, toolCallId: 'approval', memory: memoryOptions },
    );
    const resumedChunks = await drain(resumed.fullStream as ReadableStream<any>);

    expect(resumedChunks.some(chunk => chunk.type === 'error')).toBe(false);
    expect(getCallCount()).toBe(2);
    expect(defaultsRead).toBeLessThan(5);
  });

  it('drops the resumed runId from a plain Agent autonomous continuation', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([
      toolCallResponse('approval'),
      textResponse('resumed response'),
      textResponse('continuation response'),
    ]);
    const agent = new Agent({
      id: 'resume-run-id-options',
      name: 'resume-run-id-options',
      instructions: 'test',
      model,
      memory,
      tools: {
        approval: createTool({
          id: 'approval',
          description: 'Request approval',
          inputSchema: z.object({}),
          suspendSchema: z.object({ question: z.string() }),
          resumeSchema: z.object({ approved: z.boolean() }),
          execute: async (_, context) => {
            if (!context?.agent?.resumeData) return context?.agent?.suspend({ question: 'Continue?' });
            return context.agent.resumeData;
          },
        }),
      },
    });
    mastra.addAgent(agent, 'resume-run-id-options');

    const memoryOptions = { thread: 'resume-run-id-thread', resource: 'user-1' };
    const initial = await agent.stream('start', {
      runId: 'resume-caller-run-id',
      memory: memoryOptions,
    });
    const initialChunks = await drain(initial.fullStream as ReadableStream<any>);
    expect(initial.runId).toBe('resume-caller-run-id');
    expect(initialChunks.some(chunk => chunk.type === 'tool-call-suspended')).toBe(true);

    const streamSpy = vi.spyOn(agent, 'stream');
    const resumed = await agent.resumeStream(
      { approved: true },
      {
        runId: initial.runId,
        toolCallId: 'approval',
        memory: memoryOptions,
        untilIdle: true,
      },
    );

    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: 'resume-task-1',
        toolName: 'dummy',
        toolCallId: 'resume-task-1',
        runId: 'background-run',
        agentId: 'resume-run-id-options',
        threadId: 'resume-run-id-thread',
        resourceId: 'user-1',
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    await publishEvent('task.running');
    await new Promise(resolve => setTimeout(resolve, 50));
    await publishEvent('task.completed');
    const resumedChunks = await drain(resumed.fullStream as ReadableStream<any>);

    expect(resumedChunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).toEqual([
      'resumed response',
      'continuation response',
    ]);
    expect(resumedChunks.some(chunk => chunk.type === 'tool-call')).toBe(false);
    expect(resumedChunks.filter(chunk => chunk.type === 'finish')).toHaveLength(2);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy.mock.calls[0]?.[1]).not.toHaveProperty('runId');
  });

  it.each([false, true])(
    'preserves signal exclusions across background continuations (excluded: %s)',
    async excluded => {
      const memory = new MockMemory();
      const { model, getCallCount } = makeScriptedModel([
        textResponse('first response'),
        textResponse('continuation response'),
      ]);

      const agent = new Agent({
        id: 'a2',
        name: 'a2',
        instructions: 'test',
        model,
        memory,
        inputProcessors: [
          {
            id: 'continuation-reminder',
            processInputStep: async ({ sendSignal }) => {
              await sendSignal({ type: 'reactive', contents: 'every turn reminder' });
            },
          },
        ],
      });
      mastra.addAgent(agent, 'a2');

      // Emit task.running BEFORE calling streamUntilIdle so the outer state
      // machine sees a pending task and stays open after the initial turn.
      const bgManager = mastra.backgroundTaskManager!;
      const publishEvent = (type: string, taskId: string) =>
        (bgManager as any).publishLifecycleEvent(type, {
          id: taskId,
          toolName: 'dummy',
          toolCallId: taskId,
          runId: 'run-1',
          agentId: 'a2',
          threadId: 'thread-2',
          resourceId: 'user-1',
          status: type.split('.')[1],
          result: {},
          retryCount: 0,
          maxRetries: 0,
          timeoutMs: 1000,
          createdAt: new Date(),
          args: {},
        });

      const outer = await agent.streamUntilIdle('hi', {
        memory: { thread: 'thread-2', resource: 'user-1' },
        hideSignals: excluded ? ['system-reminder'] : [],
      });

      // Mark a task as running so the outer knows to wait for it.
      await publishEvent('task.running', 'task-1');
      // Now complete it. The state machine should re-invoke stream to process.
      await new Promise(r => setTimeout(r, 50));
      await publishEvent('task.completed', 'task-1');

      const chunks = await drain(outer.fullStream as ReadableStream<any>);
      expect(chunks.filter(c => c.type === 'data-signal')).toHaveLength(excluded ? 0 : 2);
      expect(chunks.filter(c => c.type === 'text-delta').map(c => c.payload.text)).toEqual([
        'first response',
        'continuation response',
      ]);

      // Initial turn + one continuation = 2 LLM calls
      expect(getCallCount()).toBe(2);
    },
  );

  it('serializes continuations (only one inner stream at a time)', async () => {
    const memory = new MockMemory();

    // Use resolvable promises so we can control when each inner turn finishes.
    let resolver1: () => void = () => {};
    let resolver2: () => void = () => {};
    let resolver3: () => void = () => {};

    const makeBlocking = (signal: Promise<void>, text: string) =>
      new ReadableStream<any>({
        async start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({ type: 'response-metadata', id: 'id', modelId: 'mock', timestamp: new Date(0) });
          controller.enqueue({ type: 'text-start', id: 't' });
          controller.enqueue({ type: 'text-delta', id: 't', delta: text });
          await signal;
          controller.enqueue({ type: 'text-end', id: 't' });
          controller.enqueue({
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          });
          controller.close();
        },
      });

    const scripts: Array<() => ReadableStream<any>> = [
      () =>
        makeBlocking(
          new Promise<void>(r => {
            resolver1 = r;
          }),
          'turn 1',
        ),
      () =>
        makeBlocking(
          new Promise<void>(r => {
            resolver2 = r;
          }),
          'turn 2',
        ),
      () =>
        makeBlocking(
          new Promise<void>(r => {
            resolver3 = r;
          }),
          'turn 3',
        ),
    ];
    const { model, getCallCount } = makeScriptedModel(scripts);

    const agent = new Agent({
      id: 'a3',
      name: 'a3',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'a3');

    const outer = await agent.streamUntilIdle('hi', {
      memory: { thread: 'thread-3', resource: 'user-1' },
    });
    const drainPromise = drain(outer.fullStream as ReadableStream<any>);

    // Initial turn is in flight; call count is 1.
    await new Promise(r => setTimeout(r, 50));
    expect(getCallCount()).toBe(1);

    // Track two concurrent background tasks while the initial turn is still running.
    const bgManager = mastra.backgroundTaskManager!;
    const publishLifecycle = (event: 'task.running' | 'task.completed', taskId: string) =>
      (bgManager as any).publishLifecycleEvent(event, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'a3',
        threadId: 'thread-3',
        resourceId: 'user-1',
        status: event === 'task.running' ? 'running' : 'completed',
        result: event === 'task.completed' ? {} : undefined,
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });
    await publishLifecycle('task.running', 't-a');
    await publishLifecycle('task.running', 't-b');
    await publishLifecycle('task.completed', 't-a');
    await new Promise(r => setTimeout(r, 50));

    // One completion is queued, but the other task is still running.
    expect(getCallCount()).toBe(1);

    // Let the initial turn finish. The remaining running task still prevents
    // a fragmented completion-triggered continuation.
    resolver1();
    await new Promise(r => setTimeout(r, 50));
    expect(getCallCount()).toBe(1);

    // Once all tracked work settles, both completions are synthesized together.
    await publishLifecycle('task.completed', 't-b');
    await new Promise(r => setTimeout(r, 50));
    expect(getCallCount()).toBe(2);

    // Let continuation 2 finish. No more pending → outer closes.
    resolver2();
    resolver3(); // no-op if script 3 isn't used
    await drainPromise;

    // Exactly 2 LLM calls total: initial + one continuation drain.
    expect(getCallCount()).toBe(2);
  });

  it('forwards background task chunks (running, output, completed) into the outer stream', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('first'), textResponse('after completion')]);

    const agent = new Agent({
      id: 'a5',
      name: 'a5',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'a5');

    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string, taskId: string, extra: Record<string, unknown> = {}) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'a5',
        threadId: 'thread-5',
        resourceId: 'user-1',
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: { q: 'test' },
        ...extra,
      });

    const result = await agent.streamUntilIdle('hi', {
      memory: { thread: 'thread-5', resource: 'user-1' },
    });

    await publishEvent('task.running', 'task-1', { startedAt: new Date() });
    await new Promise(r => setTimeout(r, 20));
    await publishEvent('task.output', 'task-1', {
      chunk: { type: 'custom-progress', payload: { pct: 42 } },
    });
    await new Promise(r => setTimeout(r, 20));
    await publishEvent('task.completed', 'task-1', { completedAt: new Date() });

    const chunks = await drain(result.fullStream as ReadableStream<any>);

    const types = chunks.map(c => c?.type).filter(Boolean);
    // The bg chunks are forwarded into the outer stream alongside agent chunks.
    expect(types).toContain('background-task-running');
    expect(types).toContain('background-task-output');
    expect(types).toContain('background-task-completed');

    // And the bg-task-running chunk carries its taskId in the payload.
    const running = chunks.find(c => c?.type === 'background-task-running');
    expect((running as any)?.payload?.taskId).toBe('task-1');
  });

  it('closes the outer stream when the caller aborts mid-flight', async () => {
    const memory = new MockMemory();
    // Script a SECOND response: if abort failed to close the outer stream,
    // the post-abort task.completed below would trigger a continuation and
    // we'd observe its 'would-continue' text in the drained chunks.
    const { model, getCallCount } = makeScriptedModel([textResponse('initial'), textResponse('would-continue')]);

    const agent = new Agent({
      id: 'a-abort',
      name: 'a-abort',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'a-abort');

    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string, taskId: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'a-abort',
        threadId: 'thread-abort',
        resourceId: 'user-1',
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    const abortController = new AbortController();

    const result = await agent.streamUntilIdle('hi', {
      memory: { thread: 'thread-abort', resource: 'user-1' },
      abortSignal: abortController.signal,
    });

    // Mark a task as running so the outer would stay open indefinitely
    // if abort didn't force-close it.
    await publishEvent('task.running', 'task-1');
    await new Promise(r => setTimeout(r, 30));

    abortController.abort();

    // Publish a completion AFTER abort. Without the force-close, this would
    // enter the continuation queue and kick off a second LLM call.
    await publishEvent('task.completed', 'task-1');

    // Stream must close within a short bound — race against a timeout so a
    // hang surfaces as a clear failure message, not a vitest timeout.
    const chunks = await Promise.race([
      drain(result.fullStream as ReadableStream<any>),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('stream did not close within 500ms of abort')), 500),
      ),
    ]);

    const deltas = chunks
      .filter(c => c?.type === 'text-delta')
      .map(c => (c as any).payload?.text ?? (c as any).delta ?? '')
      .join('');

    // Initial turn's text made it through before abort.
    expect(deltas).toContain('initial');

    // No continuation ran: only the initial LLM call, and its text never appears.
    expect(getCallCount()).toBe(1);
    expect(deltas).not.toContain('would-continue');
  });

  it('closes after maxIdleMs when nothing is happening but tasks remain running', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('initial')]);

    const agent = new Agent({
      id: 'a-idle',
      name: 'a-idle',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'a-idle');

    const bgManager = mastra.backgroundTaskManager!;
    const publishRunning = (taskId: string) =>
      (bgManager as any).publishLifecycleEvent('task.running', {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'a-idle',
        threadId: 'thread-idle',
        resourceId: 'user-1',
        status: 'running',
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    const result = await agent.streamUntilIdle('hi', {
      memory: { thread: 'thread-idle', resource: 'user-1' },
      maxIdleMs: 100,
    });

    await publishRunning('task-1');

    // Drain must complete within maxIdleMs — the idle timer closes the stream
    // even though the running task never emits another event.
    const start = Date.now();
    await drain(result.fullStream as ReadableStream<any>);
    const elapsed = Date.now() - start;

    // Allow slack but confirm we're closing on the timer, not hanging open.
    expect(elapsed).toBeLessThan(2_000);
  });

  describe('backgroundTasks.untilIdleMaxIdleMs manager default', () => {
    const publishRunning = (m: Mastra, agentId: string, threadId: string, taskId: string) =>
      (m.backgroundTaskManager as any).publishLifecycleEvent('task.running', {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId,
        threadId,
        resourceId: 'user-1',
        status: 'running',
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 60_000,
        createdAt: new Date(),
        args: {},
      });

    const withManagerDefault = async (untilIdleMaxIdleMs: number, run: (m: Mastra) => Promise<void>) => {
      const configured = new Mastra({
        logger: false,
        storage,
        backgroundTasks: { enabled: true, untilIdleMaxIdleMs },
      });
      await configured.startEventEngine();
      try {
        await run(configured);
      } finally {
        await configured.backgroundTaskManager?.shutdown();
        await configured.stopEventEngine();
      }
    };

    const drainWithin = (stream: ReadableStream<any>, ms: number) =>
      Promise.race([
        drain(stream),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`stream did not close within ${ms}ms`)), ms),
        ),
      ]);

    it('applies the manager default when untilIdle: true sets no maxIdleMs', async () => {
      await withManagerDefault(100, async configured => {
        const { model } = makeScriptedModel([textResponse('initial')]);
        const agent = new Agent({
          id: 'a-mgr-idle',
          name: 'a-mgr-idle',
          instructions: 'test',
          model,
          memory: new MockMemory(),
        });
        configured.addAgent(agent, 'a-mgr-idle');

        const start = Date.now();
        const result = await agent.stream('hi', {
          memory: { thread: 'thread-mgr-idle', resource: 'user-1' },
          untilIdle: true,
        });
        await publishRunning(configured, 'a-mgr-idle', 'thread-mgr-idle', 'task-1');

        // With only the hard-coded 5-minute fallback this stream stays open.
        await drainWithin(result.fullStream as ReadableStream<any>, 2_000);
        expect(Date.now() - start).toBeGreaterThanOrEqual(90);
      });
    });

    it('lets a per-call maxIdleMs override the manager default', async () => {
      await withManagerDefault(100, async configured => {
        const { model } = makeScriptedModel([textResponse('initial')]);
        const agent = new Agent({
          id: 'a-call-idle',
          name: 'a-call-idle',
          instructions: 'test',
          model,
          memory: new MockMemory(),
        });
        configured.addAgent(agent, 'a-call-idle');

        const start = Date.now();
        const result = await agent.stream('hi', {
          memory: { thread: 'thread-call-idle', resource: 'user-1' },
          untilIdle: { maxIdleMs: 600 },
        });
        await publishRunning(configured, 'a-call-idle', 'thread-call-idle', 'task-1');

        // Closing near 100ms would mean the manager default beat the per-call value.
        await drainWithin(result.fullStream as ReadableStream<any>, 3_000);
        expect(Date.now() - start).toBeGreaterThanOrEqual(590);
      });
    });
  });

  it('re-arms maxIdleMs after a completion arrives mid-turn while another task remains running', async () => {
    let finishInitialTurn!: () => void;
    const initialTurnDone = new Promise<void>(resolve => {
      finishInitialTurn = resolve;
    });
    const blockingStream = () =>
      new ReadableStream<any>({
        async start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          await initialTurnDone;
          controller.enqueue({
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          });
          controller.close();
        },
      });
    const { model } = makeScriptedModel([blockingStream]);
    const agent = new Agent({
      id: 'a-pending-idle',
      name: 'a-pending-idle',
      instructions: 'test',
      model,
      memory: new MockMemory(),
    });
    mastra.addAgent(agent, 'a-pending-idle');

    const publishLifecycle = (event: 'task.running' | 'task.completed', taskId: string) =>
      (mastra.backgroundTaskManager as any).publishLifecycleEvent(event, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'a-pending-idle',
        threadId: 'thread-pending-idle',
        resourceId: 'user-1',
        status: event === 'task.running' ? 'running' : 'completed',
        result: event === 'task.completed' ? {} : undefined,
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    const result = await agent.streamUntilIdle('hi', {
      memory: { thread: 'thread-pending-idle', resource: 'user-1' },
      maxIdleMs: 100,
    });
    const drainPromise = drain(result.fullStream as ReadableStream<any>);
    await new Promise(resolve => setTimeout(resolve, 0));
    await publishLifecycle('task.running', 'task-completed');
    await publishLifecycle('task.running', 'task-stalled');
    await publishLifecycle('task.completed', 'task-completed');
    await new Promise(resolve => setTimeout(resolve, 0));
    const start = Date.now();
    finishInitialTurn();

    await drainPromise;
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeGreaterThanOrEqual(100);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it('does not close mid-turn when inner stream is slow (idle timer only runs between turns)', async () => {
    const memory = new MockMemory();

    // Build a model whose first turn blocks for longer than maxIdleMs
    // before emitting its text deltas. If the idle timer were armed while
    // the inner stream was active, the outer would close prematurely and
    // we'd lose the "slow" chunk.
    const slowStream = () =>
      new ReadableStream<any>({
        async start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({ type: 'response-metadata', id: 'id', modelId: 'mock', timestamp: new Date(0) });
          controller.enqueue({ type: 'text-start', id: 't' });
          // Long gap between deltas — exceeds maxIdleMs below.
          await new Promise(r => setTimeout(r, 300));
          controller.enqueue({ type: 'text-delta', id: 't', delta: 'slow' });
          controller.enqueue({ type: 'text-end', id: 't' });
          controller.enqueue({
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          });
          controller.close();
        },
      });

    const { model } = makeScriptedModel([slowStream]);

    const agent = new Agent({
      id: 'a-slow',
      name: 'a-slow',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'a-slow');

    const result = await agent.streamUntilIdle('hi', {
      memory: { thread: 'thread-slow', resource: 'user-1' },
      maxIdleMs: 100, // shorter than the 300ms gap above
    });

    const chunks = await drain(result.fullStream as ReadableStream<any>);

    // The slow delta must have survived — we weren't killed by the idle
    // timer mid-turn. If the timer had fired during streaming, chunks
    // would be truncated before the text-delta.
    const deltaText = chunks
      .filter(c => c?.type === 'text-delta')
      .map(c => (c as any).payload?.text ?? (c as any).delta ?? '')
      .join('');
    expect(deltaText).toContain('slow');
  });

  it('surfaces continuation errors through the outer stream', async () => {
    const memory = new MockMemory();

    let calls = 0;
    const model = new MockLanguageModelV2({
      doGenerate: async () => {
        throw new Error('doGenerate not used');
      },
      doStream: async () => {
        calls++;
        if (calls === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: textResponse('initial')(),
          };
        }
        // Second call — throw to simulate a continuation failure.
        throw new Error('continuation boom');
      },
    });

    const agent = new Agent({
      id: 'a-err',
      name: 'a-err',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'a-err');

    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string, taskId: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'a-err',
        threadId: 'thread-err',
        resourceId: 'user-1',
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    const result = await agent.streamUntilIdle('hi', {
      memory: { thread: 'thread-err', resource: 'user-1' },
    });

    await publishEvent('task.running', 'task-1');
    await new Promise(r => setTimeout(r, 30));
    await publishEvent('task.completed', 'task-1');

    // Draining should either reject with the continuation error, or
    // forward it as an error chunk. Either behaviour is acceptable as long
    // as the outer stream closes rather than hanging.
    let sawError = false;
    try {
      const chunks = await drain(result.fullStream as ReadableStream<any>);
      sawError = chunks.some(c => c?.type === 'error');
    } catch {
      sawError = true;
    }
    expect(sawError).toBe(true);
  });

  it('returns a MastraModelOutput-shaped result (text, consumeStream, fullStream)', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('hello world')]);

    const agent = new Agent({
      id: 'a4',
      name: 'a4',
      instructions: 'test',
      model,
      memory,
    });
    mastra.addAgent(agent, 'a4');

    const result = await agent.streamUntilIdle('hi', {
      memory: { thread: 'thread-4', resource: 'user-1' },
    });

    // Shape matches stream(): fullStream is a ReadableStream.
    expect(result.fullStream).toBeInstanceOf(ReadableStream);

    // consumeStream drains the outer stream to completion.
    expect(typeof result.consumeStream).toBe('function');
    await result.consumeStream();

    // Delayed promises from the initial turn resolve through the proxy.
    const text = await result.text;
    expect(text).toBe('hello world');
  });
});

describe('resolveScope scope parity with resolveAgentScopes', () => {
  const memoryAgent = (scopes?: string[]) => ({
    getMemory: async () => new MockMemory() as any,
    // The Agent contract: a static list is added to the incoming scopes.
    getScopes: async ({ scopes: incoming }: { scopes: unknown[] }) => [...incoming, ...(scopes ?? [])] as string[],
  });

  it('matches the main resolver when only non-identity scopes plus memory identity are supplied', async () => {
    const mergedOptions = {
      scopes: ['org:acme'],
      memory: { thread: 'thread-legacy', resource: 'user-legacy' },
    };

    const scope = await resolveScope(memoryAgent(), mergedOptions);

    // Same inputs as Agent#resolveScopedRunOptions passes (requestContext, agentScopes, callScopes, memory).
    const expected = resolveAgentScopes({
      requestContext: new RequestContext(),
      agentScopes: mergedOptions.scopes,
      callScopes: mergedOptions.scopes,
      memory: mergedOptions.memory,
    });

    expect(scope).not.toBeNull();
    expect(scope!.threadId).toBe(expected.threadId);
    expect(scope!.resourceId).toBe(expected.resourceId);
    expect(scope!.threadId).toBe('thread-legacy');
    expect(scope!.resourceId).toBe('user-legacy');
    expect(scope!.scopeKey).toBe(`${expected.threadId}|${expected.resourceId}`);
  });

  it('matches the main resolver when identity comes from scopes and agent config supplies org scope', async () => {
    const mergedOptions = {
      scopes: ['thread:t-9', 'resource:r-9'],
      memory: undefined,
    };

    const scope = await resolveScope(memoryAgent(['org:acme']), mergedOptions);

    const expected = resolveAgentScopes({
      requestContext: new RequestContext(),
      agentScopes: [...mergedOptions.scopes, 'org:acme'],
      callScopes: mergedOptions.scopes,
      memory: undefined,
    });

    expect(scope).not.toBeNull();
    expect(scope!.threadId).toBe(expected.threadId);
    expect(scope!.resourceId).toBe(expected.resourceId);
    expect(scope!.scopeKey).toBe('t-9|r-9');
  });

  it('ignores a top-level threadId exactly like the main resolver call shape does', async () => {
    // Modern AgentExecutionOptions has no top-level threadId; if one leaks into
    // mergedOptions it must not alter identity in either resolver path.
    const mergedOptions = {
      scopes: ['org:acme'],
      threadId: 'rogue-top-level-thread',
      memory: { thread: 'thread-real' },
    };

    const scope = await resolveScope(memoryAgent(), mergedOptions);

    expect(scope).not.toBeNull();
    expect(scope!.threadId).toBe('thread-real');
    expect(scope!.scopeKey).toBe('thread-real|');
  });
});
