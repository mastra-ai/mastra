/**
 * Plain agents on a thread that storage holds: one reply at a time, in order, on one server or several. The servers of
 * a test share one storage and one event bus, as replicas on Postgres and Redis do.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { MockMemory } from '../../memory/mock';
import type { InputProcessor, OutputProcessor } from '../../processors';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { MastraLanguageModelV2Mock } from '../../test-utils/llm-mock';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import {
  askToPay,
  Conversation,
  instances,
  memory,
  readAll,
  slowStorage,
  SOON,
  stopServers,
  target,
  untilFirstText,
} from './plain-conversation';

afterEach(stopServers);

describe('replies of plain agents on several servers', () => {
  it('come one after the other, each with the reply before it in its prompt, and never take the thread lease', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const leases = chat.buses.flatMap(bus => [vi.spyOn(bus, 'acquireLease'), vi.spyOn(bus, 'transferLease')]);
    const finishFirst = chat.hold('first');

    const first = readAll(await a.stream('first', { memory }));
    const second = b.stream('second', { memory }).then(readAll);
    const third = b.generate('third', { memory });
    await chat.waitUntilAsked('A: first');
    finishFirst();

    expect(await Promise.all([first, second])).toEqual(['reply to first', 'reply to second']);
    expect((await third).text).toBe('reply to third');
    expect(chat.calls).toEqual(['A: first', 'B: second', 'B: third']);
    expect(chat.prompts[1]).toContain('reply to first');
    expect(chat.prompts[2]).toContain('reply to second');
    const threadKey = `${memory.resource}\u0000${memory.thread}`;
    expect(leases.flatMap(lease => lease.mock.calls).filter(([key]) => key === threadKey)).toEqual([]);
  }, 30_000);

  // A serverless platform stops the process as soon as the response ended. A thread that is still taken then makes the
  // next message wait 15 s.
  it('have given the thread back when their caller sees the end, and their claim when it stops at an approval', async () => {
    const chat = new Conversation();
    const breaks: OutputProcessor = {
      id: 'breaks',
      processOutputStep: ({ messages }) => {
        if (JSON.stringify(messages).includes('reply to broken')) throw new Error('broken step');
        return messages;
      },
    };
    const a = chat.server('A', { outputProcessors: [breaks] });
    const store = (await chat.storage.getStore('memory'))!;
    const close = store.closeSignalRun.bind(store);
    vi.spyOn(store, 'closeSignalRun').mockImplementation(async args => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return close(args);
    });
    const seen: unknown[] = [];
    chat.hold('stopped');
    chat.hold('too slow');

    for (const message of ['hello', 'stopped', 'broken', 'too slow', 'pay']) {
      const stop = new AbortController();
      const modelSettings = message === 'too slow' ? { timeout: { totalMs: 200 } } : {};
      const reply = await a.stream(message, { memory, abortSignal: stop.signal, modelSettings });
      if (message === 'stopped') void chat.waitUntilAsked('A: stopped').then(() => stop.abort());
      const reader = reply.fullStream.getReader();
      let last = '';
      for (let part = await reader.read(); !part.done; part = await reader.read()) last = part.value.type;
      const holdsThread = (await chat.holder()) === reply.runId;
      seen.push({ last, holdsThread, isClaimed: await chat.isClaimed(reply.runId) });
    }

    expect(seen).toEqual([
      { last: 'finish', holdsThread: false, isClaimed: false },
      { last: 'finish', holdsThread: false, isClaimed: false },
      { last: 'error', holdsThread: false, isClaimed: false },
      { last: 'error', holdsThread: false, isClaimed: false },
      { last: 'tool-call-approval', holdsThread: true, isClaimed: false },
    ]);
  });

  it('start with what the reply before them had said when its time ran out', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const store = (await chat.storage.getStore('memory'))!;
    const save = store.saveMessages.bind(store);
    const startSaving = chat.hold('saving');
    vi.spyOn(store, 'saveMessages').mockImplementation(async args => {
      startSaving();
      await new Promise(resolve => setTimeout(resolve, 200));
      return save(args);
    });
    chat.hold('too slow');

    const modelSettings = { timeout: { totalMs: 500 } };
    const cutOff = a.stream('too slow', { memory, modelSettings }).then(readAll);
    await startSaving.opened;
    await b.stream('next', { memory }).then(readAll);
    await cutOff;

    expect(chat.calls).toEqual(['A: too slow', 'B: next']);
    expect(chat.prompts[1]).toContain('reply to too slow');
  }, 30_000);

  it('tell their caller that their time ran out when storage never gives the thread back', async () => {
    const chat = new Conversation();
    const a = chat.server('A');
    const store = (await chat.storage.getStore('memory'))!;
    const close = store.closeSignalRun.bind(store);
    const answer = chat.hold('closing');
    vi.spyOn(store, 'closeSignalRun').mockImplementation(async args => {
      await answer.opened;
      return close(args);
    });
    chat.hold('too slow');

    const reply = await a.stream('too slow', { memory, modelSettings: { timeout: { totalMs: 200 } } });
    const seen: string[] = [];
    void (async () => {
      for await (const { type } of reply.fullStream) seen.push(type);
    })();

    await expect.poll(() => seen, SOON).toContain('error');
    expect(await chat.holder()).toBe(reply.runId);
    answer();
    await expect.poll(() => chat.holder(), SOON).toBeNull();
  }, 30_000);

  it('read a message that another server sends them, once, and save it before their next words', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const finishFirst = chat.hold('first');

    const reply = await a.stream('first', { memory });
    const first = readAll(reply);
    await untilFirstText(reply);
    expect(await b.sendMessage('and this', target).accepted).toMatchObject({ action: 'deliver' });
    finishFirst();
    await first;

    expect(chat.calls).toEqual(['A: first', 'A: and this']);
    expect(await chat.savedTexts()).toEqual(['first', 'reply to first', 'and this', 'reply to and this']);
    expect(await chat.holder()).toBeNull();
  }, 30_000);

  it('read a message with their next words that is stored while they read the stored ones', async () => {
    const chat = new Conversation();
    const a = chat.server('A');
    const store = (await chat.storage.getStore('memory'))!;
    const list = store.listPendingSignals.bind(store);
    const listen = vi.spyOn(agentThreadStreamRuntime, 'subscribePendingSignals');
    let sent: Promise<unknown> | undefined;
    vi.spyOn(store, 'listPendingSignals').mockImplementation(async args => {
      const waiting = await list(args);
      // From here on, the model call is about to start.
      if (listen.mock.calls.length > 0) sent ??= a.sendMessage('and this', target).accepted;
      await sent;
      return waiting;
    });

    await readAll(await a.stream('first', { memory }));

    expect(chat.calls).toEqual(['A: and this']);
    expect(chat.prompts[0]!.split('"text":"and this"')).toHaveLength(2);
    expect((await chat.savedTexts()).filter(text => text === 'and this')).toHaveLength(1);
    expect(await chat.holder()).toBeNull();
  }, 30_000);

  it('do not lose a message they read when their time runs out during the next read', async () => {
    const chat = new Conversation();
    const a = chat.server('A');
    const store = (await chat.storage.getStore('memory'))!;
    const list = store.listPendingSignals.bind(store);
    const listen = vi.spyOn(agentThreadStreamRuntime, 'subscribePendingSignals');
    const nextRead = chat.hold('next read');
    let reads = 0;
    vi.spyOn(store, 'listPendingSignals').mockImplementation(async args => {
      // From here on, the model call is about to start.
      if (listen.mock.calls.length > 0) reads++;
      // Stored during this read, so it is taken now and announced, and the announcement causes another read.
      if (reads === 1) await a.sendMessage('and this', target).accepted;
      if (reads === 2) await nextRead.opened;
      return list(args);
    });

    await readAll(await a.stream('first', { memory, modelSettings: { timeout: { totalMs: 500 } } }));

    expect(reads).toBeGreaterThanOrEqual(2);
    const waiting = JSON.stringify(await list({ threadId: memory.thread }));
    expect([...(await chat.savedTexts()), waiting].join()).toContain('and this');
    nextRead();
  }, 30_000);

  it('leave a message for the next reply that they get only after their time ran out', async () => {
    const chat = new Conversation();
    const a = chat.server('A');
    const store = (await chat.storage.getStore('memory'))!;
    const [list, claim, save] = [
      store.listPendingSignals.bind(store),
      store.claimPendingSignals.bind(store),
      store.saveMessages.bind(store),
    ];
    const startSaving = chat.hold('saving');
    const claimed = chat.hold('claimed');
    const listen = vi.spyOn(agentThreadStreamRuntime, 'subscribePendingSignals');
    let sent: Promise<unknown> | undefined;
    vi.spyOn(store, 'listPendingSignals').mockImplementation(async args => {
      if (listen.mock.calls.length > 0) await (sent ??= a.sendMessage('and this', target).accepted);
      return list(args);
    });
    vi.spyOn(store, 'claimPendingSignals').mockImplementationOnce(async args => {
      const rows = await claim(args);
      await startSaving.opened;
      claimed();
      return rows;
    });
    vi.spyOn(store, 'saveMessages').mockImplementationOnce(async args => {
      startSaving();
      await claimed.opened;
      await new Promise(resolve => setTimeout(resolve, 50));
      return save(args);
    });

    // The next reply has the same limit, so it must be enough for a slow machine.
    await readAll(await a.stream('first', { memory, modelSettings: { timeout: { totalMs: 2_000 } } }));

    await chat.waitUntilAsked('A: and this');
    await expect.poll(() => chat.holder(), SOON).toBeNull();
    expect(chat.calls.filter(call => call === 'A: and this')).toHaveLength(1);
    expect(await chat.savedTexts()).toEqual(['first', 'and this', 'reply to and this']);
  }, 30_000);

  // #27999: Redis still named the ended reply as the holder of the thread, so the message went to it and was lost.
  it('have a message that another server sends as they end answered once, also when the bus releases leases late', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const [bus, otherBus] = chat.buses as [EventEmitterPubSub, EventEmitterPubSub];
    for (const method of ['acquireLease', 'getLeaseOwner', 'renewLease', 'transferLease'] as const) {
      vi.spyOn(otherBus, method).mockImplementation((...args: any[]) => (bus[method] as any)(...args));
    }
    const release = bus.releaseLease.bind(bus);
    vi.spyOn(bus, 'releaseLease').mockImplementation(async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 250));
      return release(...args);
    });

    await readAll(await a.stream('first', { memory }));
    await b.sendMessage('late', target).accepted;

    await expect.poll(() => chat.savedTexts(), SOON).toContain('reply to late');
    expect(chat.calls).toEqual(['A: first', 'B: late']);
  }, 20_000);

  // #27999 as reported, in one process: the message went to the ended reply, and here ran as its sender.
  it.each([
    ['sendMessage', 'fast'],
    ['sendMessage', 'slow'],
    ['stream', 'fast'],
    ['stream', 'slow'],
  ] as const)(
    'have a message sent right after they were read start a turn of its own, after %s on %s storage',
    async (first, speed) => {
      const chat = new Conversation(speed === 'slow' ? slowStorage() : new InMemoryStore());
      const seen: unknown[] = [];
      const instructions = ({ requestContext }: { requestContext: RequestContext }) => {
        seen.push(requestContext.get('user'));
        return 'Answer.';
      };
      const agent = chat.server('A', { instructions }, new EventEmitterPubSub());
      const messages = ['m0', 'm1', 'm2', 'm3', 'm4'];
      const outcomes: unknown[] = [];

      for (const message of messages) {
        const requestContext = new RequestContext([['user', message]]);
        if (message === 'm0' && first === 'stream') {
          outcomes.push(['wake', await readAll(await agent.stream(message, { memory, requestContext }))]);
          continue;
        }
        const accepted = await agent.sendMessage(message, { ...target, ifIdle: { streamOptions: { requestContext } } })
          .accepted;
        outcomes.push([accepted.action, 'output' in accepted && (await readAll(accepted.output as never))]);
      }

      expect(outcomes).toEqual(messages.map(message => ['wake', `reply to ${message}`]));
      expect(chat.calls).toEqual(messages.map(message => `A: ${message}`));
      expect([...new Set(seen)]).toEqual(messages);
    },
    30_000,
  );

  it('take stored messages only when some wait, since that is a write before each model call', async () => {
    const chat = new Conversation();
    const claim = vi.spyOn((await chat.storage.getStore('memory'))!, 'claimPendingSignals');

    await readAll(await chat.server('A').stream('hello', { memory }));

    expect(claim).not.toHaveBeenCalled();
  });

  it('are visible on another server while they are written, also from a read-only call', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    await readAll(await a.stream('hello', { memory }));
    const subscription = await b.subscribeToThread(target);
    let live = '';
    void (async () => {
      for await (const chunk of subscription.stream) if (chunk.type === 'text-delta') live += chunk.payload.text;
    })();
    const finish = chat.hold('peek');

    const reply = await a.stream('peek', { memory: { ...memory, options: { readOnly: true } } });
    const reading = readAll(reply);
    // The call is still running.
    await expect.poll(() => live, SOON).toContain('reply to peek');
    expect(await chat.holder()).toBeNull();
    finish();
    await reading;
    subscription.unsubscribe();
  }, 30_000);

  it('start with the working memory that the reply before them saved on the thread', async () => {
    const chat = new Conversation();
    const store = (await chat.storage.getStore('memory'))!;
    const seen: unknown[] = [];
    const readsThread: InputProcessor = {
      id: 'reads-thread',
      processInput: async ({ messages, requestContext }) => {
        seen.push((requestContext?.get('MastraMemory') as any).thread.metadata?.workingMemory);
        return messages;
      },
    };
    const [a, b] = [chat.server('A'), chat.server('B', { inputProcessors: [readsThread] })];
    const finishFirst = chat.hold('first');
    const first = readAll(await a.stream('first', { memory }));
    await chat.waitUntilAsked('A: first');

    const second = b.stream('second', { memory }).then(readAll);
    await new Promise(resolve => setTimeout(resolve, 200));
    await store.updateThread({ id: memory.thread, title: '', metadata: { workingMemory: 'likes tea' } });
    finishFirst();
    await Promise.all([first, second]);

    expect(seen).toEqual(['likes tea']);
  }, 30_000);

  it('stop when their claim is lost, because another server may answer on the thread then', async () => {
    const chat = new Conversation();
    const a = chat.server('A');
    chat.hold('first');
    const [onError, onAbort] = [vi.fn(), vi.fn()];
    const reply = await a.stream('first', { memory, onError, onAbort });
    await chat.waitUntilAsked('A: first');

    const { runId } = reply;
    const other = { runId, ownerId: 'other' };
    const workflows = (await chat.storage.getStore('workflows'))!;
    const claim = await workflows.claimRunOwnership({ ...other, leaseMs: 60_000, force: true });
    const store = (await chat.storage.getStore('memory'))!;
    await store.raiseRunFence({ ...other, generation: claim.record!.generation });

    // Found out by the next renewal, after 5 s.
    await expectLostClaim(reply, { onError, onAbort });
    expect(await chat.savedTexts()).not.toContain('reply to first');
  }, 30_000);

  /** The caller can tell it from a user's stop, as with a durable agent. */
  async function expectLostClaim(
    reply: Awaited<ReturnType<Agent['stream']>>,
    { onError, onAbort }: Record<'onError' | 'onAbort', ReturnType<typeof vi.fn>>,
  ) {
    const parts: string[] = [];
    for await (const { type } of reply.fullStream) parts.push(type);
    expect(parts).toContain('error');
    expect(parts).not.toContain('abort');
    expect(reply.status).toBe('failed');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]![0].error)).toContain(`Run ${reply.runId}`);
    expect(onAbort).not.toHaveBeenCalled();
  }

  it.each(['the model answers', 'a tool runs'] as const)(
    'fail when storage cannot renew their claim for 15 s while %s',
    async moment => {
      const chat = new Conversation();
      const finish = chat.hold('first');
      const wait = createTool({
        id: 'pay',
        description: 'pay',
        inputSchema: z.object({}),
        execute: async () => {
          await finish.opened;
          return {};
        },
      });
      const [a, b] = [chat.server('A', { tools: { pay: wait } }), chat.server('B')];
      const [onError, onAbort] = [vi.fn(), vi.fn()];
      const message = moment === 'a tool runs' ? 'pay' : 'first';
      const reply = await a.stream(message, { memory, onError, onAbort });
      await chat.waitUntilAsked(`A: ${message}`);
      const workflows = (await chat.storage.getStore('workflows'))!;
      const renew = vi.spyOn(workflows, 'renewRunOwnership').mockRejectedValue(new Error('storage is down'));

      await expectLostClaim(reply, { onError, onAbort });

      renew.mockRestore();
      finish();
      expect(await readAll(await b.stream('next', { memory }))).toBe('reply to next');
    },
    60_000,
  );
});

