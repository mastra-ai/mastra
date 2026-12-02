/**
 * Shared cases for two Mastra instances in one process sharing one pubsub and
 * one storage (COR-1652). Run them against an unguarded store (InMemory) and a
 * store with workflow step guards (LibSQL), which publishes durable-agent steps
 * on the shared broker topic instead of process-locally.
 *
 * Both instances register the same durable agent, so both resolve its loop
 * workflow and both join the orchestration consumer group. A step of a run
 * started on one instance can therefore be delivered to the other one.
 *
 * - While the instance that started the run is consuming workflow events,
 *   every step of the run executes there, with its live runtime state
 *   (memory, processors, model).
 * - When it is not (no workers, or workers stopped), a sibling with workers
 *   takes the run over the way a worker in another process would: it rebuilds
 *   the run's runtime state from its own agent and shared storage.
 */
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { PubSubDeliveryMode } from '../../../events/pubsub';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { MastraCompositeStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createEventedAgent } from '../create-evented-agent';

class PushOnlyPubSub extends EventEmitterPubSub {
  override get supportedModes(): ReadonlyArray<PubSubDeliveryMode> {
    return ['push'];
  }
}

const transports = {
  'pull (EventEmitter)': () => new EventEmitterPubSub(),
  'push-only': () => new PushOnlyPubSub(),
};

type Shared = { pubsub: EventEmitterPubSub; storage: MastraCompositeStore; steps: string[]; instances: Mastra[] };
type Instance = ReturnType<typeof createInstance>;

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/**
 * One Mastra instance with its own `agent`. `steps` records, per LLM step, the
 * label of the instance whose processor ran it. The state-signal processor
 * needs the run's memory, so a step that runs without it fails.
 *
 * With `wait`, the model first calls a `wait` tool that runs it, and answers
 * once the prompt holds the tool's result.
 */
function createInstance(label: string, shared: Shared, options: { workers?: false; wait?: () => Promise<void> } = {}) {
  const { wait } = options;
  const toolCall: LanguageModelV2StreamPart[] = [
    { type: 'stream-start', warnings: [] },
    { type: 'tool-call', toolCallId: 'call-1', toolName: 'wait', input: '{}' },
    { type: 'finish', finishReason: 'tool-calls', usage },
  ];
  const answer: LanguageModelV2StreamPart[] = [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 'text' },
    { type: 'text-delta', id: 'text', delta: `answer from ${label}` },
    { type: 'text-end', id: 'text' },
    { type: 'finish', finishReason: 'stop', usage },
  ];
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => ({
      stream: convertArrayToReadableStream(
        wait && !prompt.some(message => message.role === 'tool') ? toolCall : answer,
      ),
    }),
  });
  const agent = createEventedAgent({
    agent: new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Answer.',
      model,
      memory: new MockMemory({ storage: shared.storage }),
      tools: wait
        ? {
            wait: createTool({
              id: 'wait',
              description: 'Waits.',
              inputSchema: z.object({}),
              execute: async () => {
                await wait();
                return 'waited';
              },
            }),
          }
        : {},
      inputProcessors: [
        {
          id: 'step-recorder',
          processInputStep: () => {
            shared.steps.push(label);
            return undefined;
          },
        },
        {
          id: 'state-processor',
          computeStateSignal: ({ threadId, resourceId }) => ({
            cacheKey: `${resourceId}:${threadId}`,
            contents: `state for ${threadId}`,
          }),
        },
      ],
    }),
    pubsub: shared.pubsub,
  });
  const mastra = new Mastra({
    agents: { agent },
    storage: shared.storage,
    pubsub: shared.pubsub,
    logger: false,
    ...(options.workers === false ? { workers: false as const } : {}),
  });
  shared.instances.push(mastra);
  return { agent, mastra };
}

