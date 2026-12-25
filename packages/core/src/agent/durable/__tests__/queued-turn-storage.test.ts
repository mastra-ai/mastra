/**
 * Every queued message of a durable agent waits in storage, whichever server took it (#32782). So it survives that
 * server, runs as its sender, and is counted and cancelled like before.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage/mock';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '../../../test-utils/llm-mock';
import { Agent } from '../../agent';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const memory = { thread: 'shared-thread', resource: 'team' };
const target = { threadId: memory.thread, resourceId: memory.resource };
const contextOf = (user: string) => new RequestContext([['user', user]]);

/** What a test compares of `accepted`, which also has the whole output when the message started a run. */
type Accepted = { action: string; runId: string };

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

/** Two agents on one thread. `calls` lists who answered as whom; the first call waits for `finishFirst`. */
function startServer(engine: 'default' | 'evented', storage: InMemoryStore, calls: string[], first: Promise<void>) {
  const agentNamed = (id: string) =>
    new Agent({
      id,
      name: id,
      instructions: ({ requestContext }) => `USER=${requestContext.get('user')}`,
      model: new MastraLanguageModelV2Mock({
        doStream: async ({ prompt }: { prompt: unknown }) => {
          const seen = JSON.stringify(prompt);
          const asked = [...seen.matchAll(/from (\w+)/g)].at(-1)?.[1];
          calls.push(`${id} as ${seen.match(/USER=(\w+)/)?.[1]}: ${asked}`);
          if (calls.length === 1) await first;
          if (asked === 'mallory') throw new Error('the model failed');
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
      durable: { executionEngine: engine },
    });
  const agents = { support: agentNamed('support'), billing: agentNamed('billing') };
  const mastra = new Mastra({ logger: false, agents, storage, pubsub: new EventEmitterPubSub() });
  instances.push(mastra);
  return { mastra, support: mastra.getAgent('support'), billing: mastra.getAgent('billing') };
}

async function aliceIsRunning(engine: 'default' | 'evented') {
  const storage = sharedStorage();
  const calls: string[] = [];
  let finishFirst!: () => void;
  const first = new Promise<void>(resolve => (finishFirst = resolve));
  const server = startServer(engine, storage, calls, first);
  const store = (await storage.getStore('memory'))!;
  const alice = await server.support.stream('from alice', { memory, requestContext: contextOf('alice') });
  const done = Promise.resolve(alice.consumeStream()).catch(() => {});
  await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);

  const finishAlice = async () => {
    finishFirst();
    await done;
  };
  const threadIsFree = () =>
    expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
  const waiting = () => store.listPendingSignals({ threadId: memory.thread });
  return { storage, calls, server, finishAlice, threadIsFree, waiting };
}

const asUser = (user: string) => ({ ...target, ifIdle: { streamOptions: { requestContext: contextOf(user) } } });

describe.each(['default', 'evented'] as const)('a message queued on the server of the running turn (%s)', engine => {
  // That another server answers it after this one died is tested with real processes, in `pubsub/redis-streams`.
  it('is in storage once it was accepted, and gone from it once answered', async () => {
    const { calls, server, finishAlice, threadIsFree, waiting } = await aliceIsRunning(engine);
    await server.support.queueMessage('from bob', asUser('bob')).accepted;
    expect(await waiting()).toHaveLength(1);
    await finishAlice();
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(2);
    await threadIsFree();
    expect(calls[1]).toBe('support as bob: bob');
    expect(await waiting()).toEqual([]);
  }, 30_000);

  // A client that got no reply in time sends the message again under the same id. (#25778)
  it('is answered once when its sender retries, who is told the same run each time', async () => {
    const { calls, server, finishAlice, threadIsFree, waiting } = await aliceIsRunning(engine);
    const bob = { id: 'bob-1', type: 'user' as const, contents: 'from bob' };
    const queue = async () => {
      const { action, runId } = (await server.support.queueSignal(bob, asUser('bob')).accepted) as Accepted;
      return { action, runId };
    };
    const first = await queue();
    expect(await queue()).toEqual(first);
    expect(await waiting()).toHaveLength(1);
    await expect(
      server.support.queueSignal({ ...bob, contents: 'from bobby' }, asUser('bob')).accepted,
    ).rejects.toThrow('"bob-1" is already used');

    await finishAlice();
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(2);
    await threadIsFree();
    expect(await queue()).toEqual(first);
    // Sent at once after the retry, which must not take it down with it.
    await queue().then(() => server.support.queueMessage('from carol', asUser('carol')).accepted);
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(3);
    await threadIsFree();
    expect(calls.slice(1)).toEqual(['support as bob: bob', 'support as carol: carol']);
  }, 30_000);

  it('is answered once when it was queued on a free thread and its sender retries', async () => {
    const { calls, server, finishAlice, threadIsFree } = await aliceIsRunning(engine);
    await finishAlice();
    await threadIsFree();
    const bob = { id: 'bob-1', type: 'user' as const, contents: 'from bob' };
    const first = (await server.support.queueSignal(bob, asUser('bob')).accepted) as Accepted;
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(2);
    await threadIsFree();
    const retried = server.support.queueSignal(bob, asUser('bob'));
    // Joins the retry while that still looks for the first attempt.
    const carol = server.support.sendMessage('from carol', asUser('carol'));
    const { action, runId } = (await retried.accepted) as Accepted;
    expect({ action, runId }).toEqual({ action: 'deliver', runId: first.runId });
    await carol.accepted;
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(3);
    await threadIsFree();
    expect(calls.map(call => call.split(': ')[1])).toEqual(['alice', 'bob', 'carol']);
  }, 30_000);

  it('stands for the run it started, also when that run failed', async () => {
    const { calls, server, finishAlice, threadIsFree } = await aliceIsRunning(engine);
    await finishAlice();
    await threadIsFree();
    const signal = { id: 'mallory-1', type: 'user' as const, contents: 'from mallory' };
    const queue = async () =>
      ((await server.support.queueSignal(signal, asUser('mallory')).accepted) as Accepted).runId;
    const first = await queue();
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBeGreaterThan(1);
    await threadIsFree();
    const callsBefore = calls.length;
    expect(await queue()).toBe(first);
    await threadIsFree();
    expect(calls).toHaveLength(callsBefore);
  }, 30_000);

  it('is answered in the order it was queued, whatever time its sender gave it', async () => {
    const { calls, server, finishAlice, threadIsFree } = await aliceIsRunning(engine);
    for (const [user, createdAt] of [
      ['bob', '2020-01-02'],
      ['carol', '2020-01-01'],
    ] as const) {
      const signal = { type: 'user' as const, contents: `from ${user}`, createdAt };
      await server.support.queueSignal(signal, asUser(user)).accepted;
    }
    await finishAlice();
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(3);
    await threadIsFree();
    expect(calls.slice(1)).toEqual(['support as bob: bob', 'support as carol: carol']);
  }, 30_000);

  it('is not answered when its sender aborted it while it waited', async () => {
    const { calls, server, finishAlice, threadIsFree, waiting } = await aliceIsRunning(engine);
    const abort = new AbortController();
    const { streamOptions } = asUser('bob').ifIdle;
    const options = { ...target, ifIdle: { streamOptions: { ...streamOptions, abortSignal: abort.signal } } };
    await server.support.queueMessage('from bob', options).accepted;
    await server.support.queueMessage('from carol', asUser('carol')).accepted;
    abort.abort();
    await finishAlice();
    await expect.poll(() => calls.at(-1), { timeout: 10_000 }).toBe('support as carol: carol');
    await threadIsFree();
    expect(calls).toHaveLength(2);
    expect(await waiting()).toEqual([]);
  }, 30_000);

  it('is answered by the agent it was queued for', async () => {
    const { calls, server, finishAlice, threadIsFree } = await aliceIsRunning(engine);
    await server.billing.queueMessage('from bob', asUser('bob')).accepted;
    await finishAlice();
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(2);
    await threadIsFree();
    expect(calls).toEqual(['support as alice: alice', 'billing as bob: bob']);
  }, 30_000);

  it('runs as nobody when its sender gave no context, and not as the running turn', async () => {
    const { calls, server, finishAlice, threadIsFree } = await aliceIsRunning(engine);
    await server.support.queueMessage('from bob', target).accepted;
    await finishAlice();
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(2);
    await threadIsFree();
    expect(calls[1]).toBe('support as undefined: bob');
  }, 30_000);

  it('is counted while it waits, and a cancel by its owner group removes only that group', async () => {
    const { calls, server, finishAlice, threadIsFree, waiting } = await aliceIsRunning(engine);
    const counts: number[] = [];
    const stop = server.support.subscribeThreadEvents(target, event => counts.push(event.count));
    const bob = server.support.queueMessage('from bob', { ...asUser('bob'), queueOwnerId: 'bob' });
    await bob.accepted;
    await server.support.queueMessage('from carol', { ...asUser('carol'), queueOwnerId: 'carol' }).accepted;
    expect(await waiting()).toHaveLength(2);

    expect(await server.support.cancelQueuedMessages({ ...target, queueOwnerId: 'bob' })).toEqual({
      cancelledSignalIds: [bob.signal.id],
    });
    expect(await waiting()).toHaveLength(1);
    await finishAlice();
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(2);
    await threadIsFree();
    stop();

    expect(calls[1]).toBe('support as carol: carol');
    expect(counts).toEqual([0, 1, 2, 1, 0]);
  }, 30_000);

  it('keeps callbacks while its server is up, and its saved options', async () => {
    const { server, finishAlice, threadIsFree } = await aliceIsRunning(engine);
    const finished: string[] = [];
    const queued = server.support.queueMessage('from bob', {
      ...target,
      ifIdle: { streamOptions: { requestContext: contextOf('bob'), onFinish: () => void finished.push('bob') } },
    });
    const { runId } = (await queued.accepted) as { runId: string };
    const followed = await server.support.subscribeToThread(target);
    const seen = new Set<string>();
    void (async () => {
      for await (const chunk of followed.stream) if ('runId' in chunk && chunk.runId) seen.add(chunk.runId);
    })();
    await finishAlice();
    await expect.poll(() => finished, { timeout: 10_000 }).toEqual(['bob']);
    await threadIsFree();
    followed.unsubscribe();
    expect([...seen]).toContain(runId);
  }, 30_000);
});
