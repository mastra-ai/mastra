import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import type { WorkflowsStorage } from '../../../storage/domains/workflows/base';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import { globalRunRegistry } from '../run-registry';
import { consumeText, createGate, createRestartScenario } from './restart-harness';

function toolCallModel() {
  return new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream<any>([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
        {
          type: 'tool-call',
          toolCallType: 'function',
          toolCallId: 'call-1',
          toolName: 'askUser',
          input: '{"question":"which order?"}',
          providerExecuted: false,
        },
        { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
    }),
  });
}

/**
 * Intercepts every write that records the run as suspended (storage v1 snapshot or run
 * state, storage v2 run header) and either fails it or delays it. `saved` flips once a
 * delayed write has actually landed.
 */
function interceptSuspendedWrites(workflows: WorkflowsStorage, mode: 'fail' | 'delay') {
  const state = { saved: false };
  const intercept = async (suspended: boolean, write: () => Promise<unknown>) => {
    if (!suspended) return write();
    if (mode === 'fail') throw new Error('storage down');
    await new Promise(resolve => setTimeout(resolve, 100));
    const result = await write();
    state.saved = true;
    return result;
  };
  const persist = workflows.persistWorkflowSnapshot.bind(workflows);
  workflows.persistWorkflowSnapshot = args =>
    intercept((args.snapshot as { status?: string })?.status === 'suspended', () => persist(args)) as Promise<void>;
  for (const method of [
    'updateWorkflowState',
    'appendWorkflowRunEntries',
    'writeWorkflowRunCheckpoint',
    'updateWorkflowRunHeader',
  ] as const) {
    const write = (workflows[method] as (args: any) => Promise<unknown>).bind(workflows);
    (workflows[method] as (args: any) => Promise<unknown>) = args => {
      const status = args.opts?.status ?? args.header?.status;
      return intercept(status === 'suspended', () => write(args));
    };
  }
  return state;
}

const engines = [
  { name: 'default engine', fallback: false, create: createDurableAgent },
  // Storage without atomic concurrent updates makes an evented agent run on the default engine.
  { name: 'evented agent on the default-engine fallback', fallback: true, create: createEventedAgent },
  { name: 'evented agent on the evented engine', fallback: false, create: createEventedAgent },
] as const;

describe.each(engines)('deferred suspension events (#26435): $name', ({ fallback, create }) => {
  const pubsub = new EventEmitterPubSub();

  afterEach(() => {
    globalRunRegistry.clear();
    vi.restoreAllMocks();
  });

  async function setup(mode: 'fail' | 'delay') {
    const storage = new InMemoryStore();
    const workflows = (await storage.getStore('workflows'))!;
    if (fallback) vi.spyOn(workflows, 'supportsConcurrentUpdates').mockReturnValue(false);
    const writes = interceptSuspendedWrites(workflows, mode);

    const askUser = createTool({
      id: 'askUser',
      description: 'Ask the user',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ answer: z.string() }),
      execute: async (input, context: any) => context.agent.suspend({ question: input.question }),
    });
    const agent = new Agent({
      id: 'support',
      name: 'support',
      instructions: 'help',
      model: toolCallModel() as LanguageModelV2,
      tools: { askUser },
    });
    const durableAgent = create({ agent, pubsub });
    const mastra = new Mastra({ agents: { durableAgent }, storage, logger: false });
    return { durableAgent, mastra, writes };
  }

  it('does not announce a suspension when saving the suspended snapshot fails', async () => {
    const { durableAgent, mastra } = await setup('fail');
    try {
      const result = await durableAgent.stream('where is my order', { maxSteps: 3 });
      const types: string[] = [];
      for await (const chunk of result.fullStream) types.push(chunk.type);

      expect(types, types.join(', ')).not.toContain('tool-call-suspended');
    } finally {
      await mastra.shutdown();
    }
  });

  it('shows a closeOnSuspend reader the suspension only once it is saved', async () => {
    const { durableAgent, mastra, writes } = await setup('delay');
    try {
      const result = await durableAgent.stream('where is my order', { maxSteps: 3, closeOnSuspend: true });
      let savedWhenSeen: boolean | undefined;
      for await (const chunk of result.fullStream) {
        if (chunk.type === 'tool-call-suspended') savedWhenSeen = writes.saved;
      }

      expect(savedWhenSeen).toBe(true);
    } finally {
      await mastra.shutdown();
    }
  });

  it('shows an observer replaying the run the suspension only once it is saved', async () => {
    const { durableAgent, mastra, writes } = await setup('delay');
    try {
      const result = await durableAgent.stream('where is my order', { maxSteps: 3, closeOnSuspend: true });
      const observed = await durableAgent.observe(result.runId, { closeOnSuspend: true });
      let savedWhenSeen: boolean | undefined;
      const observing = (async () => {
        for await (const chunk of observed.fullStream) {
          if (chunk.type === 'tool-call-suspended') savedWhenSeen = writes.saved;
        }
      })();
      await result.output.consumeStream();
      await observing;

      expect(savedWhenSeen).toBe(true);
    } finally {
      await mastra.shutdown();
    }
  });

  it('shows a resumed run its next suspension only once it is saved', async () => {
    const { durableAgent, mastra, writes } = await setup('delay');
    try {
      const first = await durableAgent.stream('where is my order', { maxSteps: 3, closeOnSuspend: true });
      await first.output.consumeStream();
      writes.saved = false;

      // The model asks again, so the resumed run suspends a second time.
      const resumed = await durableAgent.resume(first.runId, { answer: 'the blue one' }, { closeOnSuspend: true });
      let savedWhenSeen: boolean | undefined;
      for await (const chunk of resumed.fullStream) {
        if (chunk.type === 'tool-call-suspended') savedWhenSeen = writes.saved;
      }

      expect(savedWhenSeen).toBe(true);
    } finally {
      await mastra.shutdown();
    }
  });
});

