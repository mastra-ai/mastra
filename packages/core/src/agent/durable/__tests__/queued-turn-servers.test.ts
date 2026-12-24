/**
 * Queued messages on a thread that several servers or agents use: each is answered once, in order, as its sender
 * (#32782). The servers share one storage and one event bus, as replicas on Postgres and Redis do.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { PubSub } from '../../../events/pubsub';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage/mock';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '../../../test-utils/llm-mock';
import { Agent } from '../../agent';
import { createSignal } from '../../signals';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const memory = { thread: 'shared-thread', resource: 'team' };
const target = { threadId: memory.thread, resourceId: memory.resource };
const contextOf = (user: string) => new RequestContext([['user', user]]);
const asUser = (user: string) => ({ ...target, ifIdle: { streamOptions: { requestContext: contextOf(user) } } });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const instances: Mastra[] = [];
afterEach(async () => {
  for (const mastra of instances.splice(0)) await mastra.shutdown().catch(() => {});
});

/** Shared by the servers of a test. */
class ReplicaBus extends EventEmitterPubSub {
  readonly failedRuns: string[] = [];

  override get deliversAcrossProcesses() {
    return true;
  }

  override async publish(...args: Parameters<EventEmitterPubSub['publish']>) {
    const data = args[1].data as { type?: string; runId?: string } | undefined;
    if (data?.type === 'run-failed') this.failedRuns.push(data.runId!);
    return super.publish(...args);
  }
}

function sharedStorage() {
  const storage = new InMemoryStore();
  Object.defineProperty(storage.stores.memory, '__inMemoryDb', { value: undefined });
  Object.defineProperty(storage.stores.memory, 'pendingSignalsSharedAcrossProcesses', { value: true });
  Object.defineProperty(storage.stores.workflows, '__inMemoryDb', { value: undefined });
  return storage;
}

/** Holds the model's answer to messages "from <name>" until released. */
class Holds {
  readonly #gates = new Map<string, { opened: Promise<void>; open: () => void }>();

  hold(name: string) {
    let open!: () => void;
    const opened = new Promise<void>(resolve => (open = resolve));
    this.#gates.set(name, { opened, open });
    return open;
  }

  wait(name: string | undefined) {
    return this.#gates.get(name ?? '')?.opened;
  }
}

/** `calls` lists each model call as "<server>/<agent> as <user>: <who asked last>". */
function startServer(label: string, storage: InMemoryStore, pubsub: PubSub, calls: string[], holds: Holds) {
  const agentNamed = (id: string, isDurable: boolean) =>
    new Agent({
      id,
      name: id,
      instructions: async ({ requestContext }) => {
        const user = requestContext.get('user') as string | undefined;
        await holds.wait(`${user} to start`);
        if (user === 'mallory') throw new Error('could not start');
        return `USER=${user}`;
      },
      model: new MastraLanguageModelV2Mock({
        doStream: async ({ prompt }: { prompt: unknown }) => {
          const seen = JSON.stringify(prompt);
          const asked = [...seen.matchAll(/from (\w+)/g)].at(-1)?.[1];
          calls.push(`${label}/${id} as ${seen.match(/USER=(\w+)/)?.[1]}: ${asked}`);
          await holds.wait(asked);
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: simulateReadableStream({
              chunks: [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: `reply to ${asked}` },
                { type: 'text-end', id: 't' },
                { type: 'finish', finishReason: 'stop', usage },
              ],
            }),
          };
        },
      } as never),
      memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
      ...(isDurable ? { durable: { executionEngine: 'default' as const } } : {}),
    });
  const agents = { support: agentNamed('support', true), plain: agentNamed('plain', false) };
  const mastra = new Mastra({ logger: false, agents, storage, pubsub });
  instances.push(mastra);
  return { support: mastra.getAgent('support'), plain: mastra.getAgent('plain') };
}

/** The parts of a whole reply. A stopped one has an `abort`, a finished one only a `finish`. */
async function partTypesOf(reply: { fullStream: AsyncIterable<{ type: string }> }) {
  const types: string[] = [];
  for await (const part of reply.fullStream) types.push(part.type);
  return types;
}

