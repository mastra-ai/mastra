import type { ActorSignal } from '../../auth/ee';
import type { RequestContext } from '../../di';
import { getErrorFromUnknown } from '../../error';
import type { SerializedError } from '../../error';
import type { PubSub } from '../../events/pubsub';
import { SpanType, createObservabilityContext, resolveObservabilityContext } from '../../observability';
import type { ObservabilityContext } from '../../observability';
import { WORKFLOW_RUN_STATUSES } from '../../storage/domains/workflows/run-statuses';
import { WORKFLOW_CANCELLED_SYMBOL } from '../constants';
import type { DefaultExecutionEngine } from '../default';
import { workflowChildTermination as workflowTermination } from '../execution-outcome';
import type { RunJournal } from '../run-journal';
import { createRunStorage } from '../run-storage';
import type {
  EntryExecutionResult,
  ExecutionContext,
  OutputWriter,
  RestartExecutionParams,
  SerializedStepFlowEntry,
  StepFailure,
  StepFlowEntry,
  StepResult,
  TimeTravelExecutionParams,
  WorkflowRunStatus,
  WorkflowRunState,
} from '../types';
import { getSingleStepEntryId, isSingleStepEntry } from '../utils';
import { getControlFlowIdentityAttributes, getControlFlowSpanName } from './control-flow';

function publishStepEvent(
  engine: DefaultExecutionEngine,
  pubsub: PubSub,
  ...args: Parameters<PubSub['publish']>
): Promise<void> {
  return engine.options.emitStepEvents === false ? Promise.resolve() : pubsub.publish(...args);
}

/**
 * After resuming a single step within a parallel or conditional block, check whether
 * all relevant branch steps are now complete and build the appropriate block-level result.
 *
 * For parallel blocks every step must complete; for conditional blocks only the steps
 * that were actually executed (have a non-`skipped` result in stepResults) are considered.
 */
function buildResumedBlockResult(
  entrySteps: StepFlowEntry[],
  stepResults: Record<string, StepResult<any, any, any, any>>,
  executionContext: ExecutionContext,
  opts?: { onlyExecutedSteps?: boolean },
): any {
  const stepsToCheck = opts?.onlyExecutedSteps
    ? entrySteps.filter(s => {
        if (!isSingleStepEntry(s)) return false;
        const status = stepResults[getSingleStepEntryId(s)]?.status;
        return status !== undefined && status !== 'skipped';
      })
    : entrySteps;

  const allComplete = stepsToCheck.every(s => {
    if (isSingleStepEntry(s)) {
      const r = stepResults[getSingleStepEntryId(s)];
      return r && r.status === 'success';
    }
    return true;
  });

  let result: any;
  if (allComplete) {
    result = {
      status: 'success',
      output: entrySteps.reduce((acc: Record<string, any>, s) => {
        if (isSingleStepEntry(s)) {
          const id = getSingleStepEntryId(s);
          const r = stepResults[id];
          if (r && r.status === 'success') {
            acc[id] = r.output;
          }
        }
        return acc;
      }, {}),
    };
  } else {
    // Check for failed steps before assuming suspended
    const failedStep = stepsToCheck.find(
      s => isSingleStepEntry(s) && stepResults[getSingleStepEntryId(s)]?.status === 'failed',
    );
    if (failedStep && isSingleStepEntry(failedStep)) {
      const failedResult = stepResults[getSingleStepEntryId(failedStep)] as StepFailure<any, any, any, any> | undefined;
      result = {
        status: 'failed',
        error: failedResult?.error ?? new Error('Workflow step failed after resume'),
        tripwire: failedResult?.tripwire,
      };
    } else {
      const stillSuspended = entrySteps.find(
        s => isSingleStepEntry(s) && stepResults[getSingleStepEntryId(s)]?.status === 'suspended',
      );
      const suspendData =
        stillSuspended && isSingleStepEntry(stillSuspended)
          ? stepResults[getSingleStepEntryId(stillSuspended)]?.suspendPayload
          : {};
      result = {
        status: 'suspended',
        payload: suspendData,
        suspendPayload: suspendData,
        suspendedAt: Date.now(),
      };
    }
  }

  if (result.status === 'suspended') {
    entrySteps.forEach((s, stepIndex) => {
      if (isSingleStepEntry(s) && stepResults[getSingleStepEntryId(s)]?.status === 'suspended') {
        executionContext.suspendedPaths[getSingleStepEntryId(s)] = [...executionContext.executionPath, stepIndex];
      }
    });
  }

  return result;
}