/**
 * The native evented engine saves a suspension after the tool steps return, so their prompts are published by the
 * worker that saves it. With several suspending calls, each prompt shows once, as on the default engine.
 */
describe.each([
  { name: 'default engine', create: createDurableAgent },
  { name: 'evented engine', create: createEventedAgent },
])('prompts of several suspending calls (COR-1627): $name', ({ create }) => {
  const pubsub = new EventEmitterPubSub();

  afterEach(() => {
    globalRunRegistry.clear();
    vi.restoreAllMocks();
  });

  function twoCallsModel() {
    let calls = 0;
    return new MockLanguageModelV2({
      doStream: async () => {
        calls++;
        const parts =
          calls === 1
            ? ['call-1', 'call-2'].map(toolCallId => ({
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId,
                toolName: 'askUser',
                input: `{"question":"${toolCallId}?"}`,
                providerExecuted: false,
              }))
            : [
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: 'done' },
                { type: 'text-end', id: 't' },
              ];
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream<any>([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: `id-${calls}`, modelId: 'mock', timestamp: new Date(0) },
            ...parts,
            {
              type: 'finish',
              finishReason: calls === 1 ? 'tool-calls' : 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            },
          ]),
        };
      },
    });
  }

  it('shows each prompt once its suspension is saved, and not again while another call is answered', async () => {
    const storage = new InMemoryStore();
    const writes = interceptSuspendedWrites((await storage.getStore('workflows'))!, 'delay');
    const askUser = createTool({
      id: 'askUser',
      description: 'Ask the user',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ answer: z.string() }),
      execute: async (input, context: any) =>
        context.agent.resumeData ? { answer: context.agent.resumeData.answer } : context.agent.suspend(input),
    });
    const agent = new Agent({
      id: 'support',
      name: 'support',
      instructions: 'help',
      model: twoCallsModel() as LanguageModelV2,
      tools: { askUser },
    });
    const durableAgent = create({ agent, pubsub });
    const mastra = new Mastra({ agents: { durableAgent }, storage, logger: false });
    try {
      // closeOnSuspend ends at the first prompt; count every one published.
      const published: string[] = [];
      const publish = EventEmitterPubSub.prototype.publish;
      vi.spyOn(EventEmitterPubSub.prototype, 'publish').mockImplementation(function (
        this: EventEmitterPubSub,
        ...args
      ) {
        const data = (args[1] as { data?: { type?: string; payload?: { toolCallId?: string } } }).data;
        if (args[0].startsWith('agent.stream.') && data?.type === 'tool-call-suspended') {
          published.push(data.payload!.toolCallId!);
        }
        return publish.apply(this, args);
      });

      const first = await durableAgent.stream('two questions', { maxSteps: 3, closeOnSuspend: true });
      let savedWhenSeen: boolean | undefined;
      for await (const chunk of first.fullStream) {
        if (chunk.type === 'tool-call-suspended') savedWhenSeen ??= writes.saved;
      }
      expect(savedWhenSeen).toBe(true);
      expect(published).toEqual(['call-1']);

      // Answering the first call runs the second, which suspends in turn: its prompt shows, the first's not again.
      writes.saved = false;
      const resumed = await durableAgent.resume(
        first.runId,
        { answer: 'one' },
        { toolCallId: 'call-1', closeOnSuspend: true },
      );
      savedWhenSeen = undefined;
      for await (const chunk of resumed.fullStream) {
        if (chunk.type === 'tool-call-suspended') savedWhenSeen ??= writes.saved;
      }
      expect(savedWhenSeen).toBe(true);
      expect(published).toEqual(['call-1', 'call-2']);
    } finally {
      await mastra.shutdown();
    }
  });
});

