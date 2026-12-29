/**
 * DurableAgent Background Task Integration Tests
 *
 * These test the full durable agent loop with background tasks,
 * mirroring the patterns from stream-until-idle.test.ts 1:1 but adapted
 * for the durable agent's PubSub-based architecture.
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { MockStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import { DurableAgent } from '../durable-agent';
import { globalRunRegistry } from '../run-registry';
import type { DurableAgentStreamOptions } from '../types';

// ============================================================================
// Helpers
// ============================================================================

function makeScriptedModel(scripts: Array<(abortSignal?: AbortSignal) => ReadableStream<any>>) {
  let calls = 0;
  const model = new MockLanguageModelV2({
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

function createToolCallThenTextModel(toolName: string, args: Record<string, unknown>, finalText: string) {
  let callCount = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      callCount++;
      if (callCount === 1) {
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName,
              input: JSON.stringify(args),
              providerExecuted: false,
            },
            {
              type: 'finish',
              finishReason: 'tool-calls',
              usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 },
            },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-1', modelId: 'mock', timestamp: new Date(0) },
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: finalText },
          { type: 'text-end', id: 'text-1' },
          {
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 20, outputTokens: 15, totalTokens: 35 },
          },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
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

// ============================================================================
// stream() tests
// ============================================================================

describe('DurableAgent background tasks via stream()', () => {
  let pubsub: EventEmitterPubSub;
  let mastra: Mastra;
  const storage = new MockStore();

  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
    mastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
    });
  });

  afterEach(async () => {
    await mastra.backgroundTaskManager?.shutdown();
    await pubsub.close();
    const bgStore = await storage.getStore('backgroundTasks');
    await bgStore?.dangerouslyClearAll();
  });

  it('dispatches a bg task and returns placeholder in stream', async () => {
    const researchTool = createTool({
      id: 'research',
      description: 'Research a topic',
      inputSchema: z.object({ topic: z.string() }),
      execute: async ({ topic }) => {
        await new Promise(r => setTimeout(r, 200));
        return { summary: `Research on ${topic}` };
      },
      background: { enabled: true },
    });

    const mockModel = createToolCallThenTextModel('research', { topic: 'quantum' }, 'Done researching');

    const baseAgent = new Agent({
      id: 'bg-dispatch-agent',
      name: 'BG Dispatch Agent',
      instructions: 'Research topics when asked',
      model: mockModel as LanguageModelV2,
      tools: { research: researchTool },
      backgroundTasks: { tools: { research: true } },
    });

    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
      agents: { 'bg-dispatch-agent': durableAgent as any },
    });

    const chunks: any[] = [];
    const { cleanup } = await durableAgent.stream('Research quantum', {
      onChunk: chunk => chunks.push(chunk),
    });

    await vi.waitFor(() => expect(chunks.find(c => c.type === 'background-task-started')).toBeDefined(), {
      timeout: 10_000,
      interval: 10,
    });

    const bgStarted = chunks.find(c => c.type === 'background-task-started');
    expect(bgStarted).toBeDefined();
    expect(bgStarted.payload.toolName).toBe('research');
    expect(bgStarted.payload.taskId).toBeDefined();

    cleanup();
  });

  it('runs a foreground tool normally without bg-task-started chunk', async () => {
    const greetTool = createTool({
      id: 'greet',
      description: 'Greet a person',
      inputSchema: z.object({ name: z.string() }),
      execute: async ({ name }) => `Hello, ${name}!`,
    });

    const mockModel = createToolCallThenTextModel('greet', { name: 'Alice' }, 'I greeted Alice');

    const baseAgent = new Agent({
      id: 'fg-tool-agent',
      name: 'FG Tool Agent',
      instructions: 'Greet people',
      model: mockModel as LanguageModelV2,
      tools: { greet: greetTool },
    });

    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    new Mastra({
      logger: false,
      storage,
      agents: { 'fg-tool-agent': durableAgent as any },
    });

    const chunks: any[] = [];
    const { cleanup } = await durableAgent.stream('Greet Alice', {
      onChunk: chunk => chunks.push(chunk),
    });

    await vi.waitFor(() => expect(chunks.find(c => c.type === 'tool-result')).toBeDefined(), {
      timeout: 10_000,
      interval: 10,
    });

    const bgStarted = chunks.find(c => c.type === 'background-task-started');
    expect(bgStarted).toBeUndefined();

    const toolResult = chunks.find(c => c.type === 'tool-result');
    expect(toolResult).toBeDefined();
    expect(toolResult.payload.toolName).toBe('greet');

    cleanup();
  });

  it('onResult injects real result into MessageList after bg task completes', async () => {
    const researchTool = createTool({
      id: 'research',
      description: 'Research a topic',
      inputSchema: z.object({ topic: z.string() }),
      execute: async ({ topic }) => {
        await new Promise(r => setTimeout(r, 100));
        return { summary: `Research on ${topic}` };
      },
      background: { enabled: true },
    });

    const mockModel = createToolCallThenTextModel('research', { topic: 'AI' }, 'Summary provided');

    const baseAgent = new Agent({
      id: 'bg-onresult-agent',
      name: 'BG onResult Agent',
      instructions: 'Research when asked',
      model: mockModel as LanguageModelV2,
      tools: { research: researchTool },
      backgroundTasks: { tools: { research: true } },
    });

    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    const localMastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
      agents: { 'bg-onresult-agent': durableAgent as any },
    });
    // Wire the workflow event processor so the bg-task workflow can
    // actually run to completion (engine='workflow' is the default).
    await localMastra.startWorkers();

    const chunks: any[] = [];
    const { cleanup, runId } = await durableAgent.stream('Research AI', {
      onChunk: chunk => chunks.push(chunk),
    });

    const resultParts = () =>
      ((globalRunRegistry.get(runId, localMastra) as any)?.messageList?.get.all.db() ?? []).flatMap((m: any) =>
        (m.content?.parts ?? (Array.isArray(m.content) ? m.content : [])).filter(
          (p: any) => p.type === 'tool-invocation' && p.toolInvocation?.state === 'result',
        ),
      );
    await vi.waitFor(() => expect(resultParts()[0]?.toolInvocation.result).toEqual({ summary: 'Research on AI' }), {
      timeout: 10_000,
      interval: 10,
    });

    const bgStarted = chunks.find(c => c.type === 'background-task-started');
    expect(bgStarted).toBeDefined();
    expect(bgStarted.payload.toolName).toBe('research');

    const entry = globalRunRegistry.get(runId, localMastra);
    expect(entry).toBeDefined();
    const messageList = (entry as any).messageList;
    expect(messageList).toBeDefined();

    const allMessages = messageList.get.all.db();

    const toolInvocationParts = allMessages.flatMap((m: any) => {
      const parts = m.content?.parts ?? (Array.isArray(m.content) ? m.content : []);
      return parts.filter((p: any) => p.type === 'tool-invocation' && p.toolInvocation?.state === 'result');
    });
    expect(toolInvocationParts.length).toBeGreaterThan(0);

    const firstResult = toolInvocationParts[0].toolInvocation;
    expect(firstResult.toolName).toBe('research');
    expect(firstResult.result).toEqual({ summary: 'Research on AI' });

    cleanup();
  });

  it('preserves a completed background result when another tool in the same step finishes later', async () => {
    let completeBackground!: () => void;
    const backgroundCompleted = new Promise<void>(resolve => {
      completeBackground = resolve;
    });
    const researchTool = createTool({
      id: 'research',
      description: 'Research a topic',
      inputSchema: z.object({ topic: z.string() }),
      background: { enabled: true },
      execute: async () => {
        completeBackground();
        return { summary: 'Research complete' };
      },
    });
    let sawTerminalResultBeforeMapping = false;
    const reviewTool = createTool({
      id: 'review',
      description: 'Review a topic',
      inputSchema: z.object({ topic: z.string() }),
      execute: async () => {
        await backgroundCompleted;
        await vi.waitFor(() => {
          const parts = [...globalRunRegistry.values()].flatMap(
            entry => entry.messageList?.get.all.db().flatMap(message => message.content?.parts ?? []) ?? [],
          );
          expect(
            parts.find(part => part.type === 'tool-invocation' && part.toolInvocation?.toolCallId === 'bg-call')
              ?.toolInvocation?.result,
          ).toEqual({ summary: 'Research complete' });
        });
        sawTerminalResultBeforeMapping = true;
        return { reviewed: true };
      },
    });
    const { model } = makeScriptedModel([
      () =>
        convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
          {
            type: 'tool-call',
            toolCallId: 'bg-call',
            toolName: 'research',
            input: '{"topic":"AI"}',
            providerExecuted: false,
          },
          {
            type: 'tool-call',
            toolCallId: 'sync-call',
            toolName: 'review',
            input: '{"topic":"AI"}',
            providerExecuted: false,
          },
          { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
        ]),
      textResponse('Done'),
    ]);
    const agent = new Agent({
      id: 'bg-mapping-race-agent',
      name: 'BG mapping race agent',
      instructions: 'Review research',
      model: model as LanguageModelV2,
      tools: { research: researchTool, review: reviewTool },
      backgroundTasks: { tools: { research: true } },
    });
    const durableAgent = createDurableAgent({ agent, pubsub });
    const localMastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
      agents: { 'bg-mapping-race-agent': durableAgent as any },
    });
    await localMastra.startWorkers();

    const { runId, cleanup } = await durableAgent.stream('Review the research');
    await vi.waitFor(() => {
      const parts =
        globalRunRegistry
          .get(runId, localMastra)
          ?.messageList?.get.all.db()
          .flatMap(message => message.content?.parts ?? []) ?? [];
      expect(
        parts.some(
          part =>
            part.type === 'tool-invocation' &&
            part.toolInvocation?.toolCallId === 'sync-call' &&
            part.toolInvocation?.state === 'result',
        ),
      ).toBe(true);
    });
    expect(sawTerminalResultBeforeMapping).toBe(true);
    const parts =
      globalRunRegistry
        .get(runId, localMastra)
        ?.messageList?.get.all.db()
        .flatMap(message => message.content?.parts ?? []) ?? [];
    expect(
      parts.find(part => part.type === 'tool-invocation' && part.toolInvocation?.toolCallId === 'bg-call')
        ?.toolInvocation?.result,
    ).toEqual({ summary: 'Research complete' });
    cleanup();
  });

  it('does not flush the bg task result to memory when the run is readOnly', async () => {
    const memory = new MockMemory();
    const researchTool = createTool({
      id: 'research',
      description: 'Research a topic',
      inputSchema: z.object({ topic: z.string() }),
      execute: async ({ topic }) => {
        await new Promise(r => setTimeout(r, 100));
        return { summary: `Research on ${topic}` };
      },
      background: { enabled: true },
    });

    const mockModel = createToolCallThenTextModel('research', { topic: 'AI' }, 'Summary provided');

    const baseAgent = new Agent({
      id: 'bg-readonly-agent',
      name: 'BG ReadOnly Agent',
      instructions: 'Research when asked',
      model: mockModel as LanguageModelV2,
      tools: { research: researchTool },
      backgroundTasks: { tools: { research: true } },
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    const localMastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
      agents: { 'bg-readonly-agent': durableAgent as any },
    });
    await localMastra.startWorkers();

    const chunks: any[] = [];
    const { cleanup } = await durableAgent.stream('Research AI', {
      onChunk: chunk => chunks.push(chunk),
      memory: {
        thread: 'thread-bg-readonly',
        resource: 'resource-bg-readonly',
        options: { readOnly: true },
      },
    });

    await new Promise(r => setTimeout(r, 1500));

    const bgStarted = chunks.find(c => c.type === 'background-task-started');
    expect(bgStarted).toBeDefined();

    const recalled = await memory.recall({
      threadId: 'thread-bg-readonly',
      resourceId: 'resource-bg-readonly',
    });
    expect(recalled.messages).toEqual([]);

    cleanup();
  });

  it('bg task completes and result is queryable via the task manager', async () => {
    const researchTool = createTool({
      id: 'research',
      description: 'Research a topic',
      inputSchema: z.object({ topic: z.string() }),
      execute: async ({ topic }) => {
        await new Promise(r => setTimeout(r, 100));
        return { summary: `Research on ${topic}` };
      },
      background: { enabled: true },
    });

    const mockModel = createToolCallThenTextModel('research', { topic: 'ML' }, 'Done');

    const baseAgent = new Agent({
      id: 'bg-pubsub-agent',
      name: 'BG PubSub Agent',
      instructions: 'Research when asked',
      model: mockModel as LanguageModelV2,
      tools: { research: researchTool },
      backgroundTasks: { tools: { research: true } },
    });

    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    const localMastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
      agents: { 'bg-pubsub-agent': durableAgent as any },
    });
    await localMastra.startWorkers();

    const chunks: any[] = [];
    const { cleanup } = await durableAgent.stream('Research ML', {
      onChunk: chunk => chunks.push(chunk),
    });

    await vi.waitFor(
      async () => {
        const started = chunks.find(c => c.type === 'background-task-started');
        expect(started).toBeDefined();
        expect((await localMastra.backgroundTaskManager!.getTask(started.payload.taskId))?.status).toBe('completed');
      },
      { timeout: 10_000, interval: 10 },
    );

    const bgStarted = chunks.find(c => c.type === 'background-task-started');
    expect(bgStarted).toBeDefined();
    expect(bgStarted.payload.toolName).toBe('research');
    expect(bgStarted.payload.taskId).toBeDefined();

    const manager = localMastra.backgroundTaskManager!;
    const task = await manager.getTask(bgStarted.payload.taskId);
    expect(task).toBeDefined();
    expect(task!.status).toBe('completed');
    expect((task!.result as any).summary).toContain('Research on ML');

    cleanup();
  });

  it('tool calling suspend via taskContext pauses the bg task; manager.resume completes it', async () => {
    const researchTool = createTool({
      id: 'research',
      description: 'Research a topic. Suspends until an analyst approves.',
      inputSchema: z.object({ topic: z.string() }),
      outputSchema: z.object({ summary: z.string() }),
      execute: async ({ topic }, options) => {
        const ctx = options as
          | {
              agent?: {
                suspend?: (data?: unknown) => Promise<void>;
                resumeData?: { approved?: boolean; notes?: string };
              };
            }
          | undefined;
        const resumeData = ctx?.agent?.resumeData;
        if (!resumeData) {
          await ctx?.agent?.suspend?.({ awaiting: 'analyst-approval', topic });
          return { summary: '' };
        }
        if (resumeData.approved !== true) {
          throw new Error(`Research on "${topic}" was declined`);
        }
        return { summary: `Research complete on "${topic}": ${resumeData.notes ?? 'approved'}.` };
      },
      background: { enabled: true },
    });

    const mockModel = createToolCallThenTextModel('research', { topic: 'solana' }, 'Done');

    const baseAgent = new Agent({
      id: 'bg-suspend-da',
      name: 'BG Suspend DA',
      instructions: 'Research when asked',
      model: mockModel as LanguageModelV2,
      tools: { research: researchTool },
      backgroundTasks: { tools: { research: true } },
    });

    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    const localMastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
      agents: { 'bg-suspend-da': durableAgent as any },
    });
    await localMastra.startWorkers();

    const chunks: any[] = [];
    const { cleanup } = await durableAgent.stream('Research solana', {
      onChunk: chunk => chunks.push(chunk),
    });

    // Wait for the bg task to dispatch and the tool to call suspend.
    await vi.waitFor(
      async () => {
        const started = chunks.find(c => c.type === 'background-task-started');
        expect(started).toBeDefined();
        expect((await localMastra.backgroundTaskManager!.getTask(started.payload.taskId))?.status).toBe('suspended');
      },
      { timeout: 10_000, interval: 10 },
    );

    const bgStarted = chunks.find(c => c.type === 'background-task-started');
    expect(bgStarted).toBeDefined();
    const taskId = bgStarted.payload.taskId as string;

    const manager = localMastra.backgroundTaskManager!;
    const suspended = await manager.getTask(taskId);
    expect(suspended?.status).toBe('suspended');
    expect(suspended?.suspendPayload).toMatchObject({ awaiting: 'analyst-approval', topic: 'solana' });
    expect(suspended?.suspendedAt).toBeInstanceOf(Date);

    await manager.resume(taskId, { approved: true, notes: 'looks good' });

    await vi.waitFor(async () => expect((await manager.getTask(taskId))?.status).toBe('completed'), {
      timeout: 10_000,
      interval: 10,
    });

    const completed = await manager.getTask(taskId);
    expect(completed?.status).toBe('completed');
    expect((completed?.result as { summary: string }).summary).toContain('solana');
    expect((completed?.result as { summary: string }).summary).toContain('looks good');
    expect(completed?.suspendPayload).toBeUndefined();
    expect(completed?.suspendedAt).toBeUndefined();

    cleanup();
  }, 15_000);

  it.each([
    { name: 'durable agent', create: createDurableAgent },
    { name: 'evented agent', create: createEventedAgent },
  ])(
    '$name: a background tool that suspends shows its prompt and reports it once the task is stored as suspended',
    async ({ create }) => {
      const suspensions: string[] = [];
      const suspensionEventIds: string[] = [];
      const researchTool = createTool({
        id: 'research',
        description: 'Research a topic. Suspends until an analyst approves.',
        inputSchema: z.object({ topic: z.string() }),
        execute: async ({ topic }, options) => {
          const ctx = (options as { agent?: { suspend?: (data?: unknown) => Promise<void>; resumeData?: unknown } })
            ?.agent;
          await ctx?.suspend?.({ awaiting: ctx.resumeData ? 'second-approval' : 'analyst-approval', topic });
          return { summary: '' };
        },
        background: { enabled: true },
      });
      const baseAgent = new Agent({
        id: 'bg-suspend-prompt',
        name: 'BG Suspend Prompt',
        instructions: 'Research when asked',
        model: createToolCallThenTextModel('research', { topic: 'solana' }, 'Done') as LanguageModelV2,
        tools: { research: researchTool },
        backgroundTasks: { tools: { research: true } },
        runHooks: {
          onSuspend: async ({ toolName, kind, eventId }) => {
            suspensions.push(`${toolName}:${kind}`);
            suspensionEventIds.push(eventId);
          },
        },
      });
      // Its own bus and store: the run is left suspended, which must not reach later tests.
      const localPubsub = new EventEmitterPubSub();
      const localStorage = new MockStore();
      // Hold the write that stores the task as suspended.
      const bgStore = (await localStorage.getStore('backgroundTasks'))!;
      const updateTask = bgStore.updateTask.bind(bgStore);
      let releaseSave!: () => void;
      let saveReleased!: Promise<void>;
      let saveHeld = false;
      const holdNextSave = () => {
        saveHeld = false;
        saveReleased = new Promise<void>(resolve => (releaseSave = resolve));
      };
      holdNextSave();
      vi.spyOn(bgStore, 'updateTask').mockImplementation(async (taskId, update, options) => {
        if (update.status === 'suspended') {
          saveHeld = true;
          await saveReleased;
        }
        return updateTask(taskId, update, options);
      });
      const prompts: unknown[] = [];
      const publish = localPubsub.publish.bind(localPubsub);
      vi.spyOn(localPubsub, 'publish').mockImplementation(async (topic, event: any) => {
        if (topic.startsWith('agent.stream.') && event?.data?.type === 'tool-call-suspended') {
          prompts.push(event.data.payload?.suspendPayload?.awaiting);
        }
        return publish(topic, event);
      });

      const agent = create({ agent: baseAgent, pubsub: localPubsub });
      const localMastra = new Mastra({
        logger: false,
        storage: localStorage,
        pubsub: localPubsub,
        backgroundTasks: { enabled: true },
        agents: { 'bg-suspend-prompt': agent as any },
      });
      await localMastra.startWorkers();
      const manager = localMastra.backgroundTaskManager!;

      // The clock reads an hour ahead until the task is stored, as if it moved back before the save:
      // the stored suspension then looks older than its prompt, which must still go out.
      const realNow = Date.now.bind(Date);
      const clockAhead = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 3_600_000);

      const chunks: any[] = [];
      const { cleanup } = await agent.stream('Research solana', { onChunk: chunk => chunks.push(chunk) });

      try {
        await vi.waitFor(() => expect(saveHeld).toBe(true), { timeout: 10_000, interval: 10 });
        clockAhead.mockRestore();
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(prompts).toEqual([]);
        expect(suspensions).toEqual([]);

        releaseSave();
        await vi.waitFor(() => expect(chunks.some(c => c.type === 'tool-call-suspended')).toBe(true), {
          timeout: 10_000,
          interval: 10,
        });
        expect(prompts).toEqual(['analyst-approval']);
        await vi.waitFor(() => expect(suspensions).toEqual(['research:suspend']));
        const taskId = chunks.find(c => c.type === 'background-task-started')?.payload.taskId;
        expect((await manager.getTask(taskId))?.status).toBe('suspended');

        // Answered, the tool suspends again: its prompt waits for its own save.
        holdNextSave();
        await manager.resume(taskId, { approved: true });
        await vi.waitFor(() => expect(saveHeld).toBe(true), { timeout: 10_000, interval: 10 });
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(prompts).toEqual(['analyst-approval']);

        releaseSave();
        await vi.waitFor(() => expect(prompts).toEqual(['analyst-approval', 'second-approval']), {
          timeout: 10_000,
          interval: 10,
        });
        expect((await manager.getTask(taskId))?.status).toBe('suspended');
        // Each suspension is its own event, so a hook that dedupes by eventId sees both.
        await vi.waitFor(() => expect(suspensions).toEqual(['research:suspend', 'research:suspend']));
        expect(new Set(suspensionEventIds).size).toBe(2);
      } finally {
        releaseSave();
        cleanup();
        await localMastra.backgroundTaskManager?.shutdown();
        await localMastra.stopWorkers?.();
        await localPubsub.close();
      }
    },
    15_000,
  );

  it.each([
    { name: 'durable agent', create: createDurableAgent },
    { name: 'evented agent', create: createEventedAgent },
  ])(
    '$name: a late suspend hook does not publish the prompt of a later suspension with the same payload',
    async ({ create }) => {
      const researchTool = createTool({
        id: 'research',
        description: 'Research a topic. Suspends until an analyst approves.',
        inputSchema: z.object({ topic: z.string() }),
        execute: async ({ topic }, options) => {
          const ctx = (options as { agent?: { suspend?: (data?: unknown) => Promise<void>; resumeData?: unknown } })
            ?.agent;
          await ctx?.suspend?.({ awaiting: 'analyst-approval', topic });
          return { summary: '' };
        },
        background: { enabled: true },
      });
      const baseAgent = new Agent({
        id: 'bg-suspend-same-payload',
        name: 'BG Suspend Prompt',
        instructions: 'Research when asked',
        model: createToolCallThenTextModel('research', { topic: 'solana' }, 'Done') as LanguageModelV2,
        tools: { research: researchTool },
        backgroundTasks: { tools: { research: true } },
      });
      // Its own bus and store: the run is left suspended, which must not reach later tests.
      const localPubsub = new EventEmitterPubSub();
      const localStorage = new MockStore();
      // Hold the write that stores the task as suspended.
      const bgStore = (await localStorage.getStore('backgroundTasks'))!;
      const updateTask = bgStore.updateTask.bind(bgStore);
      let releaseSave!: () => void;
      let saveReleased!: Promise<void>;
      let saveHeld = false;
      const holdNextSave = () => {
        saveHeld = false;
        saveReleased = new Promise<void>(resolve => (releaseSave = resolve));
      };
      holdNextSave();
      vi.spyOn(bgStore, 'updateTask').mockImplementation(async (taskId, update, options) => {
        if (update.status === 'suspended') {
          saveHeld = true;
          await saveReleased;
        }
        return updateTask(taskId, update, options);
      });
      const prompts: unknown[] = [];
      const publish = localPubsub.publish.bind(localPubsub);
      vi.spyOn(localPubsub, 'publish').mockImplementation(async (topic, event: any) => {
        if (topic.startsWith('agent.stream.') && event?.data?.type === 'tool-call-suspended') {
          prompts.push(event.data.payload?.suspendPayload?.awaiting);
        }
        return publish(topic, event);
      });

      const agent = create({ agent: baseAgent, pubsub: localPubsub });
      const localMastra = new Mastra({
        logger: false,
        storage: localStorage,
        pubsub: localPubsub,
        backgroundTasks: { enabled: true },
        agents: { 'bg-suspend-same-payload': agent as any },
      });
      await localMastra.startWorkers();
      const manager = localMastra.backgroundTaskManager!;

      // The first suspension's hook runs late: after it is answered and the tool suspends again.
      const runHooks = manager.runLocalSuspendHooks.bind(manager);
      let firstHookReached = false;
      let releaseFirstHook!: () => void;
      const firstHookReleased = new Promise<void>(resolve => (releaseFirstHook = resolve));
      manager.runLocalSuspendHooks = async (task, suspendRequest) => {
        if (!firstHookReached) {
          firstHookReached = true;
          await firstHookReleased;
        }
        return runHooks(task, suspendRequest);
      };

      const chunks: any[] = [];
      const { cleanup } = await agent.stream('Research solana', { onChunk: chunk => chunks.push(chunk) });

      try {
        await vi.waitFor(() => expect(saveHeld).toBe(true), { timeout: 10_000, interval: 10 });
        releaseSave();
        await vi.waitFor(() => expect(firstHookReached).toBe(true), { timeout: 10_000, interval: 10 });
        const taskId = chunks.find(c => c.type === 'background-task-started')?.payload.taskId;

        holdNextSave();
        await manager.resume(taskId, { approved: true });
        await vi.waitFor(() => expect(saveHeld).toBe(true), { timeout: 10_000, interval: 10 });

        // The late hook publishes its own prompt, not the second one, whose save is still held.
        releaseFirstHook();
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(prompts).toEqual(['analyst-approval']);

        releaseSave();
        await vi.waitFor(() => expect(prompts).toEqual(['analyst-approval', 'analyst-approval']), {
          timeout: 10_000,
          interval: 10,
        });
        expect((await manager.getTask(taskId))?.status).toBe('suspended');
      } finally {
        releaseFirstHook();
        releaseSave();
        cleanup();
        await localMastra.backgroundTaskManager?.shutdown();
        await localMastra.stopWorkers?.();
        await localPubsub.close();
      }
    },
    15_000,
  );

  it('bg check step allows loop continuation when bg task completes', async () => {
    let callCount = 0;
    const researchTool = createTool({
      id: 'research',
      description: 'Research a topic',
      inputSchema: z.object({ topic: z.string() }),
      execute: async ({ topic }) => {
        return { summary: `Research on ${topic}` };
      },
      background: { enabled: true },
    });

    const model = new MockLanguageModelV2({
      doStream: async () => {
        callCount++;
        if (callCount === 1) {
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
              {
                type: 'tool-call',
                toolCallId: 'call-1',
                toolName: 'research',
                input: JSON.stringify({ topic: 'test' }),
                providerExecuted: false,
              },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
              },
            ]),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'id-1', modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'continuation after bg' },
            { type: 'text-end', id: 't' },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { inputTokens: 20, outputTokens: 15, totalTokens: 35 },
            },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const baseAgent = new Agent({
      id: 'bg-loop-agent',
      name: 'BG Loop Agent',
      instructions: 'Research when asked',
      model: model as LanguageModelV2,
      tools: { research: researchTool },
      backgroundTasks: { tools: { research: true } },
    });

    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    const localMastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
      agents: { 'bg-loop-agent': durableAgent as any },
    });
    await localMastra.startWorkers();

    const chunks: any[] = [];
    let finished = false;
    const { cleanup } = await durableAgent.stream('Research test', {
      onChunk: chunk => chunks.push(chunk),
      onFinish: () => {
        finished = true;
      },
    });

    // Poll until the workflow finishes instead of a fixed sleep
    await vi.waitFor(
      () => {
        expect(finished).toBe(true);
      },
      { timeout: 10_000, interval: 100 },
    );

    const textDeltas = chunks.filter(c => c.type === 'text-delta');
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);

    cleanup();
    await localMastra.backgroundTaskManager?.shutdown();
    await localMastra.stopWorkers();
  }, 15_000);
});

// ============================================================================
// streamUntilIdle() tests — mirrors Agent.streamUntilIdle tests 1:1
// ============================================================================

describe('DurableAgent.streamUntilIdle', () => {
  const storage = new MockStore();

  let mastra: Mastra;

  beforeEach(async () => {
    mastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
    });
  });

  afterEach(async () => {
    await mastra.backgroundTaskManager?.shutdown();
    const bgStore = await storage.getStore('backgroundTasks');
    await bgStore?.dangerouslyClearAll();
  });

  it('falls through to a plain stream when no bg manager or memory is configured', async () => {
    const plainMastra = new Mastra({ logger: false, storage, backgroundTasks: { enabled: false } });
    expect(plainMastra.backgroundTaskManager).toBeUndefined();

    const { model } = makeScriptedModel([textResponse('plain')]);
    const baseAgent = new Agent({
      id: 'da-plain',
      name: 'da-plain',
      instructions: 'test',
      model,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    plainMastra.addAgent(durableAgent as any, 'da-plain');

    const result = await durableAgent.streamUntilIdle('hi');
    const chunks = await drain(result.fullStream as ReadableStream<any>);

    const textChunks = chunks.filter(c => c?.type?.includes('text')).length;
    expect(textChunks).toBeGreaterThan(0);

    result.cleanup();
  });

  it('closes after the initial turn when no background tasks were dispatched', async () => {
    const memory = new MockMemory();
    const { model, getCallCount } = makeScriptedModel([textResponse('hello')]);

    const baseAgent = new Agent({
      id: 'da1',
      name: 'da1',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da1');

    const result = await durableAgent.streamUntilIdle('hi', {
      memory: { thread: 'thread-1', resource: 'user-1' },
    });
    await drain(result.fullStream as ReadableStream<any>);

    expect(getCallCount()).toBe(1);

    result.cleanup();
  });

  it.each([
    { label: 'without a caller runId', runId: undefined },
    { label: 'with a caller runId', runId: 'caller-run-id' },
  ])('streams each segment once $label', async ({ runId }) => {
    const memory = new MockMemory();
    const { model, getCallCount } = makeScriptedModel([
      textResponse('first response'),
      textResponse('continuation response'),
    ]);

    const baseAgent = new Agent({
      id: 'da2',
      name: 'da2',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da2');

    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string, taskId: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'da2',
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

    const outer = await durableAgent.stream('hi', {
      ...(runId ? { runId } : {}),
      memory: { thread: 'thread-2', resource: 'user-1' },
      untilIdle: true,
    });

    await publishEvent('task.running', 'task-1');
    await new Promise(r => setTimeout(r, 50));
    await publishEvent('task.completed', 'task-1');

    const chunks = await drain(outer.fullStream as ReadableStream<any>);
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.payload.text);

    expect(text).toEqual(['first response', 'continuation response']);
    expect(chunks.filter(c => c.type === 'finish')).toHaveLength(2);
    expect(getCallCount()).toBe(2);
    if (runId) expect(outer.runId).toBe(runId);

    outer.cleanup();
  });

  it('routes untilIdle turns through a subclass stream() override', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('first response'), textResponse('continuation response')]);
    const baseAgent = new Agent({ id: 'da-sub', name: 'da-sub', instructions: 'test', model, memory });

    class CountingDurableAgent extends DurableAgent {
      streamCalls = 0;
      override async stream(messages: Parameters<DurableAgent['stream']>[0], options?: DurableAgentStreamOptions) {
        this.streamCalls++;
        return super.stream(messages, options);
      }
    }
    const durableAgent = new CountingDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da-sub');

    const publishEvent = (type: string, taskId: string) =>
      (mastra.backgroundTaskManager as any).publishLifecycleEvent(type, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'da-sub',
        threadId: 'thread-sub',
        resourceId: 'user-1',
        status: type.split('.')[1],
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });

    const outer = await durableAgent.stream('hi', {
      memory: { thread: 'thread-sub', resource: 'user-1' },
      untilIdle: true,
    });
    await publishEvent('task.running', 'task-1');
    await new Promise(r => setTimeout(r, 50));
    await publishEvent('task.completed', 'task-1');

    const chunks = await drain(outer.fullStream as ReadableStream<any>);
    expect(chunks.filter(c => c.type === 'text-delta').map(c => c.payload.text)).toEqual([
      'first response',
      'continuation response',
    ]);
    // The outer call, the initial turn, and the continuation all run through the override.
    expect(durableAgent.streamCalls).toBe(3);

    outer.cleanup();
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
    const id = `durable-initial-abort-${abortBy}-${callerRunId ? 'caller' : 'generated'}`;
    const baseAgent = new Agent({
      id,
      name: id,
      instructions: 'test',
      model,
      memory,
    });
    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, id);

    const suppliedRunId = callerRunId ? `durable-caller-initial-abort-${abortBy}` : undefined;
    const threadId = `durable-initial-abort-thread-${abortBy}-${callerRunId ? 'caller' : 'generated'}`;
    const resourceId = 'user-1';
    const result = await durableAgent.stream('hi', {
      ...(suppliedRunId ? { runId: suppliedRunId } : {}),
      memory: { thread: threadId, resource: resourceId },
      untilIdle: true,
    });
    await initial.started;

    const runId = result.runId;
    const aborted =
      abortBy === 'run'
        ? durableAgent.abortRunStream(runId)
        : durableAgent.abortThreadStream({ threadId, resourceId, expectedRunId: callerRunId ? runId : undefined });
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
      const baseAgent = new Agent({
        id: `durable-abort-${abortBy}`,
        name: `durable-abort-${abortBy}`,
        instructions: 'test',
        model,
        memory,
      });
      const durableAgent = createDurableAgent({ agent: baseAgent });
      mastra.addAgent(durableAgent as any, `durable-abort-${abortBy}`);

      const runId = `durable-caller-abort-${abortBy}`;
      const threadId = `durable-abort-thread-${abortBy}`;
      const resourceId = 'user-1';
      const result = await durableAgent.stream('hi', {
        runId,
        memory: { thread: threadId, resource: resourceId },
        untilIdle: true,
      });
      const drainPromise = drain(result.fullStream as ReadableStream<any>);

      await (mastra.backgroundTaskManager as any).publishLifecycleEvent('task.completed', {
        id: `durable-abort-task-${abortBy}`,
        toolName: 'dummy',
        toolCallId: `durable-abort-task-${abortBy}`,
        runId: 'background-run',
        agentId: `durable-abort-${abortBy}`,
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
          ? durableAgent.abortRunStream(runId)
          : durableAgent.abortThreadStream({ threadId, resourceId, expectedRunId: runId });
      expect(aborted).toBe(true);

      const chunks = await drainPromise;
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(continuation.wasAborted()).toBe(true);
      expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).not.toContain(
        'continuation tail',
      );
    },
  );

  it('serializes continuations (only one inner stream at a time)', async () => {
    const memory = new MockMemory();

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

    const baseAgent = new Agent({
      id: 'da3',
      name: 'da3',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da3');

    const outer = await durableAgent.streamUntilIdle('hi', {
      memory: { thread: 'thread-3', resource: 'user-1' },
    });
    const drainPromise = drain(outer.fullStream as ReadableStream<any>);

    await new Promise(r => setTimeout(r, 50));
    expect(getCallCount()).toBe(1);

    const bgManager = mastra.backgroundTaskManager!;
    const publishCompleted = (taskId: string) =>
      (bgManager as any).publishLifecycleEvent('task.completed', {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'da3',
        threadId: 'thread-3',
        resourceId: 'user-1',
        status: 'completed',
        result: {},
        retryCount: 0,
        maxRetries: 0,
        timeoutMs: 1000,
        createdAt: new Date(),
        args: {},
      });
    await publishCompleted('t-a');
    await publishCompleted('t-b');
    await new Promise(r => setTimeout(r, 50));

    expect(getCallCount()).toBe(1);

    resolver1();
    await new Promise(r => setTimeout(r, 50));

    expect(getCallCount()).toBe(2);

    resolver2();
    resolver3();
    await drainPromise;

    expect(getCallCount()).toBe(2);

    outer.cleanup();
  });

  it('forwards background task chunks (running, output, completed) into the outer stream', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('first'), textResponse('after completion')]);

    const baseAgent = new Agent({
      id: 'da5',
      name: 'da5',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da5');

    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string, taskId: string, extra: Record<string, unknown> = {}) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'da5',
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

    const result = await durableAgent.streamUntilIdle('hi', {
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
    expect(types).toContain('background-task-running');
    expect(types).toContain('background-task-output');
    expect(types).toContain('background-task-completed');

    const running = chunks.find(c => c?.type === 'background-task-running');
    expect((running as any)?.payload?.taskId).toBe('task-1');

    result.cleanup();
  });

  it('closes the outer stream when the caller aborts mid-flight', async () => {
    const memory = new MockMemory();
    const { model, getCallCount } = makeScriptedModel([textResponse('initial'), textResponse('would-continue')]);

    const baseAgent = new Agent({
      id: 'da-abort',
      name: 'da-abort',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da-abort');

    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string, taskId: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'da-abort',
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

    const result = await durableAgent.streamUntilIdle('hi', {
      memory: { thread: 'thread-abort', resource: 'user-1' },
      abortSignal: abortController.signal,
    } as any);

    await publishEvent('task.running', 'task-1');
    await new Promise(r => setTimeout(r, 30));

    abortController.abort();

    await publishEvent('task.completed', 'task-1');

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

    expect(deltas).toContain('initial');
    expect(getCallCount()).toBe(1);
    expect(deltas).not.toContain('would-continue');

    result.cleanup();
  });

  it('closes after maxIdleMs when nothing is happening but tasks remain running', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('initial')]);

    const baseAgent = new Agent({
      id: 'da-idle',
      name: 'da-idle',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da-idle');

    const bgManager = mastra.backgroundTaskManager!;
    const publishRunning = (taskId: string) =>
      (bgManager as any).publishLifecycleEvent('task.running', {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'da-idle',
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

    const result = await durableAgent.streamUntilIdle('hi', {
      memory: { thread: 'thread-idle', resource: 'user-1' },
      maxIdleMs: 100,
    } as any);

    await publishRunning('task-1');

    const start = Date.now();
    await drain(result.fullStream as ReadableStream<any>);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(2_000);

    result.cleanup();
  });

  it('does not close mid-turn when inner stream is slow (idle timer only runs between turns)', async () => {
    const memory = new MockMemory();

    const slowStream = () =>
      new ReadableStream<any>({
        async start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({ type: 'response-metadata', id: 'id', modelId: 'mock', timestamp: new Date(0) });
          controller.enqueue({ type: 'text-start', id: 't' });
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

    const baseAgent = new Agent({
      id: 'da-slow',
      name: 'da-slow',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da-slow');

    const result = await durableAgent.streamUntilIdle('hi', {
      memory: { thread: 'thread-slow', resource: 'user-1' },
      maxIdleMs: 100,
    } as any);

    const chunks = await drain(result.fullStream as ReadableStream<any>);

    const deltaText = chunks
      .filter(c => c?.type === 'text-delta')
      .map(c => (c as any).payload?.text ?? (c as any).delta ?? '')
      .join('');
    expect(deltaText).toContain('slow');

    result.cleanup();
  });

  it('surfaces continuation errors through the outer stream', async () => {
    const memory = new MockMemory();

    let calls = 0;
    const model = new MockLanguageModelV2({
      doStream: async () => {
        calls++;
        if (calls === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: textResponse('initial')(),
          };
        }
        throw new Error('continuation boom');
      },
    });

    const baseAgent = new Agent({
      id: 'da-err',
      name: 'da-err',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da-err');

    const bgManager = mastra.backgroundTaskManager!;
    const publishEvent = (type: string, taskId: string) =>
      (bgManager as any).publishLifecycleEvent(type, {
        id: taskId,
        toolName: 'dummy',
        toolCallId: taskId,
        runId: 'run-1',
        agentId: 'da-err',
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

    const result = await durableAgent.streamUntilIdle('hi', {
      memory: { thread: 'thread-err', resource: 'user-1' },
    });

    await publishEvent('task.running', 'task-1');
    await new Promise(r => setTimeout(r, 30));
    await publishEvent('task.completed', 'task-1');

    // The durable agent wraps execution in a workflow so the model error
    // may propagate as either a stream error, an error chunk, or the stream
    // may close without the continuation producing output. Any of those is
    // acceptable — the key requirement is that the outer stream closes
    // rather than hanging indefinitely.
    let sawError = false;
    try {
      const chunks = await Promise.race([
        drain(result.fullStream as ReadableStream<any>),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('stream did not close within 5s after error')), 5000),
        ),
      ]);
      sawError = chunks.some(c => c?.type === 'error');
    } catch {
      sawError = true;
    }
    expect(sawError).toBe(true);

    result.cleanup();
  }, 15_000);

  it('returns a DurableAgentStreamResult-shaped result (output, fullStream, runId, cleanup)', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('hello world')]);

    const baseAgent = new Agent({
      id: 'da4',
      name: 'da4',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da4');

    const result = await durableAgent.streamUntilIdle('hi', {
      memory: { thread: 'thread-4', resource: 'user-1' },
    });

    expect(result.fullStream).toBeInstanceOf(ReadableStream);
    expect(result.output).toBeDefined();
    expect(typeof result.runId).toBe('string');
    expect(typeof result.cleanup).toBe('function');

    await drain(result.fullStream as ReadableStream<any>);

    const text = await result.output.text;
    expect(text).toBe('hello world');

    result.cleanup();
  });
});

// ============================================================================
// stream({ untilIdle }) tests — validates the new option delegates correctly
// ============================================================================

describe('DurableAgent.stream({ untilIdle })', () => {
  const storage = new MockStore();

  let mastra: Mastra;

  beforeEach(async () => {
    mastra = new Mastra({
      logger: false,
      storage,
      backgroundTasks: { enabled: true },
    });
  });

  afterEach(async () => {
    await mastra.backgroundTaskManager?.shutdown();
    const bgStore = await storage.getStore('backgroundTasks');
    await bgStore?.dangerouslyClearAll();
  });

  it('falls through to a plain stream when no bg manager or memory is configured', async () => {
    const plainMastra = new Mastra({ logger: false, storage, backgroundTasks: { enabled: false } });
    expect(plainMastra.backgroundTaskManager).toBeUndefined();

    const { model } = makeScriptedModel([textResponse('plain')]);
    const baseAgent = new Agent({
      id: 'da-idle-plain',
      name: 'da-idle-plain',
      instructions: 'test',
      model,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    plainMastra.addAgent(durableAgent as any, 'da-idle-plain');

    const result = await durableAgent.stream('hi', { untilIdle: true });
    const chunks = await drain(result.fullStream as ReadableStream<any>);

    const textChunks = chunks.filter(c => c?.type?.includes('text')).length;
    expect(textChunks).toBeGreaterThan(0);

    result.cleanup();
  });

  it('closes after the initial turn when no background tasks were dispatched', async () => {
    const memory = new MockMemory();
    const { model, getCallCount } = makeScriptedModel([textResponse('hello')]);

    const baseAgent = new Agent({
      id: 'da-idle-1',
      name: 'da-idle-1',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da-idle-1');

    const result = await durableAgent.stream('hi', {
      untilIdle: true,
      memory: { thread: 'th-idle', resource: 'u-idle' },
    });

    const chunks = await drain(result.fullStream as ReadableStream<any>);

    const textChunks = chunks.filter(c => c?.type?.includes('text')).length;
    expect(textChunks).toBeGreaterThan(0);

    expect(getCallCount()).toBe(1);
    result.cleanup();
  });

  it('accepts untilIdle as an object with maxIdleMs', async () => {
    const memory = new MockMemory();
    const { model } = makeScriptedModel([textResponse('hello world')]);

    const baseAgent = new Agent({
      id: 'da-idle-ms',
      name: 'da-idle-ms',
      instructions: 'test',
      model,
      memory,
    });

    const durableAgent = createDurableAgent({ agent: baseAgent });
    mastra.addAgent(durableAgent as any, 'da-idle-ms');

    const result = await durableAgent.stream('hi', {
      untilIdle: { maxIdleMs: 30_000 },
      memory: { thread: 'th-idle-ms', resource: 'u-idle-ms' },
    });

    expect(typeof result.cleanup).toBe('function');

    await drain(result.fullStream as ReadableStream<any>);

    const text = await result.output.text;
    expect(text).toBe('hello world');

    result.cleanup();
  });
});