/** Streams one message on `thread` and returns its text, failing if the stream errors or stays open. */
async function ask({ agent }: Instance, thread: string): Promise<string> {
  const output = await agent.stream('Hello', { memory: { thread, resource: 'user' } });
  const chunks: any[] = [];
  const closed = await Promise.race([
    (async () => {
      for await (const chunk of output.fullStream) chunks.push(chunk);
      return true;
    })(),
    new Promise<false>(resolve => setTimeout(() => resolve(false), 5_000).unref()),
  ]);
  const errors = chunks
    .filter(chunk => chunk.type === 'error')
    .map(chunk => chunk.payload?.error?.message ?? String(chunk.payload?.error));
  if (errors.length) throw new Error(`the stream for ${thread} errored: ${errors.join('; ')}`);
  if (!closed) throw new Error(`the stream for ${thread} was still open after 5s`);
  return chunks
    .filter(chunk => chunk.type === 'text-delta')
    .map(chunk => chunk.payload.text)
    .join('');
}

export function describeSiblingInstanceCases({
  createStorage,
}: {
  createStorage: () => Promise<MastraCompositeStore>;
}) {
  const setup = async (createPubSub: () => EventEmitterPubSub): Promise<Shared> => {
    const shared: Shared = { pubsub: createPubSub(), storage: await createStorage(), steps: [], instances: [] };
    // Shutting an instance down closes the shared pubsub and storage, so shut down in creation
    // order: the instance that started the runs drains them while its sibling keeps both open.
    onTestFinished(async () => {
      for (const mastra of shared.instances) await mastra.shutdown();
    });
    return shared;
  };

  describe.each(Object.entries(transports))('sibling Mastra instances on one %s pubsub', (_name, createPubSub) => {
    it('runs every step of a run on the instance that started it', async () => {
      const shared = await setup(createPubSub);
      const owner = createInstance('owner', shared);
      const sibling = createInstance('sibling', shared);
      await owner.mastra.startWorkers();
      await sibling.mastra.startWorkers();

      // Consecutive runs, so round-robin group delivery hands the sibling some of their events.
      const answers: string[] = [];
      for (let i = 0; i < 6; i++) answers.push(await ask(owner, `thread-${i}`));

      expect(answers).toEqual(Array(6).fill('answer from owner'));
      expect(shared.steps).toEqual(Array(6).fill('owner'));
    }, 60_000);

    it('lets a sibling with workers run a run started on an instance without workers', async () => {
      const shared = await setup(createPubSub);
      const api = createInstance('api', shared, { workers: false });
      const worker = createInstance('worker', shared);
      await worker.mastra.startWorkers();

      const answers: string[] = [];
      for (let i = 0; i < 3; i++) answers.push(await ask(api, `thread-${i}`));

      expect(answers).toEqual(Array(3).fill('answer from worker'));
      expect(shared.steps).toEqual(Array(3).fill('worker'));
    }, 60_000);

    it('lets a sibling finish a run after the instance that started it stops its workers', async () => {
      const shared = await setup(createPubSub);
      let toolStarted!: () => void;
      const started = new Promise<void>(resolve => (toolStarted = resolve));
      let releaseTool!: () => void;
      const released = new Promise<void>(resolve => (releaseTool = resolve));
      const wait = async () => {
        toolStarted();
        await released;
      };
      const owner = createInstance('owner', shared, { wait });
      const sibling = createInstance('sibling', shared, { wait });
      await owner.mastra.startWorkers();
      await sibling.mastra.startWorkers();

      const answer = ask(owner, 'thread-0');
      await Promise.race([
        started,
        answer.then(() => {
          throw new Error('the run finished without running its tool');
        }),
      ]);
      // The owner stops consuming before it unsubscribes from workflow events;
      // only then let the in-flight tool step finish and publish the next step.
      const unsubscribe = vi.spyOn(shared.pubsub, 'unsubscribe');
      const stopped = owner.mastra.stopWorkers({ drainTimeout: 10_000 });
      await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
      releaseTool();

      expect(await answer).toBe('answer from sibling');
      await stopped;
      expect(shared.steps).toEqual(['owner', 'sibling']);
    }, 60_000);
  });
}
