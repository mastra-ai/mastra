/**
 * A woken run waits when another server's run takes the thread first. A sender that gave up waiting sends the
 * signal again, and that copy reaches the run on the thread. The waiting run must not answer it a second time.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryDB } from '../../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../../storage/domains/memory/inmemory';
import { InMemoryStore } from '../../../storage/mock';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '../../../test-utils/llm-mock';
import { Agent } from '../../agent';

type Engine = 'default' | 'evented';

const SIGNAL_TEXT = 'the build finished';
const thread = { threadId: 'support-thread', resourceId: 'customer' };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

const instances: Mastra[] = [];
const stopWatching: Array<() => void> = [];
afterEach(async () => {
  for (const stop of stopWatching.splice(0)) stop();
  for (const mastra of instances.splice(0)) await mastra.shutdown().catch(() => {});
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { open, opened };
}

const settledWithin = (promise: Promise<unknown>, ms: number) =>
  Promise.race([promise, new Promise(resolve => setTimeout(() => resolve('still waiting'), ms))]);

class SharedMemory extends InMemoryMemory {
  override readonly pendingSignalsSharedAcrossProcesses = true;
}

/** Storage that looks shared between processes, as a Postgres one does. */
function sharedStorage() {
  const storage = new InMemoryStore();
  const store = new SharedMemory({ db: new InMemoryDB() });
  // Hides that it is in memory. A real in-memory store is never treated as shared.
  Object.defineProperty(store, '__inMemoryDb', { value: undefined });
  Object.defineProperty(storage.stores.workflows, '__inMemoryDb', { value: undefined });
  storage.stores.memory = store;
  return { storage, store };
}

