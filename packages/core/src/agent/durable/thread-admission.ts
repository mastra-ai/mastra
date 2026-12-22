import type { MastraMemory } from '../../memory/memory';
import { RequestContext } from '../../request-context';
import type { MastraCompositeStore } from '../../storage/base';
import { hasInMemoryBacking, sameInMemoryBacking } from '../../storage/domains/inmemory-backing';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import { pendingSignalsStoreOf } from '../stored-signals';
import { supportsRunFencing } from './execution-fence';

export type SignalRunAdmissionStore = MemoryStorage & Required<Pick<MemoryStorage, 'tryAdmitSignalRun'>>;

/** `undefined` when the agent's runs use the thread lease. A promise until storage has answered. */
export type AdmissionAnswer = SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>;

/** The stored message a run starts with. `gone` is set when it was cancelled or another run took it first. */
export type StoredStartInput = { signal: { id: string }; gone?: boolean };

export type FoundStore = { store: SignalRunAdmissionStore; inProcess: boolean } | 'none';

// Kept per pair of storages, so that a swapped storage is looked up again.
const foundStores = new WeakMap<object, WeakMap<object, FoundStore | Promise<FoundStore>>>();

export function findAdmissionStore(
  mastraStorage: MastraCompositeStore,
  memoryStorage: MastraCompositeStore,
  resolveMemory: () => Promise<MastraMemory | undefined>,
): FoundStore | Promise<FoundStore> {
  const found = foundStores.get(mastraStorage) ?? new WeakMap<object, FoundStore | Promise<FoundStore>>();
  foundStores.set(mastraStorage, found);

  const known = found.get(memoryStorage);
  if (known) return known;

  const lookup = readAdmissionStore(mastraStorage, resolveMemory);
  found.set(memoryStorage, lookup);
  // The next run looks again after a failure.
  lookup.then(
    store => found.set(memoryStorage, store),
    () => found.delete(memoryStorage),
  );
  return lookup;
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
  const inProcess = hasInMemoryBacking(store);
  const shared = store.pendingSignalsSharedAcrossProcesses;
  const seesEveryHolder = inProcess ? !shared && sameInMemoryBacking(store, workflowsStore) : shared;
  if (!seesEveryHolder) return 'none';

  const fencesWrites = await supportsRunFencing(store);
  return fencesWrites ? { store: store as SignalRunAdmissionStore, inProcess } : 'none';
}

/** Needed only when the agent's `memory` is a function. `memory` keeps its result, so one lookup calls it once. */
export type AdmissionLookup = {
  requestContext?: RequestContext;
  memory?: MastraMemory | Promise<MastraMemory | undefined>;
};

export function runLookup(call: { requestContext?: RequestContext } | undefined): AdmissionLookup {
  return { requestContext: call?.requestContext ?? new RequestContext() };
}

export function threadAdmissionStore(agent: unknown, lookup?: AdmissionLookup): AdmissionAnswer {
  const owner = agent as { __threadAdmissionStore?: (lookup?: AdmissionLookup) => AdmissionAnswer } | undefined;
  return owner?.__threadAdmissionStore?.(lookup);
}

/** Calls `admitted` when a store gives the agent's runs their threads, else `leased`, also when the lookup fails. */
export function admittedOrLeased<T>(
  agent: unknown,
  admitted: (store: SignalRunAdmissionStore) => T | Promise<T>,
  leased: () => T | Promise<T>,
  lookup?: AdmissionLookup,
): T | Promise<T> {
  const store = threadAdmissionStore(agent, lookup);
  if (!(store instanceof Promise)) return store ? admitted(store) : leased();
  return store.then(
    found => (found ? admitted(found) : leased()),
    () => leased(),
  );
}
