/**
 * A subscriber reads one run at a time. While it reads a read-only run of another server, a run that starts here waits
 * with its stream already open. An open stream nobody reads keeps the run's saved parts in memory.
 */
import { describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { MastraLanguageModelV2Mock } from '../../test-utils/llm-mock';
import { Agent } from '../agent';
import { noteThreadMessagesSaved } from '../thread-saves';
import { collectThread, createHarness, setupRuntime } from './thread-stream-test-utils';

async function followReadOnlyRun() {
  const storage = new InMemoryStore();
  const harness = createHarness('read-only-runs');
  const support = new Agent({
    id: harness.agent.id,
    name: 'support',
    instructions: 'Help the customer.',
    model: new MastraLanguageModelV2Mock({}),
    memory: new MockMemory({ storage }),
    durable: { executionEngine: 'default' },
  });
  const mastra = new Mastra({ logger: false, agents: { support }, storage, pubsub: new EventEmitterPubSub() });
  harness.agent = mastra.getAgent('support') as Agent<any>;

  const { runtime, pubsub, emit, streamPart } = setupRuntime(harness);
  const { runId, streamId } = harness;
  const workflows = (await storage.getStore('workflows'))!;
  await workflows.claimRunOwnership({ runId, ownerId: 'other-server', leaseMs: 60_000 });

  const client = await collectThread(harness, runtime, pubsub);
  const agentId = harness.agent.id;
  await emit({ type: 'run-registered', runId, streamId, streamSeq: 1, sourceId: 'origin', agentId, generation: 1 });
  await streamPart({ type: 'text-delta', runId, payload: { text: 'read-only' } });
  await vi.waitFor(() => expect(textsOf(client.collected)).toEqual(['read-only']));

  return { harness, runtime, pubsub, emit, client };
}

const textsOf = (parts: unknown[]) =>
  (parts as { type: string; payload?: { text?: string } }[])
    .filter(part => part.type === 'text-delta')
    .map(part => part.payload?.text);

describe('a run that starts while a subscriber reads a read-only run of another server', () => {
  it.each(['leaves', 'is told to drop the run', 'stays'] as const)(
    'its saved parts are released when the subscriber %s',
    async how => {
      const { harness, runtime, pubsub, emit, client } = await followReadOnlyRun();
      const { threadId, resourceId } = harness;
      let source!: ReadableStreamDefaultController<unknown>;
      const output = {
        runId: 'local-run',
        status: 'running',
        fullStream: new ReadableStream({ start: controller => void (source = controller) }),
        _waitUntilFinished: () => new Promise(() => {}),
      };
      const options = { memory: { thread: threadId, resource: resourceId } };
      await runtime.registerRun(harness.agent, output as any, options, pubsub);
      const part = (type: string, payload = {}) => source.enqueue({ type, runId: output.runId, payload });
      const published = (type: string) =>
        vi.waitFor(() => expect(pubsub.deliveries.some(({ event }) => event.data.part?.type === type)).toBe(true));

      part('start');
      part('text-delta', { text: 'saved' });
      part('step-finish');
      await published('step-finish');

      const registered = pubsub.deliveries.find(({ event }) => event.data.runId === output.runId)!.event.data;
      if (how === 'leaves') client.subscription.unsubscribe();
      if (how === 'is told to drop the run') {
        await emit({ type: 'run-discarded', runId: output.runId, streamId: registered.streamId });
      }
      noteThreadMessagesSaved({ threadId, resourceId, savedAt: Date.now() + 1 });

      // A client that hears of the run now gets its parts that are still in memory.
      const late = await collectThread(harness, runtime, pubsub);
      await emit(registered);
      part('text-delta', { text: 'new' });
      await vi.waitFor(() => expect(textsOf(late.collected)).toContain('new'));
      // The one that stayed still has to read them.
      expect(textsOf(late.collected)).toEqual(how === 'stays' ? ['saved', 'new'] : ['new']);

      late.subscription.unsubscribe();
      client.subscription.unsubscribe();
    },
  );
});
