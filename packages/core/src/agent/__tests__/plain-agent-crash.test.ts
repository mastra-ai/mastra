/** Messages to a plain agent after the server that ran a reply died. Nobody can go on with that reply. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestContext } from '../../request-context';
import type { Agent } from '../agent';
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
  return record!.leaseExpiresAt!.getTime();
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
    const claimEndsAt = await crashedReply(chat, 1_500);
    await pause(800);

    const startedAt = Date.now();
    expect(startedAt).toBeLessThan(claimEndsAt);
    if (method === 'stream') void agent.stream('hello', { memory }).then(readAll);
    else void agent.sendMessage('hello', target).accepted;
    await chat.waitUntilAsked('A: hello');

    expect(Date.now()).toBeGreaterThanOrEqual(claimEndsAt);
    // Without a look at the end of the claim, the next one would be 1500 ms after the start.
    expect(Date.now() - startedAt).toBeLessThan(1_450);
  });
});

describe('a server that waits to see whether a reply crashed', () => {
  it('does not ask again and again while storage cannot say who has the thread', async () => {
    const chat = new Conversation();
    const agent = chat.server('A');
    await crashedReply(chat, 300);
    await agent.sendMessage('hello', target).accepted;
    const store = chat.storage.stores.memory!;
    const read = vi.spyOn(store, 'getSignalRun').mockRejectedValue(new Error('database down'));

    await pause(3_000);
    expect(read.mock.calls.length).toBeLessThan(20);

    read.mockRestore();
    await chat.waitUntilAsked('A: hello');
  }, 20_000);

  it.each([true, false])(
    'answers when that reply parked until the next message: %s',
    async autoResume => {
      const chat = new Conversation();
      const agent = chat.server('A');
      await crashedReply(chat);
      await agent.queueMessage('hello', target).accepted;
      const suspendPayload = { toolCallSuspended: {}, toolName: 'city', __autoResumeSuspendedTools: autoResume };
      const step = { status: 'suspended', suspendPayload, payload: {}, startedAt: 1, suspendedAt: 2 };
      await chat.storage.stores.workflows!.persistWorkflowSnapshot({
        workflowName: 'agentic-loop',
        runId: 'dead-run',
        snapshot: { runId: 'dead-run', status: 'suspended', context: { step }, value: {} } as never,
      });

      await pause(4_000);

      expect(chat.calls).toEqual(autoResume ? ['A: hello'] : []);
    },
    20_000,
  );

  it.each(['Bob', undefined])(
    'answers a message with the request of who sent it, not of who sent one before: %s',
    async user => {
      const chat = new Conversation();
      const seen: unknown[] = [];
      const instructions = ({ requestContext }: { requestContext: RequestContext }) => {
        seen.push(requestContext.get('user'));
        return 'Answer.';
      };
      const agent = chat.server('A', { instructions });
      await crashedReply(chat);
      const as = (user: string) => ({
        ...target,
        ifIdle: { streamOptions: { requestContext: new RequestContext([['user', user]]) } },
      });
      await agent.sendMessage('from Ann', as('Ann')).accepted;
      // The reply read it before its server crashed.
      const store = chat.storage.stores.memory!;
      const [row] = await store.listPendingSignals({ threadId: target.threadId });
      await store.cancelPendingSignals({ threadId: target.threadId, ids: [row!.id] });
      await agent.sendMessage('from Bob', user ? as(user) : target).accepted;

      await chat.waitUntilAsked('A: from Bob');

      expect([...new Set(seen)]).toEqual([user]);
    },
  );
});

describe('the turn that answers after a crash runs as who sent the message it starts with', () => {
  const as = (user: string) => ({
    ...target,
    ifIdle: { streamOptions: { requestContext: new RequestContext([['user', user]]) } },
  });
  /** Each turn that `agent` starts, as "<message> as <user>". */
  function startsOf(agent: Agent<any, any, any>) {
    const stream = vi.spyOn(agent, 'stream');
    return () =>
      stream.mock.calls.map(([signal, options]) => {
        const user = (options as { requestContext?: RequestContext } | undefined)?.requestContext?.get('user');
        return `${(signal as unknown as { contents: string }).contents} as ${user}`;
      });
  }

  it.each([
    ['Ann', 'Bob'],
    ['Bob', 'Ann'],
  ])('when %s and then %s sent one on the same server', async (first, second) => {
    const chat = new Conversation();
    const agent = chat.server('A');
    const starts = startsOf(agent);
    await crashedReply(chat);

    await agent.sendMessage(`from ${first}`, as(first)).accepted;
    await agent.sendMessage(`from ${second}`, as(second)).accepted;

    await expect.poll(() => chat.prompts.join(), SOON).toContain(`from ${second}`);
    await expect.poll(() => chat.holder(), SOON).toBeNull();
    expect(starts()).toEqual([`from ${first} as ${first}`]);
  });

  it.each(['is there', 'is gone'] as const)('when the server of the first message %s', async fate => {
    const chat = new Conversation();
    const [b, c] = [chat.server('B'), chat.server('C')];
    const [startsOnB, startsOnC] = [startsOf(b), startsOf(c)];
    await crashedReply(chat);

    await b.sendMessage('from Ann', as('Ann')).accepted;
    await c.sendMessage('from Bob', as('Bob')).accepted;
    if (fate === 'is gone') await instances[0]!.shutdown();

    const answered = () => ['from Ann', 'from Bob'].every(text => chat.prompts.join().includes(text));
    await expect.poll(answered, SOON).toBe(true);
    await expect.poll(() => chat.holder(), SOON).toBeNull();
    for (const start of startsOnB()) expect(start).toBe('from Ann as Ann');
    for (const start of startsOnC()) expect(start).toBe('from Bob as Bob');
    expect(chat.calls).toHaveLength(1);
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
      const asked = chat.calls.map(call => call.replace(/^.: /, '')).filter(call => call.startsWith('from'));
      // The running reply reads sent messages together, queued ones each get a reply.
      expect(asked).toEqual(method === 'queueMessage' ? ['from b', 'from c'] : ['from c']);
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
