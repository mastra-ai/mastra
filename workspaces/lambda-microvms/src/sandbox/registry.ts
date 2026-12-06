/**
 * Where a logical sandbox id finds its MicroVM. Lambda MicroVMs gives a VM no name, so the sandbox records the VM's
 * id and endpoint under its own id, and every process that starts the same id finds the same VM.
 *
 *   storage    the app's Mastra storage (`storage` option): the record is kept in its `threadState` domain
 *   registry   any {@link MicrovmRegistry} (`registry` option), for a store Mastra's storage can't reach
 *   default    one process's memory ({@link InMemoryMicrovmRegistry})
 */
import { InMemoryThreadStateStorage } from '@mastra/core/storage';
import type { MastraCompositeStore, ThreadStateStorage } from '@mastra/core/storage';

/** What the registry keeps for a logical sandbox id. Neither field is a secret: reaching the VM takes an AWS token. */
export interface MicrovmRecord {
  microvmId: string;
  endpoint: string;
}

/**
 * Where logical ids map to VMs. Hosts that run Mastra in more than one process (or restart it) give a shared one; the
 * in-memory default only suits one long-lived process.
 */
export interface MicrovmRegistry {
  get(id: string): Promise<MicrovmRecord | undefined>;
  /** Record a new VM for `id`. Returns false when another process recorded one first (that one wins; this one is ended). */
  put(id: string, record: MicrovmRecord): Promise<boolean>;
  /** Forget `id`'s VM, only if it is still this one. */
  delete(id: string, microvmId: string): Promise<void>;
}

/** The default registry: one process's memory. */
export class InMemoryMicrovmRegistry implements MicrovmRegistry {
  #m = new Map<string, MicrovmRecord>();

  async get(id: string): Promise<MicrovmRecord | undefined> {
    return this.#m.get(id);
  }

  async put(id: string, record: MicrovmRecord): Promise<boolean> {
    if (this.#m.has(id)) return false;
    this.#m.set(id, record);
    return true;
  }

  async delete(id: string, microvmId: string): Promise<void> {
    if (this.#m.get(id)?.microvmId === microvmId) this.#m.delete(id);
  }
}

/** The `threadState` type under which a sandbox's VM is recorded; the sandbox id goes in the `threadId` slot. */
export const MICROVM_STATE_TYPE = 'lambda-microvm';

/**
 * A registry in Mastra storage: the record lives in the `threadState` domain, Mastra's generic per-key state, under
 * `type: 'lambda-microvm'`. It is shared by every process on the same database where the store persists that domain
 * (LibSQL and Postgres do). A store without the domain fails the first call; one whose domain is Mastra's in-memory
 * default works within this process only, and `onInMemory` is called once so the sandbox can say so.
 *
 * `threadState` has no insert-if-absent. Within a process, calls for the same id run one at a time, so `put` is exact.
 * Across processes, `put` writes and reads back, so of two processes that start the same id at once, the later one
 * sees the other's VM and ends its own. The sandbox reads the record again once its VM answers, which catches the
 * narrower case of two writes landing between each other's read and write.
 */
export class StorageMicrovmRegistry implements MicrovmRegistry {
  readonly #storage: MastraCompositeStore;
  readonly #onInMemory?: () => void;
  #store?: Promise<ThreadStateStorage>;
  /** The call under way for each id in this process: the next one for the same id waits for it. */
  readonly #queue = new Map<string, Promise<unknown>>();

  constructor(storage: MastraCompositeStore, options: { onInMemory?: () => void } = {}) {
    this.#storage = storage;
    this.#onInMemory = options.onInMemory;
  }

  async get(id: string): Promise<MicrovmRecord | undefined> {
    const store = await this.#state();
    return store.getState<MicrovmRecord>({ threadId: id, type: MICROVM_STATE_TYPE });
  }

  put(id: string, record: MicrovmRecord): Promise<boolean> {
    return this.#serial(id, async () => {
      const store = await this.#state();
      const key = { threadId: id, type: MICROVM_STATE_TYPE };
      if (await store.getState<MicrovmRecord>(key)) return false;
      await store.setState<MicrovmRecord>({ ...key, value: record });
      return (await store.getState<MicrovmRecord>(key))?.microvmId === record.microvmId;
    });
  }

  delete(id: string, microvmId: string): Promise<void> {
    return this.#serial(id, async () => {
      const store = await this.#state();
      const key = { threadId: id, type: MICROVM_STATE_TYPE };
      if ((await store.getState<MicrovmRecord>(key))?.microvmId === microvmId) await store.deleteState(key);
    });
  }

  /** The `threadState` domain, once the storage is initialized (idempotent, and a no-op when the app disabled it). */
  #state(): Promise<ThreadStateStorage> {
    this.#store ??= (async () => {
      await this.#storage.init();
      const store = await this.#storage.getStore('threadState');
      if (!store) {
        throw new Error(
          `LambdaMicrovmSandbox: storage ${this.#storage.id} has no threadState domain to record sandboxes' MicroVMs in. Use a store that has one (LibSQL, Postgres), or give the sandbox a registry.`,
        );
      }
      if (store instanceof InMemoryThreadStateStorage) this.#onInMemory?.();
      return store;
    })().catch(e => {
      this.#store = undefined;
      throw e;
    });
    return this.#store;
  }

  #serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.#queue.get(id) ?? Promise.resolve()).then(fn, fn);
    const settled = run.catch(() => {});
    this.#queue.set(id, settled);
    void settled.then(() => {
      if (this.#queue.get(id) === settled) this.#queue.delete(id);
    });
    return run;
  }
}

/** One registry per storage instance in this process, so sandboxes on the same storage share its per-id order. */
const storageRegistries = new WeakMap<MastraCompositeStore, StorageMicrovmRegistry>();

/** @internal The registry of every sandbox given this storage. */
export function registryForStorage(storage: MastraCompositeStore, onInMemory?: () => void): StorageMicrovmRegistry {
  let registry = storageRegistries.get(storage);
  if (!registry) {
    registry = new StorageMicrovmRegistry(storage, { onInMemory });
    storageRegistries.set(storage, registry);
  }
  return registry;
}
