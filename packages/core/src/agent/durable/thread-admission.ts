/**
 * Thread admission: a durable start or resume makes itself the thread's signal run with the memory store's
 * `tryAdmitSignalRun`, gated by the run's memory fence, instead of taking the thread lease. It applies only where
 * {@link threadAdmissionStore} names a store; every other run keeps the thread lease.
 */
import type { MemoryStorage } from '../../storage/domains/memory/base';
import type { WorkflowRunState } from '../../workflows/types';
import { supportsRunFencing } from './execution-fence';

export type SignalRunAdmissionStore = MemoryStorage & Required<Pick<MemoryStorage, 'tryAdmitSignalRun'>>;

type AdmissionAnswer = SignalRunAdmissionStore | undefined;

/** `store`, when it admits signal runs for every process of a deployment and fences run writes. */
export async function admissionStoreOf(store: MemoryStorage | undefined): Promise<SignalRunAdmissionStore | undefined> {
  if (!store || typeof store.tryAdmitSignalRun !== 'function' || !store.pendingSignalsSharedAcrossProcesses) {
    return undefined;
  }
  return (await supportsRunFencing(store)) ? (store as SignalRunAdmissionStore) : undefined;
}

/**
 * The memory store that admits `agent`'s runs to their threads, as its execution engine answers (see
 * `AgentExecutionEngine.threadAdmissionStore`), or `undefined` for an object that is no agent. Every caller (the
 * thread runtime, preparation, abort and settlement) asks here, so they agree.
 */
export function threadAdmissionStore(agent: unknown): AdmissionAnswer | Promise<AdmissionAnswer> {
  const owner = agent as { __threadAdmissionStore?: () => AdmissionAnswer | Promise<AdmissionAnswer> } | undefined;
  return typeof owner?.__threadAdmissionStore === 'function' ? owner.__threadAdmissionStore() : undefined;
}

/**
 * `agent`'s `__admittedOrLeased` (see `AgentExecutionEngine.admittedOrLeased`), or `leased` for an object that is no
 * agent.
 */
export function admittedOrLeased<T>(
  agent: unknown,
  admitted: (store: SignalRunAdmissionStore) => T | Promise<T>,
  leased: () => T | Promise<T>,
): T | Promise<T> {
  const owner = agent as
    | {
        __admittedOrLeased?: <U>(
          admitted: (store: SignalRunAdmissionStore) => U | Promise<U>,
          leased: () => U | Promise<U>,
        ) => U | Promise<U>;
      }
    | undefined;
  return typeof owner?.__admittedOrLeased === 'function' ? owner.__admittedOrLeased(admitted, leased) : leased();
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