// Suggestions and summaries are often made this way, and the ended reply may wait for the callback.
describe('a reply that starts while a callback of the reply before it runs', () => {
  it.each([
    ['onFinish', 'first', 'awaits'],
    ['onFinish', 'first', 'does not await'],
    ['onError', 'fail', 'awaits'],
    ['onError', 'fail', 'does not await'],
  ] as const)(
    'is answered when it comes from %s of "%s", which %s it',
    async (callback, message, mode) => {
      const chat = new Conversation();
      const a = chat.server('A');
      const finish = chat.hold('follow-up');
      let hasThread: boolean | undefined;
      let followUp: Promise<string> | undefined;
      const ask = async () => {
        const reply = await a.stream('follow-up', { memory });
        hasThread = (await chat.holder()) === reply.runId;
        finish();
        return readAll(reply);
      };
      const start = () => {
        followUp ??= ask();
        return mode === 'awaits' ? followUp.then(() => {}) : undefined;
      };

      const reply = await a.stream(message, { memory, modelSettings: { maxRetries: 0 }, [callback]: start });
      await readAll(reply).catch(() => {});

      await expect.poll(() => followUp, SOON).toBeDefined();
      expect(await followUp).toBe('reply to follow-up');
      expect(hasThread).toBe(true);
      await expect.poll(() => chat.holder(), SOON).toBeNull();
    },
    30_000,
  );

  it('does not stop the reply before it from saving the title it made', async () => {
    const chat = new Conversation();
    const makeTitle = chat.hold('title');
    const titleModel = new MastraLanguageModelV2Mock({
      doGenerate: async () => {
        await makeTitle.opened;
        return {
          content: [{ type: 'text', text: 'About first' }],
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          warnings: [],
        };
      },
    } as never);
    const a = chat.server('A', {
      memory: new MockMemory({ storage: chat.storage, options: { generateTitle: { model: titleModel } } }),
    });
    await readAll(await a.stream('first', { memory }));
    const finishSecond = chat.hold('second');
    const second = await a.stream('second', { memory });
    expect(await chat.holder()).toBe(second.runId);

    makeTitle();

    const store = (await chat.storage.getStore('memory'))!;
    await expect
      .poll(async () => (await store.getThreadById({ threadId: memory.thread }))?.title, SOON)
      .toBe('About first');
    finishSecond();
    await readAll(second);
  }, 30_000);

  it('is answered when a message with scopes of its own is awaited in onFinish', async () => {
    const chat = new Conversation();
    const a = chat.server('A');
    let accepted: unknown;
    const onFinish = async () => {
      const { action } = await a.sendMessage('follow-up', { ...target, scopes: ['request:other'] }).accepted;
      accepted = action;
    };

    await readAll(await a.stream('first', { memory, onFinish }));

    expect(accepted).toBe('wake');
    await chat.waitUntilAsked('A: follow-up');
  }, 30_000);

  it.each([
    ['stream', 'A'],
    ['stream', 'B'],
    ['sendMessage', 'A'],
    ['sendMessage', 'B'],
  ] as const)(
    'starts at once, knowing the reply before it, with %s on server %s',
    async (method, label) => {
      const chat = new Conversation();
      const servers = { A: chat.server('A'), B: chat.server('B') };
      let finishCallback!: () => void;
      const callback = new Promise<void>(resolve => (finishCallback = resolve));
      let isInCallback = false;
      const onFinish = () => {
        isInCallback = true;
        return callback;
      };
      const first = readAll(await servers.A.stream('first', { memory, onFinish }));
      await expect.poll(() => isInCallback, SOON).toBe(true);

      const second =
        method === 'stream'
          ? servers[label].stream('second', { memory }).then(readAll)
          : servers[label].sendMessage('second', target).accepted;
      await expect.poll(() => chat.calls, { timeout: 2_000 }).toEqual(['A: first', `${label}: second`]);
      expect(chat.prompts[1]).toContain('reply to first');
      await second;

      finishCallback();
      expect(await first).toBe('reply to first');
      await expect.poll(() => chat.holder(), SOON).toBeNull();
      expect(await chat.savedTexts()).toEqual(['first', 'reply to first', 'second', 'reply to second']);
      expect(chat.calls).toHaveLength(2);
    },
    30_000,
  );
});

