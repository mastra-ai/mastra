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
 * The evented engine announces a saved suspension with a `suspension-persisted` marker. Readers that never get it — the
 * save ran on a worker that predates the marker, or the marker's cache write failed so a replay lacks it — still show
 * the suspension once storage has the run parked.
 */
describe('evented engine: suspension without a persisted marker (COR-1627)', () => {
  const pubsub = new EventEmitterPubSub();

  afterEach(() => {
    globalRunRegistry.clear();
    vi.restoreAllMocks();
  });

  async function setup(lose: { live: boolean }) {
    const storage = new InMemoryStore();
    const workflows = (await storage.getStore('workflows'))!;
    const writes = interceptSuspendedWrites(workflows, 'delay');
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
    const durableAgent = createEventedAgent({ agent, pubsub });
    const mastra = new Mastra({ agents: { durableAgent }, storage, logger: false });

    const isMarker = (event: unknown) => (event as { type?: string })?.type === 'suspension-persisted';
    const cache = mastra.serverCache!;
    const push = cache.listPushIndexed.bind(cache);
    vi.spyOn(cache, 'listPushIndexed').mockImplementation((key, counterKey, value, ttl) =>
      isMarker(value) ? Promise.reject(new Error('cache down')) : push(key, counterKey, value, ttl),
    );
    if (lose.live) {
      const publish = EventEmitterPubSub.prototype.publish;
      vi.spyOn(EventEmitterPubSub.prototype, 'publish').mockImplementation(function (
        this: EventEmitterPubSub,
        ...args
      ) {
        return isMarker(args[1]) ? Promise.resolve() : publish.apply(this, args);
      });
    }
    return { durableAgent, mastra, writes };
  }

  it('shows a closeOnSuspend reader the saved suspension when no marker comes', async () => {
    const { durableAgent, mastra, writes } = await setup({ live: true });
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

  it('shows an observer joining after the save the suspension when the replay lacks the marker', async () => {
    const { durableAgent, mastra, writes } = await setup({ live: false });
    try {
      const result = await durableAgent.stream('where is my order', { maxSteps: 3, closeOnSuspend: true });
      await result.output.consumeStream();
      expect(writes.saved).toBe(true);

      const observed = await durableAgent.observe(result.runId, { closeOnSuspend: true });
      const types: string[] = [];
      for await (const chunk of observed.fullStream) types.push(chunk.type);

      expect(types).toContain('tool-call-suspended');
    } finally {
      await mastra.shutdown();
    }
  });
});