function getResumeStepPrevOutput({
  isResumedStep,
  stepId,
  stepResults,
  prevOutput,
}: {
  isResumedStep: boolean;
  stepId: string;
  stepResults: Record<string, StepResult<any, any, any, any>>;
  prevOutput: any;
}) {
  if (!isResumedStep) {
    return prevOutput;
  }

  const stepResult = stepResults[stepId];
  return stepResult && Object.prototype.hasOwnProperty.call(stepResult, 'payload') ? stepResult.payload : prevOutput;
}

export interface PersistStepUpdateParams {
  workflowId: string;
  runId: string;
  resourceId?: string;
  stepResults: Record<string, StepResult<any, any, any, any>>;
  serializedStepGraph: SerializedStepFlowEntry[];
  executionContext: ExecutionContext;
  workflowStatus: WorkflowRunStatus;
  result?: Record<string, any>;
  error?: SerializedError;
  requestContext: RequestContext;
  /**
   * Tracing context for span continuity during suspend/resume.
   * When provided, this will be persisted to the snapshot for use on resume.
   */
  tracingContext?: {
    traceId?: string;
    spanId?: string;
    parentSpanId?: string;
  };
  /**
   * Phase suffix appended to the durable operation ID to prevent duplicate
   * step IDs when persistStepUpdate is called multiple times for the same
   * execution path (e.g. 'start' before execution, 'entry-end' after).
   *
   * Every call site must pass a phase that is unique among the persists that
   * can run for one execution path in a single execution; otherwise replay
   * engines (Inngest) see duplicate step IDs. Optional only for backward
   * compatibility with external callers.
   */
  phase?: string;
  /**
   * Persist the `running` update even if the last persisted status was `suspended`.
   * Used when a resumed step starts, so its resume data survives a crash mid-step.
   */
  recordResumedStepStart?: boolean;
  /**
   * Persist a resumed parallel/conditional block's `running` completion even when the last persisted
   * status is still `suspended`. A payload-free resume of a nested run re-enters the parent block
   * while the parent's snapshot is left `suspended` on purpose; this flag is set only once the block
   * has completed successfully, so the completion checkpoint lands without the nested re-entry itself
   * flipping the parent back to `running`.
   */
  recordResumedEntryCompletion?: boolean;
  /**
   * Storage v2: set by a step's start write, which can be in flight together with the start writes
   * of other steps of a parallel or branch block. Only these steps' results are written, and no
   * other write in flight may name them. Unset, the write sends every change.
   */
  stepIds?: string[];
  /**
   * Storage v2: set by a running foreach's progress write. The foreach's result differs from the
   * one it last wrote only by these indices' `metadata.foreachProgress` entries, so the journal can
   * send just those (see `RunJournal.write`).
   */
  foreachItems?: { stepId: string; indices: readonly number[] };
  /**
   * Storage v2: the journal of the execution this write belongs to, set by the engine's own writes,
   * which aren't made from one of the execution's entries. Unset, the write uses the journal of the
   * execution it is made from (see `getRunJournal`).
   */
  journal?: RunJournal;
  /**
   * Storage v2: set by the engine's last write of an execution. When the run finished, this write
   * prunes it (see `DefaultExecutionEngine.prunesLastWrite`).
   */
  lastWrite?: boolean;
  /**
   * Storage v2: the step results as the persistence predicate must see them (evicted results as
   * stubs), captured by the engine before it hydrated `stepResults` for the last write's prune.
   * Unset, the predicate sees `stepResults`.
   */
  predicateStepResults?: Record<string, StepResult<any, any, any, any>>;
}

// Every status but `canceled`, so only a persisted cancellation rejects the write.
// Terminal statuses stay writable because restart and time travel re-run finished runs.
const NOT_CANCELED_STATUSES = WORKFLOW_RUN_STATUSES.filter(
  (status): status is Exclude<WorkflowRunStatus, 'canceled'> => status !== 'canceled',
);