describe('a plain reply that waits for an approval', () => {
  // #31494: both later replies started at once, and approving one of them failed.
  it('lets the next replies run one at a time, and every approval still works', async () => {
    const chat = new Conversation();
    // Both later replies stop waiting at the same moment, and prepare for a while before they start.
    const instructions = async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return 'Answer.';
    };
    const agent = chat.server('A', { instructions });
    const finishA = chat.hold('pay A');
    const finishLater = [chat.hold('pay B'), chat.hold('pay C')];

    const a = askToPay(agent, 'pay A');
    await chat.waitUntilAsked('A: pay A');
    const [b, c] = [askToPay(agent, 'pay B'), askToPay(agent, 'pay C')];
    await new Promise(resolve => setTimeout(resolve, 200));
    finishA();
    await expect.poll(() => chat.calls.length, SOON).toBe(2);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(chat.calls).toHaveLength(2);
    for (const finish of finishLater) finish();
    const parked = await Promise.all([a, b, c]);

    for (const { runId, toolCallId } of parked.reverse()) {
      const text = await readAll(await agent.approveToolCall({ runId, toolCallId, memory }));
      expect(text).toBe(`reply to ${toolCallId.slice('call-'.length)}`);
    }
    expect(await chat.holder()).toBeNull();
    const workflows = (await chat.storage.getStore('workflows'))!;
    expect((await workflows.listWorkflowRuns()).runs).toEqual([]);
  }, 30_000);

  it('gives its thread at once to a turn that waits on another server', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const park = chat.hold('pay');
    const paying = askToPay(a);
    await chat.waitUntilAsked('A: pay');

    const next = b.stream('next', { memory });
    await new Promise(resolve => setTimeout(resolve, 200));
    park();
    await paying;

    await chat.waitUntilAsked('B: next');
    expect(await readAll(await next)).toBe('reply to next');
  }, 30_000);

  it.each(['approveToolCall', 'approveToolCallGenerate'] as const)(
    'continues on another server with %s, and a message queued behind it is answered after it',
    async approve => {
      const chat = new Conversation();
      const [a, b] = [chat.server('A'), chat.server('B')];
      const parked = await askToPay(a);
      await b.queueMessage('later', target).accepted;
      expect(chat.calls).toEqual(['A: pay']);

      if (approve === 'approveToolCall') await readAll(await b.approveToolCall(parked));
      else expect((await b.approveToolCallGenerate(parked)).text).toBe('reply to pay');
      expect(chat.calls.slice(0, 2)).toEqual(['A: pay', 'B: pay']);
      if (approve === 'approveToolCallGenerate') {
        // As before: nothing announces the end of such a run, so the next message starts the queued one.
        expect(await chat.holder()).toBeNull();
        await b.queueMessage('last', target).accepted;
      }

      await expect.poll(() => chat.calls[2], SOON).toMatch(/later$/);
    },
    30_000,
  );

  it.each(['approveToolCall', 'approveToolCallGenerate'] as const)(
    'gives its thread at once to a turn that waits on another server while %s runs',
    async approve => {
      const chat = new Conversation();
      const [a, b] = [chat.server('A'), chat.server('B')];
      const parked = await askToPay(a);
      const finish = chat.hold('pay');
      const approved = approve === 'approveToolCall' ? a[approve](parked).then(readAll) : a[approve](parked);
      await expect.poll(() => chat.calls, SOON).toEqual(['A: pay', 'A: pay']);

      const next = b.stream('next', { memory });
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(chat.calls).toHaveLength(2);
      finish();
      await approved;

      await chat.waitUntilAsked('B: next');
      await readAll(await next);
    },
    30_000,
  );

  it('refuses a second approval at once with the error callers know, while the first one runs', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const parked = await askToPay(a);
    const finish = chat.hold('pay');

    const [first, second] = [a.approveToolCall(parked), b.approveToolCall(parked)];
    const refused = await Promise.any(
      [first, second].map(approval =>
        approval.then(
          () => Promise.reject(),
          e => e,
        ),
      ),
    );

    expect(refused).toMatchObject({ id: 'AGENT_RESUME_ALREADY_CLAIMED' });
    finish();
    const [approved] = (await Promise.allSettled([first, second])).filter(result => result.status === 'fulfilled');
    expect(await readAll(approved!.value)).toBe('reply to pay');
  }, 30_000);

  // A client answers as soon as it sees the question, and the reply saves twice that it waits.
  it.each(['approveToolCall', 'approveToolCallGenerate'] as const)(
    'takes an approval with %s that read the first of its two saves',
    async approve => {
      const chat = new Conversation();
      const a = chat.server('A');
      const workflows = (await chat.storage.getStore('workflows'))!;
      const save = workflows.persistWorkflowSnapshot.bind(workflows);
      const firstSave = chat.hold('first save');
      const secondSave = chat.hold('second save');
      let saves = 0;
      vi.spyOn(workflows, 'persistWorkflowSnapshot').mockImplementation(async args => {
        const isParked = args.workflowName === 'agentic-loop' && args.snapshot.status === 'suspended';
        if (!isParked) return save(args);
        saves++;
        if (saves === 2) await secondSave.opened;
        // Storage that is slower than a millisecond gives each save a time of its own.
        await save({ ...args, snapshot: { ...args.snapshot, timestamp: args.snapshot.timestamp + saves } });
        if (saves === 1) firstSave();
      });
      const reply = await a.stream('pay', { memory });
      const reading = readAll(reply);
      await firstSave.opened;
      const load = workflows.loadWorkflowSnapshot.bind(workflows);
      vi.spyOn(workflows, 'loadWorkflowSnapshot').mockImplementationOnce(async args => {
        const snapshot = await load(args);
        secondSave();
        return snapshot;
      });

      const approval = { runId: reply.runId, toolCallId: 'call-pay', memory };
      const answer =
        approve === 'approveToolCall'
          ? await readAll(await a.approveToolCall(approval))
          : (await a.approveToolCallGenerate(approval)).text;

      expect(answer).toBe('reply to pay');
      await reading;
      expect(chat.calls).toEqual(['A: pay', 'A: pay']);
    },
    30_000,
  );

  it('refuses an answer to a question it no longer asks, when it asked the same tool again meanwhile', async () => {
    const chat = new Conversation();
    const answers: unknown[] = [];
    const pay = createTool({
      id: 'pay',
      description: 'pay',
      inputSchema: z.object({}),
      execute: async (_input, context: any) => {
        const { resumeData, suspend } = context.agent;
        if (resumeData) answers.push(resumeData);
        return answers.length < 2 ? suspend({ question: answers.length }) : {};
      },
    });
    const [a, b] = [chat.server('A', { tools: { pay } }), chat.server('B', { tools: { pay } })];
    const parked = await askToPay(a);
    const workflows = (await chat.storage.getStore('workflows'))!;
    const load = workflows.loadWorkflowSnapshot.bind(workflows);
    vi.spyOn(workflows, 'loadWorkflowSnapshot').mockImplementationOnce(async args => {
      const snapshot = await load(args);
      await readAll(await a.resumeStream({ card: 'blue' }, parked));
      return snapshot;
    });

    const late = b.resumeStream({ card: 'red' }, parked);

    await expect(late).rejects.toMatchObject({ id: 'AGENT_RESUME_ALREADY_CLAIMED' });
    expect(answers).toEqual([{ card: 'blue' }]);
    expect(await chat.isClaimed(parked.runId)).toBe(false);
  }, 30_000);

  it('stays approvable when a resume fails to start, and what waits behind it does not pass it', async () => {
    const chat = new Conversation();
    let fails = false;
    const instructions = () => {
      if (fails) throw new Error('prompt service down');
      return 'Answer.';
    };
    const a = chat.server('A', { instructions });
    const parked = await askToPay(a);
    await a.queueMessage('later', target).accepted;

    fails = true;
    await expect(a.approveToolCall(parked)).rejects.toThrow('prompt service down');
    expect(await chat.holder()).toBe(parked.runId);
    expect(await chat.isClaimed(parked.runId)).toBe(false);
    fails = false;

    expect(await readAll(await a.approveToolCall(parked))).toBe('reply to pay');
    await expect.poll(() => chat.calls, SOON).toEqual(['A: pay', 'A: pay', 'A: later']);
  }, 30_000);

  it('that is a question instead is answered by the next message, also after its server restarted', async () => {
    const chat = new Conversation();
    const pay = createTool({
      id: 'pay',
      description: 'pay',
      inputSchema: z.object({}),
      execute: async (_input, context: any) => context.agent.suspend({ question: 'Which card?' }),
    });
    const config = { tools: { pay }, defaultOptions: { autoResumeSuspendedTools: true } };
    await askToPay(chat.server('A', config));
    await instances[0]!.shutdown();

    const restarted = chat.server('B', config);
    expect(await restarted.sendMessage('the blue one', target).accepted).toMatchObject({ action: 'wake' });

    await chat.waitUntilAsked('B: the blue one');
  }, 30_000);

  it('that is a question instead is answered by a message queued on its own server', async () => {
    const chat = new Conversation();
    const pay = createTool({
      id: 'pay',
      description: 'pay',
      inputSchema: z.object({}),
      execute: async (_input, context: any) => context.agent.suspend({ question: 'Which card?' }),
    });
    const a = chat.server('A', { tools: { pay }, defaultOptions: { autoResumeSuspendedTools: true } });
    await askToPay(a);

    await a.queueMessage('the blue one', target).accepted;

    await chat.waitUntilAsked('A: the blue one');
  }, 30_000);

  it.each(['the next reply takes the thread', 'it is approved'] as const)(
    'does not get a message again that it read before it stopped, when %s',
    async then => {
      const chat = new Conversation();
      const [a, b] = [chat.server('A'), chat.server('B')];
      const finishFirst = chat.hold('first');
      const first = await a.stream('first', { memory });
      const reading = readAll(first);
      await chat.waitUntilAsked('A: first');
      await b.sendMessage('pay for it', target).accepted;
      finishFirst();
      await reading;
      expect(chat.calls).toEqual(['A: first', 'A: pay for it']);

      if (then === 'it is approved') {
        const approval = { runId: first.runId, toolCallId: 'call-pay for it', memory };
        expect(await readAll(await b.approveToolCall(approval))).toBe('reply to pay for it');
      } else {
        expect(await readAll(await b.stream('next', { memory }))).toBe('reply to next');
      }

      expect(chat.calls).toHaveLength(3);
      expect(chat.prompts[2]!.split('"text":"pay for it"')).toHaveLength(2);
      const store = (await chat.storage.getStore('memory'))!;
      expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
    },
    30_000,
  );

  // Unlike a durable agent's reply, which any agent may pass.
  it('keeps another agent of the same server waiting', async () => {
    const chat = new Conversation();
    const support = chat.server('A');
    const billing = new Agent({
      id: 'billing',
      name: 'billing',
      instructions: 'Answer.',
      model: support.__getOverridableFields().model as never,
      memory: new MockMemory({ storage: chat.storage }),
    });
    instances.at(-1)!.addAgent(billing, 'billing');
    const parked = await askToPay(support);

    const other = billing.stream('bill', { memory }).then(readAll);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(chat.calls).toEqual(['A: pay']);

    await readAll(await support.approveToolCall(parked));
    await other;
    expect(chat.calls).toEqual(['A: pay', 'A: pay', 'A: bill']);
  }, 30_000);
});

