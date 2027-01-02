/**
 * Plain agents on a thread that storage can't hold: they take the thread lease of the bus. How it is with storage that
 * can is in `plain-agent-stored-thread.test.ts`.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { MockMemory } from '../../memory/mock';
import type { InputProcessor } from '../../processors';
import { InMemoryStore } from '../../storage/mock';
import { Agent } from '../agent';
import {
  askToPay,
  Conversation,
  instances,
  memory,
  readAll,
  sharedStorage,
  SOON,
  stopServers,
  target,
  untilFirstText,
} from './plain-conversation';

afterEach(stopServers);

const threadKey = `${memory.resource}\u0000${memory.thread}`;

/** It can't tell whether a run still works, so it holds no threads. */
function storageWithoutThreads() {
  const storage = new InMemoryStore();
  vi.spyOn(storage.stores.workflows!, 'supportsRunFencing').mockReturnValue(false);
  return storage;
}

/** One bus object for each server, as with Redis: they share the events and the leases. */
class RedisLikeBus extends EventEmitterPubSub {
  constructor(
    events: EventEmitter,
    private readonly leases: EventEmitterPubSub,
  ) {
    super(events);
  }
  override get deliversAcrossProcesses() {
    return true;
  }
  override acquireLease(...args: Parameters<EventEmitterPubSub['acquireLease']>) {
    return this.leases.acquireLease(...args);
  }
  override getLeaseOwner(...args: Parameters<EventEmitterPubSub['getLeaseOwner']>) {
    return this.leases.getLeaseOwner(...args);
  }
  override renewLease(...args: Parameters<EventEmitterPubSub['renewLease']>) {
    return this.leases.renewLease(...args);
  }
  override transferLease(...args: Parameters<EventEmitterPubSub['transferLease']>) {
    return this.leases.transferLease(...args);
  }
  override releaseLease(...args: Parameters<EventEmitterPubSub['releaseLease']>) {
    return this.leases.releaseLease(...args);
  }
}

/** One server. `threadLeases` lists the calls that took the lease of the thread. */
function oneServer(config = {}, storage = storageWithoutThreads()) {
  const chat = new Conversation(storage);
  const bus = new EventEmitterPubSub();
  const calls = [vi.spyOn(bus, 'acquireLease'), vi.spyOn(bus, 'transferLease')];
  const threadLeases = () => calls.flatMap(call => call.mock.calls).filter(([key]) => key === threadKey);
  return { chat, bus, threadLeases, agent: chat.server('A', config, bus) };
}

