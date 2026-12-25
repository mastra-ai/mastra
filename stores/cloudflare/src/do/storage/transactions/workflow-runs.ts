// Kept identical in stores/cloudflare-d1/src/storage/transactions and stores/cloudflare/src/do/storage/transactions.
import {
  assertWorkflowStepGuard,
  matchesExpectedWorkflowStatus,
  mergeWorkflowStepResult,
} from '@mastra/core/storage';
import type {
  UpdateWorkflowStateOptions,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState } from '@mastra/core/workflows';
import { read } from './plan';
import type { Row, Statement, TransactionBody, TransactionPlan } from './plan';

type AnyStepResult = StepResult<any, any, any, any>;

export interface RunKey {
  workflowName: string;
  runId: string;
}

export interface StepGuards {
  startGuard?: WorkflowStepStartGuard;
  completionGuard?: WorkflowStepCompletionGuard;
}

const THIS_RUN = 'workflow_name = ? AND run_id = ?';

/** `given`, with the stored metadata it doesn't override, marked so the step isn't continued from again. */
function continuedResult(stored: { metadata?: Record<string, any> } | undefined, given: AnyStepResult): AnyStepResult {
  return { ...given, metadata: { ...stored?.metadata, ...given.metadata, __continuationStarted: true } };
}

/** The predecessor a start guard marks as continued, while it is still the occurrence the guard names. */
function retiredPreviousStep(
  context: WorkflowRunState['context'],
  stepId: string,
  startGuard: WorkflowStepStartGuard | undefined,
): [string, AnyStepResult] | undefined {
  const previous = startGuard?.previousStep;
  if (!previous || previous.stepId === stepId) return undefined;
  const stored = (Object.hasOwn(context, previous.stepId) ? context[previous.stepId] : undefined) as
    | AnyStepResult
    | undefined;
  if (stored?.status !== 'success' || stored.metadata?.startedBy !== previous.eventId) return undefined;
  return [previous.stepId, continuedResult(stored, previous.result)];
}

function refused<T>(value: T): TransactionPlan<T> {
  return { result: () => value };
}

/** Transaction bodies for workflow runs, each stored as one snapshot row. */
export class WorkflowRunTransactions {
  constructor(private readonly tables: { snapshots: string }) {}

  #readSnapshot({ workflowName, runId }: RunKey): Statement {
    return {
      sql: `SELECT snapshot FROM ${this.tables.snapshots} WHERE ${THIS_RUN}`,
      params: [workflowName, runId],
    };
  }

  /** Replaces a snapshot, guarded on the text it was computed from. */
  #replaceSnapshot<T>(run: RunKey, previous: string, snapshot: WorkflowRunState, result: T): TransactionPlan<T> {
    const key = [run.workflowName, run.runId];
    return {
      guards: [
        { sql: `(SELECT snapshot FROM ${this.tables.snapshots} WHERE ${THIS_RUN}) = ?`, params: [...key, previous] },
      ],
      statements: [
        {
          sql: `UPDATE ${this.tables.snapshots} SET snapshot = ?, updatedAt = ? WHERE ${THIS_RUN}`,
          params: [JSON.stringify(snapshot), new Date().toISOString(), ...key],
        },
      ],
      result: () => result,
    };
  }

  *updateSnapshotResults({
    stepId,
    result,
    requestContext,
    state,
    startGuard,
    completionGuard,
    ...run
  }: RunKey &
    StepGuards & {
      stepId: string;
      result: AnyStepResult;
      requestContext: Record<string, any>;
      state?: Record<string, any>;
    }): TransactionBody<Record<string, AnyStepResult>> {
    const [[stored]] = (yield* read(this.#readSnapshot(run))) as [Row[]];
    if (!stored) {
      assertWorkflowStepGuard({ snapshot: null, stepId, startGuard, completionGuard });
      return refused({});
    }
    const previous = stored.snapshot as string;
    const snapshot: WorkflowRunState = JSON.parse(previous);
    assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
    if (completionGuard?.pruneOnly) {
      snapshot.context[stepId] = continuedResult(snapshot.context[stepId], result);
    } else {
      mergeWorkflowStepResult({ snapshot, stepId, result, requestContext, state });
    }
    const retired = retiredPreviousStep(snapshot.context, stepId, startGuard);
    if (retired) snapshot.context[retired[0]] = retired[1];
    return this.#replaceSnapshot(run, previous, snapshot, snapshot.context as Record<string, AnyStepResult>);
  }

  *updateSnapshotState(
    run: RunKey,
    { expectedStatus, ...patch }: UpdateWorkflowStateOptions,
  ): TransactionBody<WorkflowRunState | undefined> {
    const [[stored]] = (yield* read(this.#readSnapshot(run))) as [Row[]];
    if (!stored) return refused(undefined);
    const previous = stored.snapshot as string;
    const snapshot: WorkflowRunState | null = JSON.parse(previous);
    if (!snapshot?.context) throw new Error(`Snapshot not found for runId ${run.runId}`);
    if (!matchesExpectedWorkflowStatus(snapshot.status, expectedStatus)) return refused(undefined);
    const updated = { ...snapshot, ...patch } as WorkflowRunState;
    return this.#replaceSnapshot(run, previous, updated, updated);
  }
}