async function twoServers(engine: Engine) {
  const { storage, store } = sharedStorage();
  const now = new Date();
  await store.saveThread({
    thread: { id: thread.threadId, resourceId: thread.resourceId, title: 't', createdAt: now, updatedAt: now },
  });

  const events = new EventEmitter();
  events.setMaxListeners(0);
  const lastInputs: string[] = [];
  const firstTurn = gate();
  const otherTurn = gate();
  const signalRead = gate();
  let firstRead: 'answer' | 'fail' | 'hang' = 'answer';

  const server = (runsWorkers: boolean) => {
    const agent = new Agent({
      id: 'support',
      name: 'support',
      instructions: 'Answer.',
      model: new MastraLanguageModelV2Mock({
        doStream: async ({ prompt, abortSignal }: { prompt: Array<{ role: string }>; abortSignal?: AbortSignal }) => {
          const input = JSON.stringify(prompt.filter(message => message.role === 'user').at(-1));
          lastInputs.push(input);
          if (input.includes('first question')) await firstTurn.opened;
          if (input.includes('other question')) await otherTurn.opened;
          if (input.includes(SIGNAL_TEXT)) {
            const reaction = firstRead;
            firstRead = 'answer';
            signalRead.open();
            if (reaction === 'fail') throw new Error('model down');
            if (reaction === 'hang') {
              await new Promise((_, reject) =>
                abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), { once: true }),
              );
            }
          }
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: simulateReadableStream({
              chunks: [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: 'an answer' },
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
    const mastra = new Mastra({
      logger: false,
      agents: { support: agent },
      storage,
      pubsub: new EventEmitterPubSub(events),
      ...(runsWorkers ? {} : { workers: false as const }),
    });
    instances.push(mastra);
    return mastra.getAgent('support');
  };

  const send = async (agent: Agent) => {
    const accepted = await agent.sendSignal(
      { id: 'build-signal', type: 'user-message', contents: SIGNAL_TEXT },
      { ...thread, ifIdle: { behavior: 'wake' } },
    ).accepted;
    if (accepted.action === 'wake') void accepted.output.consumeStream();
    return { action: accepted.action, runId: 'runId' in accepted ? accepted.runId : undefined };
  };

  const answering = server(true);
  const waking = server(false);
  // Someone watches the thread there, so that server learns which run is on it.
  const watching = await waking.subscribeToThread(thread);
  stopWatching.push(() => watching.unsubscribe());
  void (async () => {
    for await (const _ of watching.stream);
  })().catch(() => {});

  const admit = store.tryAdmitSignalRun.bind(store);
  const admissions = vi.spyOn(store, 'tryAdmitSignalRun');
  /** Holds the next run that asks for the thread until `goOn` opens. */
  const holdNextAdmission = () => {
    const atStore = gate();
    const goOn = gate();
    admissions.mockImplementationOnce(async args => {
      atStore.open();
      await goOn.opened;
      return admit(args);
    });
    return { atStore, goOn };
  };

  const ask = async (question: string) => {
    const output = await answering.stream(question, {
      memory: { thread: thread.threadId, resource: thread.resourceId },
    });
    void output.consumeStream();
    await vi.waitFor(() => expect(lastInputs.some(input => input.includes(question))).toBe(true), 10_000);
    return output;
  };

  /** `waking` wakes a run for the signal, and `answering` takes the thread just before that run does. */
  const wakeBehindFirstTurn = async () => {
    const { atStore, goOn } = holdNextAdmission();
    const woken = send(waking);
    await atStore.opened;
    const output = await ask('first question');
    goOn.open();
    expect(await settledWithin(woken, 300)).toBe('still waiting');
    return { woken, firstRunId: output.runId };
  };

  /** Ends the first turn, and starts another one before the waiting run can ask for the thread again. */
  const finishFirstTurnBeforeAnother = async () => {
    const { atStore, goOn } = holdNextAdmission();
    firstTurn.open();
    await atStore.opened;
    await ask('other question');
    goOn.open();
  };

  const loseEndEvents = () => {
    const emit = events.emit.bind(events);
    vi.spyOn(events, 'emit').mockImplementation((topic, ...args) => {
      const isEnd = args.some(arg => /"type":"run-(completed|discarded)"/.test(JSON.stringify(arg) ?? ''));
      return isEnd ? true : emit(topic, ...args);
    });
  };

  const modelCalls = () => lastInputs.length;
  const savedIds = async () =>
    (await store.listMessages({ threadId: thread.threadId, perPage: false })).messages
      .filter(message => JSON.stringify(message.content).includes(SIGNAL_TEXT))
      .map(message => message.id);
  const isFree = async () => {
    await expect.poll(() => store.getSignalRun({ threadId: thread.threadId }), { timeout: 10_000 }).toBeNull();
    expect(await store.listPendingSignals({ threadId: thread.threadId })).toEqual([]);
  };

  return {
    answering,
    waking,
    send,
    wakeBehindFirstTurn,
    finishFirstTurn: firstTurn.open,
    finishFirstTurnBeforeAnother,
    finishOtherTurn: otherTurn.open,
    onFirstRead: (reaction: typeof firstRead) => (firstRead = reaction),
    signalRead: signalRead.opened,
    loseEndEvents,
    modelCalls,
    savedIds,
    isFree,
  };
}

describe.each<Engine>(['default', 'evented'])('a woken run that waits for another server (%s engine)', engine => {
  it.each(['waking', 'answering'] as const)(
    'leaves the signal to the run that answered its repeat, sent from the %s server',
    async from => {
      const servers = await twoServers(engine);
      const { woken, firstRunId } = await servers.wakeBehindFirstTurn();

      expect(await servers.send(servers[from])).toEqual({ action: 'deliver', runId: firstRunId });
      servers.finishFirstTurn();

      expect(await woken).toEqual({ action: 'deliver', runId: firstRunId });
      await servers.isFree();
      // The first question and the signal.
      expect(servers.modelCalls()).toBe(2);
      expect(await servers.savedIds()).toEqual(['build-signal']);

      // The thread is free again: the next message starts a turn.
      expect(await servers.send(servers.waking)).toMatchObject({ action: 'wake' });
      await expect.poll(servers.modelCalls, { timeout: 10_000 }).toBe(3);
    },
    30_000,
  );

  it('answers the signal in its own turn when nobody sent it again', async () => {
    const servers = await twoServers(engine);
    const { woken } = await servers.wakeBehindFirstTurn();
    servers.finishFirstTurn();

    expect(await woken).toMatchObject({ action: 'wake' });
    await expect.poll(servers.modelCalls, { timeout: 10_000 }).toBe(2);
    await servers.isFree();
  }, 30_000);

  it('answers the signal again when its earlier turn had already ended', async () => {
    const servers = await twoServers(engine);
    expect(await servers.send(servers.answering)).toMatchObject({ action: 'wake' });
    await expect.poll(servers.modelCalls, { timeout: 10_000 }).toBe(1);
    await servers.isFree();

    const { woken } = await servers.wakeBehindFirstTurn();
    servers.finishFirstTurn();

    expect(await woken).toMatchObject({ action: 'wake' });
    await expect.poll(servers.modelCalls, { timeout: 10_000 }).toBe(3);
    await servers.isFree();
  }, 30_000);

  it('names the run that answered the repeat when another run had the thread next', async () => {
    const servers = await twoServers(engine);
    const { woken, firstRunId } = await servers.wakeBehindFirstTurn();
    await servers.send(servers.answering);
    await servers.finishFirstTurnBeforeAnother();

    // It does not wait for the other run either.
    expect(await settledWithin(woken, 10_000)).toEqual({ action: 'deliver', runId: firstRunId });
    servers.finishOtherTurn();
    await servers.isFree();
    expect(servers.modelCalls()).toBe(3);
  }, 60_000);

  // A waiting run whose events were lost looks at the thread again only after 15 seconds.
  describe.each(['heard', 'lost'] as const)('when the end of the other run is %s', end => {
    it('leaves a signal that the other run answered', async () => {
      const servers = await twoServers(engine);
      const { woken, firstRunId } = await servers.wakeBehindFirstTurn();
      await servers.send(servers.answering);
      if (end === 'lost') servers.loseEndEvents();
      servers.finishFirstTurn();

      expect(await woken).toEqual({ action: 'deliver', runId: firstRunId });
      await servers.isFree();
      expect(servers.modelCalls()).toBe(2);
    }, 60_000);

    it('answers a signal that the other run read before it failed', async () => {
      const servers = await twoServers(engine);
      const { woken } = await servers.wakeBehindFirstTurn();
      await servers.send(servers.answering);
      servers.onFirstRead('fail');
      if (end === 'lost') servers.loseEndEvents();
      servers.finishFirstTurn();

      expect(await woken).toMatchObject({ action: 'wake' });
      await expect.poll(servers.modelCalls, { timeout: 10_000 }).toBe(3);
      await servers.isFree();
      expect(await servers.savedIds()).toEqual(['build-signal']);
    }, 60_000);
  });

  it('answers a signal that the other run failed on, after an unrelated run had the thread', async () => {
    const servers = await twoServers(engine);
    const { woken } = await servers.wakeBehindFirstTurn();
    await servers.send(servers.answering);
    servers.onFirstRead('fail');
    await servers.finishFirstTurnBeforeAnother();
    servers.finishOtherTurn();

    expect(await woken).toMatchObject({ action: 'wake' });
    await expect.poll(servers.modelCalls, { timeout: 10_000 }).toBe(4);
    await servers.isFree();
  }, 60_000);

  it('does not restart a signal whose run was stopped', async () => {
    const servers = await twoServers(engine);
    const { woken, firstRunId } = await servers.wakeBehindFirstTurn();
    await servers.send(servers.answering);
    servers.onFirstRead('hang');
    servers.finishFirstTurn();
    await servers.signalRead;
    servers.answering.abortRunStream(firstRunId!);

    expect(await woken).toEqual({ action: 'deliver', runId: firstRunId });
    await servers.isFree();
    expect(servers.modelCalls()).toBe(2);
  }, 60_000);
});
