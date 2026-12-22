/** Which way a durable agent holds a thread, and what its hold does until storage has answered. */
import { describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { CallMemory, LeaseThreadHold } from '../thread-hold';
import type { ThreadHoldOptions } from '../thread-hold';
import { AgentThreadStreamRuntime } from '../thread-stream-runtime';
import { agentThreadStreamKey } from '../thread-stream-topic';
import { DurableThreadHold } from './durable-thread-hold';
import { DefaultAgentExecutionEngine } from './execution-engine';
import type { AdmissionAnswer, SignalRunAdmissionStore } from './thread-admission';

const threadId = 'thread';

async function setup() {
  const storage = new InMemoryStore();
  const mastra = new Mastra({ storage, logger: false });
  const engine = new DefaultAgentExecutionEngine('agent', mastra);
  const agent = { id: 'agent', getMastraInstance: () => mastra } as unknown as ThreadHoldOptions['agent'];
  const store = (await storage.getStore('memory')) as SignalRunAdmissionStore;

  const hold = (findStore: () => AdmissionAnswer, resourceId: string | undefined = 'customer') =>
    engine.threadHold(
      {
        runtime: new AgentThreadStreamRuntime(),
        thread: {
          pubsub: new EventEmitterPubSub(),
          key: agentThreadStreamKey(resourceId, threadId),
          threadId,
          resourceId,
        },
        agent,
        memory: new CallMemory({ getMemory: async () => new MockMemory({ storage }) }, new RequestContext()),
      },
      findStore,
    );

  return { hold, store };
}

describe('how a durable agent holds a thread', () => {
  it('is known at once when the store is, and always the lease without a resource', async () => {
    const { hold, store } = await setup();

    expect(hold(() => store).usesLease).toBe(false);
    expect(hold(() => undefined)).toBeInstanceOf(LeaseThreadHold);

    const findStore = vi.fn(() => store);
    const engineHold = hold(findStore, '');
    expect(engineHold.usesLease).toBe(true);
    expect(findStore).not.toHaveBeenCalled();
  });

  it('can only be asked once storage has answered', async () => {
    const { hold, store } = await setup();
    const held = hold(async () => store);

    expect(held).toBeInstanceOf(DurableThreadHold);
    expect(() => held.usesLease).toThrow('Await `hold.settling` first');

    await held.settling;
    expect(held.settling).toBeUndefined();
    expect(held.usesLease).toBe(false);
  });

  it('is the lease after a failure, until storage answers', async () => {
    const { hold, store } = await setup();
    const findStore = vi.fn<() => Promise<SignalRunAdmissionStore>>(async () => store);
    findStore.mockRejectedValueOnce(new Error('storage unavailable'));
    const held = hold(findStore);

    await held.settling;
    expect(held.usesLease).toBe(true);

    expect(await held.reserve('run')).toEqual({ acquired: true, owner: 'run' });
    expect(held.usesLease).toBe(false);
    expect(findStore).toHaveBeenCalledTimes(2);
  });
});

describe('CallMemory', () => {
  it('calls a memory function once per call, and again after a failure', async () => {
    const memory = new MockMemory();
    const getMemory = vi.fn(async () => memory);
    getMemory.mockRejectedValueOnce(new Error('tenant database unavailable'));
    const callMemory = new CallMemory({ getMemory } as never, new RequestContext());

    await expect(Promise.all([callMemory.load(), callMemory.load()])).rejects.toThrow('tenant database unavailable');
    expect(getMemory).toHaveBeenCalledTimes(1);

    expect(await Promise.all([callMemory.load(), callMemory.load()])).toEqual([memory, memory]);
    expect(getMemory).toHaveBeenCalledTimes(2);
  });
});
