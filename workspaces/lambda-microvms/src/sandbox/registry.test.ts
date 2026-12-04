/**
 * The storage-backed registry against Mastra's own storage: InMemoryStore, and composites built from it. Two registry
 * instances over one store stand for two processes on one database.
 */
import { InMemoryStore, InMemoryThreadStateStorage, MastraCompositeStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryMicrovmRegistry, MICROVM_STATE_TYPE, registryForStorage, StorageMicrovmRegistry } from './registry';

const vm = (n: number) => ({ microvmId: `mvm-${n}`, endpoint: `https://mvm-${n}.example` });

/** A thread-state store whose reads and writes wait `ms` first, as a database round trip does. */
class SlowThreadState extends InMemoryThreadStateStorage {
  constructor(private readonly ms: number) {
    super();
  }
  override async getState<T>(args: { threadId: string; type: string }): Promise<T | undefined> {
    await new Promise(r => setTimeout(r, this.ms));
    return super.getState<T>(args);
  }
  override async setState<T>(args: { threadId: string; type: string; value: T }): Promise<void> {
    await new Promise(r => setTimeout(r, this.ms));
    return super.setState(args);
  }
}
const slowStore = (ms: number) =>
  new MastraCompositeStore({
    id: 'slow',
    default: new InMemoryStore(),
    domains: { threadState: new SlowThreadState(ms) },
  });

describe('StorageMicrovmRegistry', () => {
  it("records a sandbox's VM in the storage's threadState domain, keyed by the sandbox id", async () => {
    const storage = new InMemoryStore();
    const registry = new StorageMicrovmRegistry(storage);
    expect(await registry.put('sandbox-1', vm(1))).toBe(true);
    const state = await storage.getStore('threadState');
    expect(await state!.getState({ threadId: 'sandbox-1', type: MICROVM_STATE_TYPE })).toEqual(vm(1));
    expect(await registry.get('sandbox-1')).toEqual(vm(1));
    expect(await registry.get('sandbox-2')).toBeUndefined();
  });

  it('keeps the first VM recorded for an id, and forgets an id only for its own VM', async () => {
    const registry = new StorageMicrovmRegistry(new InMemoryStore());
    await registry.put('sandbox-1', vm(1));
    expect(await registry.put('sandbox-1', vm(2))).toBe(false);
    await registry.delete('sandbox-1', 'mvm-2');
    expect(await registry.get('sandbox-1')).toEqual(vm(1));
    await registry.delete('sandbox-1', 'mvm-1');
    expect(await registry.get('sandbox-1')).toBeUndefined();
    expect(await registry.put('sandbox-1', vm(2))).toBe(true);
  });

  it('is found by another process on the same storage', async () => {
    const storage = new InMemoryStore();
    await new StorageMicrovmRegistry(storage).put('sandbox-1', vm(1));
    expect(await new StorageMicrovmRegistry(storage).get('sandbox-1')).toEqual(vm(1));
  });

  it('gives one of two processes starting the same id at once the record, and tells the other it lost', async () => {
    const storage = slowStore(5);
    const [a, b] = [new StorageMicrovmRegistry(storage), new StorageMicrovmRegistry(storage)];
    const won = await Promise.all([a.put('sandbox-1', vm(1)), b.put('sandbox-1', vm(2))]);
    expect(won.filter(Boolean)).toHaveLength(1);
    expect((await a.get('sandbox-1'))?.microvmId).toBe(won[0] ? 'mvm-1' : 'mvm-2');
  });

  it('runs calls for the same id in this process one at a time, so only the first put wins', async () => {
    const registry = new StorageMicrovmRegistry(slowStore(5));
    const won = await Promise.all([1, 2, 3].map(n => registry.put('sandbox-1', vm(n))));
    expect(won).toEqual([true, false, false]);
    expect(await registry.get('sandbox-1')).toEqual(vm(1));
    // A delete queued behind a put sees that put's record.
    const [, , kept] = await Promise.all([
      registry.delete('sandbox-1', 'mvm-1'),
      registry.put('sandbox-1', vm(4)),
      registry.delete('sandbox-1', 'mvm-1'),
    ]);
    expect(kept).toBeUndefined();
    expect(await registry.get('sandbox-1')).toEqual(vm(4));
  });

  it('keeps going after a failed call for the same id', async () => {
    const storage = new InMemoryStore();
    const state = (await storage.getStore('threadState'))!;
    const registry = new StorageMicrovmRegistry(storage);
    vi.spyOn(state, 'setState').mockRejectedValueOnce(new Error('database down'));
    await expect(registry.put('sandbox-1', vm(1))).rejects.toThrow('database down');
    expect(await registry.put('sandbox-1', vm(2))).toBe(true);
  });

  it('initializes the storage before its first call', async () => {
    const storage = new InMemoryStore();
    const init = vi.spyOn(storage, 'init');
    const registry = new StorageMicrovmRegistry(storage);
    await registry.get('sandbox-1');
    await registry.get('sandbox-2');
    expect(init).toHaveBeenCalledTimes(1);
  });

  it('fails with what to do when the storage has no threadState domain', async () => {
    const storage = new MastraCompositeStore({
      id: 'no-thread-state',
      default: new InMemoryStore(),
      domains: { threadState: false },
    });
    const registry = new StorageMicrovmRegistry(storage);
    await expect(registry.get('sandbox-1')).rejects.toThrow(/no-thread-state has no threadState domain.*registry/);
    await expect(registry.put('sandbox-1', vm(1))).rejects.toThrow(/no threadState domain/);
  });

  it('says once when the storage keeps threadState in memory, and not for a store of its own', async () => {
    const onInMemory = vi.fn();
    const registry = new StorageMicrovmRegistry(new InMemoryStore(), { onInMemory });
    await registry.get('sandbox-1');
    await registry.put('sandbox-1', vm(1));
    expect(onInMemory).toHaveBeenCalledTimes(1);

    // A store whose domain is not Mastra's in-memory class is taken as durable.
    const durable = vi.fn();
    const ownState = {
      init: async () => {},
      getState: async () => undefined,
      setState: async () => {},
      deleteState: async () => {},
    };
    const other = new MastraCompositeStore({
      id: 'other',
      default: new InMemoryStore(),
      domains: { threadState: ownState as never },
    });
    await new StorageMicrovmRegistry(other, { onInMemory: durable }).get('sandbox-1');
    expect(durable).not.toHaveBeenCalled();
  });

  it('is shared by every sandbox given the same storage in this process', () => {
    const storage = new InMemoryStore();
    expect(registryForStorage(storage)).toBe(registryForStorage(storage));
    expect(registryForStorage(storage)).not.toBe(registryForStorage(new InMemoryStore()));
  });
});

describe('InMemoryMicrovmRegistry', () => {
  it('keeps the first VM recorded for an id', async () => {
    const registry = new InMemoryMicrovmRegistry();
    expect(await registry.put('sandbox-1', vm(1))).toBe(true);
    expect(await registry.put('sandbox-1', vm(2))).toBe(false);
    expect(await registry.get('sandbox-1')).toEqual(vm(1));
  });
});