describe('a message that a plain reply read before it stopped at an approval', () => {
  const transient = { type: 'user', contents: 'secret hint', transient: true } as const;

  // The message was saved under another id, so only the reply itself can tell that it read it.
  it('is not answered again after the approval when a processor replaced its id, and the tool runs once', async () => {
    const chat = new Conversation();
    const redacts: InputProcessor = {
      id: 'redacts',
      processInput: async ({ messages }) =>
        messages.map(message =>
          JSON.stringify(message).includes('4111')
            ? { ...message, id: crypto.randomUUID(), content: { format: 2, parts: [{ type: 'text', text: 'pay' }] } }
            : message,
        ) as never,
    };
    const paid = vi.fn(async () => ({ paid: true }));
    const pay = createTool({
      id: 'pay',
      description: 'pay',
      inputSchema: z.object({}),
      requireApproval: true,
      execute: paid,
    });
    const agent = chat.server('A', { inputProcessors: [redacts], tools: { pay } });
    const finish = chat.hold('first');
    const first = readAll(await agent.stream('first', { memory }));
    await chat.waitUntilAsked('A: first');
    await agent.queueMessage('pay 4111', target).accepted;
    finish();
    await first;
    await chat.waitUntilAsked('A: pay');
    const runId = (await chat.holder())!;
    await expect.poll(() => agent.getActiveThreadRunId(target) === runId && chat.isClaimed(runId), SOON).toBe(false);

    expect(await readAll(await agent.approveToolCall({ runId, toolCallId: 'call-pay', memory }))).toBe('reply to pay');

    await new Promise(resolve => setTimeout(resolve, 500));
    expect(chat.calls).toEqual(['A: first', 'A: pay', 'A: pay']);
    expect(paid).toHaveBeenCalledTimes(1);
    expect(await chat.holder()).toBeNull();
  }, 30_000);

  it.each(['is approved', 'is stopped', 'is stopped after a restart', 'loses its thread to the next reply'] as const)(
    'is not given to anyone else when it was transient and the reply %s',
    async outcome => {
      const chat = new Conversation();
      const [a, b] = [chat.server('A'), chat.server('B')];
      const finish = chat.hold('first');
      const reply = await a.stream('first', { memory });
      const reading = readAll(reply);
      await chat.waitUntilAsked('A: first');
      await a.sendSignal(transient, target).accepted;
      await a.sendMessage('pay', target).accepted;
      finish();
      await reading;
      expect(chat.prompts.at(-1)).toContain('secret hint');
      const parked = { runId: reply.runId, toolCallId: 'call-pay', memory };
      const callsBefore = chat.calls.length;
      if (outcome === 'is stopped after a restart') await instances[0]!.shutdown();

      if (outcome === 'is approved') await readAll(await a.approveToolCall(parked));
      if (outcome === 'is stopped') await a.__abortThreadStreamAcrossProcesses(target);
      if (outcome === 'is stopped after a restart') await b.__abortThreadStreamAcrossProcesses(target);
      if (outcome.startsWith('loses')) await readAll(await a.stream('next', { memory }));

      await new Promise(resolve => setTimeout(resolve, 500));
      const calls = { 'is approved': 1, 'loses its thread to the next reply': 1 }[outcome as string] ?? 0;
      expect(chat.calls.length - callsBefore).toBe(calls);
      if (outcome.startsWith('loses')) expect(chat.prompts.at(-1)).not.toContain('secret hint');
      expect(await (await chat.storage.getStore('memory'))!.listPendingSignals({ threadId: memory.thread })).toEqual(
        [],
      );
    },
    30_000,
  );
});

