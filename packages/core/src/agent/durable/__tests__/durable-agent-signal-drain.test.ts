/**
 * DurableAgent Signal Drain Tests
 *
 * Verifies that the durable agent correctly consumes signals at three points,
 * mirroring the regular agent's signal drain mechanism:
 *
 * Bug 5:  Inter-iteration signal drain — signals queued while the previous
 *         iteration was running are drained between iterations, forcing the
 *         loop to continue so the LLM sees them.
 * Bug 11: Initial signal echoes — signals that were part of the input messages
 *         are echoed to the client stream on the first model request.
 *
 * Also covers pre-run signal drain (signals queued before the first model
 * request).
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { createScorer } from '../../../evals';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { Processor, ProcessOutputResultArgs } from '../../../processors';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { CreatedAgentSignal } from '../../signals';
import { createSignal } from '../../signals';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import { globalRunRegistry } from '../run-registry';

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

let modelCallCount = 0;

/**
 * Model that calls a tool once then stops with text.
 * Two calls → two iterations, giving the predicate a chance to drain
 * signals between them.
 */
function makeToolThenStopModel() {
  modelCallCount = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      modelCallCount++;
      if (modelCallCount === 1) {
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: `resp-${modelCallCount}`, modelId: 'mock-model', timestamp: new Date(0) },
            {
              type: 'tool-call',
              toolCallType: 'function',
              toolCallId: `tc-${modelCallCount}`,
              toolName: 'myTool',
              input: JSON.stringify({ x: 1 }),
              providerExecuted: false,
            },
            {
              type: 'finish',
              finishReason: 'tool-calls',
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `resp-${modelCallCount}`, modelId: 'mock-model', timestamp: new Date(0) },
          { type: 'text-start', id: 'final-text' },
          { type: 'text-delta', id: 'final-text', delta: 'Done with signals!' },
          { type: 'text-end', id: 'final-text' },
          {
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

/**
 * Model that just produces text and stops on every call.
 * Used for single-iteration tests (initial echoes, pre-run drain).
 */
function makeSimpleTextModel() {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'resp-1', modelId: 'mock-model', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'Hello!' },
        { type: 'text-end', id: 'text-1' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
        },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

function createTestSignal(
  text: string,
  overrides?: Partial<{ type: 'user' | 'state' | 'reactive' | 'system-reminder' | 'notification' }>,
): CreatedAgentSignal {
  return createSignal({
    type: overrides?.type ?? 'user',
    contents: text,
    id: `sig-${text.replace(/\s+/g, '-').toLowerCase()}`,
  });
}

// ----------------------------------------------------------------------------
// Tests
// ----------------------------------------------------------------------------

describe.each([false, true])('DurableAgent signal drain (excluded: %s)', excluded => {
  let pubsub: EventEmitterPubSub;

  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
    modelCallCount = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await pubsub.close();
  });

  describe('initial signal echoes (Bug 11)', () => {
    it.each(['user', 'reactive', 'system-reminder'] as const)(
      'applies visibility to initial %s signal echoes',
      async type => {
        const agent = new Agent({
          id: 'signal-echo-agent',
          name: 'signal-echo-agent',
          instructions: 'You are helpful.',
          model: makeSimpleTextModel() as LanguageModelV2,
        });

        const durableAgent = createDurableAgent({ agent, pubsub });

        // Create signals that simulate what getInitialSignalEchoes would return
        // (signals already in the messageList with role 'signal' from persisted history)
        const echoSignals = [createTestSignal('echo one', { type }), createTestSignal('echo two', { type })];

        // Intercept the registry entry to inject initialSignalEchoes
        const originalGet = globalRunRegistry.get.bind(globalRunRegistry);
        let intercepted = false;
        vi.spyOn(globalRunRegistry, 'get').mockImplementation((runId: string) => {
          const entry = originalGet(runId);
          if (entry && !intercepted) {
            intercepted = true;
            entry.initialSignalEchoes = [...echoSignals];
          }
          return entry;
        });

        const { fullStream, cleanup } = await durableAgent.stream('Hello', {
          maxSteps: 3,
          hideSignals: excluded ? [type] : undefined,
        });

        const chunks: any[] = [];
        for await (const chunk of fullStream) {
          chunks.push(chunk);
        }
        await cleanup?.();

        // Find the signal data parts in the stream — echoed signals should appear
        const signalChunks = chunks.filter((c: any) => c.type === 'data-signal' || c.type === 'data-user-message');

        expect(signalChunks.map(chunk => chunk.data.contents)).toEqual(excluded ? [] : ['echo one', 'echo two']);
      },
    );

    it('echoes the input signal when the first step runs on a process that did not prepare the run', async () => {
      const agent = new Agent({
        id: 'signal-echo-claimer-agent',
        name: 'signal-echo-claimer-agent',
        instructions: 'You are helpful.',
        model: makeSimpleTextModel() as LanguageModelV2,
      });
      const durableAgent = createDurableAgent({ agent, pubsub });
      const kickoff = createTestSignal('start the next stage');

      // A claiming process rebuilds its registry entry without the echoes preparation computed elsewhere.
      const originalGet = globalRunRegistry.get.bind(globalRunRegistry);
      vi.spyOn(globalRunRegistry, 'get').mockImplementation((runId: string) => {
        const entry = originalGet(runId);
        if (entry?.initialSignalEchoes?.length) delete entry.initialSignalEchoes;
        return entry;
      });

      const { fullStream, cleanup } = await durableAgent.stream([kickoff.toDBMessage()], {
        maxSteps: 3,
        hideSignals: excluded ? ['user'] : undefined,
      });
      const chunks: any[] = [];
      for await (const chunk of fullStream) chunks.push(chunk);
      await cleanup?.();

      const signalChunks = chunks.filter((c: any) => c.type === 'data-signal' || c.type === 'data-user-message');
      expect(signalChunks.map(chunk => chunk.data.contents)).toEqual(excluded ? [] : ['start the next stage']);
    });
  });

  describe('pre-run signal drain', () => {
    it.each(['user', 'reactive', 'system-reminder'] as const)(
      'drains pre-run %s signals with matching visibility',
      async type => {
        const model = makeSimpleTextModel();
        const agent = new Agent({
          id: 'prerun-drain-agent',
          name: 'prerun-drain-agent',
          instructions: 'You are helpful.',
          model,
        });

        const durableAgent = createDurableAgent({ agent, pubsub });

        // Pre-run signals: queue them via the registry entry's drainPendingSignals
        // by monkey-patching the registry entry after preparation
        const preRunSignals = [
          createTestSignal('prerun signal one', { type }),
          createTestSignal('prerun signal two', { type }),
        ];

        // We need to intercept the registry entry to inject pre-run signals
        const originalGet = globalRunRegistry.get.bind(globalRunRegistry);
        let intercepted = false;
        const getInterceptor = vi.fn((runId: string) => {
          const entry = originalGet(runId);
          if (entry && !intercepted) {
            intercepted = true;
            const originalDrain = entry.drainPendingSignals;
            let preRunDrained = false;
            entry.drainPendingSignals = (scope?: 'pending' | 'pre-run') => {
              if (scope === 'pre-run' && !preRunDrained) {
                preRunDrained = true;
                return preRunSignals;
              }
              return originalDrain?.(scope) ?? [];
            };
          }
          return entry;
        });
        vi.spyOn(globalRunRegistry, 'get').mockImplementation(getInterceptor);

        const { fullStream, cleanup } = await durableAgent.stream('Hello', {
          maxSteps: 3,
          hideSignals: excluded ? [type] : undefined,
        });

        const chunks: any[] = [];
        for await (const chunk of fullStream) {
          chunks.push(chunk);
        }
        await cleanup?.();

        // Find the signal data parts in the stream
        const signalChunks = chunks.filter((c: any) => c.type === 'data-signal' || c.type === 'data-user-message');

        expect(signalChunks.map(chunk => chunk.data.contents)).toEqual(
          excluded ? [] : ['prerun signal one', 'prerun signal two'],
        );
        expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain('prerun signal one');
        expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain('prerun signal two');
      },
    );
  });

  describe('inter-iteration signal drain (Bug 5)', () => {
    it.each(
      (['user', 'reactive', 'system-reminder'] as const).flatMap(type => [1, 2].map(drainAt => ({ type, drainAt }))),
    )('drains pending $type signals at drain $drainAt with matching visibility', async ({ type, drainAt }) => {
      const myTool = {
        description: 'A tool',
        parameters: z.object({ x: z.number() }),
        execute: async ({ x }: { x: number }) => `result-${x}`,
      };

      const model = makeToolThenStopModel();
      const agent = new Agent({
        id: 'inter-iter-drain-agent',
        name: 'inter-iter-drain-agent',
        instructions: 'You are helpful.',
        model,
        tools: { myTool },
      });

      const durableAgent = createDurableAgent({ agent, pubsub });

      // We need signals to be available when drained between iterations.
      // We'll inject them via the registry entry after the first iteration.
      const pendingSignals = [createTestSignal('inter-iter signal', { type })];

      const originalGet = globalRunRegistry.get.bind(globalRunRegistry);
      let drainCallCount = 0;
      let installedDrain = false;
      vi.spyOn(globalRunRegistry, 'get').mockImplementation((runId: string) => {
        const entry = originalGet(runId);
        if (entry && !installedDrain) {
          installedDrain = true;
          const originalDrain = entry.drainPendingSignals;
          entry.drainPendingSignals = (scope?: 'pending' | 'pre-run') => {
            // scope defaults to 'pending' in the real runtime (LoopRuntime contract)
            if ((scope ?? 'pending') === 'pending') {
              drainCallCount++;
              // Exercise both producers: the signal-drain step, then the loop predicate.
              if (drainCallCount === drainAt) {
                return pendingSignals;
              }
            }
            return originalDrain?.(scope) ?? [];
          };
        }
        return entry;
      });

      const { fullStream, cleanup } = await durableAgent.stream('Hello', {
        maxSteps: 5,
        hideSignals: excluded ? [type] : undefined,
      });

      const chunks: any[] = [];
      for await (const chunk of fullStream) {
        chunks.push(chunk);
      }
      await cleanup?.();

      // Find the signal data parts in the stream
      const signalChunks = chunks.filter((c: any) => c.type === 'data-signal' || c.type === 'data-user-message');

      expect(signalChunks.map(chunk => chunk.data.contents)).toEqual(excluded ? [] : ['inter-iter signal']);
      expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('inter-iter signal');

      // The drain function should have been called at least once
      expect(drainCallCount).toBeGreaterThanOrEqual(1);
    });

    it.each(['user', 'reactive', 'system-reminder'] as const)(
      'forces continuation for %s signals and emits them',
      async type => {
        // Model always produces text (no tool calls) → normally single iteration
        let callNum = 0;
        const model = new MockLanguageModelV2({
          doStream: async () => {
            callNum++;
            return {
              stream: convertArrayToReadableStream([
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: `resp-${callNum}`, modelId: 'mock-model', timestamp: new Date(0) },
                { type: 'text-start', id: `text-${callNum}` },
                { type: 'text-delta', id: `text-${callNum}`, delta: `Response ${callNum}` },
                { type: 'text-end', id: `text-${callNum}` },
                {
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
                },
              ]),
              rawCall: { rawPrompt: null, rawSettings: {} },
              warnings: [],
            };
          },
        });

        const agent = new Agent({
          id: 'force-continue-agent',
          name: 'force-continue-agent',
          instructions: 'You are helpful.',
          model: model as LanguageModelV2,
        });

        const durableAgent = createDurableAgent({ agent, pubsub });

        // Inject a pending signal after the first iteration — this should force
        // the loop to continue even though the model said "stop".
        const pendingSignals = [createTestSignal('forced continuation signal', { type })];
        const originalGet = globalRunRegistry.get.bind(globalRunRegistry);
        let pendingDrainCount = 0;
        vi.spyOn(globalRunRegistry, 'get').mockImplementation((runId: string) => {
          const entry = originalGet(runId);
          if (entry) {
            const originalDrain = entry.drainPendingSignals;
            entry.drainPendingSignals = (scope?: 'pending' | 'pre-run') => {
              // scope defaults to 'pending' in the real runtime (LoopRuntime contract)
              if ((scope ?? 'pending') === 'pending') {
                pendingDrainCount++;
                // Return signal on the first pending drain only
                if (pendingDrainCount === 1) {
                  return pendingSignals;
                }
              }
              return originalDrain?.(scope) ?? [];
            };
          }
          return entry;
        });

        const { fullStream, cleanup } = await durableAgent.stream('Hello', {
          maxSteps: 5,
          hideSignals: excluded ? [type] : undefined,
        });

        const chunks: any[] = [];
        for await (const chunk of fullStream) {
          chunks.push(chunk);
        }
        await cleanup?.();

        // The model should have been called at least twice because the signal
        // forced continuation after the first "stop" response.
        expect(callNum).toBeGreaterThanOrEqual(2);

        const signalChunks = chunks.filter((c: any) => c.type === 'data-signal' || c.type === 'data-user-message');
        expect(signalChunks.map(chunk => chunk.data.contents)).toEqual(excluded ? [] : ['forced continuation signal']);
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('forced continuation signal');
      },
    );

    it('saves output-processor data on the last reply when the predicate drain rotates the id', async () => {
      // A signal drained on the run's last allowed step rotates the response
      // message id, then the loop stops before any reply uses it. The
      // finish-time writer must still land on the last real assistant reply
      // instead of saving the data part as its own message.
      const memory = new MockMemory();
      const threadId = `thread-fallback-drain-${excluded}`;
      const resourceId = 'resource-fallback-drain';

      const receiptWriter = {
        id: 'order-receipt',
        processOutputResult: async ({ writer, messages }: ProcessOutputResultArgs) => {
          await writer?.custom({ type: 'data-order-card', data: { orderId: 'A-1' } });
          return messages;
        },
      };

      const agent = new Agent({
        id: 'fallback-drain-agent',
        name: 'fallback-drain-agent',
        instructions: 'You are helpful.',
        model: makeSimpleTextModel(),
        memory,
        outputProcessors: [receiptWriter],
      });

      const durableAgent = createDurableAgent({ agent, pubsub });

      // Drain 1 is the step-side drain before the model runs; drain 2 is the
      // loop predicate, reached after the only allowed step.
      const originalGet = globalRunRegistry.get.bind(globalRunRegistry);
      let installedDrain = false;
      let pendingDrainCount = 0;
      let drainedAtPredicate = false;
      vi.spyOn(globalRunRegistry, 'get').mockImplementation((runId: string) => {
        const entry = originalGet(runId);
        if (entry && !installedDrain) {
          installedDrain = true;
          const originalDrain = entry.drainPendingSignals;
          entry.drainPendingSignals = (scope?: 'pending' | 'pre-run') => {
            if ((scope ?? 'pending') === 'pending') {
              pendingDrainCount++;
              if (pendingDrainCount === 2) {
                drainedAtPredicate = true;
                return [createTestSignal('late signal')];
              }
            }
            return originalDrain?.(scope) ?? [];
          };
        }
        return entry;
      });

      const { fullStream, cleanup } = await durableAgent.stream('Hello', {
        memory: { thread: threadId, resource: resourceId },
        maxSteps: 1,
      });
      for await (const _chunk of fullStream) {
        // drain
      }
      await cleanup?.();

      // Guard: the signal was drained by the loop predicate after the last
      // allowed step, so the response id rotated with no reply to carry it.
      expect(drainedAtPredicate).toBe(true);

      await vi.waitFor(async () => {
        const { messages } = await memory.recall({ threadId, resourceId });
        expect(messages.filter(message => message.role === 'assistant')).toHaveLength(1);
      });

      const { messages } = await memory.recall({ threadId, resourceId });
      const [reply] = messages.filter(message => message.role === 'assistant');
      const parts = reply?.content.parts ?? [];

      expect(parts.some(part => part.type === 'text')).toBe(true);
      expect(parts.some(part => part.type === 'data-order-card')).toBe(true);
    });
  });
});

