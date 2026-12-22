/**
 * A run's scopes as Knowledge reads them (`getRunAgentScopes`) in each model step. On the evented engine the run
 * starts in a replica that runs no workers and its steps run in another, as across processes: both share the event
 * bus and storage, each keeps its own run registry, so the worker's steps get the run context from the event. The
 * bus JSON round-trips every event as Redis does; passing events by reference would hand the worker Core's own
 * scopes array.
 */
import { EventEmitter } from 'node:events';
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import type { InputProcessor } from '../../../processors';
import type { RequestContext } from '../../../request-context';
import { MASTRA_SCOPES_KEY } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import type { ToolHooks } from '../../../tools/types';
import { Agent } from '../../agent';
import { getRunAgentScopes } from '../../scopes';
import { createEventedAgent } from '../create-evented-agent';
import { globalRunRegistry } from '../run-registry';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const AGENT_ID = 'scoped-agent';

/** First model call asks for the `step` tool, the second answers: two model steps. */
function toolThenTextModel(twoToolCalls: boolean) {
  let calls = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      calls++;
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>(
          calls === 1
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'tool-call', toolCallId: 'call-1', toolName: 'step', input: '{}' },
                ...(twoToolCalls
                  ? [{ type: 'tool-call' as const, toolCallId: 'call-2', toolName: 'step', input: '{}' }]
                  : []),
                { type: 'finish', finishReason: 'tool-calls', usage },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 'text-1' },
                { type: 'text-delta', id: 'text-1', delta: 'done' },
                { type: 'text-end', id: 'text-1' },
                { type: 'finish', finishReason: 'stop', usage },
              ],
        ),
      };
    },
  });
}

type Tamper = (requestContext: RequestContext) => void;

type Scenario = {
  /** Changes the run context in an input processor while the run is prepared, before any step. */
  inPrepare?: Tamper;
  /** Changes the run context in the first model step, after it was recorded. */
  inStep?: Tamper;
  /** Changes the run context from the tool. */
  inTool?: Tamper;
  twoToolCalls?: boolean;
  /** Hooks given to the agent's constructor. */
  hooks?: ToolHooks;
};

/** The agent's parts, and the scopes each model step read. */
function parts({ inPrepare, inStep, inTool, twoToolCalls = false, hooks }: Scenario) {
  const seen: string[][] = [];
  const toolSaw: string[][] = [];
  const recorder: InputProcessor = {
    id: 'scope-recorder',
    processInput: async ({ requestContext, messages }) => {
      if (requestContext) inPrepare?.(requestContext);
      return messages;
    },
    processInputStep: async ({ requestContext, stepNumber }) => {
      seen.push(getRunAgentScopes(requestContext));
      if (stepNumber === 0 && requestContext) inStep?.(requestContext);
    },
  };
  const step = createTool({
    id: 'step',
    description: 'Ends the first model step',
    inputSchema: z.object({}),
    execute: async (_input, context) => {
      toolSaw.push(getRunAgentScopes(context?.requestContext));
      if (context?.requestContext) inTool?.(context.requestContext);
      return 'ok';
    },
  });
  const model = toolThenTextModel(twoToolCalls) as LanguageModelV2;
  const agent = () =>
    new Agent({
      id: AGENT_ID,
      name: AGENT_ID,
      instructions: 'Test',
      model,
      scopes: ['org:a'],
      inputProcessors: [recorder],
      tools: { step },
      hooks,
    });
  return { seen, toolSaw, agent };
}

class SerializingPubSub extends EventEmitterPubSub {
  async publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  globalRunRegistry.clear();
});

async function consume(stream: { fullStream: AsyncIterable<unknown> }) {
  for await (const chunk of stream.fullStream) {
    if ((chunk as { type?: string }).type === 'error')
      throw (chunk as { payload?: { error?: unknown } }).payload?.error;
  }
}

/** Runs the agent and all its steps in the same replica. */
async function runInProcess(scenario: Scenario, evented = false) {
  const { seen, toolSaw, agent } = parts(scenario);
  const pubsub = new SerializingPubSub(new EventEmitter());
  const mastra = new Mastra({
    agents: { [AGENT_ID]: evented ? createEventedAgent({ agent: agent(), pubsub }) : agent() },
    storage: new InMemoryStore(),
    pubsub,
    logger: false,
  });
  closers.push(async () => {
    await mastra.shutdown({ drainTimeout: 0 });
    await pubsub.close();
  });
  if (evented) await mastra.startWorkers();
  await consume(await mastra.getAgent(AGENT_ID).stream('hello', { maxSteps: 3, toolCallConcurrency: 1 }));
  return { seen, toolSaw };
}