it.each(
  (['approveToolCall', 'resumeGenerate'] as const).flatMap(method =>
    (['its own server', 'another server'] as const).flatMap(server =>
      (['awaits', 'does not await'] as const).map(wait => [method, server, wait] as const),
    ),
  ),
)(
  'a tool approved with %s() on %s can call its own agent on the same thread, and %s it',
  async (method, server, wait) => {
    const chat = new Conversation();
    let nested: Promise<string> | undefined;
    const callsItsAgent = (agent: () => Agent<any, any, any>) =>
      createTool({
        id: 'pay',
        description: 'pay',
        inputSchema: z.object({}),
        requireApproval: true,
        execute: async () => {
          nested = agent().stream('nested', { memory }).then(readAll);
          if (wait === 'awaits') await nested;
          return {};
        },
      });
    const a: Agent<any, any, any> = chat.server('A', { tools: { pay: callsItsAgent(() => a) } });
    const b: Agent<any, any, any> = chat.server('B', { tools: { pay: callsItsAgent(() => b) } });
    const parked = await askToPay(a);
    const agent = server === 'its own server' ? a : b;

    const answer =
      method === 'approveToolCall'
        ? await readAll(await agent.approveToolCall(parked))
        : (await agent.resumeGenerate({ approved: true }, parked)).text;

    expect(answer).toBe('reply to pay');
    expect(await nested).toBe('reply to nested');
    await expect.poll(() => chat.holder(), SOON).toBeNull();
  },
  20_000,
);

describe.each(['memory', 'the request context'] as const)('an approval that names another thread in %s', way => {
  const other = { thread: 'other-thread', resource: memory.resource };

  it.each(
    (['does not exist', 'has a running reply'] as const).flatMap(state =>
      (['approveToolCall', 'resumeGenerate'] as const).flatMap(method =>
        (['its own server', 'another server'] as const).map(server => [state, method, server] as const),
      ),
    ),
  )(
    'that %s continues the reply on its own thread, with %s() on %s',
    async (state, method, server) => {
      const chat = new Conversation();
      const [a, b] = [chat.server('A'), chat.server('B')];
      const store = (await chat.storage.getStore('memory'))!;
      const { runId, toolCallId } = await askToPay(a);
      await a.queueMessage('later', target).accepted;
      const agent = server === 'its own server' ? a : b;
      const finish = chat.hold('busy');
      const busy = state === 'has a running reply' ? await agent.stream('busy', { memory: other }) : undefined;
      const busyText = busy && readAll(busy);
      const requestContext = new RequestContext([
        [MASTRA_THREAD_ID_KEY, other.thread],
        [MASTRA_RESOURCE_ID_KEY, other.resource],
      ]);
      const approval = { runId, toolCallId, ...(way === 'memory' ? { memory: other } : { requestContext }) };

      const answer =
        method === 'approveToolCall'
          ? await readAll(await agent.approveToolCall(approval))
          : (await agent.resumeGenerate({ approved: true }, approval)).text;

      expect(answer).toBe('reply to pay');
      if (busy) {
        expect(agent.getActiveThreadRunId({ threadId: other.thread, resourceId: other.resource })).toBe(busy.runId);
        expect(await store.getSignalRun({ threadId: other.thread })).toBe(busy.runId);
      }
      finish();
      expect(await busyText).toBe(busy && 'reply to busy');
      if (method === 'approveToolCall') {
        await expect.poll(() => chat.savedTexts(), SOON).toContain('reply to later');
      }
      expect(await chat.savedTexts()).toContain('reply to pay');
      const { messages } = await store.listMessages({ threadId: other.thread });
      expect(JSON.stringify(messages)).not.toMatch(/pay|later/);
      await expect.poll(() => chat.holder(), SOON).toBeNull();
    },
    30_000,
  );
});

