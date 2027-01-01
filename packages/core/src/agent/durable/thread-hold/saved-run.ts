import { AGENTIC_LOOP_WORKFLOW_ID } from '../../../loop/loop-builder';
import type { WorkflowsStorage } from '../../../storage';
import { TERMINAL_WORKFLOW_RUN_STATUSES } from '../../../workflows/constants';
import type { WorkflowRunState } from '../../../workflows/types';
import { getSnapshotConsumedSignalIds } from '../../suspended-run-snapshot';
import { DurableStepIds } from '../constants';
import { ExecutionFence } from '../execution-fence';
import { readConsumedSignalIds, savedWorkflowState } from '../stored-signal-drain';
import type { DurableAgenticWorkflowInput } from '../types';

/** The run that holds a thread. `ended` means that it finished without giving the thread back. */
export type ThreadHolder = { runId: string; generation: number } & (
  | { status: 'live' | 'parked' | 'ended' | 'abandoned-before-checkpoint' }
  | { status: 'crashed'; agentId: string }
);

export async function loadThreadHolder(workflowsStore: WorkflowsStorage, runId: string): Promise<ThreadHolder> {
  // Not read together with the snapshot, which could then be older than the claim's release.
  const claim = await workflowsStore.getRunOwnership({ runId });
  const generation = claim?.generation ?? 0;
  if (claim?.live || ExecutionFence.isSurvivingHere(runId)) return { runId, generation, status: 'live' };

  // Most stopped holders wait for an approval, which the status alone tells.
  const savedStatus = await workflowsStore.loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
  if (savedStatus === 'suspended') return { runId, generation, status: 'parked' };

  const snapshot = await loadLoopSnapshot(workflowsStore, runId);
  const status = await loadStoppedStatus(workflowsStore, runId, snapshot);
  if (status !== 'crashed') return { runId, generation, status };

  return { runId, generation, status, agentId: savedRunInput(snapshot)!.agentId };
}

/** `snapshot` is the durable loop's. A run without one can be a plain agent's, which only saves that it is parked. */
export async function loadStoppedStatus(
  workflowsStore: WorkflowsStorage,
  runId: string,
  snapshot: WorkflowRunState | null,
): Promise<Exclude<ThreadHolder['status'], 'live'>> {
  if (snapshot) return stoppedStatus(snapshot);

  const plainStatus = await workflowsStore.loadWorkflowRunStatus({ workflowName: AGENTIC_LOOP_WORKFLOW_ID, runId });
  return plainStatus === 'suspended' ? 'parked' : 'abandoned-before-checkpoint';
}

function stoppedStatus(snapshot: WorkflowRunState): Exclude<ThreadHolder['status'], 'live'> {
  if (snapshot.status === 'suspended') return 'parked';
  if (TERMINAL_WORKFLOW_RUN_STATUSES.has(snapshot.status)) return 'ended';

  // An evented run can fail and lose the write of its end. Its failed step was saved before that.
  const { input, ...steps } = (snapshot.context ?? {}) as Record<string, { status?: string } | undefined>;
  const hasFailedStep = Object.values(steps).some(step => step?.status === 'failed');
  if (snapshot.status === 'running' && hasFailedStep) return 'ended';

  // The default engine saves no input when recovery is off.
  return input && isActiveSnapshot(snapshot) ? 'crashed' : 'abandoned-before-checkpoint';
}

export function loadLoopSnapshot(workflowsStore: WorkflowsStorage, runId: string): Promise<WorkflowRunState | null> {
  return workflowsStore.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
}

/** What a parked plain run had read. A run of a plain agent saves nothing else. */
export async function loadPlainConsumedSignalIds(workflowsStore: WorkflowsStorage, runId: string): Promise<string[]> {
  const snapshot = await workflowsStore.loadWorkflowSnapshot({ workflowName: AGENTIC_LOOP_WORKFLOW_ID, runId });
  return getSnapshotConsumedSignalIds(snapshot);
}

export function savedRunInput(snapshot: WorkflowRunState | null): DurableAgenticWorkflowInput | undefined {
  return snapshot?.context?.input as DurableAgenticWorkflowInput | undefined;
}

/**
 * Whether a run's snapshot counts as active for recovery: `running`, or `pending` and marked `startRequested`. A start
 * writes its run `pending` with that mark until a worker takes it; a run created and never started has none.
 */
export function isActiveSnapshot(snapshot: WorkflowRunState | null | undefined): boolean {
  return snapshot?.status === 'running' || (snapshot?.status === 'pending' && snapshot.startRequested === true);
}

/** Only evented iterations have a run id of their own. */
export function lastIterationRunId(loop: WorkflowRunState, runId: string): string {
  const nestedRunId = loop.context?.[DurableStepIds.AGENTIC_EXECUTION]?.metadata?.nestedRunId;
  return typeof nestedRunId === 'string' ? nestedRunId : runId;
}

/** The snapshot with a parked run's latest state: the iteration it parked in, or else the loop. */
export async function loadParkedSnapshot(
  workflowsStore: WorkflowsStorage,
  loop: WorkflowRunState,
): Promise<WorkflowRunState | undefined> {
  if (loop.status !== 'suspended' && loop.status !== 'canceled') return undefined;

  const suspended = Object.entries(loop.context as Record<string, any>).find(
    ([, step]) => step?.status === 'suspended' && step.suspendPayload?.__workflow_meta?.runId,
  );
  if (!suspended) return loop;

  const [workflowName, step] = suspended;
  const { runId } = step.suspendPayload.__workflow_meta;
  const iteration = await workflowsStore.loadWorkflowSnapshot({ workflowName, runId }).catch(() => null);
  return iteration ?? undefined;
}

/** `undefined` when the saved state can't tell which signals the run consumed. */
export async function loadConsumedSignalIds(
  workflowsStore: WorkflowsStorage,
  loop: WorkflowRunState,
): Promise<string[] | undefined> {
  if (!savedRunInput(loop)?.signalsStored) return [];

  if (loop.status === 'suspended' || loop.status === 'canceled') {
    const parked = await loadParkedSnapshot(workflowsStore, loop);
    return parked && readConsumedSignalIds(savedWorkflowState(parked));
  }

  // The loop and its last iteration each save the ids, and either can be the newer one.
  const runId = lastIterationRunId(loop, loop.runId);
  const iteration = runId
    ? await workflowsStore.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_EXECUTION, runId })
    : null;
  const states = [savedWorkflowState(loop), savedWorkflowState(iteration)].filter(state => state != null);
  if (states.length === 0) return undefined;

  return [...new Set(states.flatMap(state => readConsumedSignalIds(state)))];
}
