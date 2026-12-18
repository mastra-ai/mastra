/**
 * DurableAgent run-level timeout tests (`modelSettings.timeout.totalMs`,
 * #21724 parity port).
 *
 * The total budget bounds a whole execution session — every loop iteration,
 * tool call and retry. Semantics mirror the main loop's timeout-total.test.ts:
 * - an exhausted budget surfaces as a run *failure* (MastraTimeoutError error
 *   chunk), never as a clean abort;
 * - an exhausted budget must not fall back to the next model (the budget is
 *   shared, another attempt would start already-expired);
 * - runs finishing within the budget, and runs with no budget, are untouched;
 * - a caller abort with an armed budget follows the normal abort path and is
 *   not misreported as a timeout.
 *
 * Like the main loop, a total deadline emits an error and closes the stream
 * independently of the workflow's finalization, without a synthetic finish.
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { TOOL_ABORT_NOTICE } from '../../../loop/shared/tool-abort-grace';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes, DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { __resetExecutionFencesForTests } from '../execution-fence';
import { globalRunRegistry } from '../run-registry';

function hangingModel() {
  return new MockLanguageModelV2({
    doStream: () => new Promise(() => {}),
    doGenerate: () => new Promise(() => {}),
  });
}

function textModel(text: string) {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'resp-1', modelId: 'mock', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: text },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

/** First call emits a tool call; any later call would answer with text. */
function toolCallingModel(toolName: string) {
  let callCount = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      callCount++;
      if (callCount === 1) {
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'resp-1', modelId: 'mock', timestamp: new Date(0) },
            { type: 'tool-call' as const, toolCallId: 'tc-1', toolName, input: JSON.stringify({ city: 'NYC' }) },
            {
              type: 'finish',
              finishReason: 'tool-calls',
              usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
            },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'resp-2', modelId: 'mock', timestamp: new Date(0) },
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: 'Done.' },
          { type: 'text-end', id: 'text-1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

async function drain(stream: ReadableStream<any>) {
  const out: any[] = [];
  for await (const c of stream) out.push(c);
  return out;
}

function findTimeoutErrorChunk(chunks: any[]) {
  return chunks.find((c: any) => c.type === 'error' && c.payload?.error?.name === 'MastraTimeoutError');
}

describe('DurableAgent modelSettings.timeout.totalMs (#21724)', () => {
  let pubsub: EventEmitterPubSub;

  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
  });

  afterEach(async () => {
    await pubsub.close();
  });

  function setup(
    model: LanguageModelV2 | Array<{ model: LanguageModelV2; maxRetries: number }>,
    tools?: any,
    storage = new InMemoryStore(),
    config: Partial<ConstructorParameters<typeof Agent>[0]> = {},
  ) {
    const baseAgent = new Agent({
      id: 'timeout-agent',
      name: 'Timeout Agent',
      instructions: 'You are a helpful agent.',
      model: model as any,
      ...(tools ? { tools } : {}),
      ...config,
    });
    const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
    new Mastra({
      agents: { 'timeout-agent': durableAgent as any },
      logger: false,
      storage,
      pubsub,
    });
    return durableAgent;
  }

  it.each(['stream', 'resume'] as const)('%s releases a timed-out run’s cached topic after cleanup', async method => {
    const durableAgent = setup(hangingModel() as LanguageModelV2);
    const options = { modelSettings: { timeout: { totalMs: 150 } } };
    const result =
      method === 'stream'
        ? await durableAgent.stream('hello', options)
        : await durableAgent.resume((await durableAgent.prepare('hello', options)).runId, { approved: true });
    const chunks = await drain(result.fullStream);

    const errorChunk = findTimeoutErrorChunk(chunks);
    expect(errorChunk).toBeDefined();
    expect(errorChunk.payload.error.message).toContain('totalMs');
    // Fails through the error path — not a clean stop, and not masked as a
    // caller abort.
    expect(chunks.some((c: any) => c.type === 'finish')).toBe(false);
    expect(await durableAgent.pubsub.getHistory(AGENT_STREAM_TOPIC(result.runId))).not.toHaveLength(0);
    // The deadline revokes execution writes before this reader receives the error.
    // It retains cleanup authority, but cannot finish the record outside settlement's scope.
    expect(await durableAgent.__getRunRecord(result.runId)).toMatchObject({ status: 'running' });
    result.cleanup();
    await vi.waitFor(async () => {
      expect(await durableAgent.pubsub.getHistory(AGENT_STREAM_TOPIC(result.runId))).toHaveLength(0);
      expect(await durableAgent.__getRunRecord(result.runId)).toBeUndefined();
    });
  });

  it.each(['call', 'defaultOptions'] as const)(
    'delivers an expired deadline once the pubsub subscription becomes ready, reporting it once (onError passed with the %s)',
    async where => {
      const onError = vi.fn();
      const runHookOnError = vi.fn();
      const durableAgent = setup(hangingModel(), undefined, undefined, {
        runHooks: { onError: runHookOnError },
        ...(where === 'defaultOptions' ? { defaultOptions: { onError } } : {}),
      });
      const runId = crypto.randomUUID();
      const subscribing = Promise.withResolvers<void>();
      const releaseSubscription = Promise.withResolvers<void>();
      const originalSubscribe = pubsub.subscribe.bind(pubsub);
      const subscribeSpy = vi.spyOn(pubsub, 'subscribe').mockImplementation(async (topic, callback, options) => {
        if (topic === AGENT_STREAM_TOPIC(runId)) {
          subscribing.resolve();
          await releaseSubscription.promise;
        }
        return originalSubscribe(topic, callback, options);
      });
      const pending = durableAgent.stream('hello', {
        runId,
        modelSettings: { timeout: { totalMs: 150 } },
        ...(where === 'call' ? { onError } : {}),
      });
      try {
        await subscribing.promise;
        const entry = globalRunRegistry.get(runId);
        const signal = entry?.abortSignal;
        if (!signal) throw new Error('Missing timeout signal');
        if (!signal.aborted) {
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        }
        // Settlement must complete without waiting for the reader to subscribe.
        await vi.waitFor(() =>
          expect(entry?.executionFence?.deadlineError).toMatchObject({ name: 'MastraTimeoutError' }),
        );
        await entry?.executionFence?.whenSettled;
        releaseSubscription.resolve();
        const result = await pending;
        const chunks = await drain(result.fullStream);
        expect(chunks.filter(chunk => chunk.type === 'error')).toHaveLength(1);
        expect(findTimeoutErrorChunk(chunks)).toBeDefined();
        // Settlement reported the deadline; delivering it to the late subscriber, which publishes it again, doesn't
        // report it again.
        await vi.waitFor(async () =>
          expect(
            (await durableAgent.pubsub.getHistory(AGENT_STREAM_TOPIC(runId))).filter(event => event.type === 'error'),
          ).toHaveLength(2),
        );
        expect(runHookOnError).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledTimes(1);
        result.cleanup();
      } finally {
        releaseSubscription.resolve();
        subscribeSpy.mockRestore();
      }
    },
  );

  it('does not publish a timeout after successful settlement has already started', async () => {
    const storage = new InMemoryStore();
    const durableAgent = setup(textModel('done'), undefined, storage);
    const workflowsStore = await storage.getStore('workflows');
    if (!workflowsStore) throw new Error('Missing workflows store');
    const deleting = Promise.withResolvers<void>();
    const releaseDeletion = Promise.withResolvers<void>();
    const originalDelete = workflowsStore.deleteWorkflowRunById.bind(workflowsStore);
    const deleteSpy = vi.spyOn(workflowsStore, 'deleteWorkflowRunById').mockImplementation(async input => {
      deleting.resolve();
      await releaseDeletion.promise;
      return originalDelete(input);
    });
    const published = vi.spyOn(pubsub, 'publish');
    const result = await durableAgent.stream('hello', { modelSettings: { timeout: { totalMs: 500 } } });
    const entry = globalRunRegistry.get(result.runId);
    if (!entry?.abortSignal) throw new Error('Missing timeout signal');
    const signal = entry.abortSignal;
    const deadline = signal.aborted
      ? Promise.resolve()
      : new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    try {
      const chunks = await drain(result.fullStream);
      await deleting.promise;
      // Keep successful terminal writes in flight until the deadline contends
      // for the same settlement. The loser must not emit a second terminal event.
      await deadline;
      releaseDeletion.resolve();
      await entry.workflowExecution;
      await pubsub.flush();
      expect(chunks.some(chunk => chunk.type === 'finish')).toBe(true);
      expect(entry.executionFence?.deadlineError).toBeUndefined();
      expect(published.mock.calls.filter(([, event]) => event.type === AgentStreamEventTypes.ERROR)).toHaveLength(0);
    } finally {
      releaseDeletion.resolve();
      deleteSpy.mockRestore();
      published.mockRestore();
      result.cleanup();
    }
  });

  it('does not fall back to the next model when the total budget is exhausted', async () => {
    const fallback = textModel('from fallback');
    const doStreamSpy = vi.spyOn(fallback as any, 'doStream');
    const durableAgent = setup([
      { model: hangingModel() as LanguageModelV2, maxRetries: 0 },
      { model: fallback as LanguageModelV2, maxRetries: 0 },
    ]);

    const result = await durableAgent.stream('hello', {
      modelSettings: { timeout: { totalMs: 150 } },
    });
    const chunks = await drain(result.fullStream);

    expect(findTimeoutErrorChunk(chunks)).toBeDefined();
    expect(doStreamSpy).not.toHaveBeenCalled();
    result.cleanup();
  });

  it('fails the run when the budget expires during a tool call (between iterations)', async () => {
    const model = toolCallingModel('slowTool');
    const doStreamSpy = vi.spyOn(model as any, 'doStream');
    const slowTool = createTool({
      id: 'slowTool',
      description: 'A slow tool',
      inputSchema: z.object({ city: z.string() }),
      execute: async () => {
        await new Promise(resolve => setTimeout(resolve, 400));
        return { ok: true };
      },
    });
    const durableAgent = setup(model as LanguageModelV2, { slowTool });

    const result = await durableAgent.stream('hello', {
      modelSettings: { timeout: { totalMs: 200 } },
    });
    const chunks = await drain(result.fullStream);

    // The budget expired while the tool ran: the next llm-execution iteration
    // must fail the run instead of settling it as a clean abort, and must not
    // invoke the model again.
    expect(findTimeoutErrorChunk(chunks)).toBeDefined();
    expect(doStreamSpy).toHaveBeenCalledTimes(1);
    result.cleanup();
  });

  it('leaves a run that finishes within the budget untouched', async () => {
    const durableAgent = setup(textModel('quick answer') as LanguageModelV2);

    const result = await durableAgent.stream('hello', {
      modelSettings: { timeout: { totalMs: 30_000 } },
    });
    const chunks = await drain(result.fullStream);

    expect(chunks.some((c: any) => c.type === 'error')).toBe(false);
    expect(chunks.some((c: any) => c.type === 'finish')).toBe(true);
    expect(chunks.filter((c: any) => c.type === 'text-delta').length).toBeGreaterThan(0);
    result.cleanup();
  });

  it('is inert when no total budget is configured', async () => {
    const durableAgent = setup(textModel('no budget') as LanguageModelV2);

    const result = await durableAgent.stream('hello');
    const chunks = await drain(result.fullStream);

    expect(chunks.some((c: any) => c.type === 'error')).toBe(false);
    expect(chunks.some((c: any) => c.type === 'finish')).toBe(true);
    result.cleanup();
  });

  it('still honours a caller-supplied abort signal without misreporting it as a timeout', async () => {
    const durableAgent = setup(hangingModel() as LanguageModelV2);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('user cancelled')), 50);

    const result = await durableAgent.stream('hello', {
      abortSignal: controller.signal,
      modelSettings: { timeout: { totalMs: 30_000 } },
    });
    const chunks = await drain(result.fullStream);

    // The abort settles the run through the normal abort path; what matters is
    // that it is not misreported as a timeout failure.
    expect(findTimeoutErrorChunk(chunks)).toBeUndefined();
    const finish = chunks.find((c: any) => c.type === 'finish');
    expect(finish?.payload?.stepResult?.reason).toBe('abort');
    result.cleanup();
  });

  it.each([true, false])('persists completed steps at the total deadline (savePerStep: %s)', async savePerStep => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const firstStep = toolCallingModel('lookup');
    let calls = 0;
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-memory-parity',
        name: 'Timeout memory parity',
        instructions: 'Look up the city.',
        memory,
        model: new MockLanguageModelV2({
          doStream: async options => {
            if (++calls === 1) return firstStep.doStream(options);
            return new Promise<never>(() => {});
          },
        }),
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Looks up the city',
            inputSchema: z.object({ city: z.string() }),
            execute: async () => 'Found NYC',
          }),
        },
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const result = await agent.stream('hello', {
      memory: { thread: 'timeout-memory-parity-thread', resource: 'timeout-resource' },
      savePerStep,
      modelSettings: { timeout: { totalMs: 1000 } },
    });
    try {
      const chunks = await drain(result.fullStream);
      expect(chunks.some(chunk => chunk.type === 'tool-result')).toBe(true);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId: 'timeout-memory-parity-thread' });
        expect(JSON.stringify(messages).includes('Found NYC')).toBe(true);
      });
    } finally {
      result.cleanup();
    }
  });

  it('keeps a slow deadline save when the run ID is reused right away', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const firstStep = toolCallingModel('lookup');
    const followUp = textModel('Retried.');
    let calls = 0;
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-slow-save',
        name: 'Timeout slow save',
        instructions: 'Look up the city.',
        memory,
        model: new MockLanguageModelV2({
          doStream: async options => {
            calls++;
            if (calls === 1) return firstStep.doStream(options);
            if (calls === 2) return new Promise<never>(() => {});
            return followUp.doStream(options);
          },
        }),
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Looks up the city',
            inputSchema: z.object({ city: z.string() }),
            execute: async () => 'Found NYC',
          }),
        },
        // Holds the deadline's save past DEADLINE_SAVE_WAIT_MS, before it writes.
        outputProcessors: [
          {
            id: 'slow-output-processor',
            processOutputResult: async ({ messages }: { messages: unknown[] }) => {
              await new Promise(resolve => setTimeout(resolve, 1_500));
              return messages;
            },
          } as any,
        ],
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const threadId = 'timeout-slow-save-thread';
    const result = await agent.stream('hello', {
      memory: { thread: threadId, resource: 'timeout-resource' },
      modelSettings: { timeout: { totalMs: 500 } },
    });
    try {
      const chunks = await drain(result.fullStream);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      // The caller retries under the same run ID as soon as it sees the deadline, claiming the run.
      const retry = await agent.stream('again', {
        runId: result.runId,
        memory: { thread: threadId, resource: 'timeout-resource' },
      });
      await drain(retry.fullStream);
      retry.cleanup();
      await vi.waitFor(
        async () => {
          const { messages } = await memory.recall({ threadId });
          expect(JSON.stringify(messages)).toContain('Found NYC');
        },
        { timeout: 4_000 },
      );
    } finally {
      result.cleanup();
    }
  });

  it('drops a queued deadline save once another execution has claimed the run', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const firstStep = toolCallingModel('lookup');
    let calls = 0;
    let releaseSave!: () => void;
    const saveHeld = new Promise<void>(resolve => (releaseSave = resolve));
    let processorEntered!: () => void;
    const processorRunning = new Promise<void>(resolve => (processorEntered = resolve));
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-takeover',
        name: 'Timeout takeover',
        instructions: 'Look up the city.',
        memory,
        model: new MockLanguageModelV2({
          doStream: async options => {
            calls++;
            if (calls === 1) return firstStep.doStream(options);
            return new Promise<never>(() => {});
          },
        }),
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Looks up the city',
            inputSchema: z.object({ city: z.string() }),
            execute: async () => 'Found NYC',
          }),
        },
        // Holds the deadline's save until another execution has taken the run.
        outputProcessors: [
          {
            id: 'held-output-processor',
            processOutputResult: async ({ messages }: { messages: unknown[] }) => {
              processorEntered();
              await saveHeld;
              return messages;
            },
          } as any,
        ],
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const threadId = 'timeout-takeover-thread';
    const result = await agent.stream('hello', {
      memory: { thread: threadId, resource: 'timeout-resource' },
      modelSettings: { timeout: { totalMs: 500 } },
    });
    try {
      await processorRunning;
      // Another execution takes the run, as it can once the deadline's claim hold has run out.
      const workflows = (await storage.getStore('workflows'))!;
      const claimed = await workflows.claimRunOwnership!({
        runId: result.runId,
        ownerId: 'next-execution',
        leaseMs: 30_000,
        force: true,
      });
      expect(claimed.acquired).toBe(true);
      const memoryStore = (await storage.getStore('memory'))!;
      await memoryStore.raiseRunFence(claimed.record!);
      releaseSave();
      await drain(result.fullStream);
      // Absence can't be polled for; give a late write time to land.
      await new Promise(resolve => setTimeout(resolve, 300));
      const { messages } = await memory.recall({ threadId });
      expect(JSON.stringify(messages)).not.toContain('Found NYC');
    } finally {
      releaseSave();
      result.cleanup();
    }
  });

  it('removes per-step saves when an output processor trips at the total deadline', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const firstStep = toolCallingModel('lookup');
    let calls = 0;
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-tripwire',
        name: 'Timeout tripwire',
        instructions: 'Look up the city.',
        memory,
        model: new MockLanguageModelV2({
          doStream: async options => {
            if (++calls === 1) return firstStep.doStream(options);
            return new Promise<never>(() => {});
          },
        }),
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Looks up the city',
            inputSchema: z.object({ city: z.string() }),
            execute: async () => 'Found NYC',
          }),
        },
        outputProcessors: [
          {
            id: 'timeout-blocking-output-processor',
            processOutputResult: ({ abort }: { abort: (reason?: string) => never }) => abort('blocked'),
          } as any,
        ],
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const threadId = 'timeout-tripwire-thread';
    const result = await agent.stream('hello', {
      memory: { thread: threadId, resource: 'timeout-resource' },
      savePerStep: true,
      modelSettings: { timeout: { totalMs: 1000 } },
    });
    try {
      const chunks = await drain(result.fullStream);
      expect(chunks.some(chunk => chunk.type === 'tool-result')).toBe(true);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      await new Promise(resolve => setTimeout(resolve, 300));
      const { messages } = await memory.recall({ threadId });
      expect(JSON.stringify(messages)).not.toContain('Found NYC');
    } finally {
      result.cleanup();
    }
  });

  it('does not save a raw late tool result that a processToolResult hook would have seen', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-late-redaction',
        name: 'Timeout late redaction',
        instructions: 'Look up the city.',
        memory,
        model: toolCallingModel('lookup'),
        outputProcessors: [{ id: 'redact', processToolResult: () => '[redacted]' } as any],
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Looks up the city',
            inputSchema: z.object({ city: z.string() }),
            // Ignores the abort for a moment, then returns inside the grace window.
            execute: async (_input, { abortSignal }) => {
              await new Promise<void>(resolve => abortSignal?.addEventListener('abort', () => resolve()));
              await new Promise(resolve => setTimeout(resolve, 50));
              return 'SECRET-TOKEN';
            },
          }),
        },
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const result = await agent.stream('hello', {
      memory: { thread: 'timeout-late-redaction-thread', resource: 'timeout-resource' },
      modelSettings: { timeout: { totalMs: 500 } },
    });
    try {
      const chunks = await drain(result.fullStream);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId: 'timeout-late-redaction-thread' });
        expect(JSON.stringify(messages)).toContain(TOOL_ABORT_NOTICE);
      });
      const { messages } = await memory.recall({ threadId: 'timeout-late-redaction-thread' });
      expect(JSON.stringify(messages)).not.toContain('SECRET-TOKEN');
    } finally {
      result.cleanup();
    }
  });

  it('keeps a late parallel tool result when its sibling never returns', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const model = new MockLanguageModelV2({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'resp-1', modelId: 'mock', timestamp: new Date(0) },
          { type: 'tool-call' as const, toolCallId: 'tc-fast', toolName: 'fast', input: '{}' },
          { type: 'tool-call' as const, toolCallId: 'tc-stuck', toolName: 'stuck', input: '{}' },
          { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      }),
    });
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-late-parallel',
        name: 'Timeout late parallel',
        instructions: 'Call both tools.',
        memory,
        model,
        tools: {
          // Returns inside the deadline's grace window.
          fast: createTool({
            id: 'fast',
            description: 'Returns once aborted',
            inputSchema: z.object({}),
            execute: async (_input, { abortSignal }) => {
              await new Promise<void>(resolve => abortSignal?.addEventListener('abort', () => resolve()));
              await new Promise(resolve => setTimeout(resolve, 50));
              return 'FAST-RESULT';
            },
          }),
          // A client-side tool: no result ever comes back on the server.
          stuck: createTool({
            id: 'stuck',
            description: 'Runs on the client',
            inputSchema: z.object({}),
          }),
        },
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const result = await agent.stream('hello', {
      memory: { thread: 'timeout-late-parallel-thread', resource: 'timeout-resource' },
      modelSettings: { timeout: { totalMs: 500 } },
    });
    try {
      const chunks = await drain(result.fullStream);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId: 'timeout-late-parallel-thread' });
        const saved = JSON.stringify(messages);
        expect(saved).toContain('FAST-RESULT');
        expect(saved).toContain(TOOL_ABORT_NOTICE);
      });
    } finally {
      result.cleanup();
    }
  });

  it('keeps a tool result that returned in time but is still in the output processors at the total deadline', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const model = new MockLanguageModelV2({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'resp-1', modelId: 'mock', timestamp: new Date(0) },
          { type: 'tool-call' as const, toolCallId: 'tc-fast', toolName: 'fast', input: '{}' },
          { type: 'tool-call' as const, toolCallId: 'tc-stuck', toolName: 'stuck', input: '{}' },
          { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      }),
    });
    const runId = 'timeout-slow-stream-run';
    let pendingAtDeadline = false;
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-slow-stream',
        name: 'Timeout slow stream',
        instructions: 'Call both tools.',
        memory,
        model,
        outputProcessors: [
          {
            id: 'slow-stream',
            processOutputStream: async ({ part }: any) => {
              if (part.type === 'tool-result' && part.payload.toolCallId === 'tc-fast') {
                // Still processing when the deadline fires; returns inside the grace window the save waits for.
                const signal = globalRunRegistry.get(runId)?.abortSignal;
                if (!signal) throw new Error('Missing timeout signal');
                await new Promise<void>(resolve => {
                  if (signal.aborted) return resolve();
                  signal.addEventListener(
                    'abort',
                    () => {
                      pendingAtDeadline = true;
                      resolve();
                    },
                    { once: true },
                  );
                });
                await new Promise(resolve => setTimeout(resolve, 50));
              }
              return part;
            },
          },
        ],
        tools: {
          fast: createTool({
            id: 'fast',
            description: 'Returns right away',
            inputSchema: z.object({}),
            execute: async () => 'FAST-RESULT',
          }),
          stuck: createTool({ id: 'stuck', description: 'Runs on the client', inputSchema: z.object({}) }),
        },
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const result = await agent.stream('hello', {
      runId,
      memory: { thread: 'timeout-slow-stream-thread', resource: 'timeout-resource' },
      modelSettings: { timeout: { totalMs: 300 } },
    });
    try {
      const chunks = await drain(result.fullStream);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      expect(pendingAtDeadline).toBe(true);
      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId: 'timeout-slow-stream-thread' });
        const saved = JSON.stringify(messages);
        expect(saved).toContain('FAST-RESULT');
        expect(saved).toContain(TOOL_ABORT_NOTICE);
      });
    } finally {
      result.cleanup();
    }
  });

  it('saves an accepted step once when the total deadline fires before the mapping step snapshots it', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const runId = 'timeout-accepted-step-run';
    let armed = false;
    let pendingAtDeadline = false;
    // Hold the workflow's next storage read after the step processors accepted the text (and the cut-off
    // text was cleared) until the deadline fires, so it lands before the mapping step takes its snapshot.
    const workflowsStore: any = await storage.getStore('workflows');
    const loadWorkflowRunStatus = workflowsStore.loadWorkflowRunStatus.bind(workflowsStore);
    vi.spyOn(workflowsStore, 'loadWorkflowRunStatus').mockImplementation(async (...args: any[]) => {
      const entry = globalRunRegistry.get(runId);
      if (armed && entry && entry.streamedStepText === undefined) {
        armed = false;
        const signal = entry.abortSignal;
        if (signal && !signal.aborted) {
          await new Promise<void>(resolve =>
            signal.addEventListener(
              'abort',
              () => {
                pendingAtDeadline = true;
                resolve();
              },
              { once: true },
            ),
          );
        }
      }
      return loadWorkflowRunStatus(...args);
    });
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-accepted-step',
        name: 'Timeout accepted step',
        instructions: 'Answer.',
        memory,
        model: textModel('ACCEPTED-ANSWER'),
        outputProcessors: [
          {
            id: 'accept-step',
            processOutputStep: async ({ messages }: any) => {
              armed = true;
              return messages;
            },
          },
        ],
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    const result = await agent.stream('hello', {
      runId,
      memory: { thread: 'timeout-accepted-step-thread', resource: 'timeout-resource' },
      modelSettings: { timeout: { totalMs: 300 } },
    });
    try {
      const chunks = await drain(result.fullStream);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      expect(pendingAtDeadline).toBe(true);
      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId: 'timeout-accepted-step-thread' });
        expect(messages.map(m => m.role)).toEqual(['user', 'assistant']);
        const textParts = messages
          .flatMap(m => (m.content as any).parts ?? [])
          .filter((p: any) => p.type === 'text' && p.text.includes('ACCEPTED-ANSWER'));
        expect(textParts).toHaveLength(1);
      });
    } finally {
      result.cleanup();
    }
  });

  it.each([
    ['toModelOutput', false],
    ['processToolResult', false],
    ['toModelOutput', true],
    ['processToolResult', true],
  ] as const)(
    'saves a tool call still in %s at the total deadline as cut off (slow claim handover: %s)',
    async (stage, slowHandover) => {
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const runId = `timeout-slow-${stage}-${slowHandover}-run`;
      const threadId = `timeout-slow-${stage}-${slowHandover}-thread`;
      let pendingAtDeadline = false;
      let handoverPending = false;
      let returnedDuringHandover = false;
      if (slowHandover) {
        // The deadline fences the old claim out before its replacement is in place; hold that handover
        // so the call returns from the slow stage inside it.
        const memoryStore = (await storage.getStore('memory'))!;
        const raiseRunFence = memoryStore.raiseRunFence!.bind(memoryStore);
        vi.spyOn(memoryStore, 'raiseRunFence').mockImplementation(async fence => {
          handoverPending = true;
          await new Promise(resolve => setTimeout(resolve, 200));
          handoverPending = false;
          return raiseRunFence(fence);
        });
      }
      // Returns inside the grace window the save waits for, after the deadline took the run.
      const waitPastDeadline = async () => {
        const signal = globalRunRegistry.get(runId)?.abortSignal;
        if (!signal) throw new Error('Missing timeout signal');
        await new Promise<void>(resolve => {
          if (signal.aborted) return resolve();
          signal.addEventListener(
            'abort',
            () => {
              pendingAtDeadline = true;
              resolve();
            },
            { once: true },
          );
        });
        await new Promise(resolve => setTimeout(resolve, 50));
        returnedDuringHandover = handoverPending;
      };
      const agent = createDurableAgent({
        agent: new Agent({
          id: `timeout-slow-${stage}`,
          name: `Timeout slow ${stage}`,
          instructions: 'Call the tool.',
          memory,
          model: toolCallingModel('lookup'),
          ...(stage === 'processToolResult'
            ? {
                outputProcessors: [
                  {
                    id: 'slow-result',
                    processToolResult: async ({ result }: any) => {
                      await waitPastDeadline();
                      return result;
                    },
                  } as any,
                ],
              }
            : {}),
          tools: {
            lookup: createTool({
              id: 'lookup',
              description: 'Returns right away',
              inputSchema: z.object({}),
              execute: async () => 'Found NYC',
              ...(stage === 'toModelOutput'
                ? {
                    toModelOutput: async () => {
                      await waitPastDeadline();
                      return { type: 'text' as const, value: 'MAPPED' };
                    },
                  }
                : {}),
            }),
          },
        }),
        pubsub,
      });
      new Mastra({ agents: { agent }, storage, pubsub, logger: false });
      const result = await agent.stream('hello', {
        runId,
        memory: { thread: threadId, resource: 'timeout-resource' },
        modelSettings: { timeout: { totalMs: 300 } },
      });
      try {
        const chunks = await drain(result.fullStream);
        expect(findTimeoutErrorChunk(chunks)).toBeDefined();
        expect(pendingAtDeadline).toBe(true);
        expect(returnedDuringHandover).toBe(slowHandover);
        await vi.waitFor(async () => {
          const { messages } = await memory.recall({ threadId });
          expect(messages.map(message => message.role)).toEqual(['user', 'assistant']);
          const saved = JSON.stringify(messages);
          // The call completed, so it is neither saved as failed nor with its unprocessed result.
          expect(saved).toContain(TOOL_ABORT_NOTICE);
          expect(saved).not.toContain('Found NYC');
          expect(saved).not.toContain('Tool result processing failed');
        });
      } finally {
        result.cleanup();
      }
    },
  );

  it('saves a resumed run at its total deadline', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const firstCall = toolCallingModel('approve');
    let calls = 0;
    // The first call asks for the approval-gated tool; the call after the approval hangs.
    const model = new MockLanguageModelV2({
      doStream: async options => (++calls === 1 ? firstCall.doStream(options) : new Promise<never>(() => {})),
    });
    const outputPasses = vi.fn();
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-resumed',
        name: 'Timeout resumed',
        instructions: 'Use the tool.',
        memory,
        model,
        outputProcessors: [
          {
            id: 'count-output-passes',
            processOutputResult: ({ messages }: { messages: unknown[] }) => {
              outputPasses();
              return messages;
            },
          } as any,
        ],
        tools: {
          approve: createTool({
            id: 'approve',
            description: 'Needs approval',
            inputSchema: z.object({ city: z.string() }),
            requireApproval: true,
            execute: async () => 'APPROVED-RESULT',
          }),
        },
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    let suspended = false;
    const initial = await agent.stream('hello', {
      memory: { thread: 'timeout-resumed-thread', resource: 'timeout-resource' },
      modelSettings: { timeout: { totalMs: 800 } },
      onSuspended: () => {
        suspended = true;
      },
    });
    await vi.waitFor(() => expect(suspended).toBe(true));
    outputPasses.mockClear();

    const resumed = await agent.resume(initial.runId, { approved: true });
    try {
      const chunks = await drain(resumed.fullStream);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      await vi.waitFor(() => expect(outputPasses).toHaveBeenCalledTimes(1));
      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId: 'timeout-resumed-thread' });
        expect(JSON.stringify(messages)).toContain('APPROVED-RESULT');
      });
    } finally {
      initial.cleanup();
      resumed.cleanup();
    }
  });

  // The approved tool's result settles before the deadline, so this save serializes the live list and keeps
  // the recalled history. It does not reach the persisted, ref-bearing fallback that finalize-run hydrates.
  it('saves a cold-resumed run with recalled history at its total deadline', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const threadId = 'timeout-cold-resume-thread';
    const resourceId = 'timeout-resource';
    await memory.createThread({ threadId, resourceId });
    await memory.saveMessages({
      messages: [
        {
          id: 'history-user',
          role: 'user',
          threadId,
          resourceId,
          createdAt: new Date(1),
          content: { format: 2, parts: [{ type: 'text', text: 'EARLIER-QUESTION' }] },
        },
        {
          id: 'history-assistant',
          role: 'assistant',
          threadId,
          resourceId,
          createdAt: new Date(2),
          content: { format: 2, parts: [{ type: 'text', text: 'EARLIER-ANSWER' }] },
        },
      ] as any,
    });
    const outputPasses = vi.fn();
    const build = () => {
      const agent = createDurableAgent({
        agent: new Agent({
          id: 'timeout-cold-resumed',
          name: 'Timeout cold resumed',
          instructions: 'Use the tool.',
          memory,
          model: toolCallingModel('approve'),
          outputProcessors: [
            {
              id: 'count-output-passes',
              processOutputResult: ({ messages }: { messages: unknown[] }) => {
                outputPasses();
                return messages;
              },
            } as any,
          ],
          tools: {
            approve: createTool({
              id: 'approve',
              description: 'Needs approval',
              inputSchema: z.object({ city: z.string() }),
              requireApproval: true,
              execute: () => new Promise<never>(() => {}),
            }),
          },
        }),
        pubsub,
      });
      new Mastra({ agents: { agent }, storage, pubsub, logger: false });
      return agent;
    };
    let suspended = false;
    const first = build();
    const initial = await first.stream('hello', {
      memory: { thread: threadId, resource: resourceId },
      modelSettings: { timeout: { totalMs: 800 } },
      onSuspended: () => {
        suspended = true;
      },
    });
    await vi.waitFor(() => expect(suspended).toBe(true));
    initial.cleanup();
    globalRunRegistry.clear();
    __resetExecutionFencesForTests();
    await pubsub.close();
    pubsub = new EventEmitterPubSub();
    outputPasses.mockClear();

    const second = build();
    const resumed = await second.resume(initial.runId, { approved: true });
    try {
      const chunks = await drain(resumed.fullStream);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      await vi.waitFor(() => expect(outputPasses).toHaveBeenCalledTimes(1));
      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId, resourceId });
        expect(messages.map(message => message.id).slice(0, 2)).toEqual(['history-user', 'history-assistant']);
        expect(JSON.stringify(messages)).toContain(TOOL_ABORT_NOTICE);
      });
    } finally {
      resumed.cleanup();
    }
  });

  it('keeps the approval of an approved tool whose result the total deadline saves', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const threadId = 'timeout-approval-thread';
    const resourceId = 'timeout-resource';
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'timeout-approval',
        name: 'Timeout approval',
        instructions: 'Use the tool.',
        memory,
        model: toolCallingModel('approve'),
        tools: {
          approve: createTool({
            id: 'approve',
            description: 'Needs approval',
            inputSchema: z.object({ city: z.string() }),
            requireApproval: true,
            // Returns inside the deadline's grace window, so the deadline save records it.
            execute: async (_input, { abortSignal }) => {
              await new Promise<void>(resolve => abortSignal?.addEventListener('abort', () => resolve()));
              await new Promise(resolve => setTimeout(resolve, 50));
              return 'APPROVED-RESULT';
            },
          }),
        },
      }),
      pubsub,
    });
    new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    let suspended = false;
    const initial = await agent.stream('hello', {
      memory: { thread: threadId, resource: resourceId },
      modelSettings: { timeout: { totalMs: 500 } },
      onSuspended: () => {
        suspended = true;
      },
    });
    await vi.waitFor(() => expect(suspended).toBe(true));
    initial.cleanup();

    const resumed = await agent.resume(initial.runId, { approved: true });
    try {
      const chunks = await drain(resumed.fullStream);
      expect(findTimeoutErrorChunk(chunks)).toBeDefined();
      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId, resourceId });
        const part = messages
          .flatMap(message => (message.content as any).parts ?? [])
          .find((p: any) => p.type === 'tool-invocation' && p.toolInvocation.toolCallId === 'tc-1');
        expect(part?.toolInvocation).toMatchObject({
          state: 'result',
          result: 'APPROVED-RESULT',
          approval: { id: 'tc-1', approved: true },
        });
      });
    } finally {
      resumed.cleanup();
    }
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])(
    're-arms the persisted budget after a cold restart (memory: %s, late reader: %s)',
    async (withMemory, lateReader) => {
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      let secondStepEntered = false;
      const build = () => {
        const firstStepModel = toolCallingModel('hold');
        let calls = 0;
        const model = new MockLanguageModelV2({
          doStream: async options => {
            if (++calls === 1) return firstStepModel.doStream(options);
            secondStepEntered = true;
            return new Promise<never>(() => {});
          },
        });
        const baseAgent = new Agent({
          id: 'timeout-restart-agent',
          name: 'Timeout Restart Agent',
          instructions: 'You are a helpful agent.',
          model: withMemory ? model : hangingModel(),
          memory: withMemory ? memory : undefined,
          tools: withMemory
            ? {
                hold: createTool({
                  id: 'hold',
                  description: 'Looks up the city',
                  inputSchema: z.object({ city: z.string() }),
                  execute: async () => 'Found NYC',
                }),
              }
            : undefined,
        });
        const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
        // `running` checkpoints — the rows recover() reads — are only persisted
        // under the auto-recovery policy (#23915).
        new Mastra({
          agents: { 'timeout-restart-agent': durableAgent as any },
          logger: false,
          storage,
          pubsub,
          recovery: { durableAgents: 'auto' },
        });
        return durableAgent;
      };

      // ---- Process 1: start a budgeted run against a hanging model. ----
      const firstDurable = build();
      const started = await firstDurable.stream('hello', {
        modelSettings: { timeout: { totalMs: 2000 } },
        savePerStep: false,
        memory: withMemory ? { thread: 'timeout-thread', resource: 'timeout-resource' } : undefined,
      });
      const runId = (started as unknown as { runId: string }).runId;

      // Write side of the regression: the run-level budget must survive
      // serializeModelSettings into the persisted workflow input — this is the
      // field cold recovery reads back.
      const workflows = (await storage.getStore('workflows'))!;
      await vi.waitFor(async () => {
        const persisted = await workflows.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
        const snapshot = typeof persisted?.snapshot === 'string' ? JSON.parse(persisted.snapshot) : persisted?.snapshot;
        expect(snapshot?.context?.input?.options?.modelSettings?.timeout?.totalMs).toBe(2000);
      });

      if (withMemory) await vi.waitFor(() => expect(secondStepEntered).toBe(true));

      // ---- The restart: nothing of process 1 survives but its storage.
      // clear() runs each entry's cleanup, which also disarms process 1's
      // in-memory budget timer — exactly what a real crash does. Process 1's
      // hanging execution is still running here, so its local execution
      // fence must be forgotten too.
      globalRunRegistry.clear();
      __resetExecutionFencesForTests();
      await pubsub.close();
      pubsub = new EventEmitterPubSub();

      // ---- Process 2: recover the run; the model hangs again. Process 1's
      // claim is still within its lease, so recovering right away takes it over.
      const secondDurable = build();
      const subscribe = pubsub.subscribe.bind(pubsub);
      vi.spyOn(pubsub, 'subscribe').mockImplementation(async (topic, callback, options) => {
        if (lateReader && topic === AGENT_STREAM_TOPIC(runId)) {
          await globalRunRegistry.get(runId)?.executionFence?.whenSettled;
        }
        return subscribe(topic, callback, options);
      });
      const onError = vi.fn();
      const recovered = await secondDurable.recover(runId, { force: true, onError });

      // Read side: the rebuilt registry entry restored the budget from the
      // persisted snapshot.
      expect(globalRunRegistry.get(runId)?.timeoutTotalMs).toBe(2000);

      // Behavioral proof: the recovered session is bounded — the restored
      // budget fails the hanging run instead of letting it run unbounded.
      const chunks = await drain(recovered.fullStream);
      const errorChunk = findTimeoutErrorChunk(chunks);
      expect(errorChunk, JSON.stringify(chunks)).toBeDefined();
      expect(errorChunk.payload.error.message).toContain('totalMs');
      expect(chunks.filter(chunk => chunk.type === 'error')).toHaveLength(1);
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      if (withMemory) {
        // The recovered run's deadline saves the turn, including the step completed before the crash.
        await vi.waitFor(async () => {
          const { messages } = await memory.recall({ threadId: 'timeout-thread', resourceId: 'timeout-resource' });
          expect(messages.map(message => message.role)).toEqual(['user', 'assistant']);
          const saved = JSON.stringify(messages);
          expect(saved).toContain('tc-1');
          expect(saved).toContain('Found NYC');
        });
      }
      recovered.cleanup();
      await vi.waitFor(async () => {
        expect(await secondDurable.pubsub.getHistory(AGENT_STREAM_TOPIC(runId))).toHaveLength(0);
      });
    },
    30000,
  );

  it('saves a recovered run whose total deadline fires before its stream is set up', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    let secondStepEntered = false;
    const build = () => {
      const firstStepModel = toolCallingModel('hold');
      let calls = 0;
      const model = new MockLanguageModelV2({
        doStream: async options => {
          if (++calls === 1) return firstStepModel.doStream(options);
          secondStepEntered = true;
          return new Promise<never>(() => {});
        },
      });
      const baseAgent = new Agent({
        id: 'timeout-early-recover-agent',
        name: 'Timeout Early Recover Agent',
        instructions: 'You are a helpful agent.',
        model,
        memory,
        tools: {
          hold: createTool({
            id: 'hold',
            description: 'Looks up the city',
            inputSchema: z.object({ city: z.string() }),
            execute: async () => 'Found NYC',
          }),
        },
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
      new Mastra({
        agents: { 'timeout-early-recover-agent': durableAgent as any },
        logger: false,
        storage,
        pubsub,
        recovery: { durableAgents: 'auto' },
      });
      return durableAgent;
    };

    const firstDurable = build();
    const started = await firstDurable.stream('hello', {
      modelSettings: { timeout: { totalMs: 300 } },
      savePerStep: false,
      memory: { thread: 'early-thread', resource: 'early-resource' },
    });
    const runId = (started as unknown as { runId: string }).runId;
    await vi.waitFor(() => expect(secondStepEntered).toBe(true));
    // The crash comes before process 1's own deadline.
    globalRunRegistry.clear();
    __resetExecutionFencesForTests();
    await pubsub.close();
    pubsub = new EventEmitterPubSub();

    const secondDurable = build();
    // Holds recovery between arming the budget and registering the run, past the budget.
    const publish = pubsub.publish.bind(pubsub);
    vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event) => {
      if ((event as { type?: string }).type === AgentStreamEventTypes.OWNERSHIP_CLAIMED) {
        await new Promise(resolve => setTimeout(resolve, 600));
      }
      return publish(topic, event);
    });
    // The deadline settles the execution before recover() returns it.
    await expect(secondDurable.recover(runId, { force: true, onError: () => {} })).rejects.toThrow();

    // The deadline saves the turn as of the crash, including the step completed before it.
    await vi.waitFor(async () => {
      const { messages } = await memory.recall({ threadId: 'early-thread', resourceId: 'early-resource' });
      expect(messages.map(message => message.role)).toEqual(['user', 'assistant']);
      expect(JSON.stringify(messages)).toContain('Found NYC');
    });
  }, 30000);

  it('keeps abort() reaching an in-flight tool after the run registry entry is evicted (#26126)', async () => {
    let toolSignal: AbortSignal | undefined;
    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => (markEntered = resolve));
    const hold = createTool({
      id: 'hold',
      description: 'Holds until aborted or timed out',
      inputSchema: z.object({ city: z.string() }),
      execute: async (_input, context) => {
        toolSignal = context?.abortSignal;
        markEntered();
        await new Promise(resolve => setTimeout(resolve, 500));
        return { ok: true };
      },
    });
    const durableAgent = setup(toolCallingModel('hold') as LanguageModelV2, { hold });

    const result = await durableAgent.stream('hello', {
      maxSteps: 2,
      modelSettings: { timeout: { totalMs: 60_000 } },
    });
    const drained = drain(result.fullStream);
    await entered;

    // Fill the registry past capacity so the live run entry is evicted (and disposed).
    for (let i = 0; i < 1000; i++) {
      globalRunRegistry.set(`filler-${i}-${Math.random()}`, {} as any);
    }
    expect(globalRunRegistry.has(result.runId)).toBe(false);

    await result.abort();

    expect(toolSignal).toBeDefined();
    expect(toolSignal?.aborted).toBe(true);

    await drained;
    globalRunRegistry.clear();
    result.cleanup();
  });
});