export async function isWorkflowRunCanceled(
  engine: DefaultExecutionEngine,
  workflowId: string,
  runId: string,
  // During a step (including retries), the journal identifies the active run's storage version.
  storageVersion: 1 | 2 = engine.getRunJournal(runId) ? 2 : 1,
): Promise<boolean> {
  // These runs are never stored, so the read could only miss.
  if (engine.options?.localCancellationOnly) return false;
  try {
    const workflowsStore = await engine.mastra?.getStorage()?.getStore('workflows');
    if (!workflowsStore) return false;
    const run = { workflowName: workflowId, runId, storageVersion };
    const status = workflowsStore.supportsVersionedRunStatus?.()
      ? await workflowsStore.loadWorkflowRunStatus(run)
      : await createRunStorage({ ...run, getStore: async () => workflowsStore }).loadStatus();
    return status === 'canceled';
  } catch {
    return false;
  }
}

export async function persistStepUpdate(
  engine: DefaultExecutionEngine,
  params: PersistStepUpdateParams,
): Promise<void> {
  const {
    workflowId,
    runId,
    resourceId,
    stepResults,
    serializedStepGraph,
    executionContext,
    workflowStatus,
    result,
    error,
    requestContext,
    tracingContext,
    phase,
    recordResumedStepStart,
    recordResumedEntryCompletion,
    stepIds,
    foreachItems,
  } = params;

  const operationId = `workflow.${workflowId}.run.${runId}.path.${JSON.stringify(executionContext.executionPath)}.stepUpdate${phase ? `.${phase}` : ''}`;

  // A run-scoped override (e.g. the transient per-chunk runs of a workflow used as an
  // agent output processor, #19605) wins over the workflow-wide option and is always
  // evaluated durably because callers may provide an arbitrary predicate.
  const runPersistenceOverride = engine.getRunPersistenceOverride(runId);
  const persistencePredicate = runPersistenceOverride ?? engine.options?.shouldPersistSnapshot;
  const evaluateBeforeDurableOperation =
    engine.options?.evaluatePersistencePredicateBeforeDurableOperation && !runPersistenceOverride;

  const predicateStepResults = params.predicateStepResults ?? stepResults;
  if (
    evaluateBeforeDurableOperation &&
    !persistencePredicate?.({ stepResults: predicateStepResults, workflowStatus })
  ) {
    return;
  }

  const write = async () => {
    if (
      !evaluateBeforeDurableOperation &&
      !persistencePredicate?.({ stepResults: predicateStepResults, workflowStatus })
    ) {
      return;
    }

    // Guard: never overwrite a `suspended` / `paused` snapshot with a later
    // `running` update from the same run. During resume the loop transitions
    // suspended → running mid-execution, and any step-update write would
    // otherwise clobber the suspend record before the resume actually
    // completes. The engine tracks its own last-persisted status for this
    // run (process-local) so we don't need an extra storage read per step.
    if (workflowStatus === 'running' && !recordResumedStepStart && !recordResumedEntryCompletion) {
      const lastPersisted = engine.getLastPersistedStatus(runId);
      if (lastPersisted === 'suspended' || lastPersisted === 'paused') {
        return;
      }
    }

    const requestContextObj = engine.serializeRequestContext(requestContext);

    const snapshot: WorkflowRunState = {
      runId,
      parentWorkflow: executionContext.parentWorkflow,
      status: workflowStatus,
      value: executionContext.state,
      context: stepResults as any,
      activePaths: executionContext.executionPath,
      stepExecutionPath: executionContext.stepExecutionPath,
      // Copied because the run removes steps from it as they end, and a store may keep this object.
      activeStepsPath: { ...executionContext.activeStepsPath },
      serializedStepGraph,
      suspendedPaths: executionContext.suspendedPaths,
      waitingPaths: {},
      resumeLabels: executionContext.resumeLabels,
      result,
      error,
      requestContext: requestContextObj,
      timestamp: Date.now(),
      // Persist tracing context for span continuity on resume
      tracingContext,
    };

    // A run canceled from another process must not be overwritten. Storage v2 stores and v1 stores
    // that support it reject the write atomically; other v1 stores get a status read first.
    const guardCancellation = workflowStatus !== 'canceled' && engine.honorsStoredCancellation(runId);
    const journal = params.journal ?? engine.getRunJournal(runId);
    if (journal) {
      const prune =
        params.lastWrite && engine.prunesLastWrite(journal, workflowStatus) ? engine.options.pruneSnapshot : undefined;
      // The hook reads every result, so the evicted ones are loaded first. A pruned copy of a stub
      // isn't a stub, and writing it would replace the stored result with its summary.
      if (prune) await journal.hydrate(stepResults);
      const written = await journal.write({
        resourceId,
        snapshot: prune ? prune({ snapshot, workflowStatus }) : snapshot,
        stepIds,
        foreachItems,
        ...(guardCancellation ? { expectedStatus: NOT_CANCELED_STATUSES } : {}),
      });
      if (!written) {
        engine.setLastPersistedStatus(runId, 'canceled');
        return;
      }
    } else {
      const workflowsStore = await engine.mastra?.getStorage()?.getStore('workflows');
      const atomicGuard = guardCancellation && !!workflowsStore?.supportsGuardedSnapshotWrites?.();
      if (guardCancellation && !atomicGuard && (await isWorkflowRunCanceled(engine, workflowId, runId, 1))) {
        engine.setLastPersistedStatus(runId, 'canceled');
        return;
      }

      const written = await workflowsStore?.persistWorkflowSnapshot({
        workflowName: workflowId,
        runId,
        resourceId,
        snapshot: engine.options?.pruneSnapshot ? engine.options.pruneSnapshot({ snapshot, workflowStatus }) : snapshot,
        ...(atomicGuard ? { expectedStatus: NOT_CANCELED_STATUSES } : {}),
      });
      if (atomicGuard && written === false) {
        engine.setLastPersistedStatus(runId, 'canceled');
        return;
      }
    }
    engine.setLastPersistedStatus(runId, workflowStatus);
  };

  await engine.wrapDurableOperation(operationId, () =>
    // Engines that replay memoized durable operations (Inngest) record each write as its own
    // durable step, so only the in-process engine needs writes kept in call order.
    engine.requiresDurableContextSerialization() ? write() : engine.serializeSnapshotWrite(runId, write),
  );
}

