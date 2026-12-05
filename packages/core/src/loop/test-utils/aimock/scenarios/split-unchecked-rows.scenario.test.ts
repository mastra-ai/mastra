import { createOpenAI } from '@ai-sdk/openai-v5';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { afterEach, describe, expect, vi } from 'vitest';
import { z } from 'zod';
import { Agent } from '../../../../agent';
import { createSignal } from '../../../../agent/signals';
import { EventEmitterPubSub } from '../../../../events/event-emitter';
import { Mastra } from '../../../../mastra';
import { MockMemory } from '../../../../memory/mock';
import type { ErrorProcessor } from '../../../../processors';
import { PrefillErrorHandler, ProviderHistoryCompat, StreamErrorRetryProcessor } from '../../../../processors';
import { InMemoryStore } from '../../../../storage';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import { pinLostState } from '../split-pins';
import type { PinEngine } from '../split-pins';
import { SCENARIO_MODEL_ID } from '../types';

/** Resolves to `'ended'` if `run` settles within `ms`, else `'still running'`, so a hang fails as an assertion. */
async function settlesWithin(run: Promise<unknown>, ms: number): Promise<'ended' | 'still running'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stillRunning = new Promise<'still running'>(resolve => {
    timer = setTimeout(() => resolve('still running'), ms);
  });
  try {
    return await Promise.race([
      run.then(
        () => 'ended' as const,
        () => 'ended' as const,
      ),
      stillRunning,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Rows the 02 state audit had not checked, plus rows found while writing the mode table: initial signal
 * echoes, the total-timeout deadline save, the MCP server context and the agent method (`generate` vs
 * `stream`).
 */
describe('AIMock split pins: rows found by the mode table', () => {
  const getMock = useLoopScenarioAimock();
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  pinLostState('initialSignalEchoes', 'a signal in the run input is echoed to the stream', async engine => {
    const signal = createSignal({ type: 'reactive', contents: 'Heads up: the build is green.' });
    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: [signal.toDBMessage(), { role: 'user', content: 'What changed?' }] as any,
      collectChunks: true,
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'The build is green.' });
      },
    });
    expect(chunks?.filter((chunk: any) => chunk.type === 'data-signal')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ id: signal.id }) }),
    ]);
  });

  pinLostState(
    'timeoutTotalMs',
    'a total timeout saves the tool step that finished before the deadline',
    async engine => {
      const memory = new MockMemory();
      const threadId = `split-deadline-${engine}`;
      const resourceId = 'user-1';
      const hang = Promise.withResolvers<unknown>();
      let hangEntered = false;
      try {
        const run = runLoopScenario({
          engine,
          llm: getMock(),
          prompt: 'Echo first, then wait.',
          memory,
          threadId,
          resourceId,
          stopWhen: stepCountIs(5),
          modelSettings: { timeout: { totalMs: 1_500 } },
          expectStreamError: true,
          tools: {
            echo: createTool({
              id: 'echo',
              description: 'Echo the input',
              inputSchema: z.object({ text: z.string() }),
              execute: async ({ text }) => ({ echoed: text }),
            }),
            hanging: createTool({
              id: 'hanging',
              description: 'Never returns.',
              inputSchema: z.object({}),
              execute: async () => {
                hangEntered = true;
                return hang.promise;
              },
            }),
          },
          fixtures: llm => {
            llm.on(
              { endpoint: 'chat', sequenceIndex: 0 },
              { toolCalls: [{ id: 'call_echo', name: 'echo', arguments: { text: 'first' } }] },
            );
            llm.on(
              { endpoint: 'chat', sequenceIndex: 1 },
              { toolCalls: [{ id: 'call_hang', name: 'hanging', arguments: {} }] },
            );
          },
        });
        // The deadline ends the run; without it the hanging tool keeps the run open.
        const settled = await settlesWithin(run, 6_000);
        // Prerequisite, not the pinned loss: the run must have reached the hanging tool.
        if (!hangEntered) throw new Error('the run stopped before the hanging tool started');
        expect(settled).toBe('ended');
        await vi.waitFor(
          async () => {
            const saved = JSON.stringify((await memory.recall({ threadId, resourceId })).messages);
            expect(saved).toContain('call_echo');
            expect(saved).toContain('first');
          },
          { timeout: 3_000 },
        );
      } finally {
        hang.resolve(undefined);
      }
    },
    { timeout: 12_000 },
  );

  pinLostState('mcp', 'a tool reads the MCP server context the run was started with', async engine => {
    const mcp = { extra: { requestId: 'mcp-request-1' } };
    const whoami = createTool({
      id: 'whoami',
      description: 'Report the MCP request id',
      inputSchema: z.object({}),
      execute: async (_input, context) => ({ requestId: (context as any)?.mcp?.extra?.requestId ?? 'none' }),
    });
    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Who am I?',
      tools: { whoami },
      mcp,
      stopWhen: stepCountIs(3),
      collectChunks: true,
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call-who', name: 'whoami', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Done.' });
      },
    });
    const result = (chunks ?? []).find((chunk: any) => chunk.type === 'tool-result') as any;
    if (!result) throw new Error('the whoami tool never returned a result');
    expect(result.payload?.result).toEqual({ requestId: 'mcp-request-1' });
  });

  /**
   * `runLoopScenario` only streams, so this pin starts the run with `generate()` on hand-built instances:
   * one instance for `evented`, or a starter with workers off plus a worker for `split`.
   */
  pinLostState(
    'methodType',
    'a run started with generate() calls sub-agents with generate()',
    async (engine: PinEngine) => {
      const llm = getMock();
      llm.on(
        { endpoint: 'chat', hasToolResult: false, predicate: (req: any) => !JSON.stringify(req).includes('WRITER') },
        { toolCalls: [{ id: 'call_writer', name: 'agent-writer', arguments: { prompt: 'Draft a tagline.' } }] },
      );
      llm.on(
        { endpoint: 'chat', predicate: (req: any) => JSON.stringify(req).includes('WRITER') },
        { content: 'Sip.' },
      );
      llm.on({ endpoint: 'chat', toolCallId: 'call_writer', hasToolResult: true }, { content: 'Done.' });
      const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });

      const subAgentCalls: string[] = [];
      const storage = new InMemoryStore();
      const pubsub = new EventEmitterPubSub();
      const instance = async (workers: boolean) => {
        const writer = new Agent({
          id: 'writer',
          name: 'Writer',
          description: 'Drafts taglines',
          instructions: 'WRITER: draft taglines.',
          model: openai(SCENARIO_MODEL_ID),
        });
        for (const method of ['generate', 'stream'] as const) {
          const original = writer[method].bind(writer) as (...args: any[]) => any;
          (writer as any)[method] = (...args: any[]) => {
            subAgentCalls.push(method);
            return original(...args);
          };
        }
        const supervisor = new Agent({
          id: 'supervisor',
          name: 'Supervisor',
          instructions: 'Delegate to the writer.',
          model: openai(SCENARIO_MODEL_ID),
          agents: { writer },
          durable: { executionEngine: 'evented' },
        });
        const mastra = new Mastra({
          agents: { supervisor },
          storage,
          pubsub,
          logger: false,
          ...(workers ? {} : { workers: false as const }),
        });
        cleanup.push(() => mastra.shutdown());
        if (workers) await mastra.startWorkers();
        return supervisor;
      };
      const starter = await instance(engine === 'evented');
      if (engine !== 'evented') await instance(true);

      const run = starter.generate('Ask the writer for a tagline.', { stopWhen: stepCountIs(4) });
      // Prerequisite, not the pinned loss: the run must finish for the method to be checked.
      if ((await settlesWithin(run, 10_000)) !== 'ended') throw new Error('generate() did not finish');
      expect(subAgentCalls).toEqual(['generate']);
    },
  );

  /**
   * The harness also registers `errorProcessors` on the agent, which another instance rebuilds, so this
   * pin passes them to `stream()` only, on hand-built instances.
   */
  pinLostState('errorProcessors', 'an error processor passed to stream() sees an API error', async engine => {
    const llm = getMock();
    llm.onMessage(/.*/, {
      error: { message: 'Invalid request', type: 'invalid_request_error', code: 'invalid_request' },
      status: 400,
    });
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const instance = async (workers: boolean) => {
      const agent = new Agent({
        id: 'error-agent',
        name: 'Error Agent',
        instructions: 'Answer.',
        model: openai(SCENARIO_MODEL_ID),
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({
        agents: { agent },
        storage,
        pubsub,
        logger: false,
        ...(workers ? {} : { workers: false as const }),
      });
      cleanup.push(() => mastra.shutdown());
      if (workers) await mastra.startWorkers();
      return agent;
    };
    const starter = await instance(engine === 'evented');
    if (engine !== 'evented') await instance(true);

    const seen: number[] = [];
    const observer: ErrorProcessor = {
      id: 'call-time-error-observer',
      processAPIError: async ({ retryCount }: any) => {
        seen.push(retryCount);
        return { retry: false };
      },
    };
    const output = await starter.stream('Trigger an error.', {
      stopWhen: stepCountIs(1),
      // The stock defaults are named so the list holds only the processor under test plus neutral copies.
      errorProcessors: [
        observer,
        new ProviderHistoryCompat(),
        new StreamErrorRetryProcessor({ maxRetries: 0 }),
        new PrefillErrorHandler(),
      ],
    });
    // Prerequisite, not the pinned loss: the run must finish with the API error.
    if ((await settlesWithin(output.consumeStream(), 10_000)) !== 'ended') throw new Error('the run did not finish');
    expect(seen.length).toBeGreaterThan(0);
  });

  /** Error processors passed to stream() also contribute `processLLMRequest` hooks for each model request. */
  pinLostState(
    'llmRequestInputProcessors',
    'an error processor passed to stream() sees the model request',
    async engine => {
      const llm = getMock();
      llm.onMessage(/.*/, { content: 'Done.' });
      const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
      const storage = new InMemoryStore();
      const pubsub = new EventEmitterPubSub();
      const instance = async (workers: boolean) => {
        const agent = new Agent({
          id: 'request-hook-agent',
          name: 'Request Hook Agent',
          instructions: 'Answer.',
          model: openai(SCENARIO_MODEL_ID),
          durable: { executionEngine: 'evented' },
        });
        const mastra = new Mastra({
          agents: { agent },
          storage,
          pubsub,
          logger: false,
          ...(workers ? {} : { workers: false as const }),
        });
        cleanup.push(() => mastra.shutdown());
        if (workers) await mastra.startWorkers();
        return agent;
      };
      const starter = await instance(engine === 'evented');
      if (engine !== 'evented') await instance(true);

      let requestHookCalls = 0;
      const observer = {
        id: 'call-time-request-observer',
        processLLMRequest: async () => {
          requestHookCalls++;
          return undefined;
        },
      } as unknown as ErrorProcessor;
      const output = await starter.stream('Say done.', {
        stopWhen: stepCountIs(1),
        errorProcessors: [
          observer,
          new ProviderHistoryCompat(),
          new StreamErrorRetryProcessor({ maxRetries: 0 }),
          new PrefillErrorHandler(),
        ],
      });
      // Prerequisite, not the pinned loss: the run must finish after calling the model.
      if ((await settlesWithin(output.consumeStream(), 10_000)) !== 'ended') throw new Error('the run did not finish');
      if (llm.getRequests().length === 0) throw new Error('the model was never called');
      expect(requestHookCalls).toBeGreaterThan(0);
    },
  );
});
