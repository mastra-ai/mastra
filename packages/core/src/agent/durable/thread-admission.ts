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
import { pendingSignalsStoreOf } from '../stored-signals';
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
  __admitsThreadRuns?: () => boolean;
  getMemory?: (options: { requestContext?: RequestContext }) => Promise<MastraMemory | undefined>;
  getMastraInstance?: () => Mastra | undefined;
};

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
 */
export async function threadAdmissionStore(agent: unknown): Promise<SignalRunAdmissionStore | undefined> {
  const owner = agent as AdmissionAgent | undefined;
  if (typeof owner?.__admitsThreadRuns !== 'function' || !owner.__admitsThreadRuns()) return undefined;
  if (typeof owner.getMemory !== 'function') return undefined;
  const workflowsStore = await owner.getMastraInstance?.()?.getStorage()?.getStore('workflows');
  if (!(await supportsFencing(workflowsStore))) return undefined;
  // The memory is a fixed instance, so it is the same without the request context.
  return admissionStoreOf(await pendingSignalsStoreOf(await owner.getMemory({})));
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

export type ThreadHolder = {
  runId: string;
  /** The run's claim holds an unexpired lease. */
  live: boolean;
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
