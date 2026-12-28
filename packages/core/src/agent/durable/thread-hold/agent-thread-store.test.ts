import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import type { MastraMemory } from '../../../memory/memory';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { InMemoryDB } from '../../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../../storage/domains/memory/inmemory';
import type { DynamicArgument } from '../../../types';
import { Agent } from '../../agent';
import { maySignalsBeStored } from '../../stored-signals';
import { CallMemory } from '../../thread-hold/call-memory';
import { agentThreadStreamKey } from '../../thread-stream-topic';
import { closeStoredSignalRun } from '../stored-signal-drain';

/** Storage whose memory store admits signal runs, as a shared database's adapter does. */
function admittingStorage() {
  const storage = new InMemoryStore();
  // Hides that it is in memory: an in-memory store never admits as a shared one, whatever it says.
  const memory = new InMemoryMemory({ db: new InMemoryDB() });
  Object.defineProperty(memory, '__inMemoryDb', { value: undefined });
  Object.defineProperty(storage.stores.workflows, '__inMemoryDb', { value: undefined });
  Object.defineProperty(memory, 'pendingSignalsSharedAcrossProcesses', { value: true });
  memory.tryAdmitSignalRun = async () => {
    throw new Error('admission itself is not exercised here');
  };
  storage.stores.memory = memory;
  return { storage, memory };
}

/** A model that answers every request with `text`. */
const answering = (text: string) =>
  new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });

/** A native durable agent on the default engine, registered with a Mastra on `storage`. */
function nativeAgent(memory: DynamicArgument<MastraMemory>, storage: InMemoryStore, pubsub?: EventEmitterPubSub) {
  const agent = new Agent({
    id: 'admitted',
    name: 'admitted',
    instructions: 'Answer.',
    model: 'openai/gpt-4o-mini',
    memory,
  });
  const mastra = new Mastra({
    durable: { executionEngine: 'default' },
    agents: { agent },
    storage,
    ...(pubsub ? { pubsub } : {}),
    logger: false,
  });
  return { agent: mastra.getAgent('agent'), mastra };
}