describe.each(['tryAdmitSignalRun', 'run claims', 'an owner for the thread'] as const)(
  'a reply on one of two servers, on storage without %s',
  lacks => {
    let second: typeof import('./plain-conversation') | undefined;
    afterEach(() => second?.stopServers());

    /** Server B has a copy of core of its own, as in another process: a run of its own copy would count as local. */
    async function twoServers() {
      const storage = sharedStorage();
      if (lacks === 'run claims') vi.spyOn(storage.stores.workflows!, 'supportsRunFencing').mockReturnValue(false);
      else if (lacks === 'tryAdmitSignalRun') {
        Object.defineProperty(storage.stores.memory, 'tryAdmitSignalRun', { value: undefined });
      } else {
        // Old threads can be stored like this, and any resource may use them.
        const now = new Date();
        const thread = { id: memory.thread, resourceId: '', title: 'old', createdAt: now, updatedAt: now };
        await storage.stores.memory!.saveThread({ thread });
      }
      const [events, leases] = [new EventEmitter(), new EventEmitterPubSub()];
      const chat = new Conversation(storage);
      vi.resetModules();
      second = await import('./plain-conversation');
      const other = new second.Conversation(storage);

      const finish = chat.hold('first');
      const a = chat.server('A', {}, new RedisLikeBus(events, leases));
      const b = other.server('B', {}, new RedisLikeBus(events, leases));
      return { a, b, chat, other, finish };
    }

    it('gets a message that is sent from the other one', async () => {
      const { a, b, chat, other, finish } = await twoServers();
      const reply = await a.stream('first', { memory });
      const first = readAll(reply);
      await untilFirstText(reply);

      expect(await b.sendMessage('and this', target).accepted).toMatchObject({ action: 'deliver', runId: reply.runId });
      finish();
      await first;

      expect(chat.calls).toEqual(['A: first', 'A: and this']);
      expect(other.calls).toEqual([]);
    }, 30_000);

    it('keeps a message waiting that is queued on the other one', async () => {
      const { a, b, chat, other, finish } = await twoServers();
      const first = readAll(await a.stream('first', { memory }));
      await chat.waitUntilAsked('A: first');

      void b.queueMessage('later', target).accepted;
      await new Promise(resolve => setTimeout(resolve, 200));
      expect([...chat.calls, ...other.calls]).toEqual(['A: first']);
      finish();
      await first;

      await expect.poll(() => [...chat.calls, ...other.calls].length, SOON).toBe(2);
      expect([...chat.calls, ...other.calls][1]).toMatch(/: later$/);
      expect([...chat.prompts, ...other.prompts][1]).toContain('reply to first');
    }, 30_000);

    it('can be stopped from the other one', async () => {
      const { a, b, chat, finish } = await twoServers();
      const reply = await a.stream('first', { memory });
      const first = readAll(reply);
      await chat.waitUntilAsked('A: first');

      expect(await b.__abortThreadStreamAcrossProcesses(target)).toBe(true);

      await first;
      finish();
      expect(reply.status).not.toBe('running');
      expect(await readAll(await b.stream('next', { memory }))).toBe('reply to next');
    }, 30_000);

    it('can be approved on the other one', async () => {
      const { a, b, other } = await twoServers();
      const parked = await askToPay(a);

      expect(await readAll(await b.approveToolCall(parked))).toBe('reply to pay');
      expect(other.calls).toEqual(['B: pay']);
    }, 30_000);

    it('is the active run for a subscriber of the other one', async () => {
      const { a, b, chat, finish } = await twoServers();
      const subscription = await b.subscribeToThread(target);
      const reply = await a.stream('first', { memory });
      const first = readAll(reply);
      await chat.waitUntilAsked('A: first');

      await expect.poll(() => subscription.activeRunId(), { timeout: 2_000 }).toBe(reply.runId);

      finish();
      await first;
      subscription.unsubscribe();
    }, 30_000);

    it('keeps a reply waiting that a subscriber of the other one starts, and that reply reads it', async () => {
      const { a, b, chat, other, finish } = await twoServers();
      const subscription = await b.subscribeToThread(target);
      const first = readAll(await a.stream('first', { memory }));
      await chat.waitUntilAsked('A: first');

      const next = b.stream('second', { memory }).then(readAll);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(other.calls).toEqual([]);
      finish();
      await Promise.all([first, next]);

      expect(other.calls).toEqual(['B: second']);
      expect(other.prompts[0]).toContain('reply to first');
      subscription.unsubscribe();
    }, 30_000);
  },
);

describe('replies of a plain agent on the thread lease', () => {
  it.each(['storage that holds no threads', 'storage that is down', 'no Mastra'] as const)(
    'come one after the other (%s)',
    async why => {
      const isDown = why === 'storage that is down';
      const { chat, agent: registered, threadLeases } = oneServer({}, isDown ? new InMemoryStore() : undefined);
      let agent: Agent<any, any, any> = registered;
      if (isDown) {
        vi.spyOn(chat.storage.stores.workflows!, 'supportsRunFencing').mockImplementation(async () => {
          throw new Error('storage is down');
        });
      }
      if (why === 'no Mastra') {
        const model = registered.__getOverridableFields().model as never;
        agent = new Agent({ id: 'alone', name: 'alone', instructions: 'Answer.', model, memory: new MockMemory() });
      }
      const alone = vi.spyOn(EventEmitterPubSub.prototype, 'acquireLease');
      const finishFirst = chat.hold('first');

      const reply = await agent.stream('first', { memory });
      const first = readAll(reply);
      const second = agent.stream('second', { memory }).then(readAll);
      await untilFirstText(reply);
      expect(await agent.sendMessage('and this', target).accepted).toMatchObject({ action: 'deliver' });
      const queued = agent.queueMessage('later', target).accepted;
      // The sender must know: it could be lost here, while other messages of the agent wait in storage.
      if (isDown) await expect(queued).rejects.toThrow('storage is down');
      else await queued;
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(chat.calls).toEqual(['A: first']);
      finishFirst();
      await Promise.all([first, second]);

      const calls = ['A: and this', 'A: first', ...(isDown ? [] : ['A: later']), 'A: second'];
      await expect.poll(() => [...chat.calls].sort(), SOON).toEqual(calls);
      expect(chat.prompts[1]).toContain('reply to first');
      const leases = why === 'no Mastra' ? alone.mock.calls.filter(([key]) => key === threadKey) : threadLeases();
      expect(leases).not.toEqual([]);
    },
    30_000,
  );

  it('has the thread as soon as sendMessage() returns, so that a second message joins it', async () => {
    const { chat, agent } = oneServer();

    const [first, second] = [agent.sendMessage('first', target), agent.sendMessage('second', target)];

    expect(await first.accepted).toMatchObject({ action: 'wake' });
    expect(await second.accepted).toMatchObject({ action: 'deliver' });
    await expect.poll(() => agent.getActiveThreadRunId(target), SOON).toBeUndefined();
    expect(chat.calls).toHaveLength(1);
  });

  it('keep the order of sent messages when the turn of the first one could not start', async () => {
    let fails = true;
    const failsOnce: InputProcessor = {
      id: 'fails-once',
      processInput: async ({ messages }) => {
        if (!fails || !JSON.stringify(messages).includes('sent 1')) return messages;
        fails = false;
        throw new Error('could not start');
      },
    };
    const { chat, agent } = oneServer({ inputProcessors: [failsOnce] });
    chat.hold('first');
    const first = readAll(await agent.stream('first', { memory }));
    await chat.waitUntilAsked('A: first');
    await agent.sendMessage('sent 1', target).accepted;
    await agent.sendMessage('sent 2', target).accepted;
    await agent.queueMessage('queued', target).accepted;

    agent.abortThreadStream(target);
    await first;

    await expect
      .poll(async () => (await chat.savedTexts()).filter(text => text.startsWith('sent')), SOON)
      .toHaveLength(2);
    const sent = (await chat.savedTexts()).filter(text => text.startsWith('sent'));
    expect(sent).toEqual(['sent 1', 'sent 2']);
  }, 30_000);
});

