/**
 * Thread admission: a durable start or resume makes itself the thread's signal run with the memory store's
 * `tryAdmitSignalRun`, gated by the run's memory fence, instead of taking the thread lease. It applies only where
 * {@link threadAdmissionStore} names a store; every other run keeps the thread lease.
 */
import type { Mastra } from '../../mastra';
import type { MastraMemory } from '../../memory/memory';
import type { RequestContext } from '../../request-context';
import type { WorkflowsStorage } from '../../storage';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import type { WorkflowRunState } from '../../workflows/types';
import { memoryStorageOf, pendingSignalsStoreOf } from '../stored-signals';
import { DurableStepIds } from './constants';

/**
 * Per-call stream option: the stored row a follow-up run starts with. Set only by the thread runtime's end-of-run
 * check; caller inputs and in-process signals never carry it. It names the follow-up's run id, so a later run started
 * with the same options (an until-idle continuation) is not checked against it.
 */
export const STORED_FOLLOW_UP_INPUT = Symbol('mastra.storedFollowUpInput');
export type StoredFollowUpInput = { runId: string; id: string };

/** Id of the error a follow-up start throws, changing nothing, when its stored input is no longer on the thread. */
export const STALE_FOLLOW_UP_ERROR_ID = 'AGENT_STORED_FOLLOW_UP_INPUT_GONE';

export type SignalRunAdmissionStore = MemoryStorage & Required<Pick<MemoryStorage, 'tryAdmitSignalRun'>>;

/** What admission needs from an agent. Optional, so other agent-like objects are never admitted. */
type AdmissionAgent = {
  id?: string;
  __getExecutionEnginePolicy?: () => unknown;
  __getFixedMemory?: () => MastraMemory | undefined;
  getMemory?: (options: { requestContext?: RequestContext }) => Promise<MastraMemory | undefined>;
  getMastraInstance?: () => Mastra | undefined;
};

type AdmissionAnswer = SignalRunAdmissionStore | undefined;

/**
 * Answers of {@link threadAdmissionStore} by the storages they were read from: Mastra's storage, then the memory's.
 * `null` admits nothing; a promise is a resolution in flight, dropped if it rejects.
 */
const admissionAnswers = new WeakMap<
  object,
  WeakMap<object, SignalRunAdmissionStore | null | Promise<AdmissionAnswer>>
>();

async function supportsFencing(store: { supportsRunFencing?: () => boolean | Promise<boolean> } | undefined) {
  return typeof store?.supportsRunFencing === 'function' && (await store.supportsRunFencing());
}

/** `store`, when it admits signal runs for every process of a deployment and fences run writes. */
export async function admissionStoreOf(store: MemoryStorage | undefined): Promise<SignalRunAdmissionStore | undefined> {
  if (!store || typeof store.tryAdmitSignalRun !== 'function' || !store.pendingSignalsSharedAcrossProcesses) {
    return undefined;
  }
  return (await supportsFencing(store)) ? (store as SignalRunAdmissionStore) : undefined;
}

/**
 * The memory store that admits `agent`'s runs to their threads, or `undefined` when its runs take the thread lease.
 * Only a native durable agent (default or evented engine) registered with Mastra, whose memory is a fixed instance,
 * is admitted, and only when Mastra's workflows store claims runs with generations and the memory store implements
 * `tryAdmitSignalRun`, shares its signal rows across processes and fences run writes. Every process of a deployment
 * must configure the agent and its stores the same way. Read-only calls are never admitted, whatever this answers.
 *
 * Every caller (the thread runtime, preparation, abort and settlement) asks here, so they agree. The answer is kept
 * per pair of Mastra and memory storages, so a swapped storage is asked again. It is returned without a promise for
 * an agent that can't be admitted and once the answer for its storages settled: lease steps of runs that aren't
 * admitted keep the timing they had before admission. A storage failure rejects, is not kept, and is asked again.
 */
