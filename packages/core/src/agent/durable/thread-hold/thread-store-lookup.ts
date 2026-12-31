import type { PubSub } from '../../../events/pubsub';
import { reachesOtherProcesses } from '../../../events/reach';
import type { Mastra } from '../../../mastra';
import type { MastraMemory } from '../../../memory/memory';
import type { MastraCompositeStore } from '../../../storage/base';
import { InMemoryDB } from '../../../storage/domains/inmemory-db';
import type { MemoryStorage } from '../../../storage/domains/memory/base';
import type { Agent } from '../../agent';
import { memoryStorageOf, pendingSignalsStoreOf } from '../../stored-signals';
import { CallMemory } from '../../thread-hold/call-memory';
import { supportsRunFencing } from '../execution-fence';

export type SignalRunAdmissionStore = MemoryStorage & Required<Pick<MemoryStorage, 'tryAdmitSignalRun'>>;

/** `undefined` when storage can't hold the agent's threads. A promise until storage has answered. */
export type AdmissionAnswer = SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>;

/**
 * The stored message a run starts with. `gone` is set when it was cancelled or another run took it first, `deferred`
 * when it waits for the approval of the run on the thread.
 */
export type StoredStartInput = { signal: { id: string }; gone?: boolean; deferred?: boolean };

/** What an agent knows about where its threads are stored. */
export interface ThreadStoreSource {
  mastra: Mastra;
  /** The agent's memory when it is an instance. */
  fixedMemory: MastraMemory | undefined;
  hasMemoryFunction: boolean;
  callMemory: CallMemory;
  /** The agent's own buses, besides Mastra's. */
  buses: () => (PubSub | undefined)[];
}

type FoundStore = { store: SignalRunAdmissionStore; inProcess: boolean } | 'none';

/** Finds the memory store that holds an agent's threads. Remembers the answer for the last pair of storages. */
export class ThreadStoreLookup {
  #last?: {
    mastraStorage: MastraCompositeStore;
    memoryStorage: MastraCompositeStore;
    found: FoundStore | Promise<FoundStore>;
  };

  /** A promise only until storage has answered. It can be left unawaited. */
  find(source: ThreadStoreSource): AdmissionAnswer {
    const answer = source.hasMemoryFunction ? this.#findByFunction(source) : this.#findFor(source, source.fixedMemory);
    // Some callers never await it.
    if (answer instanceof Promise) answer.catch(() => {});

    return answer;
  }

  async #findByFunction(source: ThreadStoreSource): Promise<SignalRunAdmissionStore | undefined> {
    const { mastra, callMemory } = source;
    // Asked first: without run claims, the memory function must not be called at all.
    const workflowsStore = await mastra.getStorage()?.getStore('workflows');
    const claimsRuns = await supportsRunFencing(workflowsStore);
    if (!claimsRuns) return undefined;

    if (!callMemory.canLoad) throw new Error('Memory given as a function needs a request context');
    const memory = await callMemory.load();
    return this.#findFor(source, memory);
  }

  #findFor(source: ThreadStoreSource, memory: MastraMemory | undefined): AdmissionAnswer {
    const mastraStorage = source.mastra.getStorage();
    if (!memory || !mastraStorage) return undefined;

    const memoryStorage = memory.hasOwnStorage ? memoryStorageOf(memory) : mastraStorage;
    if (!memoryStorage) return undefined;

    const found = this.#read(mastraStorage, memoryStorage, () => source.callMemory.load());
    return found instanceof Promise ? found.then(store => usableStore(store, source)) : usableStore(found, source);
  }

  #read(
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

/** An in-memory store can't see a run that a bus carries to another process, so every bus must stay in this one. */
function usableStore(found: FoundStore, { mastra, buses }: ThreadStoreSource): SignalRunAdmissionStore | undefined {
  if (found === 'none') return undefined;
  if (!found.inProcess) return found.store;
  if (!mastra.pubsub || reachesOtherProcesses(mastra.pubsub)) return undefined;

  // Read at every call: an agent's pubsub can be set after it was registered.
  const leavesProcess = buses().some(bus => bus && reachesOtherProcesses(bus));
  return leavesProcess ? undefined : found.store;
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
  // Run claims are in the workflows store. A server that can't read them would take a working run for a dead one.
  const claimsAreShared = !isInMemory(workflowsStore);
  const seesEveryHolder = db ? !shared && db === inMemoryDbOf(workflowsStore) : shared && claimsAreShared;
  if (!seesEveryHolder) return 'none';

  const fencesWrites = await supportsRunFencing(store);
  return fencesWrites ? { store: store as SignalRunAdmissionStore, inProcess: db !== undefined } : 'none';
}

type MaybeInMemory = { __inMemoryDb?: unknown } | undefined;

/** `undefined` for a store that isn't in memory, or that comes from another copy of this package. */
function inMemoryDbOf(store: object | undefined): InMemoryDB | undefined {
  const db = (store as MaybeInMemory)?.__inMemoryDb;
  return db instanceof InMemoryDB ? db : undefined;
}

/** Also true for a store from another copy of this package. */
function isInMemory(store: object | undefined): boolean {
  return (store as MaybeInMemory)?.__inMemoryDb !== undefined;
}

type StoringAgent = { __findThreadStore?: (memory: CallMemory) => AdmissionAnswer };

/** Whether agent `agentId` holds its threads through storage. False for an agent that `viewer`'s server doesn't know. */
export async function agentUsesStorage(
  agentId: string | undefined,
  viewer: Agent<any, any, any, any>,
  memory: CallMemory,
): Promise<boolean> {
  const isViewer = agentId === undefined || agentId === viewer.id;
  const agent = isViewer ? viewer : findAgent(viewer, agentId);
  if (!agent) return false;

  // The viewer's memory must not answer for another agent.
  const agentMemory = isViewer ? memory : new CallMemory(agent, memory.requestContext);
  try {
    const store = await (agent as StoringAgent).__findThreadStore?.(agentMemory);
    return store !== undefined;
  } catch {
    return true;
  }
}

/** Whether the runs of the agent `agentId` take the legacy lease where storage can't hold a thread. */
export function agentTakesLease(agentId: string | undefined, viewer: Agent<any, any, any, any>): boolean {
  const isViewer = agentId === undefined || agentId === viewer.id;
  const agent = isViewer ? viewer : findAgent(viewer, agentId);
  return agent?.__takesThreadLease?.() ?? true;
}

function findAgent(viewer: Agent<any, any, any, any>, agentId: string): Agent<any, any, any, any> | undefined {
  try {
    return viewer.getMastraInstance?.()?.getAgentById(agentId);
  } catch {
    return undefined;
  }
}