describe('a plain reply on the thread lease that waits for an approval', () => {
  it('is not shown to a client that reads the thread only after another reply took it', async () => {
    const { chat, agent } = oneServer();
    const subscription = await agent.subscribeToThread(target);
    const parked = await askToPay(agent);
    const next = await agent.stream('next', { memory });
    await readAll(next);

    const runs = new Set<string>();
    for await (const chunk of subscription.stream) {
      if (chunk.runId) runs.add(chunk.runId);
      if (chunk.type === 'finish') break;
    }

    expect([...runs]).toEqual([next.runId]);
    expect(chat.calls).toEqual(['A: pay', 'A: next']);
    expect(parked.runId).not.toBe(next.runId);
  }, 30_000);

  it('keeps the thread it took from another parked reply when its own approval fails to start', async () => {
    const instructions = vi.fn(async () => 'Answer.');
    const { agent } = oneServer({ instructions });
    const older = await askToPay(agent, 'pay A');
    const newer = await askToPay(agent, 'pay B');
    instructions.mockRejectedValueOnce(new Error('could not start'));

    await expect(agent.approveToolCall(newer)).rejects.toThrow('could not start');

    expect(agent.getActiveThreadRunId(target)).toBe(newer.runId);
    expect(await readAll(await agent.approveToolCall(newer))).toBe('reply to pay B');
    expect(await readAll(await agent.approveToolCall(older))).toBe('reply to pay A');
  }, 30_000);

  it('has its thread again when the next reply could not start', async () => {
    const fails: InputProcessor = {
      id: 'fails',
      processInput: async ({ messages }) => {
        if (JSON.stringify(messages).includes('broken')) throw new Error('could not start');
        return messages;
      },
    };
    const { chat, agent } = oneServer({ inputProcessors: [fails] });
    const parked = await askToPay(agent);

    await expect(agent.stream('broken', { memory })).rejects.toThrow();

    expect(agent.getActiveThreadRunId(target)).toBe(parked.runId);
    await agent.queueMessage('later', target).accepted;
    expect(chat.calls).toEqual(['A: pay']);
    expect(await readAll(await agent.approveToolCall(parked))).toBe('reply to pay');
    await expect.poll(() => chat.calls, SOON).toEqual(['A: pay', 'A: pay', 'A: later']);
  }, 30_000);
});

// The memory of one agent can be in another database than Mastra's.
it('a message that another agent queued in storage behind a reply on the lease is answered after it', async () => {
  const chat = new Conversation(new InMemoryStore());
  const elsewhere = new InMemoryStore();
  Object.defineProperty(elsewhere.stores.memory, 'tryAdmitSignalRun', { value: undefined });
  const onLease = chat.server('A', { memory: new MockMemory({ storage: elsewhere }) }, new EventEmitterPubSub());
  const inStorage = new Agent({
    id: 'stored',
    name: 'stored',
    instructions: 'Answer.',
    model: onLease.__getOverridableFields().model as never,
    memory: new MockMemory({ storage: chat.storage }),
  });
  instances.at(-1)!.addAgent(inStorage, 'stored');
  expect(await inStorage.__findThreadStore()).toBeDefined();
  const finishFirst = chat.hold('first');
  const first = readAll(await onLease.stream('first', { memory }));
  await chat.waitUntilAsked('A: first');

  await inStorage.queueMessage('later', target).accepted;
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(chat.calls).toEqual(['A: first']);
  finishFirst();
  await first;

  await chat.waitUntilAsked('A: later');
}, 30_000);