export function threadAdmissionStore(agent: unknown): AdmissionAnswer | Promise<AdmissionAnswer> {
  const owner = agent as AdmissionAgent | undefined;
  // Registration fixed the engine this reads, and reading it doesn't build the engine.
  if (typeof owner?.__getExecutionEnginePolicy !== 'function' || !owner.__getExecutionEnginePolicy()) return undefined;
  const memory = owner.__getFixedMemory?.();
  const mastraStorage = owner.getMastraInstance?.()?.getStorage();
  if (!memory || !mastraStorage || typeof owner.getMemory !== 'function') return undefined;
  // A memory without storage of its own reads Mastra's, which `getMemory` gives it.
  const memoryStorage = memory.hasOwnStorage ? memoryStorageOf(memory) : mastraStorage;
  if (!memoryStorage) return undefined;
  let answers = admissionAnswers.get(mastraStorage);
  if (!answers) admissionAnswers.set(mastraStorage, (answers = new WeakMap()));
  const known = answers.get(memoryStorage);
  if (known !== undefined) return known ?? undefined;
  const byMemory = answers;
  const resolution: Promise<AdmissionAnswer> = (async () => {
    const workflowsStore = await mastraStorage.getStore('workflows');
    if (!(await supportsFencing(workflowsStore))) return undefined;
    // The memory is a fixed instance, so it is the same without the request context.
    return admissionStoreOf(await pendingSignalsStoreOf(await owner.getMemory!({})));
  })().then(
    store => {
      byMemory.set(memoryStorage, store ?? null);
      return store;
    },
    error => {
      if (byMemory.get(memoryStorage) === resolution) byMemory.delete(memoryStorage);
      throw error;
    },
  );
  byMemory.set(memoryStorage, resolution);
  // A caller that only reads a settled answer (`maySignalsBeStored`) starts this without awaiting it; its failure
  // must not surface as an unhandled rejection. Callers that await it still get the rejection.
  resolution.catch(() => {});
  return resolution;
}

/** A run's saved loop snapshot, as its workflow run record stores it. */
export function parseRunSnapshot(record: { snapshot?: unknown } | null | undefined): WorkflowRunState | undefined {
  if (!record?.snapshot) return undefined;
  if (typeof record.snapshot !== 'string') return record.snapshot as WorkflowRunState;
  try {
    return JSON.parse(record.snapshot) as WorkflowRunState;
  } catch {
    return undefined;
  }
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

export type ThreadHolder = {
  runId: string;
  /** The run's claim holds an unexpired lease. */
  live: boolean;
  /** The execution that made the run's latest claim. */
  ownerId?: string;
  /** The run's saved snapshot is suspended. */
  parked: boolean;
  /** The run's saved input names `agent`: its loop row's, or, while that has none, its own execution row's. */
  sameAgent: boolean;
};

/**
 * The run `agent`'s admission store names as the thread's signal run, or `undefined` when the agent is not admitted,
 * the thread names no run, or the run's own stored record doesn't show it belongs to `resourceId` (and `threadId`,
 * when its input says). The run record is checked rather than the thread row, because a thread id deleted and created
 * again under another resource can name another resource's run between two reads. A run with no saved record yet is
 * `undefined` too. Storage errors reject.
 */
export async function readThreadHolder(
  agent: unknown,
  { threadId, resourceId }: { threadId: string; resourceId?: string },
): Promise<ThreadHolder | undefined> {
  if (!resourceId) return undefined;
  const store = await threadAdmissionStore(agent);
  if (!store) return undefined;
  const runId = await store.getSignalRun({ threadId });
  if (!runId) return undefined;
  const workflowsStore = await (agent as AdmissionAgent).getMastraInstance?.()?.getStorage()?.getStore('workflows');
  if (!workflowsStore) return undefined;
  const [record, ownership] = await Promise.all([
    workflowsStore.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP }),
    workflowsStore.getRunOwnership({ runId }),
  ]);
  if (!record) return undefined;
  const snapshot = parseRunSnapshot(record);
  const input = (snapshot?.context as Record<string, any> | undefined)?.input;
  const memoryInfo = input?.messageListState?.memoryInfo as { threadId?: string; resourceId?: string } | undefined;
  if ((record.resourceId ?? memoryInfo?.resourceId) !== resourceId) return undefined;
  if (memoryInfo?.resourceId !== undefined && memoryInfo.resourceId !== resourceId) return undefined;
  if (memoryInfo?.threadId !== undefined && memoryInfo.threadId !== threadId) return undefined;
  const agentId = input ? input.agentId : await executionAgentId(workflowsStore, { runId, threadId, resourceId });
  return {
    runId,
    live: ownership?.live === true,
    ownerId: ownership?.ownerId,
    parked: snapshot?.status === 'suspended',
    sameAgent: agentId !== undefined && agentId === (agent as AdmissionAgent).id,
  };
}

/**
 * The agent named by `runId`'s own execution row, for a run whose loop row has no input yet: a default durable run
 * with recovery off saves its loop row empty until it ends, while the iteration it runs under the same run id saves
 * its input. `undefined` unless that row is this run's, on `resourceId` and `threadId`.
 */
async function executionAgentId(
  workflowsStore: WorkflowsStorage,
  { runId, threadId, resourceId }: { runId: string; threadId: string; resourceId: string },
): Promise<string | undefined> {
  const record = await workflowsStore.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_EXECUTION });
  if (!record || record.resourceId !== resourceId) return undefined;
  const input = (parseRunSnapshot(record)?.context as Record<string, any> | undefined)?.input;
  if (input?.runId !== runId || input.state?.resourceId !== resourceId || input.state?.threadId !== threadId) {
    return undefined;
  }
  return typeof input.agentId === 'string' ? input.agentId : undefined;
}