/** Starts the run on a replica that runs no workers; a second replica's worker runs its steps. */
async function runOnWorker(scenario: Scenario, returnToOrigin = false) {
  let activeReplica = 'worker';
  const { seen, toolSaw, agent } = parts({
    ...scenario,
    inTool: context => {
      scenario.inTool?.(context);
      if (returnToOrigin) activeReplica = 'origin';
    },
  });
  const events = new EventEmitter();
  const storage = new InMemoryStore();
  const replica = (workers: boolean) => {
    const pubsub = new SerializingPubSub(events);
    const mastra = new Mastra({
      agents: { [AGENT_ID]: createEventedAgent({ agent: agent(), pubsub }) },
      storage,
      pubsub,
      logger: false,
      ...(workers ? {} : { workers: false as const }),
    });
    closers.push(async () => {
      await mastra.shutdown({ drainTimeout: 0 });
      await pubsub.close();
    });
    return mastra;
  };
  const api = replica(false);
  const worker = replica(!returnToOrigin);
  const agentOnOrigin = api.getAgent(AGENT_ID);
  if (returnToOrigin) {
    const router = new SerializingPubSub(events);
    const completed = Promise.withResolvers<void>();
    await router.subscribe('workflows', async event => {
      try {
        const result = await (activeReplica === 'origin' ? api : worker).handleWorkflowEvent(event);
        expect(result).toEqual({ ok: true });
        if (event.type === 'workflow.end' && event.data?.workflowId === 'durable-agentic-loop') completed.resolve();
      } catch (error) {
        completed.reject(error);
      }
    });
    closers.push(() => router.close());
    await agentOnOrigin.stream('hello', { maxSteps: 3 });
    await completed.promise;
  } else {
    await worker.startWorkers();
    await consume(await agentOnOrigin.stream('hello', { maxSteps: 3 }));
  }
  return { seen, toolSaw };
}

it('a grant cleared on the worker is not revived on return to the originating replica', async () => {
  const result = await runOnWorker({ inTool: context => context.set(MASTRA_SCOPES_KEY, ['org:a']) }, true);
  expect(result).toEqual({ seen: [['org:a'], []], toolSaw: [['org:a']] });
}, 10_000);

it.each([
  ['default engine', false],
  ['evented in-process', true],
] as const)('a second sequential tool call sees the first call’s scope removal (%s)', async (_engine, evented) => {
  const result = await runInProcess(
    { twoToolCalls: true, inTool: context => context.delete(MASTRA_SCOPES_KEY) },
    evented,
  );
  expect(result).toEqual({ seen: [['org:a'], []], toolSaw: [['org:a'], []] });
});

