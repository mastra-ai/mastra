/** Plain agents while the database can't be reached. Nobody can recover their replies, so they go on without it. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation, memory, readAll, SOON, stopServers, target } from './plain-conversation';

// A claim that is not renewed for this long expires. A durable run stops after twice as long.
vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '600';
});
const OUTAGE_MS = 2_000;

afterEach(stopServers);

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const fails = () => Promise.reject(new Error('database down'));
const hangs = () => new Promise<never>(() => {});

/** Until the returned function is called, the claims of runs can be neither renewed nor read. */
function loseClaims({ storage }: Conversation, answer: () => Promise<never>) {
  const workflows = storage.stores.workflows!;
  const spies = (['renewRunOwnership', 'getRunOwnership'] as const).map(name =>
    vi.spyOn(workflows, name).mockImplementation(answer),
  );
  return () => spies.forEach(spy => spy.mockRestore());
}

/** Until the returned function is called, every call to storage fails. */
function loseStorage({ storage }: Conversation) {
  const stores = [storage.stores.memory, storage.stores.workflows] as any[];
  const broken = stores.flatMap(store => {
    const names = new Set<string>();
    for (let proto = Object.getPrototypeOf(store); proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        const { value } = Object.getOwnPropertyDescriptor(proto, name)!;
        if (value?.constructor?.name === 'AsyncFunction' && name !== 'supportsRunFencing') names.add(name);
      }
    }
    return [...names].map(name => vi.spyOn(store, name).mockImplementation(fails));
  });
  return () => broken.forEach(spy => spy.mockRestore());
}

async function partsOf(reply: { fullStream: AsyncIterable<{ type: string }> }) {
  const parts: string[] = [];
  for await (const { type } of reply.fullStream) parts.push(type);
  return parts;
}

describe('a plain reply during an outage of the database', () => {
  it.each([
    ['every call fails', loseStorage],
    ['its claim cannot be renewed', (chat: Conversation) => loseClaims(chat, fails)],
    ['the renewals of its claim never answer', (chat: Conversation) => loseClaims(chat, hangs)],
  ])('goes on and is saved once the database is back, when %s', async (_, startOutage) => {
    const chat = new Conversation();
    const agent = chat.server('A');
    const finish = chat.hold('first');
    const reply = await agent.stream('first', { memory });
    const parts = partsOf(reply);
    await chat.waitUntilAsked('A: first');

    const endOutage = startOutage(chat);
    await pause(OUTAGE_MS);
    endOutage();
    await expect.poll(() => chat.isClaimed(reply.runId), SOON).toBe(true);
    finish();

    expect(await parts).not.toContain('error');
    expect(await chat.savedTexts()).toEqual(['first', 'reply to first']);
    await expect.poll(() => chat.holder(), SOON).toBeNull();
    expect(await readAll(await agent.stream('next', { memory }))).toBe('reply to next');
  });

  it('ends as any reply that cannot be saved when the database is still down at its end', async () => {
    const chat = new Conversation();
    const agent = chat.server('A');
    const finish = chat.hold('first');
    const reply = await agent.stream('first', { memory });
    const parts = partsOf(reply);
    parts.catch(() => {});
    await chat.waitUntilAsked('A: first');

    const endOutage = loseStorage(chat);
    await pause(OUTAGE_MS);
    finish();

    await expect(parts).rejects.toThrow('database down');
    endOutage();
    expect(await readAll(await agent.stream('next', { memory }))).toBe('reply to next');
  });

  it.each([true, false])('that it ends in refuses a late write only if the run was taken over: %s', async isTaken => {
    const chat = new Conversation();
    const finish = chat.hold('first');
    let writeLate!: () => Promise<unknown>;
    const store = chat.storage.stores.memory!;
    const thread = { id: memory.thread, title: 'late', metadata: {} };
    const keepsContext = {
      id: 'keeps-context',
      processOutputResult: ({ messages }: { messages: unknown }) => {
        const inContext = AsyncLocalStorage.snapshot();
        writeLate = () => inContext(() => store.updateThread(thread));
        return messages;
      },
    };
    const agent = chat.server('A', { outputProcessors: [keepsContext as never] });
    const reply = await agent.stream('first', { memory });
    const parts = partsOf(reply);
    await chat.waitUntilAsked('A: first');
    const endOutage = loseClaims(chat, fails);
    await pause(OUTAGE_MS);
    finish();
    await parts;

    if (isTaken) {
      const other = { runId: reply.runId, ownerId: 'other' };
      const workflows = chat.storage.stores.workflows!;
      const { record } = await workflows.claimRunOwnership({ ...other, leaseMs: 60_000, force: true });
      await store.raiseRunFence({ ...other, generation: record!.generation });
    }
    endOutage();

    if (isTaken) await expect(writeLate()).rejects.toMatchObject({ id: 'STORAGE_RUN_FENCE_CONFLICT' });
    else await writeLate();
    expect((await store.getThreadById({ threadId: memory.thread }))?.title).toBe(isTaken ? '' : 'late');
  });

  it('does not save over a run of another server that took the thread meanwhile', async () => {
    const chat = new Conversation();
    const finish = chat.hold('first');
    const reply = await chat.server('A').stream('first', { memory });
    const parts = partsOf(reply);
    await chat.waitUntilAsked('A: first');

    const endOutage = loseClaims(chat, fails);
    await pause(OUTAGE_MS);
    const other = { runId: reply.runId, ownerId: 'other' };
    const { record } = await chat.storage.stores.workflows!.claimRunOwnership({ ...other, leaseMs: 60_000 });
    await chat.storage.stores.memory!.raiseRunFence({ ...other, generation: record!.generation });
    endOutage();

    expect(await parts).toContain('error');
    finish();
    await pause(500);
    expect(await chat.savedTexts()).not.toContain('reply to first');
  });

  it.each(['stream', 'queueMessage', 'sendMessage'] as const)(
    'keeps what %s() sends on its server waiting, also right after the outage',
    async method => {
      const chat = new Conversation();
      const agent = chat.server('A');
      const finish = chat.hold('first');
      const reply = await agent.stream('first', { memory });
      const parts = partsOf(reply);
      await chat.waitUntilAsked('A: first');

      const endOutage = loseClaims(chat, fails);
      await pause(OUTAGE_MS);
      if (method === 'stream') void agent.stream('second', { memory }).then(readAll);
      else void agent[method]('second', target).accepted;
      await pause(1_000);
      endOutage();
      await pause(300);
      expect(chat.calls).toEqual(['A: first']);
      finish();

      expect(await parts).not.toContain('error');
      await expect.poll(() => chat.calls.length, SOON).toBe(2);
      expect(chat.prompts[1]).toContain('reply to first');
    },
  );
});