export interface ExecuteEntryParams extends ObservabilityContext {
  workflowId: string;
  runId: string;
  resourceId?: string;
  entry: StepFlowEntry;
  prevStep: StepFlowEntry;
  serializedStepGraph: SerializedStepFlowEntry[];
  stepResults: Record<string, StepResult<any, any, any, any>>;
  restart?: RestartExecutionParams;
  timeTravel?: TimeTravelExecutionParams;
  resume?: {
    steps: string[];
    stepResults: Record<string, StepResult<any, any, any, any>>;
    resumePayload: any;
    resumePath: number[];
    forEachIndex?: number;
  };
  executionContext: ExecutionContext;
  pubsub: PubSub;
  abortController: AbortController;
  requestContext: RequestContext;
  actor?: ActorSignal;
  outputWriter?: OutputWriter;
  disableScorers?: boolean;
  perStep?: boolean;
}

export async function executeEntry(
  engine: DefaultExecutionEngine,
  params: ExecuteEntryParams,
): Promise<EntryExecutionResult> {
  const { entry, resume, executionContext, workflowId, runId } = params;
  if (!resume?.resumePath?.length || (entry.type !== 'parallel' && entry.type !== 'conditional'))
    return executeEntryBody(engine, params);

  // Resume selects the suspended branch directly; it does not re-evaluate conditions
  // or re-run completed branches. This invocation still owns a new block execution.
  const context = resolveObservabilityContext(params);
  const operationId = `workflow.${workflowId}.run.${runId}.${entry.type}.${executionContext.executionPath.join('-')}.resume.span`;
  const span = await engine.createChildSpan({
    parentSpan: context.tracingContext.currentSpan,
    operationId: `${operationId}.start`,
    options: {
      type: entry.type === 'parallel' ? SpanType.WORKFLOW_PARALLEL : SpanType.WORKFLOW_CONDITIONAL,
      name: getControlFlowSpanName(entry, `${entry.type}: resumed branch`),
      outcome: null,
      attributes: getControlFlowIdentityAttributes(entry),
      tracingPolicy: engine.options?.tracingPolicy,
    },
    executionContext,
  });
  try {
    const result = await executeEntryBody(engine, { ...params, ...createObservabilityContext({ currentSpan: span }) });
    const settled = result.result;
    const termination = workflowTermination(settled, params.abortController.signal);
    if (settled.status === 'failed')
      await engine.errorChildSpan({
        span,
        operationId: `${operationId}.error`,
        errorOptions: { ...termination, error: getErrorFromUnknown(settled.error) },
      });
    else await engine.endChildSpan({ span, operationId: `${operationId}.end`, endOptions: termination });
    return result;
  } catch (error) {
    await engine.errorChildSpan({
      span,
      operationId: `${operationId}.error`,
      errorOptions: { ...workflowTermination({ status: 'failed', error }), error: getErrorFromUnknown(error) },
    });
    throw error;
  }
}

