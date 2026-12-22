/**
 * Thread admission: a durable start or resume makes itself the thread's signal run with the memory store's
 * `tryAdmitSignalRun`, gated by the run's memory fence, instead of taking the thread lease. It applies only where
 * {@link threadAdmissionStore} names a store; every other run keeps the thread lease.
 */
import type { MastraMemory } from '../../memory/memory';
import { RequestContext } from '../../request-context';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import type { WorkflowRunState } from '../../workflows/types';
import { supportsRunFencing } from './execution-fence';

export type SignalRunAdmissionStore = MemoryStorage & Required<Pick<MemoryStorage, 'tryAdmitSignalRun'>>;

type AdmissionAnswer = SignalRunAdmissionStore | undefined;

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
export function threadAdmissionStore(
  agent: unknown,
  lookup?: AdmissionLookup,
): AdmissionAnswer | Promise<AdmissionAnswer> {
  const owner = agent as
    | { __threadAdmissionStore?: (lookup?: AdmissionLookup) => AdmissionAnswer | Promise<AdmissionAnswer> }
    | undefined;
  return typeof owner?.__threadAdmissionStore === 'function' ? owner.__threadAdmissionStore(lookup) : undefined;
}

/**
 * `agent`'s `__admittedOrLeased` (see `AgentExecutionEngine.admittedOrLeased`), or `leased` for an object that is no
 * agent.
 */
export function admittedOrLeased<T>(
  agent: unknown,
  admitted: (store: SignalRunAdmissionStore) => T | Promise<T>,
  leased: () => T | Promise<T>,
  lookup?: AdmissionLookup,
): T | Promise<T> {
  const owner = agent as
    | {
        __admittedOrLeased?: <U>(
          admitted: (store: SignalRunAdmissionStore) => U | Promise<U>,
          leased: () => U | Promise<U>,
          lookup?: AdmissionLookup,
        ) => U | Promise<U>;
      }
    | undefined;
  return typeof owner?.__admittedOrLeased === 'function'
    ? owner.__admittedOrLeased(admitted, leased, lookup)
    : leased();
}

/**
 * The status a run's saved loop snapshot shows it ended with: its own status, or `failed` for a `running` snapshot
 * with a failed step, which fails the loop. A run whose terminal delivery was abandoned (evented) keeps such a
 * snapshot: the step's failure was saved, the run's end never was. `undefined` for a run that has not ended.
 */
export function endedRunStatus(snapshot: WorkflowRunState): WorkflowRunState['status'] | undefined {
  if (snapshot.status !== 'running') return ENDED_RUN_STATUSES.has(snapshot.status) ? snapshot.status : undefined;
  const steps = Object.entries((snapshot.context ?? {}) as Record<string, { status?: string } | undefined>);
  return steps.some(([id, result]) => id !== 'input' && result?.status === 'failed') ? 'failed' : undefined;
}

const ENDED_RUN_STATUSES = new Set<string>(['success', 'failed', 'canceled', 'tripwire', 'bailed']);
