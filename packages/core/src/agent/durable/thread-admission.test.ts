import { describe, expect, it, vi } from 'vitest';
import { Mastra } from '../../mastra';
import type { MastraMemory } from '../../memory/memory';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../storage/domains/memory/inmemory';
import { Agent } from '../agent';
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
});