// The evented engine hands the loop predicate the iteration body's result state;
// a transcript the predicate rewrites there must reach the next iteration.
describe('EventedAgent inter-iteration signal drain', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('carries a signal drained by the loop predicate into the next model call', async () => {
    const pubsub = new EventEmitterPubSub();
    const model = makeToolThenStopModel();
    const agent = new Agent({
      id: 'evented-inter-iter-drain-agent',
      name: 'evented-inter-iter-drain-agent',
      instructions: 'You are helpful.',
      model,
      memory: new MockMemory(),
      tools: {
        myTool: {
          description: 'A tool',
          parameters: z.object({ x: z.number() }),
          execute: async ({ x }: { x: number }) => `result-${x}`,
        },
      },
    });
    const eventedAgent = createEventedAgent({ agent, pubsub });
    const mastra = new Mastra({
      logger: false,
      storage: new InMemoryStore(),
      pubsub,
      agents: { 'evented-inter-iter-drain-agent': eventedAgent as any },
    });
    const scope = { threadId: 'evented-inter-iter-thread', resourceId: 'evented-inter-iter-resource' };
    // The run's signals are stored in its memory storage. The send lands right before the third claim, which is
    // the loop predicate's after the first iteration (the first is the first model request's, the second the
    // signal-drain step's).
    const memoryStore = (await (await agent.getMemory())!.storage.getStore('memory'))!;
    const claim = memoryStore.claimPendingSignals.bind(memoryStore);
    let claims = 0;
    let sent = false;
    vi.spyOn(memoryStore, 'claimPendingSignals').mockImplementation(async args => {
      if (++claims === 3) {
        const result = eventedAgent.sendSignal({ type: 'user', contents: 'inter-iter signal' }, scope);
        await expect(result.accepted).resolves.toMatchObject({ action: 'deliver' });
        sent = true;
      }
      return claim(args);
    });

    try {
      const { fullStream, cleanup } = await eventedAgent.stream('Hello', {
        maxSteps: 5,
        memory: { thread: scope.threadId, resource: scope.resourceId },
      });
      for await (const _chunk of fullStream) {
        // drain
      }
      cleanup?.();

      expect(sent).toBe(true);
      expect(JSON.stringify(model.doStreamCalls[1]?.prompt).split('inter-iter signal')).toHaveLength(2);
    } finally {
      await mastra.stopWorkers();
      await pubsub.close();
    }
  });
});

