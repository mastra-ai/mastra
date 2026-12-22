/**
 * Thread admission: a durable start or resume makes itself the thread's signal run with the memory store's
 * `tryAdmitSignalRun`, gated by the run's memory fence, instead of taking the thread lease. It applies only where
 * {@link threadAdmissionStore} names a store; every other run keeps the thread lease.
 */
import type { MastraMemory } from '../../memory/memory';
import { RequestContext } from '../../request-context';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import { TERMINAL_WORKFLOW_RUN_STATUSES } from '../../workflows/constants';
import type { WorkflowRunState } from '../../workflows/types';
import { supportsRunFencing } from './execution-fence';

export type SignalRunAdmissionStore = MemoryStorage & Required<Pick<MemoryStorage, 'tryAdmitSignalRun'>>;

/** The store that admits an agent's runs, `undefined` when they take the lease; a promise while that is resolving. */
export type AdmissionAnswer = SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>;

/**
 * The stored message a follow-up starts with. Its admission takes the message's row; when the row no longer waits
 * (another run took it, or it was cancelled), the admission sets `gone` and refuses the run.
 */
export type StoredStartInput = { signal: { id: string }; gone?: boolean };

/** `store`, when it admits signal runs for every process of a deployment and fences run writes. */
export async function admissionStoreOf(store: MemoryStorage | undefined): Promise<SignalRunAdmissionStore | undefined> {
  if (!store || typeof store.tryAdmitSignalRun !== 'function' || !store.pendingSignalsSharedAcrossProcesses) {
    return undefined;
  }
  return (await supportsRunFencing(store)) ? (store as SignalRunAdmissionStore) : undefined;
}

/**
 * What a caller knows of the memory of an agent whose `memory` is a function; other agents ignore it. The function is
 * called with `requestContext`, and never without one: the lookup then fails. The memory it returned is kept here, so
 * a caller that asks again with the same lookup, even at the same time, does not call it again.
 */
export type AdmissionLookup = {
  requestContext?: RequestContext;
  memory?: MastraMemory | Promise<MastraMemory | undefined>;
};

/** The lookup of a call that starts a run, or may: without a request context the run gets an empty one. */
export const runLookup = (call: { requestContext?: RequestContext } | undefined): AdmissionLookup => ({
  requestContext: call?.requestContext ?? new RequestContext(),
});

/**
 * The memory store that admits `agent`'s runs to their threads, as its execution engine answers (see
 * `AgentExecutionEngine.threadAdmissionStore`), or `undefined` for an object that is no agent. The agent
 * gives its own code (preparation, resume and abort) the same answer, so they agree with the thread runtime.
 */
export function threadAdmissionStore(agent: unknown, lookup?: AdmissionLookup): AdmissionAnswer {
  const owner = agent as { __threadAdmissionStore?: (lookup?: AdmissionLookup) => AdmissionAnswer } | undefined;
  return typeof owner?.__threadAdmissionStore === 'function' ? owner.__threadAdmissionStore(lookup) : undefined;
}

/**
 * Decides between the two ways `agent`'s runs hold a thread: `admitted`, with the store that admits them, so they hold
 * no thread lease; `leased` otherwise, as for every run that takes the lease and for a lookup that fails. Runs without
 * waiting where {@link threadAdmissionStore} answers without a promise, as it does for plain agents.
 */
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

/**
 * The status a run's saved loop snapshot shows it ended with: its own status, or `failed` for a `running` snapshot
 * with a failed step, which fails the loop. A run whose terminal delivery was abandoned (evented) keeps such a
 * snapshot: the step's failure was saved, the run's end never was. `undefined` for a run that has not ended.
 */
export function endedRunStatus(snapshot: WorkflowRunState): WorkflowRunState['status'] | undefined {
  if (snapshot.status !== 'running') {
    return TERMINAL_WORKFLOW_RUN_STATUSES.has(snapshot.status) ? snapshot.status : undefined;
  }
  const steps = Object.entries((snapshot.context ?? {}) as Record<string, { status?: string } | undefined>);
  return steps.some(([id, result]) => id !== 'input' && result?.status === 'failed') ? 'failed' : undefined;
}