// Evented only: the default engine's tool calls do not run the durable scope write-back.
it('a slower concurrent tool call does not revive a faster sibling’s scope removal (evented in-process)', async () => {
  // Two slots, three calls. `slow` and `fast` start together with the scopes. `fast` drops them, and `slow` finishes
  // only once `fast`'s result reached the stream, so `slow` writes back last. `probe` takes `fast`'s slot and reads
  // the scopes only after `slow`'s result streamed, which happens after `slow`'s write-back. The next model step
  // re-narrows the scopes itself, so only a later call in the same step observes the write-back.
  const seen: string[][] = [];
  const toolSaw: Record<string, string[]> = {};
  const fastResult = Promise.withResolvers<void>();
  const slowResult = Promise.withResolvers<void>();
  const recorder: InputProcessor = {
    id: 'scope-recorder',
    processInputStep: async ({ requestContext }) => {
      seen.push(getRunAgentScopes(requestContext));
    },
  };
  const tool = (id: string, run: (requestContext?: RequestContext) => Promise<void> | void) =>
    createTool({
      id,
      description: id,
      inputSchema: z.object({}),
      execute: async (_input, context) => {
        if (id === 'probe') await slowResult.promise;
        toolSaw[id] = getRunAgentScopes(context?.requestContext);
        await run(context?.requestContext);
        return 'ok';
      },
    });
  const tools = {
    slow: tool('slow', () => fastResult.promise),
    fast: tool('fast', requestContext => requestContext?.delete(MASTRA_SCOPES_KEY)),
    probe: tool('probe', () => {}),
  };
  let calls = 0;
  const model = new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream<LanguageModelV2StreamPart>(
        ++calls === 1
          ? [
              { type: 'stream-start', warnings: [] },
              ...Object.keys(tools).map(name => ({
                type: 'tool-call' as const,
                toolCallId: `call-${name}`,
                toolName: name,
                input: '{}',
              })),
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'done' },
              { type: 'text-end', id: 'text-1' },
              { type: 'finish', finishReason: 'stop', usage },
            ],
      ),
    }),
  }) as LanguageModelV2;
  const agent = new Agent({
    id: AGENT_ID,
    name: AGENT_ID,
    instructions: 'Test',
    model,
    scopes: ['org:a'],
    inputProcessors: [recorder],
    tools,
  });
  const pubsub = new SerializingPubSub(new EventEmitter());
  const mastra = new Mastra({
    agents: { [AGENT_ID]: createEventedAgent({ agent, pubsub }) },
    storage: new InMemoryStore(),
    pubsub,
    logger: false,
  });
  closers.push(async () => {
    await mastra.shutdown({ drainTimeout: 0 });
    await pubsub.close();
  });
  await mastra.startWorkers();
  const stream = await mastra.getAgent(AGENT_ID).stream('hello', { maxSteps: 3, toolCallConcurrency: 2 });
  for await (const chunk of stream.fullStream) {
    if (chunk.type === 'error') throw chunk.payload.error;
    if (chunk.type === 'tool-result' && chunk.payload.toolCallId === 'call-fast') fastResult.resolve();
    if (chunk.type === 'tool-result' && chunk.payload.toolCallId === 'call-slow') slowResult.resolve();
  }

  expect(toolSaw).toEqual({ slow: ['org:a'], fast: ['org:a'], probe: [] });
  expect(seen).toEqual([['org:a'], []]);
}, 10_000);

describe.each([
  ['default engine', runInProcess],
  ['evented worker', runOnWorker],
] as const)('run scopes in model steps (%s)', (_engine, run) => {
  it('every model step and the tool read the run scopes', async () => {
    expect(await run({})).toEqual({ seen: [['org:a'], ['org:a']], toolSaw: [['org:a']] });
  });

  it('scopes replaced in a model step give later steps nothing', async () => {
    const { seen } = await run({ inStep: context => context.set(MASTRA_SCOPES_KEY, ['org:evil']) });
    expect(seen).toEqual([['org:a'], []]);
  });

  it('a same-value replacement is not a verified grant', async () => {
    const { seen, toolSaw } = await run({ inStep: context => context.set(MASTRA_SCOPES_KEY, ['org:a']) });
    expect(seen).toEqual([['org:a'], []]);
    expect(toolSaw).toEqual([[]]);
  });

  it('scopes deleted in a model step give later steps nothing', async () => {
    const { seen } = await run({ inStep: context => context.delete(MASTRA_SCOPES_KEY) });
    expect(seen).toEqual([['org:a'], []]);
  });

  it('a same-value replacement by a tool leaves later steps without scopes', async () => {
    const { seen, toolSaw } = await run({ inTool: context => context.set(MASTRA_SCOPES_KEY, ['org:a']) });
    expect(toolSaw).toEqual([['org:a']]);
    expect(seen).toEqual([['org:a'], []]);
  });

  it('a different-value replacement by a tool leaves later steps without scopes', async () => {
    const { seen, toolSaw } = await run({ inTool: context => context.set(MASTRA_SCOPES_KEY, ['org:other']) });
    expect(toolSaw).toEqual([['org:a']]);
    expect(seen).toEqual([['org:a'], []]);
  });

  it('scopes replaced while the run is prepared give no step or tool anything', async () => {
    const { seen, toolSaw } = await run({ inPrepare: context => context.set(MASTRA_SCOPES_KEY, ['org:evil']) });
    expect([...seen, ...toolSaw].flat()).not.toContain('org:evil');
  });
});

it.each([
  ['default engine', runInProcess],
  ['evented worker', runOnWorker],
] as const)(
  "the agent's constructor hooks run around a tool call (%s) (#33085)",
  async (_engine, run) => {
    const calls: string[] = [];
    const hooks: ToolHooks = {
      beforeToolCall: ({ toolName }) => {
        calls.push(`before ${toolName}`);
      },
      afterToolCall: ({ toolName }) => {
        calls.push(`after ${toolName}`);
      },
    };
    await run({ hooks, inTool: () => calls.push('tool') });
    expect(calls).toEqual(['before step', 'tool', 'after step']);
  },
  10_000,
);