// Each agent can have a bus of its own, and then only storage knows who started whom.
it('a tool that calls another agent on the thread of its own reply is refused at once, also over another bus', async () => {
  const chat = new Conversation();
  let nested: { error: unknown; afterMs: number } | undefined;
  const inner = chat.server('B');
  const callsInner = createTool({
    id: 'pay',
    description: 'pay',
    inputSchema: z.object({}),
    execute: async () => {
      const startedAt = Date.now();
      const error = await inner.generate('inner', { memory }).then(
        () => 'answered',
        e => e,
      );
      nested = { error, afterMs: Date.now() - startedAt };
      return {};
    },
  });
  const outer = chat.server('A', { id: 'outer', tools: { pay: callsInner } }, new EventEmitterPubSub());

  expect(await readAll(await outer.stream('pay', { memory }))).toBe('reply to pay');

  expect(nested?.error).toMatchObject({ name: 'AgentThreadLeaseConflictError' });
  expect(nested!.afterMs).toBeLessThan(3_000);
}, 20_000);

describe('a queued message on the thread of a plain agent', () => {
  it('that an input processor blocks is tried once', async () => {
    const chat = new Conversation();
    let tries = 0;
    const blocks: InputProcessor = {
      id: 'blocks',
      processInput: async ({ messages, abort }) => {
        if (JSON.stringify(messages).includes('forbidden')) {
          tries++;
          abort('blocked');
        }
        return messages;
      },
    };
    const a = chat.server('A', { inputProcessors: [blocks] });
    const finishFirst = chat.hold('first');
    const first = readAll(await a.stream('first', { memory }));
    await a.queueMessage('forbidden', target).accepted;
    await a.queueMessage('fine', target).accepted;
    finishFirst();
    await first;

    await chat.waitUntilAsked('A: fine');
    await expect.poll(() => chat.holder(), SOON).toBeNull();
    expect(tries).toBe(1);
    expect(chat.calls).toEqual(['A: first', 'A: fine']);
  }, 30_000);

  it('that an input processor redacts never reaches the model as it was sent', async () => {
    const chat = new Conversation();
    const redacts: InputProcessor = {
      id: 'redacts',
      processInput: async ({ messages }) => JSON.parse(JSON.stringify(messages).replaceAll('4111', 'XXXX')),
    };
    const a = chat.server('A', { inputProcessors: [redacts] });
    // The end-of-run check starts a turn with a message that was sent to a reply but came too late for it.
    const store = (await chat.storage.getStore('memory'))!;
    const close = store.closeSignalRun.bind(store);
    vi.spyOn(store, 'closeSignalRun').mockImplementationOnce(async args => {
      await a.sendMessage('card 4111', target).accepted;
      return close(args);
    });
    await readAll(await a.stream('first', { memory }));

    await chat.waitUntilAsked('A: card XXXX');
    await expect.poll(() => chat.holder(), SOON).toBeNull();
    expect(chat.prompts.join()).not.toContain('4111');
  }, 30_000);

  it('gets its turn when the reply before it could not start', async () => {
    const chat = new Conversation();
    const failsOnce: InputProcessor = {
      id: 'fails',
      processInput: async ({ messages }) => {
        if (JSON.stringify(messages).includes('broken')) throw new Error('could not start');
        return messages;
      },
    };
    const [a, b] = [chat.server('A', { inputProcessors: [failsOnce] }), chat.server('B')];
    const waitingFor = chat.hold('first');
    const first = readAll(await b.stream('first', { memory }));
    const broken = a.stream('broken', { memory });
    await b.queueMessage('queued', target).accepted;
    waitingFor();
    await first;

    await expect(broken).rejects.toThrow('Input processor error');
    await expect.poll(() => chat.calls, SOON).toEqual(['B: first', 'B: queued']);
  }, 30_000);

  // A webhook that got no answer in time sends its message again, and a load balancer picks another server.
  it('sent again to another server while its first copy waits is answered once, and both senders are told so', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const message = { id: 'webhook-1', type: 'user' as const, contents: 'hook' };
    const finishFirst = chat.hold('first');
    await readAll(await a.stream('hello', { memory }));
    // Server A starts a reply right after server B saw a free thread, so the turn B starts has to wait.
    const store = (await chat.storage.getStore('memory'))!;
    const getSignalRun = store.getSignalRun.bind(store);
    vi.spyOn(store, 'getSignalRun').mockImplementationOnce(async args => {
      const holder = await getSignalRun(args);
      void readAll(await a.stream('first', { memory }));
      return holder;
    });

    const firstCopy = b.sendSignal(message, target).accepted;
    await chat.waitUntilAsked('A: first');
    await new Promise(resolve => setTimeout(resolve, 200));
    const secondCopy = await a.sendSignal(message, target).accepted;
    finishFirst();

    expect(secondCopy).toMatchObject({ action: 'deliver' });
    expect(await firstCopy).toEqual(secondCopy);
    await expect.poll(() => chat.holder(), SOON).toBeNull();
    expect(chat.calls).toEqual(['A: hello', 'A: first', 'A: hook']);
  }, 30_000);
});

describe('a server that shuts down', () => {
  it('gives the thread of a running reply to a waiting server at once, and its tool can write nothing late', async () => {
    const chat = new Conversation();
    let finishTool!: () => void;
    const toolWorks = new Promise<void>(resolve => (finishTool = resolve));
    let isToolRunning = false;
    const store = (await chat.storage.getStore('memory'))!;
    let lateWrite: { error?: unknown } | undefined;
    // Ignores its abort signal.
    const pay = createTool({
      id: 'pay',
      description: 'pay',
      inputSchema: z.object({}),
      execute: async () => {
        isToolRunning = true;
        await toolWorks;
        const content = { format: 2 as const, parts: [{ type: 'text' as const, text: 'written late' }] };
        const { thread: threadId, resource: resourceId } = memory;
        const message = {
          id: 'late',
          role: 'assistant' as const,
          createdAt: new Date(),
          threadId,
          resourceId,
          content,
        };
        const error = await store.saveMessages({ messages: [message] }).then(
          () => undefined,
          e => e,
        );
        lateWrite = { error };
        return {};
      },
    });
    const [a, b] = [chat.server('A', { tools: { pay } }), chat.server('B')];
    const reply = await a.stream('pay', { memory });
    void readAll(reply).catch(() => {});
    await expect.poll(() => isToolRunning, SOON).toBe(true);
    expect(await chat.holder()).toBe(reply.runId);
    const next = b.stream('next', { memory }).then(readAll);

    await instances[0]!.shutdown();

    expect(await next).toBe('reply to next');
    finishTool();
    await expect.poll(() => lateWrite, SOON).toBeDefined();
    expect(String(lateWrite!.error)).toContain('is no longer the run');
  }, 40_000);

  it('does not ask storage about its ended replies any more, since that is closed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const chat = new Conversation();
      await readAll(await chat.server('A').stream('hello', { memory }));
      await instances[0]!.shutdown();
      const workflows = (await chat.storage.getStore('workflows'))!;
      const read = vi.spyOn(workflows, 'getRunOwnership').mockRejectedValue(new Error('closed'));

      await vi.advanceTimersByTimeAsync(60_000);

      expect(read).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it.each(['stream', 'generate'] as const)(
    'refuses a reply that waits for its thread there with %s',
    async method => {
      const chat = new Conversation();
      const [a, b] = [chat.server('A'), chat.server('B')];
      const finish = chat.hold('first');
      const first = readAll(await a.stream('first', { memory }));
      await chat.waitUntilAsked('A: first');
      const waiting = b[method]('second', { memory }).then(
        () => 'answered',
        error => error,
      );
      await new Promise(resolve => setTimeout(resolve, 200));

      await instances[1]!.shutdown();

      const outcome = await Promise.race([waiting, new Promise(resolve => setTimeout(resolve, 2_000, 'nothing'))]);
      expect(outcome).toMatchObject({ id: 'DURABLE_AGENT_EXECUTION_ABANDONED' });
      finish();
      await first;
      expect(chat.calls).toEqual(['A: first']);
      expect(await chat.holder()).toBeNull();
    },
    30_000,
  );

  it('leaves a parked reply parked, with what waits behind it', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const parked = await askToPay(a);
    await a.queueMessage('later', target).accepted;

    await instances[0]!.shutdown();

    expect(await chat.holder()).toBe(parked.runId);
    expect(await readAll(await b.approveToolCall(parked))).toBe('reply to pay');
    await chat.waitUntilAsked('B: later');
    expect(chat.calls).toEqual(['A: pay', 'B: pay', 'B: later']);
  }, 30_000);
});