describe.each(['alone on its thread', 'beside a reply'])('a read-only run %s', where => {
  it.each(['while a tool runs', 'after its last step'])('gets a signal its processor sends %s', async when => {
    let finishReply!: () => void;
    const replyHeld = new Promise<void>(resolve => (finishReply = resolve));
    const toolModel = makeToolThenStopModel();
    const textModel = makeSimpleTextModel();
    const summaryPrompts: string[] = [];
    const model = new MockLanguageModelV2({
      doStream: async options => {
        const prompt = JSON.stringify(options.prompt);
        if (!prompt.includes('Summarize')) {
          await replyHeld;
          return textModel.doStream(options);
        }
        summaryPrompts.push(prompt);
        return (when === 'while a tool runs' ? toolModel : textModel).doStream(options);
      },
    });

    let sendLater: Parameters<NonNullable<Processor['processOutputStep']>>[0]['sendSignal'];
    let sent = 0;
    const sendOnce = async () => {
      if (++sent === 1) await sendLater!({ type: 'user', contents: 'mention the refund' });
    };
    // Checks the answer of a step without tool calls, so after the last one.
    const isAnswered = createScorer({ id: 'is-answered', description: 'Is it answered?' }).generateScore(async () => {
      await sendOnce();
      return 1;
    });
    const storage = new InMemoryStore();
    const support = new Agent({
      id: 'support',
      name: 'support',
      instructions: 'Help the customer.',
      model: model as LanguageModelV2,
      memory: new MockMemory({ storage }),
      tools: {
        myTool: createTool({
          id: 'myTool',
          description: 'Runs after the step that called it.',
          inputSchema: z.object({ x: z.number() }),
          execute: async () => {
            await sendOnce();
            return 'ok';
          },
        }),
      },
      outputProcessors: [
        {
          id: 'keeps-send-signal',
          processOutputStep: async ({ messages, sendSignal }) => {
            sendLater ??= sendSignal;
            return messages;
          },
        },
      ],
      durable: { executionEngine: 'default' },
    });
    const mastra = new Mastra({ agents: { support }, storage, logger: false });
    const agent = mastra.getAgent('support');
    const memory = { thread: 'thread-1', resource: 'user-1' };
    try {
      const reply = where === 'beside a reply' ? await agent.stream('first question', { memory }) : undefined;
      const replyDone = reply?.consumeStream();
      if (reply) await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));

      const summary = await agent.stream('Summarize', {
        memory: { ...memory, options: { readOnly: true } },
        maxSteps: 3,
        ...(when === 'after its last step' ? { isTaskComplete: { scorers: [isAnswered] } } : {}),
      });
      await summary.consumeStream();

      expect(sent).toBeGreaterThan(0);
      expect(summaryPrompts).toHaveLength(2);
      expect(summaryPrompts[1]!.split('mention the refund')).toHaveLength(2);
      finishReply();
      await replyDone;
      expect(model.doStreamCalls).toHaveLength(reply ? 3 : 2);
    } finally {
      finishReply();
      await mastra.shutdown({ drainTimeout: 0 });
    }
  });
});

