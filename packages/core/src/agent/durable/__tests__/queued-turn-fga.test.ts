/**
 * With FGA, every turn needs a signed-in user, whose login is never stored. A queued message's turn that starts on
 * another server looks its sender up again, so it runs with the access they have by then (#32782).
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

type User = {
  id: string;
  organizationId?: string;
  organizationMembershipId?: string;
  memberships?: Array<{ id?: string; organizationId: string }>;
};

const instances: Mastra[] = [];
afterEach(async () => {
  for (const mastra of instances.splice(0)) await mastra.shutdown().catch(() => {});
});

/** As the auth middleware of a server leaves it. */
function signedIn(user: User) {
  return new RequestContext<unknown>([
    ['mastra__user', user],
    ['user', user],
    ['mastra__authToken', `token of ${user.id}`],
  ]);
}

/** Two servers on one storage, with their own buses. `allowed` and `directory` can change while a message waits. */
async function deployment({ canLookUp = true } = {}) {
  const storage = new InMemoryStore();
  Object.defineProperty(storage.stores.memory, '__inMemoryDb', { value: undefined });
  Object.defineProperty(storage.stores.memory, 'pendingSignalsSharedAcrossProcesses', { value: true });
  Object.defineProperty(storage.stores.workflows, '__inMemoryDb', { value: undefined });

  const allowed = new Set(['alice', 'bob']);
  const directory = new Map<string, User>([
    ['alice', { id: 'alice' }],
    [
      'bob',
      {
        id: 'bob',
        memberships: [
          { id: 'in-acme', organizationId: 'acme' },
          { id: 'in-globex', organizationId: 'globex' },
        ],
      },
    ],
  ]);
  const turns: Array<{ user?: User; token?: unknown }> = [];
  const checked: Array<string | undefined> = [];
  let finishAlice!: () => void;
  const aliceMayFinish = new Promise<void>(resolve => (finishAlice = resolve));

  const startServer = () => {
    const agent = new Agent({
      id: 'support',
      name: 'support',
      instructions: 'Help.',
      inputProcessors: [
        {
          id: 'who',
          processInput: ({ messages, requestContext }) => {
            turns.push({
              user: requestContext?.get('user') as User | undefined,
              token: requestContext?.get('mastra__authToken'),
            });
            return messages;
          },
        },
      ],
      model: new MastraLanguageModelV2Mock({
        doStream: async () => {
          if (turns.length === 1) await aliceMayFinish;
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
      durable: { executionEngine: 'default' },
    });
    const check = async (user: User) => allowed.has(user.id);
    const fga = {
      check,
      // Goes by the resource, and by the membership of the login or else the first one, as WorkOS does.
      require: async (user: User, { context }: { context?: { resourceId?: string } }) => {
        checked.push(user.organizationMembershipId ?? user.memberships?.[0]?.id);
        if (context?.resourceId !== memory.resource) throw new Error(`no access to ${context?.resourceId}`);
        if (await check(user)) return;
        throw Object.assign(new Error(`${user.id} is denied`), { name: 'FGADeniedError' });
      },
      filterAccessible: async (_user: User, resources: unknown[]) => resources,
    };
    const auth = canLookUp ? { getUser: async (id: string) => directory.get(id) ?? null } : {};
    const mastra = new Mastra({
      logger: false,
      agents: { support: agent },
      storage,
      pubsub: new EventEmitterPubSub(),
      server: { auth: auth as never, fga: fga as never },
    });
    instances.push(mastra);
    return mastra.getAgent('support');
  };

  const [one, two] = [startServer(), startServer()];
  const alice = await one.stream('from alice', { memory, requestContext: signedIn({ id: 'alice' }) });
  const done = Promise.resolve(alice.consumeStream()).catch(() => {});
  await expect.poll(() => turns.length, { timeout: 10_000 }).toBe(1);
  const store = (await storage.getStore('memory'))!;
  return {
    one,
    two,
    allowed,
    directory,
    turns,
    checked,
    waiting: () => store.listPendingSignals({ threadId: memory.thread }),
    finishAlice: async () => {
      finishAlice();
      await done;
    },
  };
}

const from = (user: User) => ({ ...target, ifIdle: { streamOptions: { requestContext: signedIn(user) } } });

describe('a message queued with FGA on', () => {
  it('runs on another server as its sender, in the organization they were signed in to, without their token', async () => {
    const d = await deployment();
    const bob = { id: 'bob', organizationId: 'globex', organizationMembershipId: 'in-globex' };
    await d.two.queueMessage('from bob', from(bob)).accepted;
    expect(JSON.stringify(await d.waiting())).not.toContain('token of bob');
    await d.finishAlice();

    await expect.poll(() => d.turns.length, { timeout: 10_000 }).toBe(2);
    expect(d.turns[1]).toMatchObject({ user: { id: 'bob', organizationId: 'globex' } });
    expect(d.turns[1]!.token).toBeUndefined();
    // Bob is in acme too, and first. The access he has there is not what he sent the message with.
    expect(d.checked.at(-1)).toBe('in-globex');
    expect(d.checked).not.toContain('in-acme');
  }, 30_000);

  it.each(['the agent', 'the organization'])(
    'does not run when its sender lost access to %s while it waited',
    async lost => {
      const d = await deployment();
      await d.two.queueMessage('from bob', from({ id: 'bob', organizationId: 'globex' })).accepted;
      if (lost === 'the agent') d.allowed.delete('bob');
      else d.directory.set('bob', { id: 'bob', memberships: [{ organizationId: 'acme' }] });
      await d.finishAlice();
      await new Promise(resolve => setTimeout(resolve, 1_000));
      expect(d.turns).toHaveLength(1);
    },
    30_000,
  );

  it('does not hold up the message behind it when it is refused', async () => {
    const d = await deployment();
    d.allowed.add('carol');
    d.directory.set('carol', { id: 'carol' });
    await d.two.queueMessage('from bob', from({ id: 'bob', organizationId: 'globex' })).accepted;
    await d.two.queueMessage('from carol', from({ id: 'carol' })).accepted;
    d.allowed.delete('bob');
    await d.finishAlice();
    await expect.poll(() => d.turns.length, { timeout: 10_000 }).toBe(2);
    expect(d.turns[1]).toMatchObject({ user: { id: 'carol' } });
  }, 30_000);

  // Kept, it would run whenever its sender gets access back, long after they sent it.
  it('is removed when its sender lost access to the agent', async () => {
    const d = await deployment();
    await d.two.queueMessage('from bob', from({ id: 'bob', organizationId: 'globex' })).accepted;
    d.allowed.delete('bob');
    await d.finishAlice();
    await expect.poll(d.waiting, { timeout: 10_000 }).toEqual([]);
    expect(d.turns).toHaveLength(1);
  }, 30_000);

  it('is refused at once when its sender may not run the agent', async () => {
    const d = await deployment();
    for (const server of [d.one, d.two]) {
      await expect(server.queueMessage('from eve', from({ id: 'eve' })).accepted).rejects.toThrow('eve is denied');
    }
    expect(await d.waiting()).toEqual([]);
    await d.finishAlice();
  }, 30_000);

  it('is refused at once when it would run on a server that can not look its sender up', async () => {
    const d = await deployment({ canLookUp: false });
    await expect(d.two.queueMessage('from bob', from({ id: 'bob' })).accepted).rejects.toThrow(/getUser/);
    expect(await d.waiting()).toEqual([]);

    // The server of the running turn still has the login.
    await d.one.queueMessage('from bob', from({ id: 'bob' })).accepted;
    await d.finishAlice();
    await expect.poll(() => d.turns.length, { timeout: 10_000 }).toBe(2);
    expect(d.turns[1]).toMatchObject({ user: { id: 'bob' }, token: 'token of bob' });
  }, 30_000);
});