async function twoServers() {
  const storage = sharedStorage();
  const events = new EventEmitter();
  const [busA, busB] = [new ReplicaBus(events), new ReplicaBus(events)];
  const calls: string[] = [];
  const holds = new Holds();
  const finishAlice = holds.hold('alice');
  const a = startServer('A', storage, busA, calls, holds);
  const b = startServer('B', storage, busB, calls, holds);
  const store = (await storage.getStore('memory'))!;
  const aliceRuns = async () => {
    const alice = await a.support.stream('from alice', { memory, requestContext: contextOf('alice') });
    const types = partTypesOf(alice);
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    return { types };
  };
  const waiting = () => store.listPendingSignals({ threadId: memory.thread });
  return { a, b, busA, busB, calls, holds, store, finishAlice, aliceRuns, waiting };
}

describe('a queued message on a thread of several servers', () => {
  // Both servers know of it: the one where the run before it ends, and the one that queued it. The one that starts it
  // second must not end the other's run, whose answer takes longer than a server waits for a run claim.
  it('is answered once, and a client on the server that queued it reads the whole answer', async () => {
    const d = await twoServers();
    const finishBob = d.holds.hold('bob');
    const followed = await d.b.support.subscribeToThread(target);
    const seen: string[] = [];
    void (async () => {
      for await (const chunk of followed.stream) {
        if (chunk.type === 'text-delta') seen.push(chunk.payload.text);
        if (chunk.type === 'error') seen.push('error');
      }
    })();
    await d.aliceRuns();
    await d.b.support.queueMessage('from bob', asUser('bob')).accepted;
    d.finishAlice();
    await expect.poll(() => d.calls.length, { timeout: 10_000 }).toBe(2);
    await pause(8_000);
    finishBob();

    await expect.poll(() => seen, { timeout: 10_000 }).toEqual(['reply to alice', 'reply to bob']);
    followed.unsubscribe();
    expect(d.calls.map(call => call.slice(2))).toEqual(['support as alice: alice', 'support as bob: bob']);
    expect([...d.busA.failedRuns, ...d.busB.failedRuns]).toEqual([]);
  }, 40_000);

  // A load balancer can send the retry to another server, also while the first attempt is still being stored. (#25778)
  it('is answered once when its sender retries on another server, who is told the same run', async () => {
    const d = await twoServers();
    await d.aliceRuns();
    const bob = { id: 'bob-1', type: 'user' as const, contents: 'from bob' };
    const queueOn = async (server: typeof d.a) => {
      const accepted = await server.support.queueSignal(bob, asUser('bob')).accepted;
      return (accepted as { runId: string }).runId;
    };
    const [first, second] = await Promise.all([queueOn(d.a), queueOn(d.b)]);
    expect(second).toEqual(first);
    expect(await d.waiting()).toHaveLength(1);
    d.finishAlice();
    await expect.poll(() => d.calls.length, { timeout: 10_000 }).toBe(2);
    await expect.poll(() => d.store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    expect(await Promise.all([queueOn(d.a), queueOn(d.b)])).toEqual([first, first]);
    // A second answer to Bob would come before the one to Carol.
    await d.b.support.queueMessage('from carol', asUser('carol')).accepted;
    await expect.poll(() => d.calls.at(-1), { timeout: 10_000 }).toBe('B/support as carol: carol');
    expect(d.calls.map(call => call.slice(2))).toEqual([
      'support as alice: alice',
      'support as bob: bob',
      'support as carol: carol',
    ]);
  }, 40_000);

  // Alice's run takes the thread right after server B saw it free.
  it('runs as its sender when another run takes the thread while it is queued', async () => {
    const d = await twoServers();
    const list = d.store.listPendingSignals.bind(d.store);
    vi.spyOn(d.store, 'listPendingSignals').mockImplementationOnce(async args => {
      const rows = await list(args);
      await d.aliceRuns();
      return rows;
    });
    const queued = d.b.support.queueMessage('from bob', asUser('bob'));
    await expect.poll(() => d.calls.length, { timeout: 10_000 }).toBe(1);
    d.finishAlice();
    await queued.accepted;
    await expect.poll(() => d.calls.length, { timeout: 10_000 }).toBe(2);
    expect(d.calls.map(call => call.slice(2))).toEqual(['support as alice: alice', 'support as bob: bob']);
  }, 30_000);

  it('leaves the thread free when storage fails while it is queued', async () => {
    const d = await twoServers();
    vi.spyOn(d.store, 'listMessagesById').mockRejectedValueOnce(new Error('storage unavailable'));
    const bob = { id: 'bob-1', type: 'user' as const, contents: 'from bob' };
    await expect(d.b.support.queueSignal(bob, asUser('bob')).accepted).rejects.toThrow('storage unavailable');
    await d.b.support.queueMessage('from carol', asUser('carol')).accepted;
    await expect.poll(() => d.calls, { timeout: 10_000 }).toEqual(['B/support as carol: carol']);
  }, 30_000);

  it.each(['support', 'plain'] as const)(
    'is answered when the run ahead, of %s, never starts',
    async ahead => {
      const d = await twoServers();
      const letMalloryFail = d.holds.hold('mallory to start');
      const failing = d.a[ahead].sendMessage('from mallory', asUser('mallory')).accepted.catch(() => 'failed');
      await pause(300);
      await d.a.support.queueMessage('from bob', asUser('bob')).accepted;
      letMalloryFail();
      expect(await failing).toBe('failed');
      await expect.poll(() => d.calls, { timeout: 10_000 }).toEqual(['A/support as bob: bob']);
    },
    30_000,
  );

  it('is refused when another server stores a different one under its id at the same time', async () => {
    const d = await twoServers();
    await d.aliceRuns();
    const queue = (server: typeof d.a, user: string) =>
      server.support.queueSignal({ id: 'same', type: 'user', contents: `from ${user}` }, asUser(user)).accepted;
    // Bob's is stored right after server B saw that the id is free.
    vi.spyOn(d.store, 'listMessagesById').mockImplementationOnce(async () => {
      await queue(d.a, 'bob');
      return { messages: [] };
    });
    await expect(queue(d.b, 'carol')).rejects.toThrow('"same" is already used');
    expect(await d.waiting()).toHaveLength(1);
    d.finishAlice();
  }, 30_000);

  // Kept in memory instead, it would run as Alice.
  it('is refused when the server of the running turn can not find out where the thread is stored', async () => {
    const d = await twoServers();
    await d.aliceRuns();
    vi.spyOn(d.a.support, '__findThreadStore').mockImplementationOnce(async () => {
      throw new Error('storage unavailable');
    });
    await expect(d.a.support.queueMessage('from bob', target).accepted).rejects.toThrow('storage unavailable');
    d.finishAlice();
    await expect.poll(() => d.store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    expect(d.calls).toEqual(['A/support as alice: alice']);
  }, 30_000);

  it('is no longer counted once another server cancelled it', async () => {
    const d = await twoServers();
    await d.aliceRuns();
    const counts: number[] = [];
    const stop = d.b.support.subscribeThreadEvents(target, event => counts.push(event.count));
    const queued = d.b.support.queueMessage('from bob', asUser('bob'));
    await queued.accepted;
    await d.a.support.cancelQueuedMessages({ ...target, signalIds: [queued.signal.id] });
    await expect.poll(() => counts, { timeout: 5_000 }).toEqual([0, 1, 0]);
    stop();
    d.finishAlice();
  }, 30_000);

  it('is refused under a run id that another waiting message was promised', async () => {
    const d = await twoServers();
    await d.aliceRuns();
    const underSameId = (user: string) => ({
      ...target,
      ifIdle: { streamOptions: { requestContext: contextOf(user), runId: 'same' } },
    });
    await d.b.support.queueMessage('from bob', underSameId('bob')).accepted;
    await expect(d.b.support.queueMessage('from carol', underSameId('carol')).accepted).rejects.toThrow(
      'already in use',
    );
    d.finishAlice();
  }, 30_000);

  // As above, and the sender got no answer.
  it('left on a free thread is answered when its sender retries', async () => {
    const d = await twoServers();
    await d.aliceRuns();
    const bob = { id: 'bob-1', type: 'user' as const, contents: 'from bob' };
    const first = await d.b.support.queueSignal(bob, asUser('bob')).accepted;
    const runId = (await d.store.getSignalRun({ threadId: memory.thread }))!;
    await d.store.closeSignalRun({ threadId: memory.thread, runId, consumedIds: [] });
    expect(await d.b.support.queueSignal(bob, asUser('bob')).accepted).toEqual(first);
    await expect.poll(() => d.calls[1], { timeout: 10_000 }).toBe('B/support as bob: bob');
    d.finishAlice();
  }, 30_000);

  // The run ends without its server starting the next turn, as when that server dies.
  it('left on a free thread is answered when the next one is queued, and before it', async () => {
    const d = await twoServers();
    await d.aliceRuns();
    await d.b.support.queueMessage('from bob', asUser('bob')).accepted;
    const runId = (await d.store.getSignalRun({ threadId: memory.thread }))!;
    await d.store.closeSignalRun({ threadId: memory.thread, runId, consumedIds: [] });
    await d.b.support.queueMessage('from carol', asUser('carol')).accepted;

    await expect.poll(() => d.calls.length, { timeout: 20_000 }).toBe(3);
    expect(d.calls.slice(1)).toEqual(['B/support as bob: bob', 'B/support as carol: carol']);
    d.finishAlice();
  }, 40_000);

  it('is counted and cancelled by its owner group on a server that never saw the run', async () => {
    const d = await twoServers();
    await d.aliceRuns();
    const counts: number[] = [];
    const stop = d.b.support.subscribeThreadEvents(target, event => counts.push(event.count));
    const queued = d.b.support.queueMessage('from bob', { ...asUser('bob'), queueOwnerId: 'bob' });
    await queued.accepted;
    expect(await d.b.support.cancelQueuedMessages({ ...target, queueOwnerId: 'bob' })).toEqual({
      cancelledSignalIds: [queued.signal.id],
    });
    stop();
    expect(counts).toEqual([0, 1, 0]);
    expect(await d.waiting()).toEqual([]);
    d.finishAlice();
  }, 30_000);
});

describe('a stop while the other server starts a turn', () => {
  // That turn has not asked for the thread yet. It used to be stopped in place of the reply.
  it('stops the running reply', async () => {
    const d = await twoServers();
    const alice = await d.aliceRuns();
    const letBobStart = d.holds.hold('bob to start');
    const bob = d.b.support.stream('from bob', { memory, requestContext: contextOf('bob') });
    await pause(300);
    expect(await d.b.support.__abortThreadStreamAcrossProcesses(target)).toBe(true);
    await pause(300);
    d.finishAlice();
    expect(await alice.types).toContain('abort');
    letBobStart();
    const types = await partTypesOf(await bob);
    expect(types).toContain('finish');
    expect(types).not.toContain('abort');
    expect(d.calls.at(-1)).toBe('B/support as bob: bob');
  }, 30_000);

  it('fails, and stops neither, when storage can not tell which run has the thread', async () => {
    const d = await twoServers();
    const alice = await d.aliceRuns();
    const letBobStart = d.holds.hold('bob to start');
    const bob = d.b.support.stream('from bob', { memory, requestContext: contextOf('bob') });
    await pause(300);
    vi.spyOn(d.store, 'getSignalRun').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(d.b.support.__abortThreadStreamAcrossProcesses(target)).rejects.toThrow('storage unavailable');
    letBobStart();
    d.finishAlice();
    for (const types of [await alice.types, await partTypesOf(await bob)]) {
      expect(types).toContain('finish');
      expect(types).not.toContain('abort');
    }
    expect(d.calls).toEqual(['A/support as alice: alice', 'B/support as bob: bob']);
  }, 30_000);
});

describe('a queued message behind other input', () => {
  it('is answered after the run of an agent that holds the thread with a lease', async () => {
    const storage = new InMemoryStore();
    const calls: string[] = [];
    const holds = new Holds();
    const finishAlice = holds.hold('alice');
    const server = startServer('A', storage, new EventEmitterPubSub(), calls, holds);
    const alice = await server.plain.stream('from alice', { memory, requestContext: contextOf('alice') });
    const done = alice.consumeStream();
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    await server.support.queueMessage('from bob', asUser('bob')).accepted;
    finishAlice();
    await done;
    // Well before the server would look for messages that nobody started.
    await expect.poll(() => calls[1], { timeout: 3_000 }).toBe('A/support as bob: bob');
  }, 30_000);

  // An ordinary message that the run no longer read continues as that run. After Bob's turn it would run as Bob.
  it('does not lend its sender to a message sent to the run before it', async () => {
    const storage = new InMemoryStore();
    const calls: string[] = [];
    const holds = new Holds();
    const finishAlice = holds.hold('alice');
    const server = startServer('A', storage, new EventEmitterPubSub(), calls, holds);
    const store = (await storage.getStore('memory'))!;
    const alice = await server.support.stream('from alice', { memory, requestContext: contextOf('alice') });
    void Promise.resolve(alice.consumeStream()).catch(() => {});
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    await server.support.queueMessage('from bob', asUser('bob')).accepted;

    const close = store.closeSignalRun.bind(store);
    vi.spyOn(store, 'closeSignalRun').mockImplementationOnce(async args => {
      const late = createSignal({ type: 'user-message', contents: 'from alicelater' });
      await store.enqueuePendingSignal({ message: late.toDBMessage(target), toRunId: args.runId });
      return close(args);
    });
    finishAlice();
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(3);
    expect(calls).toEqual(['A/support as alice: alice', 'A/support as alice: alicelater', 'A/support as bob: bob']);
  }, 30_000);
});
