import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { PubSub } from '../../../events/pubsub';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage/mock';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '../../../test-utils/llm-mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { DurableStepIds } from '../constants';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const memory = { thread: 'shared-thread', resource: 'team' };
const target = { threadId: memory.thread, resourceId: memory.resource };

interface Turn {
  user: string;
  server: string;
  asked: string[];
  /** The run that holds the thread during the turn. */
  runId: string | null | undefined;
}

const instances: Mastra[] = [];
afterEach(async () => {
  for (const mastra of instances.splice(0)) await mastra.shutdown().catch(() => {});
});

/** Storage that several servers share, as Postgres is. A store known to be in memory is never treated as shared. */
function sharedStorage() {
  const storage = new InMemoryStore();
  Object.defineProperty(storage.stores.memory, '__inMemoryDb', { value: undefined });
  Object.defineProperty(storage.stores.memory, 'pendingSignalsSharedAcrossProcesses', { value: true });
  Object.defineProperty(storage.stores.workflows, '__inMemoryDb', { value: undefined });
  return storage;
}

const contextOf = (user: string) => new RequestContext([['user', user]]);

/** Each turn's system prompt names the user of its request context, as per-user instructions would. */
function startServer(
  server: string,
  executionEngine: 'default' | 'evented',
  storage: InMemoryStore,
  pubsub: PubSub,
  turns: Turn[],
  aliceMayFinish: Promise<void>,
  /** Whether the first turn calls a tool that waits for approval. */
  asksForApproval = false,
) {
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: ({ requestContext }) => `USER=${requestContext.get('user')}`,
    model: new MastraLanguageModelV2Mock({
      doStream: async ({ prompt }: { prompt: unknown }) => {
        const seen = JSON.stringify(prompt);
        const asked = ['from alice', 'from bob', 'from carol'].filter(text => seen.includes(text));
        const runId = await (await storage.getStore('memory'))?.getSignalRun({ threadId: memory.thread });
        turns.push({ user: seen.match(/USER=(\w+)/)?.[1] ?? 'nobody', server, asked, runId });
        const isFirst = turns.length === 1;
        if (isFirst) await aliceMayFinish;
        if (isFirst && asksForApproval) {
          const toolCall = { type: 'tool-call', toolCallId: 'call-refund', toolName: 'refund', input: '{}' };
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: simulateReadableStream({
              chunks: [
                { type: 'stream-start', warnings: [] },
                toolCall,
                { type: 'finish', finishReason: 'tool-calls', usage },
              ],
            }),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'ok' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ],
          }),
        };
      },
    } as never),
    memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
    tools: {
      refund: createTool({
        id: 'refund',
        description: 'Refund the order.',
        inputSchema: z.object({}),
        requireApproval: true,
        execute: async () => ({ refunded: true }),
      }),
    },
    durable: { executionEngine },
  });
  const mastra = new Mastra({ logger: false, agents: { support: agent }, storage, pubsub });
  instances.push(mastra);
  return mastra.getAgent('support');
}

describe.each(['default', 'evented'] as const)('messages several people queue behind a turn (%s engine)', engine => {
  it.each(['the same server', 'another server', 'another server on the same bus'])(
    'each runs its own turn as its own sender, queued from %s (#32782)',
    async where => {
      const storage = sharedStorage();
      const turns: Turn[] = [];
      let finishAlice!: () => void;
      const aliceMayFinish = new Promise<void>(resolve => (finishAlice = resolve));
      const bus = new EventEmitterPubSub();
      const holder = startServer('one', engine, storage, bus, turns, aliceMayFinish);
      const sender =
        where === 'the same server'
          ? holder
          : startServer(
              'two',
              engine,
              storage,
              where === 'another server' ? new EventEmitterPubSub() : bus,
              turns,
              aliceMayFinish,
            );

      const alice = await holder.stream('from alice', { memory, requestContext: contextOf('alice') });
      const aliceDone = alice.consumeStream();
      await expect.poll(() => turns.length, { timeout: 10_000 }).toBe(1);

      const store = (await storage.getStore('memory'))!;
      for (const user of ['bob', 'carol']) {
        const queued = sender.queueMessage(`from ${user}`, {
          ...target,
          ifIdle: { streamOptions: { requestContext: contextOf(user), runId: `run-${user}` } },
        });
        expect(await queued.accepted).toMatchObject({ action: 'deliver' });
      }
      expect(turns).toHaveLength(1);
      finishAlice();
      await aliceDone;

      await expect.poll(() => turns.some(turn => turn.asked.includes('from carol')), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
      expect(turns.map(({ user, asked }) => ({ user, asked }))).toEqual([
        { user: 'alice', asked: ['from alice'] },
        { user: 'bob', asked: ['from alice', 'from bob'] },
        { user: 'carol', asked: ['from alice', 'from bob', 'from carol'] },
      ]);
    },
    30_000,
  );

  // The approval resumes the parked run with the approver's context, which must not reach the message behind it.
  it.each([
    ['its sender', { ifIdle: { streamOptions: { requestContext: contextOf('bob') } } }, 'bob'],
    ['nobody when its sender gave no context', {}, 'undefined'],
  ])(
    'a message queued behind an approval runs as %s, not as the person who approved (#32782)',
    async (_who, options, expectedUser) => {
      const storage = sharedStorage();
      const turns: Turn[] = [];
      const bus = new EventEmitterPubSub();
      const owner = startServer('one', engine, storage, bus, turns, Promise.resolve(), true);
      const output = await owner.stream('from alice', { memory, requestContext: contextOf('alice') });
      // Stays open while the run is parked.
      void Promise.resolve(output.consumeStream()).catch(() => {});
      const workflows = (await storage.getStore('workflows'))!;
      const runId = output.runId!;
      await expect
        .poll(
          async () =>
            (await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId }))?.status,
          { timeout: 10_000 },
        )
        .toBe('suspended');
      await instances.shift()!.shutdown();

      const other = startServer('two', engine, storage, new EventEmitterPubSub(), turns, Promise.resolve(), true);
      const queued = other.queueMessage('from bob', { ...target, ...options });
      const accepted = await queued.accepted;
      expect(accepted).toMatchObject({ action: 'deliver' });
      const approved = await other.approveToolCall({
        runId,
        toolCallId: 'call-refund',
        requestContext: contextOf('carol'),
      });
      await approved.consumeStream();

      await expect.poll(() => turns.some(turn => turn.asked.includes('from bob')), { timeout: 10_000 }).toBe(true);
      const answering = turns.filter(turn => turn.asked.includes('from bob'));
      expect(answering.map(turn => turn.user)).toEqual([expectedUser]);
      // The sender was told the run that answers, not the parked one.
      expect(answering[0]!.runId).not.toBe(runId);
      expect(accepted).toMatchObject({ runId: answering[0]!.runId });
    },
    30_000,
  );
});