// The answers themselves (storage swaps, the in-memory rules, failed lookups) are proven in thread-rules.test.ts.
describe('what an agent does with the store of its threads', () => {
  // A fork is made for one request. Asking again would leave its first senders without an answer.
  it('a fork knows at once what its agent found out', async () => {
    const storage = new InMemoryStore();
    const { agent } = nativeAgent(new MockMemory({ storage }), storage);
    const store = await agent.__findThreadStore();

    expect(store).toBeDefined();
    expect(agent.__fork().__findThreadStore()).toBe(store);
  });

  it('a stop while the lookup fails reaches the run on the lease, and fails when the lease names none', async () => {
    const admitting = admittingStorage();
    const pubsub = new EventEmitterPubSub();
    const { agent } = nativeAgent(new MockMemory({ storage: admitting.storage }), admittingStorage().storage, pubsub);
    vi.spyOn(admitting.storage, 'getStore').mockRejectedValue(new Error('storage unavailable'));
    const target = { threadId: 'thread', resourceId: 'resource' };
    await expect(agent.__abortThreadStreamAcrossProcesses(target)).rejects.toThrow('storage unavailable');

    await pubsub.acquireLease(agentThreadStreamKey(target.resourceId, target.threadId), 'leased-run', 60_000);
    expect(await agent.__abortThreadStreamAcrossProcesses(target)).toBe(true);
  });

  // `maySignalsBeStored` reads only a settled answer, so it starts a lookup it never awaits.
  it('a failed lookup that only a non-waiting reader started is no unhandled rejection, and a waiting caller still gets it', async () => {
    const admitting = admittingStorage();
    const { agent } = nativeAgent(new MockMemory({ storage: admitting.storage }), admittingStorage().storage);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      vi.spyOn(admitting.storage, 'getStore').mockRejectedValueOnce(new Error('storage unavailable'));
      expect(maySignalsBeStored(agent)).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);

      vi.spyOn(admitting.storage, 'getStore').mockRejectedValueOnce(new Error('storage unavailable again'));
      expect(maySignalsBeStored(agent)).toBe(false);
      // The same lookup, still in flight.
      await expect(agent.__findThreadStore()).rejects.toThrow('storage unavailable again');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

// A memory function belongs to a request: a server that asks without one would get another tenant's memory, or an error.
describe('memory given as a function of the request context', () => {
  const tenant = () => new RequestContext([['tenant', 'acme']]);
  function perTenant(memory: MastraMemory) {
    const calls: unknown[] = [];
    const resolve = ({ requestContext }: { requestContext: RequestContext }) => {
      calls.push(requestContext.get('tenant'));
      if (requestContext.get('tenant') !== 'acme') throw new Error('memory needs a tenant');
      return memory;
    };
    return { calls, resolve };
  }

  it('is admitted by the store of the memory it returns, and never called without a request context', async () => {
    const admitting = admittingStorage();
    const { calls, resolve } = perTenant(new MockMemory({ storage: admitting.storage }));
    const { agent } = nativeAgent(resolve, admittingStorage().storage);

    const memory = new CallMemory(agent, tenant());
    expect(await agent.__findThreadStore(memory)).toBe(admitting.memory);
    // One caller asks many times (a subscription, a wait): its one resolution serves them all.
    expect(await agent.__findThreadStore(memory)).toBe(admitting.memory);
    expect(calls).toEqual(['acme']);

    await expect(agent.__findThreadStore()).rejects.toThrow('needs a request context');
    // It may store them: a sender waits for the run's answer rather than being told of a delivery nothing kept.
    expect(maySignalsBeStored(agent)).toBe(true);
    expect(calls).toEqual(['acme']);
  });

  it('is not called for a follower before it hears of a run, nor for a message that is dropped', async () => {
    const storage = new InMemoryStore();
    const { calls, resolve } = perTenant(new MockMemory({ storage }));
    const { agent } = nativeAgent(resolve, storage);
    const target = { threadId: 'thread', resourceId: 'resource' };

    const subscription = await agent.subscribeToThread({ ...target, requestContext: tenant() });
    const dropped = agent.sendSignal(
      { type: 'user', contents: 'hello' },
      {
        ...target,
        ifActive: { behavior: 'discard' },
        ifIdle: { behavior: 'discard', streamOptions: { requestContext: tenant() } },
      },
    );
    expect(await dropped.accepted).toEqual({ action: 'discard' });
    await new Promise(resolve => setImmediate(resolve));
    subscription.unsubscribe();

    expect(calls).toEqual([]);
  });

  it('is not called more often for a turn whose thread the store admits than for one that takes the lease', async () => {
    const callsOfATurn = async (memoryStorage: InMemoryStore, storage: InMemoryStore) => {
      const { calls, resolve } = perTenant(new MockMemory({ storage: memoryStorage }));
      const { agent } = nativeAgent(resolve, storage);
      agent.__updateModel({ model: answering('done') });
      const output = await agent.stream('hello', {
        memory: { thread: 'thread', resource: 'resource' },
        requestContext: tenant(),
      });
      expect((await output.getFullOutput()).text).toBe('done');
      return { calls: calls.length, admitted: !!(await agent.__findThreadStore(new CallMemory(agent, tenant()))) };
    };
    const shared = new InMemoryStore();
    const admitted = await callsOfATurn(shared, shared);
    const leased = await callsOfATurn(new InMemoryStore(), new InMemoryStore());

    expect([admitted.admitted, leased.admitted]).toEqual([true, false]);
    expect(admitted.calls).toBe(leased.calls);
  });
});

describe('a read-only run', () => {
  // Sent while the model call that then failed was open, so no model call of that run ever showed it.
  it('that fails before it reads a message sent to it leaves it for one more turn, without the thread lease', async () => {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const lease = vi.spyOn(pubsub, 'acquireLease');
    const transfer = vi.spyOn(pubsub, 'transferLease');
    const { agent } = nativeAgent(new MockMemory({ storage }), storage, pubsub);
    const target = { threadId: 'thread', resourceId: 'resource' };
    const prompts: string[] = [];
    let opened!: () => void;
    let fail!: () => void;
    const open = new Promise<void>(resolve => (opened = resolve));
    const failing = new Promise<void>(resolve => (fail = resolve));
    const answer = answering('done');
    agent.__updateModel({
      model: new MockLanguageModelV2({
        doStream: async options => {
          prompts.push(JSON.stringify(options.prompt));
          if (prompts.length > 1) return answer.doStream(options);
          opened();
          await failing;
          throw new Error('model down');
        },
      }),
    });

    const output = await agent.stream('hello', {
      memory: { thread: 'thread', resource: 'resource', options: { readOnly: true } },
      modelSettings: { maxRetries: 0 },
    });
    const drained = output.consumeStream();
    await open;
    await agent.sendSignal({ type: 'user', contents: 'NEVER_READ' }, target).accepted;
    fail();
    await drained;

    await vi.waitFor(() => expect(prompts.filter(prompt => prompt.includes('NEVER_READ'))).toHaveLength(1));
    const threadKey = [target.resourceId, target.threadId].join('\u0000');
    expect([...lease.mock.calls, ...transfer.mock.calls].filter(([key]) => key === threadKey)).toEqual([]);
  });
});

describe('the end of a run its memory store did not admit', () => {
  it('closes nothing and logs nothing for a run whose signals are not stored', async () => {
    const storage = new InMemoryStore();
    const { agent, mastra } = nativeAgent(new MockMemory({ storage }), storage);
    const warn = vi.spyOn(mastra.getLogger(), 'warn');
    agent.__updateModel({ model: answering('done') });

    const output = await agent.stream('hello', { memory: { thread: 'thread', resource: 'resource' } });
    expect((await output.getFullOutput()).text).toBe('done');
    expect(warn).not.toHaveBeenCalled();

    const closing = closeStoredSignalRun({
      mastra,
      runId: 'ended-run',
      input: { agentId: 'admitted', state: { threadId: 'thread', resourceId: 'resource' } },
      state: {},
    });

    expect(closing).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(warn).not.toHaveBeenCalled();
  });
});

// An abort that releases a parked run closes its stored signals. Only an agent whose runs may store them reads the
// run's snapshot or claims it for that; a process that never ran the run learns that from the admission answer.
describe('closing the stored signals of a parked run being aborted', () => {
  function workflowsCalls(storage: InMemoryStore) {
    const workflows = storage.stores.workflows!;
    return {
      reads: vi.spyOn(workflows, 'loadWorkflowSnapshot'),
      claims: vi.spyOn(workflows, 'claimRunOwnership'),
    };
  }

  it('reads and claims nothing for a default-engine agent its memory store does not admit', async () => {
    const storage = new InMemoryStore();
    // Memory on another in-memory store than Mastra's isn't admitted: its fences and pointers aren't the run claims'.
    const { agent } = nativeAgent(new MockMemory({ storage: new InMemoryStore() }), storage);
    const { reads, claims } = workflowsCalls(storage);

    expect(await agent.__closeParkedRunSignals('parked-run', { exclusiveOfResume: true })).not.toBe(false);
    expect(await agent.__closeParkedRunSignals('parked-run')).not.toBe(false);
    expect(await agent.__findThreadStore()).toBeUndefined();
    // Known now: answered without a promise, still reading nothing.
    expect(agent.__closeParkedRunSignals('parked-run', { exclusiveOfResume: true })).toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
    expect(claims).not.toHaveBeenCalled();
  });

  it('reads the run of an admitted agent in a process that has not resolved its admission yet', async () => {
    const admitting = admittingStorage();
    const { storage: mastraStorage } = admittingStorage();
    const { agent } = nativeAgent(new MockMemory({ storage: admitting.storage }), mastraStorage);
    const { reads } = workflowsCalls(mastraStorage);

    // No snapshot: the run stays open (`false`), but its snapshot was read.
    expect(await agent.__closeParkedRunSignals('parked-run')).toBe(false);
    expect(reads).toHaveBeenCalledWith(expect.objectContaining({ runId: 'parked-run' }));
  });
});
