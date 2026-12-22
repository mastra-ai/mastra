import type { MastraMemory } from '../../memory/memory';
import type { MastraCompositeStore } from '../../storage/base';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import { pendingSignalsStoreOf } from '../stored-signals';
import { supportsRunFencing } from './execution-fence';

export type SignalRunAdmissionStore = MemoryStorage & Required<Pick<MemoryStorage, 'tryAdmitSignalRun'>>;

/** `undefined` when the agent's runs use the thread lease. A promise until storage has answered. */
export type AdmissionAnswer = SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>;

/** The stored message a run starts with. `gone` is set when it was cancelled or another run took it first. */
export type StoredStartInput = { signal: { id: string }; gone?: boolean };

export type FoundStore = { store: SignalRunAdmissionStore; inProcess: boolean } | 'none';

/** Remembers which store holds threads, for the last pair of storages it was asked about. */
export class ThreadStoreLookup {
  #last?: {
    mastraStorage: MastraCompositeStore;
    memoryStorage: MastraCompositeStore;
    found: FoundStore | Promise<FoundStore>;
  };

  find(
    mastraStorage: MastraCompositeStore,
    memoryStorage: MastraCompositeStore,
    resolveMemory: () => Promise<MastraMemory | undefined>,
  ): FoundStore | Promise<FoundStore> {
    // Either storage can be swapped, and a memory function can return another one for each call.
    const isSamePair = this.#last?.mastraStorage === mastraStorage && this.#last.memoryStorage === memoryStorage;
    if (this.#last && isSamePair) return this.#last.found;

    const reading = readAdmissionStore(mastraStorage, resolveMemory);
    const lookup = { mastraStorage, memoryStorage, found: reading as FoundStore | Promise<FoundStore> };
    this.#last = lookup;
    reading.then(
      found => {
        lookup.found = found;
      },
      () => {
        // The next run looks again after a failure.
        if (this.#last === lookup) this.#last = undefined;
      },
    );
    return reading;
  }
}

async function readAdmissionStore(
  mastraStorage: MastraCompositeStore,
  resolveMemory: () => Promise<MastraMemory | undefined>,
): Promise<FoundStore> {
  // Checked before the memory is resolved: without run claims, a memory that fails to resolve must not fail the run.
  const workflowsStore = await mastraStorage.getStore('workflows');
  const claimsRuns = await supportsRunFencing(workflowsStore);
  if (!claimsRuns) return 'none';

  const memory = await resolveMemory();
  const store = await pendingSignalsStoreOf(memory);
  if (typeof store?.tryAdmitSignalRun !== 'function') return 'none';

  // An in-memory store knows only the runs of its own database, even when it says that it is shared.
  const db = inMemoryDbOf(store);
  const shared = store.pendingSignalsSharedAcrossProcesses;
  const seesEveryHolder = db ? !shared && db === inMemoryDbOf(workflowsStore) : shared;
  if (!seesEveryHolder) return 'none';

  const fencesWrites = await supportsRunFencing(store);
  return fencesWrites ? { store: store as SignalRunAdmissionStore, inProcess: db !== undefined } : 'none';
}

/** `undefined` for a store that isn't in memory, or that comes from another copy of this package. */
function inMemoryDbOf(store: object | undefined): InMemoryDB | undefined {
  const db = (store as { __inMemoryDb?: unknown } | undefined)?.__inMemoryDb;
  return db instanceof InMemoryDB ? db : undefined;
}
