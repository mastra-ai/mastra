import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Mastra } from '../../mastra';
import type { MastraMemory } from '../../memory/memory';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../storage/domains/memory/inmemory';
import { Agent } from '../agent';
import { maySignalsBeStored } from '../stored-signals';
import { closeStoredSignalRun } from './stored-signal-drain';
import { threadAdmissionStore } from './thread-admission';

/** Storage whose memory store admits signal runs, as a shared database's adapter does. */
function admittingStorage() {
  const storage = new InMemoryStore();
  const memory = new InMemoryMemory({ db: new InMemoryDB() });
  Object.defineProperty(memory, 'pendingSignalsSharedAcrossProcesses', { value: true });
  memory.tryAdmitSignalRun = async () => {
    throw new Error('admission itself is not exercised here');
  };
  storage.stores.memory = memory;
  return { storage, memory };
}

/** A native durable agent on the default engine, registered with a Mastra on `storage`. */
function nativeAgent(memory: MastraMemory, storage: InMemoryStore) {
  const agent = new Agent({
    id: 'admitted',
    name: 'admitted',
    instructions: 'Answer.',
    model: 'openai/gpt-4o-mini',
    memory,
  });
  const mastra = new Mastra({ durable: { executionEngine: 'default' }, agents: { agent }, storage, logger: false });
  return { agent: mastra.getAgent('agent'), mastra };
}

// The thread runtime, preparation, abort and settlement all read this answer: one that outlived a storage swap would
// have some of them take the thread lease while others admit the same agent's runs.
describe('threadAdmissionStore', () => {
  it('answers again after the memory or Mastra storage is swapped', async () => {
    const admitting = admittingStorage();
    const memory = new MockMemory({ storage: admitting.storage });
    const { agent, mastra } = nativeAgent(memory, new InMemoryStore());

    expect(await threadAdmissionStore(agent)).toBe(admitting.memory);
    // Settled: answered without yielding, which keeps the lease timing of agents that aren't admitted.
    expect(threadAdmissionStore(agent)).toBe(admitting.memory);

    memory.setStorage(new InMemoryStore());
    expect(await threadAdmissionStore(agent)).toBeUndefined();

    memory.setStorage(admitting.storage);
    expect(await threadAdmissionStore(agent)).toBe(admitting.memory);

    const unfenced = new InMemoryStore();
    unfenced.stores.workflows!.supportsRunFencing = () => false;
    mastra.setStorage(unfenced);
    expect(await threadAdmissionStore(agent)).toBeUndefined();
  });

  it('keeps no failed answer', async () => {
    const admitting = admittingStorage();
    const { agent } = nativeAgent(new MockMemory({ storage: admitting.storage }), new InMemoryStore());
    vi.spyOn(admitting.storage, 'getStore').mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(threadAdmissionStore(agent)).rejects.toThrow('storage unavailable');
    expect(await threadAdmissionStore(agent)).toBe(admitting.memory);
  });

  it('a failed lookup leaves a thread abort to the lease', async () => {
    const admitting = admittingStorage();
    const { agent } = nativeAgent(new MockMemory({ storage: admitting.storage }), new InMemoryStore());
    vi.spyOn(admitting.storage, 'getStore').mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(
      agent.__abortThreadStreamAcrossProcesses({ threadId: 'thread', resourceId: 'resource' }),
    ).resolves.toBe(false);
  });

  // `maySignalsBeStored` reads only a settled answer, so it starts a lookup it never awaits.
  it('a failed lookup that only a non-waiting reader started is no unhandled rejection, and a waiting caller still gets it', async () => {
    const admitting = admittingStorage();
    const { agent } = nativeAgent(new MockMemory({ storage: admitting.storage }), new InMemoryStore());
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
      await expect(threadAdmissionStore(agent)).rejects.toThrow('storage unavailable again');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('the end of a run its memory store did not admit', () => {
  it('closes nothing and logs nothing for a run whose signals are not stored', async () => {
    const storage = new InMemoryStore();
    const { agent, mastra } = nativeAgent(new MockMemory({ storage }), storage);
    const warn = vi.spyOn(mastra.getLogger(), 'warn');
    agent.__updateModel({
      model: new MockLanguageModelV2({
        doStream: async () => ({
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'done' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        }),
      }),
    });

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
    const { agent } = nativeAgent(new MockMemory({ storage }), storage);
    const { reads, claims } = workflowsCalls(storage);

    expect(await agent.__closeParkedRunSignals('parked-run', { exclusiveOfResume: true })).not.toBe(false);
    expect(await agent.__closeParkedRunSignals('parked-run')).not.toBe(false);
    expect(await threadAdmissionStore(agent)).toBeUndefined();
    // Known now: answered without a promise, still reading nothing.
    expect(agent.__closeParkedRunSignals('parked-run', { exclusiveOfResume: true })).toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
    expect(claims).not.toHaveBeenCalled();
  });

  it('reads the run of an admitted agent in a process that has not resolved its admission yet', async () => {
    const admitting = admittingStorage();
    const mastraStorage = new InMemoryStore();
    const { agent } = nativeAgent(new MockMemory({ storage: admitting.storage }), mastraStorage);
    const { reads } = workflowsCalls(mastraStorage);

    // No snapshot: the run stays open (`false`), but its snapshot was read.
    expect(await agent.__closeParkedRunSignals('parked-run')).toBe(false);
    expect(reads).toHaveBeenCalledWith(expect.objectContaining({ runId: 'parked-run' }));
  });
});