describe('a stop of a plain reply', () => {
  const stopOn = (agent: Agent<any, any, any>, options = {}) =>
    agent.__abortThreadStreamAcrossProcesses({ ...target, ...options });

  // A server checks that the caller may use the thread, not whose the run is.
  it.each([
    ['another resource', { threadId: 'own-thread', resourceId: 'other-team' }],
    ['another thread of its resource', { threadId: 'own-thread', resourceId: memory.resource }],
    ['its thread under another resource', { threadId: memory.thread, resourceId: 'other-team' }],
  ])('that names a parked run of a thread it is not for leaves the run alone: %s', async (_, requested) => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const store = (await chat.storage.getStore('memory'))!;
    const now = new Date();
    if (requested.threadId === 'own-thread') {
      const { threadId: id, resourceId } = requested;
      await store.saveThread({ thread: { id, resourceId, title: '', metadata: {}, createdAt: now, updatedAt: now } });
    }
    const parked = await askToPay(a);
    const publish = vi.spyOn(chat.buses[1]!, 'publish');

    expect(await stopOn(b, { ...requested, expectedRunId: parked.runId })).toBe(false);

    expect(JSON.stringify(publish.mock.calls)).not.toContain(parked.runId);
    const workflows = (await chat.storage.getStore('workflows'))!;
    const saved = { workflowName: 'agentic-loop', runId: parked.runId };
    expect((await workflows.loadWorkflowSnapshot(saved))?.status).toBe('suspended');
    expect(await readAll(await b.approveToolCall(parked))).toBe('reply to pay');
  });

  // No bus connects the servers, so only storage can tell the second one.
  it('that names a parked run still works while its own server closes it', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A', {}, new EventEmitterPubSub()), chat.server('B', {}, new EventEmitterPubSub())];
    const parked = await askToPay(a);
    const workflows = (await chat.storage.getStore('workflows'))!;
    const remove = workflows.deleteWorkflowRunById.bind(workflows);
    const startDelete = chat.hold('delete starts');
    const goOn = chat.hold('delete goes on');
    vi.spyOn(workflows, 'deleteWorkflowRunById').mockImplementation(async args => {
      startDelete();
      await goOn.opened;
      return remove(args);
    });

    const here = stopOn(a);
    await startDelete.opened;
    const elsewhere = stopOn(b, { expectedRunId: parked.runId });
    await new Promise(resolve => setTimeout(resolve, 100));
    goOn();

    expect(await Promise.all([here, elsewhere])).toEqual([true, true]);
    await expect.poll(() => chat.holder(), SOON).toBeNull();
  }, 30_000);

  it('reaches a reply that runs on another server', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    chat.hold('first');
    const reply = await a.stream('first', { memory });
    await chat.waitUntilAsked('A: first');

    expect(await stopOn(b)).toBe(true);

    await readAll(reply);
    expect(chat.calls).toEqual(['A: first']);
    expect(await chat.holder()).toBeNull();
  }, 30_000);

  it.each(['its own server', 'another server', 'another server, after its own is gone'] as const)(
    'that waits for an approval frees its thread from %s, and the approval no longer works',
    async from => {
      const chat = new Conversation();
      const [a, b] = [chat.server('A'), chat.server('B')];
      const parked = await askToPay(a);
      await a.queueMessage('later', target).accepted;
      if (from.endsWith('gone')) await instances[0]!.shutdown();

      expect(await stopOn(from === 'its own server' ? a : b)).toBe(true);

      await expect(b.approveToolCall(parked)).rejects.toThrow(/run|snapshot/);
      await expect.poll(() => chat.calls, SOON).toContainEqual(expect.stringMatching(/later$/));
      await expect.poll(() => chat.holder(), SOON).toBeNull();
      expect(chat.calls).toHaveLength(2);
      const workflows = (await chat.storage.getStore('workflows'))!;
      expect((await workflows.listWorkflowRuns()).runs).toEqual([]);
    },
    30_000,
  );

  it('starts what waited behind an approval when the end of the stopped reply cannot be published', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    await askToPay(a);
    await a.queueMessage('later', target).accepted;
    await instances[0]!.shutdown();
    const bus = chat.buses[1]!;
    const publish = bus.publish.bind(bus);
    vi.spyOn(bus, 'publish').mockImplementation(async (topic, event, ...rest) => {
      if ((event as any).data?.type === 'run-aborted') throw new Error('READONLY');
      return publish(topic, event, ...rest);
    });
    const warn = vi.spyOn(b.__getLogger(), 'warn');

    expect(await stopOn(b)).toBe(true);

    await chat.waitUntilAsked('B: later');
    expect(warn.mock.calls.map(([message]) => message)).toContainEqual(expect.stringContaining('publish the end'));
  }, 30_000);

  it('with a cleared queue also drops what waited behind an approval whose server is gone', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    await askToPay(a);
    await a.queueMessage('later', target).accepted;
    await instances[0]!.shutdown();

    await stopOn(b, { clearPendingSignals: true });

    expect(await readAll(await b.stream('next', { memory }))).toBe('reply to next');
    expect(chat.calls).toEqual(['A: pay', 'B: next']);
  }, 30_000);

  it('with a cleared queue keeps what was sent to a newer reply that took the thread over meanwhile', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    await askToPay(a);
    await a.queueMessage('later', target).accepted;
    await instances[0]!.shutdown();
    const store = chat.storage.stores.memory!;
    const list = store.listPendingSignals.bind(store);
    const cancel = vi.spyOn(store, 'cancelPendingSignals');
    vi.spyOn(store, 'listPendingSignals').mockImplementationOnce(async args => {
      const waiting = await list(args);
      (store as unknown as { db: { signalRunIds: Map<string, string> } }).db.signalRunIds.set(memory.thread, 'newer');
      return waiting;
    });

    await stopOn(b, { clearPendingSignals: true });

    const calls = cancel.mock.calls.map(([{ ids }], i) => ({ ids, cancelled: cancel.mock.results[i]!.value }));
    const asked = calls.filter(({ ids }) => ids.length > 0);
    expect(asked).toHaveLength(1);
    expect(await asked[0]!.cancelled).toEqual([]);
  }, 30_000);

  // Otherwise the approval would still run the tool after a stop that was reported as done.
  describe.each(['deleted', 'read'] as const)('of a reply whose approval cannot be %s', failure => {
    const ways = {
      'for the thread': (agent: Agent<any, any, any>) => stopOn(agent),
      'for the run on the thread': (agent: Agent<any, any, any>, expectedRunId: string) =>
        stopOn(agent, { expectedRunId }),
      'for the run': (agent: Agent<any, any, any>, runId: string) => agent.__abortRunAcknowledged(runId),
    };
    const cases = (['its own server', 'another server'] as const).flatMap(from =>
      (Object.keys(ways) as (keyof typeof ways)[]).map(way => [way, from] as const),
    );

    async function parkedReply() {
      const chat = new Conversation();
      const [a, b] = [chat.server('A'), chat.server('B')];
      const parked = await askToPay(a);
      const workflows = (await chat.storage.getStore('workflows'))!;
      const method = failure === 'deleted' ? 'deleteWorkflowRunById' : 'loadWorkflowSnapshot';
      let broken: { mockRestore(): void };
      const isParked = async () => (await chat.holder()) === parked.runId && !(await chat.isClaimed(parked.runId));
      return {
        a,
        b,
        chat,
        parked,
        isParked,
        fail: () => (broken = vi.spyOn(workflows, method).mockRejectedValue(new Error('database down'))),
        recover: () => broken.mockRestore(),
      };
    }

    it.each(cases)('asked %s from %s fails, and the approval still works', async (way, from) => {
      const { a, b, chat, parked, isParked, fail, recover } = await parkedReply();
      const agent = from === 'its own server' ? a : b;
      fail();

      await expect(ways[way](agent, parked.runId)).rejects.toThrow();

      recover();
      expect(await isParked()).toBe(true);
      expect(await readAll(await agent.approveToolCall(parked))).toBe('reply to pay');
      expect(await chat.holder()).toBeNull();
    });

    it.each(cases)('asked %s from %s fails, and a second one works', async (way, from) => {
      const { a, b, chat, parked, fail, recover } = await parkedReply();
      const agent = from === 'its own server' ? a : b;
      fail();
      await ways[way](agent, parked.runId).catch(() => {});
      recover();

      expect(await ways[way](agent, parked.runId)).toBe(true);

      await expect.poll(() => chat.holder(), SOON).toBeNull();
      await expect(b.approveToolCall(parked)).rejects.toThrow(/run|snapshot/);
    });

    it.each(['abortThreadStream', 'abortRunStream'] as const)(
      'is logged by %s(), and leaves the thread to the reply',
      async method => {
        const { a, parked, isParked, fail, recover } = await parkedReply();
        const warn = vi.spyOn(a.__getLogger(), 'warn');
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        fail();

        if (method === 'abortThreadStream') a.abortThreadStream(target);
        else a.abortRunStream(parked.runId);

        await expect.poll(() => JSON.stringify(warn.mock.calls), SOON).toMatch(/Failed to (abort|close)/);
        await new Promise(resolve => setTimeout(resolve, 100));
        recover();
        process.off('unhandledRejection', unhandled);
        expect(unhandled).not.toHaveBeenCalled();
        expect(await isParked()).toBe(true);
        expect(await stopOn(a)).toBe(true);
      },
    );
  });

  // One server on Postgres without Redis, after a deploy.
  it('that waits for an approval works after a restart when no bus connects servers', async () => {
    const chat = new Conversation();
    const parked = await askToPay(chat.server('A', {}, new EventEmitterPubSub()));
    await instances[0]!.shutdown();
    const restarted = chat.server('B', {}, new EventEmitterPubSub());

    expect(await stopOn(restarted)).toBe(true);

    expect(await chat.holder()).toBeNull();
    await expect(restarted.approveToolCall(parked)).rejects.toThrow(/run|snapshot/);
  }, 30_000);

  it.each(['its own server', 'another server, after its own is gone'] as const)(
    'that waits for an approval frees its thread when it names the run, from %s',
    async from => {
      const chat = new Conversation();
      const [a, b] = [chat.server('A'), chat.server('B')];
      const { runId } = await askToPay(a);
      if (from.endsWith('gone')) await instances[0]!.shutdown();

      expect(await (from.endsWith('gone') ? b : a).__abortRunAcknowledged(runId)).toBe(true);

      await expect.poll(() => chat.holder(), SOON).toBeNull();
    },
    30_000,
  );

  it('is not confirmed while the approved reply waits for the thread, since nobody can stop it then', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const parked = await askToPay(a);
    const finish = chat.hold('newer');
    const newer = b.stream('newer', { memory }).then(readAll);
    await chat.waitUntilAsked('B: newer');
    const approved = a.approveToolCall(parked).then(readAll);
    await expect.poll(() => chat.isClaimed(parked.runId), SOON).toBe(true);

    expect(await b.__abortRunAcknowledged(parked.runId)).toBe(false);

    finish();
    await newer;
    expect(await approved).toBe('reply to pay');
  }, 40_000);

  it.each(['fast', 'slow'] as const)(
    'that waits for an approval lets a message sent in the same tick start its own turn, on %s storage',
    async speed => {
      const chat = new Conversation(speed === 'slow' ? slowStorage() : new InMemoryStore());
      const seen: unknown[] = [];
      const instructions = ({ requestContext }: { requestContext: RequestContext }) => {
        seen.push(requestContext.get('user'));
        return 'Answer.';
      };
      const agent = chat.server('A', { instructions }, new EventEmitterPubSub());
      const approval = await agent.stream('pay', { memory, requestContext: new RequestContext([['user', 'Ann']]) });
      await readAll(approval);
      seen.length = 0;

      agent.abortThreadStream(target);
      const requestContext = new RequestContext([['user', 'Bob']]);
      const sent = agent.sendMessage('instead', { ...target, ifIdle: { streamOptions: { requestContext } } });
      const accepted = await sent.accepted;

      expect(accepted.action).toBe('wake');
      expect(await readAll((accepted as any).output)).toBe('reply to instead');
      expect([...new Set(seen)]).toEqual(['Bob']);
      expect(chat.calls).toEqual(['A: pay', 'A: instead']);
    },
    30_000,
  );

  it('frees the thread when the save that starts after it hangs', async () => {
    const chat = new Conversation();
    let isSaving = false;
    const hangs = {
      id: 'hangs',
      processOutputResult: ({ messages }: { messages: unknown }) => {
        isSaving = true;
        return JSON.stringify(messages).includes('first') ? new Promise(() => {}) : messages;
      },
    };
    const [a, b] = [chat.server('A', { outputProcessors: [hangs as never] }), chat.server('B')];
    chat.hold('first');
    await a.stream('first', { memory });
    await chat.waitUntilAsked('A: first');

    expect(a.abortThreadStream(target)).toBe(true);

    await expect.poll(() => isSaving, SOON).toBe(true);
    expect(await readAll(await b.stream('second', { memory }))).toBe('reply to second');
  }, 30_000);
});