describe.each(['durable', 'evented-fallback', 'evented'] as const)(
  'suspension of a recovered run (#30633): %s',
  kind => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('shows the suspension only once it is saved', async () => {
      const runId = `recover-suspend-${kind}`;
      const gate = createGate();
      let writes: { saved: boolean } | undefined;
      const savedWhenSeen: (boolean | undefined)[] = [];
      const scenario = createRestartScenario({
        kind,
        runId,
        onRecoveredChunk: (chunk, { agent }) => {
          if (chunk.type !== 'tool-call-suspended') return;
          savedWhenSeen.push(writes?.saved);
          // Answer once the suspension is saved, so the recovered stream can finish.
          void vi
            .waitFor(() => expect(writes?.saved).toBe(true))
            .then(() => agent.resume(runId, { answer: 'the blue one' }));
        },
        build: ({ core, generation, storage }) => {
          if (generation === 2) writes = interceptSuspendedWrites(storage.stores.workflows, 'delay');
          return new core.Agent({
            id: 'support',
            name: 'support',
            instructions: 'help',
            model: new MockLanguageModelV2({
              doStream: async ({ prompt }) => {
                const done = prompt.flatMap(message =>
                  Array.isArray(message.content)
                    ? message.content.flatMap(part => (part.type === 'tool-result' ? [part.toolName] : []))
                    : [],
                );
                const next = !done.includes('lookup')
                  ? { toolCallId: 'call-1', toolName: 'lookup', input: '{}' }
                  : !done.includes('askUser')
                    ? { toolCallId: 'call-2', toolName: 'askUser', input: '{"question":"which order?"}' }
                    : undefined;
                return {
                  stream: convertArrayToReadableStream<any>([
                    { type: 'stream-start', warnings: [] },
                    ...(next
                      ? [{ type: 'tool-call', ...next }]
                      : [
                          { type: 'text-start', id: 't' },
                          { type: 'text-delta', id: 't', delta: 'done' },
                          { type: 'text-end', id: 't' },
                        ]),
                    {
                      type: 'finish',
                      finishReason: next ? 'tool-calls' : 'stop',
                      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                    },
                  ]),
                };
              },
            }) as LanguageModelV2,
            tools: {
              lookup: core.createTool({
                id: 'lookup',
                description: 'Look up orders',
                inputSchema: z.object({}),
                execute: async () => {
                  if (generation === 1) await gate.wait();
                  return { orders: 2 };
                },
              }),
              askUser: core.createTool({
                id: 'askUser',
                description: 'Ask the user',
                inputSchema: z.object({ question: z.string() }),
                suspendSchema: z.object({ question: z.string() }),
                resumeSchema: z.object({ answer: z.string() }),
                execute: async (input: { question: string }, context: any) =>
                  context.agent.resumeData ?? context.agent.suspend({ question: input.question }),
              }),
            },
          });
        },
      });
      let originalText: Promise<string> | undefined;
      try {
        const original = await scenario.start(async ({ agent }) => {
          originalText = consumeText(await agent.stream('where is my order', { runId, maxSteps: 5 }));
          // Graph 1 is abandoned at the checkpoint; only the recovered run is asserted on.
          originalText.catch(() => {});
          return originalText;
        });
        await gate.reached;
        const recovered = await scenario.restart(await original.checkpoint());

        expect(recovered.streamErrors).toEqual([]);
        expect(savedWhenSeen).toEqual([true]);
        expect(recovered.text).toBe('done');
      } finally {
        await scenario.stop();
      }
    });
  },
);