describe.each(['durable', 'evented', 'evented-split'] as const)('%s pending queue notifications', engine => {
  it('notifies after real admission and tears down subscriptions with the owning run', async () => {
    let releaseRequest!: () => void;
    let requestStarted = false;
    let requestGate = new Promise<void>(resolve => {
      releaseRequest = resolve;
    });
    const baseAgent = new Agent({
      id: crypto.randomUUID(),
      name: 'Pending queue owner',
      instructions: 'Test',
      memory: new MockMemory(),
      model: new MockLanguageModelV2({
        doStream: async () => {
          requestStarted = true;
          await requestGate;
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'answer' },
              { type: 'text-delta', id: 'answer', delta: 'Done' },
              { type: 'text-end', id: 'answer' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
            warnings: [],
          };
        },
      }),
    });
    const customPubsub = engine === 'evented-split' ? new EventEmitterPubSub() : undefined;
    const agent =
      engine === 'durable'
        ? createDurableAgent({ agent: baseAgent })
        : createEventedAgent({ agent: baseAgent, pubsub: customPubsub });
    const mastra = new Mastra({ agents: { owner: agent }, storage: new InMemoryStore(), logger: false });
    const workflowEvents: string[] = [];
    await mastra.pubsub.subscribe('workflows', event => workflowEvents.push(event.type));
    const scope = { threadId: crypto.randomUUID(), resourceId: crypto.randomUUID() };
    const options = { memory: { thread: scope.threadId, resource: scope.resourceId }, maxSteps: 4 };
    const stream = await agent.stream('Hello', options);
    const consumption = stream.output.consumeStream();
    try {
      await vi.waitFor(() => expect(requestStarted).toBe(true));
      const entry = globalRunRegistry.get(stream.runId)!;
      expect(entry.subscribePendingSignals).toBeTypeOf('function');
      const notifications = vi.fn();
      const unsubscribe = entry.subscribePendingSignals!(notifications);
      const retained = vi.fn();
      entry.subscribePendingSignals!(retained);
      const first = await agent.sendSignal({ type: 'user', contents: 'QUEUED_FIRST' }, scope);
      await expect(first.accepted).resolves.toMatchObject({ action: 'deliver', runId: stream.runId });
      expect(notifications).toHaveBeenCalledTimes(1);
      expect(retained).toHaveBeenCalledTimes(1);
      unsubscribe();
      unsubscribe();
      const second = await agent.sendSignal({ type: 'user', contents: 'QUEUED_SECOND' }, scope);
      await expect(second.accepted).resolves.toMatchObject({ action: 'deliver', runId: stream.runId });
      expect(notifications).toHaveBeenCalledTimes(1);
      expect(retained).toHaveBeenCalledTimes(2);
      releaseRequest();
      await consumption;
      await entry.workflowExecution;
      stream.cleanup();
      expect(globalRunRegistry.get(stream.runId)).toBeUndefined();

      requestGate = new Promise<void>(resolve => {
        releaseRequest = resolve;
      });
      const next = await agent.stream('Next run', options);
      const nextConsumption = next.output.consumeStream();
      const nextSignal = await agent.sendSignal({ type: 'user', contents: 'QUEUED_NEXT_RUN' }, scope);
      await expect(nextSignal.accepted).resolves.toMatchObject({ action: 'deliver', runId: next.runId });
      expect(retained).toHaveBeenCalledTimes(2);
      expect(notifications).toHaveBeenCalledTimes(1);
      releaseRequest();
      await nextConsumption;
      await globalRunRegistry.get(next.runId)?.workflowExecution;
      next.cleanup();
      if (engine !== 'durable') {
        expect((agent.getWorkflow() as { engineType?: string }).engineType).toBe('evented');
        expect(workflowEvents).toContain('workflow.start');
        expect(workflowEvents.some(type => type.startsWith('workflow.step'))).toBe(true);
      }
    } finally {
      releaseRequest();
      stream.cleanup();
      await customPubsub?.close();
    }
  }, 30_000);
});
