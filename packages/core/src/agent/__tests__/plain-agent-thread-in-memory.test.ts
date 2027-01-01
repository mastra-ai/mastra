/**
 * Plain agents on a thread that storage can't hold: the runtime of their process keeps their replies apart, and nothing
 * takes the thread lease. How it is with storage that can is in `plain-agent-stored-thread.test.ts`.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { MockMemory } from '../../memory/mock';
import type { InputProcessor } from '../../processors';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import {
  askToPay,
  Conversation,
  instances,
  memory,
  readAll,
  SOON,
  stopServers,
  target,
  untilFirstText,
} from './plain-conversation';

// After this time without news, a server that follows a run checks whether it still has the lease.
vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '600';
});

afterEach(stopServers);

const threadKey = `${memory.resource}\u0000${memory.thread}`;

/** It can't tell whether a run still works, so it holds no threads. */
function storageWithoutThreads() {
  const storage = new InMemoryStore();
  vi.spyOn(storage.stores.workflows!, 'supportsRunFencing').mockReturnValue(false);
  return storage;
}

/** One server. `threadLeases` lists the calls that took the lease of the thread. */
function oneServer(config = {}, storage = storageWithoutThreads()) {
  const chat = new Conversation(storage);
  const bus = new EventEmitterPubSub();
  const calls = [vi.spyOn(bus, 'acquireLease'), vi.spyOn(bus, 'transferLease')];
  const threadLeases = () => calls.flatMap(call => call.mock.calls).filter(([key]) => key === threadKey);
  return { chat, bus, threadLeases, agent: chat.server('A', config, bus) };
}

/** An agent of the same server whose runs take the lease, as a durable agent's do on such storage. */
function agentOnLease(chat: Conversation, like: Agent<any, any, any>) {
  const leased = new Agent({
    id: 'leased',
    name: 'leased',
    instructions: 'Answer.',
    model: like.__getOverridableFields().model as never,
    memory: new MockMemory({ storage: chat.storage }),
  });
  vi.spyOn(leased, '__takesThreadLease').mockReturnValue(true);
  instances.at(-1)!.addAgent(leased, 'leased');
  return leased;
}

describe('replies of a plain agent whose thread is held in memory', () => {
  it.each(['storage that holds no threads', 'storage that is down', 'no Mastra'] as const)(
    'come one after the other without a thread lease (%s)',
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
      expect(threadLeases()).toEqual([]);
      expect(alone.mock.calls.filter(([key]) => key === threadKey)).toEqual([]);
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

  // The follower is on a bus object of its own, as an Agent Controller session can be.
  it('are followed to their end in their own process, however long they take', async () => {
    const events = new EventEmitter();
    const chat = new Conversation(storageWithoutThreads());
    const agent = chat.server('A', {}, new EventEmitterPubSub(events));
    const follower = chat.server('B', {}, new EventEmitterPubSub(events));
    const subscription = await follower.subscribeToThread(target);
    const parts: string[] = [];
    void (async () => {
      for await (const chunk of subscription.stream) parts.push(chunk.type);
    })();
    const finish = chat.hold('first');
    const reading = readAll(await agent.stream('first', { memory }));

    await expect.poll(() => parts, SOON).toContain('text-delta');
    await new Promise(resolve => setTimeout(resolve, 1_500));
    finish();
    await reading;

    await expect.poll(() => parts, SOON).toContain('finish');
    expect(parts).not.toContain('error');
    subscription.unsubscribe();
  }, 30_000);
});

describe('a plain reply in memory that waits for an approval', () => {
  // #31494
  it('lets the next replies run one at a time, and every approval still works', async () => {
    const instructions = async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return 'Answer.';
    };
    const { chat, agent, threadLeases } = oneServer({ instructions });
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
    expect(threadLeases()).toEqual([]);
  }, 30_000);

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

  it('gets the message as its answer that was sent to the next reply before that could not start', async () => {
    const pay = createTool({
      id: 'pay',
      description: 'pay',
      inputSchema: z.object({}),
      execute: async (_input, context: any) => context.agent.suspend({ question: 'Which card?' }),
    });
    let failStart!: () => void;
    const starts = new Promise<void>(resolve => (failStart = resolve));
    const fails: InputProcessor = {
      id: 'fails',
      processInput: async ({ messages }) => {
        if (!JSON.stringify(messages).includes('broken')) return messages;
        await starts;
        throw new Error('could not start');
      },
    };
    const defaultOptions = { autoResumeSuspendedTools: true };
    const { chat, agent } = oneServer({ inputProcessors: [fails], tools: { pay }, defaultOptions });
    const parked = await askToPay(agent);
    const broken = agent.stream('broken', { memory });
    await expect.poll(() => agent.getActiveThreadRunId(target), SOON).not.toBe(parked.runId);

    expect(await agent.sendMessage('the blue one', target).accepted).toMatchObject({ action: 'deliver' });
    failStart();
    await expect(broken).rejects.toThrow();

    await chat.waitUntilAsked('A: the blue one');
  }, 30_000);
});

// The memory of one agent can be in another database than Mastra's.
it('a message that another agent queued in storage behind a reply in memory is answered after it', async () => {
  const chat = new Conversation(new InMemoryStore());
  const elsewhere = new InMemoryStore();
  Object.defineProperty(elsewhere.stores.memory, 'tryAdmitSignalRun', { value: undefined });
  const inMemory = chat.server('A', { memory: new MockMemory({ storage: elsewhere }) }, new EventEmitterPubSub());
  const inStorage = new Agent({
    id: 'stored',
    name: 'stored',
    instructions: 'Answer.',
    model: inMemory.__getOverridableFields().model as never,
    memory: new MockMemory({ storage: chat.storage }),
  });
  instances.at(-1)!.addAgent(inStorage, 'stored');
  expect(await inStorage.__findThreadStore()).toBeDefined();
  const finishFirst = chat.hold('first');
  const first = readAll(await inMemory.stream('first', { memory }));
  await chat.waitUntilAsked('A: first');

  await inStorage.queueMessage('later', target).accepted;
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(chat.calls).toEqual(['A: first']);
  finishFirst();
  await first;

  await chat.waitUntilAsked('A: later');
}, 30_000);

describe('a plain agent in memory and an agent on the thread lease', () => {
  it.each([
    ['plain', 'leased'],
    ['leased', 'plain'],
  ] as const)(
    'take turns on a thread, first %s, then %s, and hand the lease over',
    async first => {
      const { chat, bus, agent: plain } = oneServer();
      const leased = agentOnLease(chat, plain);
      const [one, two] = first === 'plain' ? [plain, leased] : [leased, plain];
      const hasLease = async () => (await bus.getLeaseOwner(threadKey)) !== undefined;
      const finish = ['first', 'second', 'queued'].map(message => chat.hold(message));

      const reply = readAll(await one.stream('first', { memory }));
      await chat.waitUntilAsked('A: first');
      expect(await hasLease()).toBe(one === leased);
      await two.queueMessage('queued', target).accepted;
      finish[0]!();
      await reply;

      await chat.waitUntilAsked('A: queued');
      expect(await hasLease()).toBe(two === leased);
      const second = one.stream('second', { memory }).then(readAll);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(chat.calls).toEqual(['A: first', 'A: queued']);
      finish[2]!();
      await chat.waitUntilAsked('A: second');
      await expect.poll(hasLease, { timeout: 300 }).toBe(one === leased);
      finish[1]!();
      await second;
      await expect.poll(hasLease, { timeout: 300 }).toBe(false);
    },
    30_000,
  );
});