async function executeEntryBody(
  engine: DefaultExecutionEngine,
  params: ExecuteEntryParams,
): Promise<EntryExecutionResult> {
  const {
    workflowId,
    runId,
    resourceId,
    entry: rawEntry,
    prevStep,
    serializedStepGraph,
    stepResults,
    restart,
    timeTravel,
    resume,
    executionContext,
    pubsub,
    abortController,
    requestContext,
    actor,
    outputWriter,
    disableScorers,
    perStep,
    ...rest
  } = params;
  const observabilityContext = resolveObservabilityContext(rest);

  const entry = rawEntry;

  const prevOutput = engine.getStepOutput(stepResults, prevStep);
  let execResults: any;
  let entryRequestContext: Record<string, any> | undefined;
  // Set by a resumed parallel/conditional block once it has completed successfully. The block's
  // `running` completion write may then land even though the last persisted status is still
  // `suspended` — e.g. a payload-free resume of a nested run re-enters the parent block while
  // leaving the parent snapshot `suspended` on purpose (issue #31873).
  let resumedEntryCompleted = false;

  if (isSingleStepEntry(entry)) {
    // The engine dispatches by step type: a plain `step` runs as-is, while the
    // declarative `agent` / `tool` / `mapping` variants each have their own
    // execute method that resolves and runs the step. Resume bookkeeping keys
    // off the entry id and is shared across all single-step kinds.
    const stepId = getSingleStepEntryId(entry);
    const isResumedStep = resume?.steps?.includes(stepId) ?? false;
    // On crash-restart the running snapshot preserved this step's own payload
    // (pruneRunningHistory exempts active steps), while terminal predecessors may
    // have had fields like messageListState pruned. Prefer the step's recorded
    // payload over the predecessor's pruned output. See #22636.
    const isRestartedActiveStep = Boolean(restart?.activeStepsPath?.[stepId]);
    if (!isResumedStep) {
      executionContext.stepExecutionPath?.push(stepId);
    }
    const stepPrevOutput = getResumeStepPrevOutput({
      isResumedStep: isResumedStep || isRestartedActiveStep,
      stepId,
      stepResults,
      prevOutput,
    });
    const singleStepParams = {
      workflowId,
      runId,
      resourceId,
      stepResults,
      executionContext,
      timeTravel,
      restart,
      resume,
      prevOutput: stepPrevOutput,
      ...observabilityContext,
      pubsub,
      abortController,
      requestContext,
      actor,
      outputWriter,
      disableScorers,
      serializedStepGraph,
      perStep,
    };
    const stepExecResult =
      entry.type === 'step'
        ? await engine.executeStep({ ...singleStepParams, step: entry.step })
        : entry.type === 'agent'
          ? await engine.executeAgent({ ...singleStepParams, entry })
          : entry.type === 'tool'
            ? await engine.executeTool({ ...singleStepParams, entry })
            : entry.type === 'classifier'
              ? await engine.executeClassifier({ ...singleStepParams, entry })
              : await engine.executeMapping({ ...singleStepParams, entry });

    // Extract result and apply context changes
    execResults = stepExecResult.result;
    engine.applyMutableContext(executionContext, stepExecResult.mutableContext);
    Object.assign(stepResults, stepExecResult.stepResults);
    entryRequestContext = stepExecResult.requestContext;
  } else if (resume?.resumePath?.length && entry.type === 'parallel') {
    const idx = resume.resumePath.shift();
    const resumedStepResult = await executeEntry(engine, {
      workflowId,
      runId,
      resourceId,
      entry: entry.steps[idx!]!,
      prevStep,
      serializedStepGraph,
      stepResults,
      resume,
      executionContext: {
        workflowId,
        runId,
        parentWorkflow: executionContext.parentWorkflow,
        executionPath: [...executionContext.executionPath, idx!],
        stepExecutionPath: executionContext.stepExecutionPath ? [...executionContext.stepExecutionPath] : undefined,
        suspendedPaths: executionContext.suspendedPaths,
        resumeLabels: executionContext.resumeLabels,
        retryConfig: executionContext.retryConfig,
        activeStepsPath: executionContext.activeStepsPath,
        state: executionContext.state,
      },
      ...observabilityContext,
      pubsub,
      abortController,
      requestContext,
      actor,
      outputWriter,
      disableScorers,
      perStep,
    });

    // Apply context changes from resumed step
    engine.applyMutableContext(executionContext, resumedStepResult.mutableContext);
    Object.assign(stepResults, resumedStepResult.stepResults);

    execResults = buildResumedBlockResult(entry.steps, stepResults, executionContext);

    // Keep the resumed step's context for the shared entry tail below. Returning the
    // block's result here used to skip that tail, so the resumed block never persisted
    // its own completion and a restart replayed it (issue #31873).
    entryRequestContext = resumedStepResult.requestContext;
    resumedEntryCompleted = execResults.status === 'success';
  } else if (entry.type === 'parallel') {
    execResults = await engine.executeParallel({
      workflowId,
      runId,
      resourceId,
      entry,
      prevStep,
      stepResults,
      serializedStepGraph,
      timeTravel,
      restart,
      resume,
      executionContext,
      ...observabilityContext,
      pubsub,
      abortController,
      requestContext,
      outputWriter,
      disableScorers,
      perStep,
    });
  } else if (resume?.resumePath?.length && entry.type === 'conditional') {
    // Resume-aware handling for conditional entries: skip condition re-evaluation
    // and go directly to the branch step identified by the resume path.
    // This mirrors the parallel resume handling above.
    const idx = resume.resumePath.shift();
    const branchStep = entry.steps[idx!]!;

    let branchResult: EntryExecutionResult;

    if (branchStep.type !== 'step' || engine.getRunJournal(runId)) {
      // Through executeEntry for nested block types (parallel, conditional, etc.). Storage v2 takes a
      // plain step this way too, like a resumed parallel branch, so its result is written when it ends.
      branchResult = await executeEntry(engine, {
        workflowId,
        runId,
        resourceId,
        entry: branchStep,
        prevStep,
        serializedStepGraph,
        stepResults,
        resume,
        executionContext: {
          workflowId,
          runId,
          parentWorkflow: executionContext.parentWorkflow,
          executionPath: [...executionContext.executionPath, idx!],
          stepExecutionPath: executionContext.stepExecutionPath ? [...executionContext.stepExecutionPath] : undefined,
          suspendedPaths: executionContext.suspendedPaths,
          resumeLabels: executionContext.resumeLabels,
          retryConfig: executionContext.retryConfig,
          activeStepsPath: executionContext.activeStepsPath,
          state: executionContext.state,
        },
        ...observabilityContext,
        pubsub,
        abortController,
        requestContext,
        actor,
        outputWriter,
        disableScorers,
        perStep,
      });
    } else {
      const resumePrevOutput = getResumeStepPrevOutput({
        isResumedStep: true,
        stepId: branchStep.step.id,
        stepResults,
        prevOutput,
      });

      branchResult = await engine.executeStep({
        workflowId,
        runId,
        resourceId,
        step: branchStep.step,
        prevOutput: resumePrevOutput,
        stepResults,
        serializedStepGraph,
        resume,
        restart,
        timeTravel,
        executionContext: {
          workflowId,
          runId,
          parentWorkflow: executionContext.parentWorkflow,
          executionPath: [...executionContext.executionPath, idx!],
          stepExecutionPath: executionContext.stepExecutionPath ? [...executionContext.stepExecutionPath] : undefined,
          suspendedPaths: executionContext.suspendedPaths,
          resumeLabels: executionContext.resumeLabels,
          retryConfig: executionContext.retryConfig,
          activeStepsPath: executionContext.activeStepsPath,
          state: executionContext.state,
        },
        ...observabilityContext,
        pubsub,
        abortController,
        requestContext,
        actor,
        outputWriter,
        disableScorers,
        perStep,
      });
    }

    // Apply context changes from resumed step
    engine.applyMutableContext(executionContext, branchResult.mutableContext);
    Object.assign(stepResults, branchResult.stepResults);

    // For conditionals, only check steps that were actually executed (have results).
    // Branches whose conditions were false during initial execution should be ignored.
    execResults = buildResumedBlockResult(entry.steps, stepResults, executionContext, { onlyExecutedSteps: true });

    // Same as the parallel resume branch above: fall through to the shared entry tail
    // so the resumed block persists its own completion (issue #31873).
    entryRequestContext = branchResult.requestContext;
    resumedEntryCompleted = execResults.status === 'success';
  } else if (entry.type === 'conditional') {
    execResults = await engine.executeConditional({
      workflowId,
      runId,
      resourceId,
      entry,
      prevOutput,
      stepResults,
      serializedStepGraph,
      timeTravel,
      restart,
      resume,
      executionContext,
      ...observabilityContext,
      pubsub,
      abortController,
      requestContext,
      actor,
      outputWriter,
      disableScorers,
      perStep,
    });
  } else if (entry.type === 'loop') {
    execResults = await engine.executeLoop({
      workflowId,
      runId,
      resourceId,
      entry,
      prevStep,
      prevOutput,
      stepResults,
      timeTravel,
      restart,
      resume,
      executionContext,
      ...observabilityContext,
      pubsub,
      abortController,
      requestContext,
      actor,
      outputWriter,
      disableScorers,
      serializedStepGraph,
      perStep,
    });
  } else if (entry.type === 'foreach') {
    const foreachStepId = getSingleStepEntryId(entry.step);
    const foreachPrevOutput = getResumeStepPrevOutput({
      isResumedStep: resume?.steps?.includes(foreachStepId) ?? false,
      stepId: foreachStepId,
      stepResults,
      prevOutput,
    });

    execResults = await engine.executeForeach({
      workflowId,
      runId,
      resourceId,
      entry,
      prevStep,
      prevOutput: foreachPrevOutput,
      stepResults,
      timeTravel,
      restart,
      resume,
      executionContext,
      ...observabilityContext,
      pubsub,
      abortController,
      requestContext,
      actor,
      outputWriter,
      disableScorers,
      serializedStepGraph,
      perStep,
    });
  } else if (entry.type === 'sleep') {
    executionContext.stepExecutionPath?.push(entry.id);
    const startedAt = Date.now();
    const sleepWaitingOperationId = `workflow.${workflowId}.run.${runId}.sleep.${entry.id}.waiting_ev`;
    await engine.wrapDurableOperation(sleepWaitingOperationId, async () => {
      await publishStepEvent(engine, pubsub, `workflow.events.v2.${runId}`, {
        type: 'watch',
        runId,
        data: {
          type: 'workflow-step-waiting',
          payload: {
            id: entry.id,
            payload: prevOutput,
            startedAt,
            status: 'waiting',
          },
        },
      });
    });
    stepResults[entry.id] = {
      status: 'waiting',
      payload: prevOutput,
      startedAt,
    };
    executionContext.activeStepsPath[entry.id] = executionContext.executionPath;
    await engine.persistStepUpdate({
      workflowId,
      runId,
      resourceId,
      serializedStepGraph,
      stepResults,
      executionContext,
      workflowStatus: 'waiting',
      requestContext,
      phase: 'sleep-waiting',
    });

    await engine.executeSleep({
      workflowId,
      runId,
      entry,
      prevStep,
      prevOutput,
      stepResults,
      serializedStepGraph,
      resume,
      executionContext,
      ...observabilityContext,
      pubsub,
      abortController,
      requestContext,
      outputWriter,
    });

    delete executionContext.activeStepsPath[entry.id];

    if (abortController?.signal?.aborted) {
      execResults = { status: 'canceled' };
    } else {
      await engine.persistStepUpdate({
        workflowId,
        runId,
        resourceId,
        serializedStepGraph,
        stepResults,
        executionContext,
        workflowStatus: 'running',
        requestContext,
        phase: 'sleep-end',
      });

      const endedAt = Date.now();
      const stepInfo = {
        payload: prevOutput,
        startedAt,
        endedAt,
      };

      execResults = { ...stepInfo, status: 'success', output: prevOutput };
      stepResults[entry.id] = { ...stepInfo, status: 'success', output: prevOutput };
      const sleepResultOperationId = `workflow.${workflowId}.run.${runId}.sleep.${entry.id}.result_ev`;
      await engine.wrapDurableOperation(sleepResultOperationId, async () => {
        await publishStepEvent(engine, pubsub, `workflow.events.v2.${runId}`, {
          type: 'watch',
          runId,
          data: {
            type: 'workflow-step-result',
            payload: {
              id: entry.id,
              endedAt,
              status: 'success',
              output: prevOutput,
            },
          },
        });

        await publishStepEvent(engine, pubsub, `workflow.events.v2.${runId}`, {
          type: 'watch',
          runId,
          data: {
            type: 'workflow-step-finish',
            payload: {
              id: entry.id,
              metadata: {},
            },
          },
        });
      });
    }
  } else if (entry.type === 'sleepUntil') {
    executionContext.stepExecutionPath?.push(entry.id);
    const startedAt = Date.now();
    const sleepUntilWaitingOperationId = `workflow.${workflowId}.run.${runId}.sleepUntil.${entry.id}.waiting_ev`;
    await engine.wrapDurableOperation(sleepUntilWaitingOperationId, async () => {
      await publishStepEvent(engine, pubsub, `workflow.events.v2.${runId}`, {
        type: 'watch',
        runId,
        data: {
          type: 'workflow-step-waiting',
          payload: {
            id: entry.id,
            payload: prevOutput,
            startedAt,
            status: 'waiting',
          },
        },
      });
    });

    stepResults[entry.id] = {
      status: 'waiting',
      payload: prevOutput,
      startedAt,
    };
    executionContext.activeStepsPath[entry.id] = executionContext.executionPath;

    await engine.persistStepUpdate({
      workflowId,
      runId,
      resourceId,
      serializedStepGraph,
      stepResults,
      executionContext,
      workflowStatus: 'waiting',
      requestContext,
      phase: 'sleep-until-waiting',
    });

    await engine.executeSleepUntil({
      workflowId,
      runId,
      entry,
      prevStep,
      prevOutput,
      stepResults,
      serializedStepGraph,
      resume,
      executionContext,
      ...observabilityContext,
      pubsub,
      abortController,
      requestContext,
      outputWriter,
    });

    delete executionContext.activeStepsPath[entry.id];

    if (abortController?.signal?.aborted) {
      execResults = { status: 'canceled' };
    } else {
      await engine.persistStepUpdate({
        workflowId,
        runId,
        resourceId,
        serializedStepGraph,
        stepResults,
        executionContext,
        workflowStatus: 'running',
        requestContext,
        phase: 'sleep-until-end',
      });

      const endedAt = Date.now();
      const stepInfo = {
        payload: prevOutput,
        startedAt,
        endedAt,
      };

      execResults = { ...stepInfo, status: 'success', output: prevOutput };
      stepResults[entry.id] = { ...stepInfo, status: 'success', output: prevOutput };

      const sleepUntilResultOperationId = `workflow.${workflowId}.run.${runId}.sleepUntil.${entry.id}.result_ev`;
      await engine.wrapDurableOperation(sleepUntilResultOperationId, async () => {
        await publishStepEvent(engine, pubsub, `workflow.events.v2.${runId}`, {
          type: 'watch',
          runId,
          data: {
            type: 'workflow-step-result',
            payload: {
              id: entry.id,
              endedAt,
              status: 'success',
              output: prevOutput,
            },
          },
        });

        await publishStepEvent(engine, pubsub, `workflow.events.v2.${runId}`, {
          type: 'watch',
          runId,
          data: {
            type: 'workflow-step-finish',
            payload: {
              id: entry.id,
              metadata: {},
            },
          },
        });
      });
    }
  }

  if (isSingleStepEntry(entry)) {
    stepResults[getSingleStepEntryId(entry)] = execResults;
  } else if (entry.type === 'loop' || entry.type === 'foreach') {
    stepResults[getSingleStepEntryId(entry.step)] = execResults;
  }

  if (abortController?.signal?.aborted) {
    execResults = {
      ...execResults,
      status: abortController.signal.reason === WORKFLOW_CANCELLED_SYMBOL ? 'canceled' : 'waiting',
    };
  }

  await engine.persistStepUpdate({
    workflowId,
    runId,
    resourceId,
    serializedStepGraph,
    stepResults,
    executionContext,
    workflowStatus: execResults.status === 'success' ? 'running' : execResults.status,
    requestContext,
    phase: 'entry-end',
    recordResumedEntryCompletion: resumedEntryCompleted && execResults.status === 'success',
  });

  if (execResults.status === 'canceled') {
    await publishStepEvent(engine, pubsub, `workflow.events.v2.${runId}`, {
      type: 'watch',
      runId,
      data: { type: 'workflow-canceled', payload: {} },
    });
  }

  return {
    result: execResults,
    stepResults,
    mutableContext: engine.buildMutableContext(executionContext),
    // Serialize requestContext only for engines that restore it from serialized
    // results (Inngest memoization). The default engine keeps the original
    // reference and never reads this field, so serializing here would be pure
    // per-entry overhead — RequestContext.toJSON() probes every stored value
    // with JSON.stringify.
    requestContext:
      entryRequestContext ??
      (engine.requiresDurableContextSerialization() ? engine.serializeRequestContext(requestContext) : undefined),
  };
}
