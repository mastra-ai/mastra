/** Messages to a plain agent after the server that ran a reply died. Nobody can go on with that reply. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation, instances, memory, readAll, SOON, stopServers, target } from './plain-conversation';

// How long the claim of a dead run looks live. Without news, a wait looks at the thread this often.
vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '1500';
});

afterEach(stopServers);

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** What a server leaves in storage when it is killed during a reply. */
async function crashedReply({ storage }: Conversation, leaseMs = 1_500) {
  const [store, workflows] = [storage.stores.memory!, storage.stores.workflows!];
  const now = new Date();
  const { threadId: id, resourceId } = target;
  await store.saveThread({ thread: { id, resourceId, title: '', metadata: {}, createdAt: now, updatedAt: now } });
  const owner = { runId: 'dead-run', ownerId: 'dead-server' };
  const { record } = await workflows.claimRunOwnership({ ...owner, leaseMs });
  const fence = { ...owner, generation: record!.generation };
  await store.raiseRunFence(fence);
  expect(await store.tryAdmitSignalRun!({ ...target, fence })).toEqual({ acquired: true });
}

const answers = (chat: Conversation) => chat.savedTexts().then(texts => texts.filter(text => text.startsWith('reply')));

describe.each(['sendMessage', 'queueMessage'] as const)('%s() right after a crash', method => {
  it.each([1, 2])(
    'is answered once when nothing else is sent, with %i server(s) left',
    async servers => {
      const chat = new Conversation();
      const agents = ['A', 'B'].slice(0, servers).map(label => chat.server(label));
      await crashedReply(chat);

      const sent = agents.map((agent, i) => agent[method](`hello ${i}`, target).accepted);
      expect((await Promise.all(sent)).map(({ action }) => action)).toEqual(agents.map(() => 'deliver'));

      const inAll = () => JSON.stringify(chat.prompts);
      await expect.poll(() => agents.every((_, i) => inAll().includes(`hello ${i}`)), SOON).toBe(true);
      await expect.poll(() => chat.holder(), SOON).toBeNull();
      await pause(2_500);
      // Sent messages are answered together, queued ones each get a reply.
      const replies = method === 'queueMessage' ? servers : 1;
      expect(chat.calls).toHaveLength(replies);
      expect(await answers(chat)).toHaveLength(replies);
    },
    20_000,
  );

  it('opens one wait for many messages', async () => {
    const chat = new Conversation();
    const agent = chat.server('A');
    await crashedReply(chat);
    const subscribe = vi.spyOn(chat.buses[0]!, 'subscribe');
    const sends = Array.from({ length: 5 }, (_, i) => agent[method](`hello ${i}`, target).accepted);
    await Promise.all(sends);
    await pause(200);

    const waits = subscribe.mock.calls.filter(([, , options]) => options?.startFrom === 'latest');
    expect(waits).toHaveLength(1);
  });

  it('does not wait on once the server shuts down', async () => {
    const chat = new Conversation();
    const agent = chat.server('A');
    await crashedReply(chat);
    await agent[method]('hello', target).accepted;
    await pause(100);

    await instances[0]!.shutdown();
    await pause(2_500);

    expect(chat.calls).toEqual([]);
  });
});

describe('a wait for a run that crashed', () => {
  it.each(['stream', 'sendMessage'] as const)('ends soon after its claim, also for %s()', async method => {
    const chat = new Conversation();
    const agent = chat.server('A');
    await crashedReply(chat, 1_500);
    await pause(800);

    const startedAt = Date.now();
    if (method === 'stream') void agent.stream('hello', { memory }).then(readAll);
    else void agent.sendMessage('hello', target).accepted;
    await chat.waitUntilAsked('A: hello');

    // The claim has 700 ms left. A whole look later would be after 1500 ms.
    expect(Date.now() - startedAt).toBeGreaterThan(600);
    expect(Date.now() - startedAt).toBeLessThan(1_300);
  });
});

describe('a message from another server to a reply that is alive', () => {
  it.each(['sendMessage', 'queueMessage'] as const)(
    'sent with %s() is answered once',
    async method => {
      const chat = new Conversation();
      const [a, b, c] = ['A', 'B', 'C'].map(label => chat.server(label));
      const finish = chat.hold('first');
      const first = readAll(await a!.stream('first', { memory }));
      await chat.waitUntilAsked('A: first');

      await b![method]('from b', target).accepted;
      await c![method]('from c', target).accepted;
      await pause(2_000);
      finish();
      await first;

      await expect.poll(() => JSON.stringify(chat.prompts), SOON).toMatch(/from b.*from c|from c.*from b/s);
      await expect.poll(() => chat.holder(), SOON).toBeNull();
      await pause(2_000);
      const asked = chat.calls.filter(call => call.includes('from'));
      expect(new Set(asked).size).toBe(asked.length);
      expect(asked.length).toBeLessThanOrEqual(2);
    },
    20_000,
  );

  it('waits for the approval when the reply stops at one', async () => {
    const chat = new Conversation();
    const [a, b] = [chat.server('A'), chat.server('B')];
    const finish = chat.hold('pay');
    const reply = await a.stream('pay', { memory });
    const reading = readAll(reply);
    await chat.waitUntilAsked('A: pay');
    await b.queueMessage('later', target).accepted;
    finish();
    await reading;

    await pause(3_000);
    expect(chat.calls).toEqual(['A: pay']);
    await readAll(await b.approveToolCall({ runId: reply.runId, toolCallId: 'call-pay', memory }));
    await expect.poll(() => chat.calls.filter(call => call.endsWith('later')).length, SOON).toBe(1);
  }, 20_000);
});