// Mastra Code picks the memory for each request.
describe('a plain agent whose memory is a function', () => {
  it('holds its thread in storage, and a message that joins its start is stored when its sender is told so', async () => {
    const chat = new Conversation();
    const store = (await chat.storage.getStore('memory'))!;
    const byRequest = new MockMemory({ storage: chat.storage, options: { lastMessages: 20 } });
    const config = {
      memory: ({ requestContext }: any) => {
        if (requestContext.get('tenant') !== 'acme') throw new Error('Unknown tenant');
        return byRequest;
      },
    };
    const [a, b] = [chat.server('A', config), chat.server('B', config)];
    const requestContext = () => new RequestContext([['tenant', 'acme']]);
    const send = (agent: Agent<any, any, any>, message: string) =>
      agent.sendMessage(message, {
        ...target,
        ifIdle: { streamOptions: { requestContext: requestContext(), memory } },
      }).accepted;
    const enqueue = store.enqueuePendingSignal.bind(store);
    const stored: string[] = [];
    vi.spyOn(store, 'enqueuePendingSignal').mockImplementation(async args => {
      await new Promise(resolve => setTimeout(resolve, 100));
      const result = await enqueue(args);
      stored.push(JSON.stringify(args.message));
      return result;
    });
    const finishFirst = chat.hold('first');

    const starting = send(a, 'first');
    await send(a, 'joins');
    expect(stored).toEqual([expect.stringContaining('joins')]);
    await starting;
    const holder = await chat.holder();
    expect(holder).not.toBeNull();
    const next = b.stream('next', { memory, requestContext: requestContext() }).then(readAll);
    finishFirst();

    expect(await next).toBe('reply to next');
    expect(chat.prompts.at(-1)).toContain('joins');
  }, 30_000);
});

// Inngest runs a plain agent itself and keeps its threads through the lease, so nothing on them may use storage.
it('an agent that another package runs keeps the thread lease', async () => {
  const chat = new Conversation();
  const agent = chat.server('A');
  expect(await agent.__findThreadStore()).toBeDefined();

  agent.__setThreadRuntimeAgent({ id: 'support' } as never);

  expect(await agent.__findThreadStore()).toBeUndefined();
});
