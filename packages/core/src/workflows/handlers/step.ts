import type { ActorSignal } from '../../auth/ee';
import type { RequestContext } from '../../di';
import { MastraError, ErrorDomain, ErrorCategory, getErrorFromUnknown } from '../../error';
import type { MastraScorers } from '../../evals';
import { runScorer } from '../../evals/hooks';
import type { PubSub } from '../../events/pubsub';
import {
  EntityType,
  SpanType,
  wrapMastra,
  createObservabilityContext,
  resolveObservabilityContext,
} from '../../observability';
import type { ObservabilityContext, Span } from '../../observability';
import { getSpanErrorOrigin, setSpanErrorOrigin } from '../../observability/error-count';
import { executeWithContext } from '../../observability/utils';
import { ToolStream } from '../../tools/stream';
import type { DynamicArgument } from '../../types';
import { resolveDynamicArgument } from '../../utils/dynamic-argument';
import {
  HAND_BACK_STATE_SYMBOL,
  PARENT_STATE_SYMBOL,
  PUBSUB_SYMBOL,
  STREAM_FORMAT_SYMBOL,
  WORKFLOW_CANCELLED_SYMBOL,
} from '../constants';
import type { DefaultExecutionEngine } from '../default';
import { workflowChildTermination as workflowTermination } from '../execution-outcome';
import { buildStepResultAccessors } from '../run-journal';
import type { ParentStateLink } from '../run-journal';
import type { Step, SuspendOptions } from '../step';
import type {
  ExecutionContext,
  OutputWriter,
  RestartExecutionParams,
  SerializedStepFlowEntry,
  StepExecutionResult,
  StepResult,
  TimeTravelExecutionParams,
} from '../types';
import {
  applyStateDelta,
  validateStepInput,
  createDeprecationProxy,
  defineLazyWriter,
  defineStateAccessors,
  omitPriorCompletionFields,
  runCountDeprecationMessage,
  validateStepResumeData,
  validateStepSuspendData,
  validateStepStateData,
  validateStepRequestContext,
} from '../utils';
import { omitForeachProgress } from './foreach-progress';
import { nestedOccurrenceScope, scopeOperationId } from './operation-id';

export interface ExecuteStepParams extends ObservabilityContext {
  workflowId: string;
  runId: string;
  resourceId?: string;
  step: Step<string, any, any, any, any, any, any>;
  stepResults: Record<string, StepResult<any, any, any, any>>;
  executionContext: ExecutionContext;
  restart?: RestartExecutionParams;
  timeTravel?: TimeTravelExecutionParams;
  resume?: {
    steps: string[];
    resumePayload: any;
    label?: string;
    forEachIndex?: number;
  };
  prevOutput: any;
  pubsub: PubSub;
  abortController: AbortController;
  requestContext: RequestContext;
  actor?: ActorSignal;
  skipEmits?: boolean;
  outputWriter?: OutputWriter;
  disableScorers?: boolean;
  serializedStepGraph: SerializedStepFlowEntry[];
  iterationCount?: number;
  perStep?: boolean;
  /** Authored graph entry description to attach to the step span (e.g. mapping steps) */
  entryDescription?: string;
  /** Authored graph entry metadata to attach to the step span (e.g. mapping steps) */
  entryMetadata?: Record<string, any>;
}

export async function executeStep(
  engine: DefaultExecutionEngine,
  params: ExecuteStepParams,
): Promise<StepExecutionResult> {
  const {
    workflowId,
    runId,
    resourceId,
    step,
    stepResults,
    executionContext,
    restart,
    resume,
    timeTravel,
    prevOutput,
    pubsub,
    abortController,
    requestContext,
    actor,
    skipEmits: skipEmitsParam = false,
    outputWriter,
    disableScorers,
    serializedStepGraph,
    iterationCount,
    perStep,
    entryDescription,
    entryMetadata,
    ...rest
  } = params;
  const skipEmits = skipEmitsParam || engine.options.emitStepEvents === false;
  const observabilityContext = resolveObservabilityContext(rest);

  const journal = engine.getRunJournal(runId);

  const stepCallId = globalThis.crypto.randomUUID();
  const persistedNestedRunId =
    executionContext.foreachIndex !== undefined
      ? stepResults[step.id]?.suspendPayload?.__workflow_meta?.foreachOutput?.[executionContext.foreachIndex]?.metadata
          ?.nestedRunId
      : stepResults[step.id]?.suspendPayload?.__workflow_meta?.runId;
  // Foreach items get their own child run. Other nested workflows keep the parent's run id;
  // repeated occurrences (loop bodies) are told apart by the occurrence scope passed below.
  const nestedRunId =
    step.component === 'WORKFLOW' && executionContext.foreachIndex !== undefined
      ? (persistedNestedRunId ?? globalThis.crypto.randomUUID())
      : undefined;
  const occurrenceScope = step.component === 'WORKFLOW' ? nestedOccurrenceScope(step.id, executionContext) : undefined;

  const { inputData, validationError: inputValidationError } = await validateStepInput({
    prevOutput,
    step,
    validateInputs: engine.options?.validateInputs ?? true,
  });

  const { validationError: requestContextValidationError } = await validateStepRequestContext({
    requestContext,
    step,
    validateInputs: engine.options?.validateInputs ?? true,
  });

  // Combine validation errors - input validation takes precedence
  const validationError = inputValidationError || requestContextValidationError;

  const { resumeData: timeTravelResumeData, validationError: timeTravelResumeValidationError } =
    await validateStepResumeData({
      resumeData: timeTravel?.stepResults[step.id]?.status === 'suspended' ? timeTravel?.resumeData : undefined,
      step,
    });

  // The step this resume targets, whether or not it carried a payload (issue #31873).
  const isResumeTarget = resume?.steps[0] === step.id;

  let resumeDataToUse: unknown;
  if (timeTravelResumeData !== undefined && !timeTravelResumeValidationError) {
    resumeDataToUse = timeTravelResumeData;
  } else if (timeTravelResumeData !== undefined && timeTravelResumeValidationError) {
    engine.getLogger().warn('Time travel resume data validation failed', {
      stepId: step.id,
      error: timeTravelResumeValidationError.message,
    });
  } else if (isResumeTarget) {
    resumeDataToUse = resume?.resumePayload;
  } else if (restart?.activeStepsPath?.[step.id] && stepResults[step.id]?.status === 'running') {
    // A resumed step that was in flight when the process died re-runs with its original resume data.
    resumeDataToUse = (stepResults[step.id] as { resumePayload?: unknown }).resumePayload;
  }

  const priorStatus = stepResults[step.id]?.status;
  const hasResumeData = resumeDataToUse !== undefined;
  const isForeachIteration = executionContext.foreachIndex !== undefined;

  // A resume with no `resumeData` (e.g. `run.resume({ step })`) still records its start so a
  // crash/restart resumes from it instead of replaying the suspension (issue #31873). During a
  // `restart()` the original `resume` object is gone, so the same call shape is recognized from
  // the persisted evidence: the resumed step is in flight (`running`) and kept its `suspendPayload`.
  // A nested workflow step is excluded: its parent re-enters it to continue a run whose nested
  // child was resumed, the nested run holds the parent's lease until it finishes, and recording
  // that re-entry would flip the parent's persisted status to `running` before the hand-back.
  const isPayloadFreeResumeTarget =
    step.component !== 'WORKFLOW' &&
    !isForeachIteration &&
    (isResumeTarget ||
      (restart?.activeStepsPath?.[step.id] !== undefined &&
        priorStatus === 'running' &&
        stepResults[step.id]?.suspendPayload !== undefined));

  // Whether this start write may overwrite the stored `suspended` snapshot with `running`.
  // A foreach iteration keeps the existing per-iteration handling, so the exception never applies
  // there (a resume carrying data still must not overwrite the suspended step record early).
  const recordResumedStepStartException = (hasResumeData || isPayloadFreeResumeTarget) && !isForeachIteration;

  // Extract suspend data if this step was previously suspended. A payload-free resume of a
  // step stored as `running` must keep reading its `suspendPayload`, exactly as a resume with
  // data does, so a restart after another crash still restores the original suspend data.
  let suspendDataToUse =
    priorStatus === 'suspended' || (priorStatus === 'running' && (hasResumeData || isPayloadFreeResumeTarget))
      ? stepResults[step.id]?.suspendPayload
      : undefined;

  // A suspended foreach step's step-level suspendPayload only carries the FIRST suspended
  // iteration's payload. When resuming a specific iteration, use that iteration's own payload
  // from `__workflow_meta.foreachOutput` so parallel suspensions don't read a sibling's data
  // (e.g. another tool call's suspended run id).
  const foreachIndex = executionContext.foreachIndex;
  let nestedIterationSuspendPayload: Record<string, any> | undefined;
  if (suspendDataToUse && foreachIndex !== undefined) {
    const iterationResult = suspendDataToUse.__workflow_meta?.foreachOutput?.[foreachIndex];
    if (iterationResult?.status === 'suspended' && iterationResult.suspendPayload) {
      suspendDataToUse = iterationResult.suspendPayload;
      nestedIterationSuspendPayload = iterationResult.suspendPayload;
    }
  }

  // Filter out internal workflow metadata before exposing to step code
  if (suspendDataToUse && '__workflow_meta' in suspendDataToUse) {
    const { __workflow_meta, ...userSuspendData } = suspendDataToUse;
    suspendDataToUse = userSuspendData;
  }

  const startTime = hasResumeData ? undefined : Date.now();
  const resumeTime = hasResumeData ? Date.now() : undefined;

  const stepInfo = {
    // Drop prior completion/suspend fields so they cannot linger across re-entry
    // (e.g. suspendPayload/suspendedAt after resume, or startedAt > suspendedAt on loops).
    ...omitForeachProgress(omitPriorCompletionFields((stepResults[step.id] ?? {}) as Record<string, unknown>)),
    ...(hasResumeData ? { resumePayload: resumeDataToUse } : { payload: inputData, resumePayload: undefined }),
    // Keep the suspend payload while the resumed step runs so a restart after a crash still sees it.
    // A payload-free resume records its start too, so the payload has to stay on that record.
    ...((hasResumeData || isPayloadFreeResumeTarget) && stepResults[step.id]?.suspendPayload !== undefined
      ? { suspendPayload: stepResults[step.id]?.suspendPayload }
      : {}),
    ...(startTime ? { startedAt: startTime } : {}),
    ...(resumeTime ? { resumedAt: resumeTime } : {}),
    status: 'running',
    ...(iterationCount ? { metadata: { iterationCount } } : {}),
  };

  executionContext.activeStepsPath[step.id] = executionContext.executionPath;

  const stepSpan = await engine.createStepSpan({
    parentSpan: observabilityContext.tracingContext.currentSpan,
    stepId: step.id,
    operationId: scopeOperationId(`workflow.${workflowId}.run.${runId}.step.${step.id}.span.start`, executionContext),
    options: {
      name: `workflow step: '${step.id}'`,
      type: SpanType.WORKFLOW_STEP,
      outcome: null,
      entityType: EntityType.WORKFLOW_STEP,
      entityId: step.id,
      input: inputData,
      ...((entryDescription || entryMetadata) && {
        attributes: {
          ...(entryDescription ? { entryDescription } : {}),
          ...(entryMetadata ? { entryMetadata } : {}),
        },
      }),
      tracingPolicy: engine.options?.tracingPolicy,
      requestContext,
    },
    executionContext,
  });

  const operationId = scopeOperationId(
    `workflow.${workflowId}.run.${runId}.step.${step.id}.running_ev`,
    executionContext,
  );
  await engine.onStepExecutionStart({
    step,
    inputData,
    pubsub,
    executionContext,
    stepCallId,
    stepInfo,
    operationId,
    skipEmits,
  });

  // Foreach items do not write their own start snapshot when the foreach checkpoints its
  // progress: the foreach writes it once, throttled, instead of one growing full snapshot
  // per item (#26214). Engines that replay durable operations (Inngest) keep the write.
  const skipStartWrite = executionContext.foreachIndex !== undefined && !engine.requiresDurableContextSerialization();

  if (!skipStartWrite) {
    await engine.persistStepUpdate({
      workflowId,
      runId,
      resourceId,
      serializedStepGraph,
      stepResults: {
        ...stepResults,
        [step.id]: stepInfo,
      } as Record<string, StepResult<any, any, any, any>>,
      executionContext,
      workflowStatus: 'running',
      requestContext,
      phase: 'start',
      recordResumedStepStart: recordResumedStepStartException,
      // A foreach's iterations all run this step, so their writes would name the same step at the
      // same time. Its result is written when the foreach ends. A loop runs one iteration at a time
      // and can't be a parallel or branch arm, so nothing else of the run is in flight here: the
      // write is a boundary write and stores the state each iteration starts from, as v1 does.
      stepIds: executionContext.foreachIndex !== undefined ? [] : iterationCount !== undefined ? undefined : [step.id],
    });
  }

  // The store refused the start write because another process canceled the run.
  // Stop here so loop and foreach iterations don't keep running the step body.
  if (engine.honorsStoredCancellation(runId) && engine.getLastPersistedStatus(runId) === 'canceled') {
    abortController.abort(WORKFLOW_CANCELLED_SYMBOL);
    delete executionContext.activeStepsPath[step.id];
    await engine.endStepSpan({
      span: stepSpan,
      operationId: scopeOperationId(`workflow.${workflowId}.run.${runId}.step.${step.id}.span.end`, executionContext),
      endOptions: { ...workflowTermination({ status: 'canceled' }), attributes: { status: 'canceled' } },
    });
    const canceledResult = {
      ...omitPriorCompletionFields(stepInfo),
      status: 'canceled',
      endedAt: Date.now(),
    } as StepResult<any, any, any, any>;
    return {
      result: canceledResult,
      stepResults: { [step.id]: canceledResult },
      mutableContext: engine.buildMutableContext(executionContext),
      requestContext: engine.requiresDurableContextSerialization()
        ? engine.serializeRequestContext(requestContext)
        : undefined,
    };
  }

  // Check if this is a nested workflow that requires special handling
  if (engine.isNestedWorkflowStep(step)) {
    const workflowResult = await engine.executeWorkflowStep({
      step,
      stepResults,
      executionContext,
      resume,
      timeTravel,
      prevOutput,
      inputData,
      pubsub,
      startedAt: startTime ?? Date.now(),
      abortController,
      requestContext,
      actor,
      ...observabilityContext,
      outputWriter,
      stepSpan: stepSpan as Span<SpanType.WORKFLOW_STEP> | undefined,
      perStep,
    });

    // If executeWorkflowStep returns a result, wrap it in StepExecutionResult
    if (workflowResult !== null) {
      // End the step span with the nested workflow result
      if (stepSpan) {
        if (workflowResult.status === 'failed') {
          const failure = getErrorFromUnknown(workflowResult.error, { supportSerialization: false });
          const origin = getSpanErrorOrigin(workflowResult.error);
          if (origin) setSpanErrorOrigin(failure, origin);
          await engine.errorStepSpan({
            span: stepSpan as Span<SpanType.WORKFLOW_STEP>,
            operationId: scopeOperationId(
              `workflow.${workflowId}.run.${runId}.step.${step.id}.span.error`,
              executionContext,
            ),
            errorOptions: {
              ...workflowTermination(workflowResult),
              error: failure,
              attributes: { status: 'failed' },
            },
          });
        } else {
          // For success, suspended, paused, tripwire - end the span normally
          // Only 'success' has .output, others may have suspendOutput or nothing
          const output =
            workflowResult.status === 'success' ? workflowResult.output : (workflowResult as any).suspendOutput;

          await engine.endStepSpan({
            span: stepSpan as Span<SpanType.WORKFLOW_STEP>,
            operationId: scopeOperationId(
              `workflow.${workflowId}.run.${runId}.step.${step.id}.span.end`,
              executionContext,
            ),
            endOptions: {
              ...workflowTermination(workflowResult),
              output,
              attributes: { status: workflowResult.status },
            },
          });
        }
      }

      const stepResult = {
        ...omitPriorCompletionFields(stepInfo),
        ...workflowResult,
      } as StepResult<any, any, any, any>;
      return {
        result: stepResult,
        stepResults: { [step.id]: stepResult },
        mutableContext: engine.buildMutableContext(executionContext),
        // Serialize requestContext only for engines that restore it from
        // serialized results (Inngest memoization); the default engine keeps
        // the original reference and never reads this field.
        requestContext: engine.requiresDurableContextSerialization()
          ? engine.serializeRequestContext(requestContext)
          : undefined,
      };
    }
  }

  const runStep = async (data: any) => {
    // Wrap data with a Proxy to show deprecation warning for runCount
    const proxiedData = createDeprecationProxy(data, {
      paramName: 'runCount',
      deprecationMessage: runCountDeprecationMessage,
      logger: engine.getLogger(),
    });

    return executeWithContext({ span: stepSpan, fn: () => step.execute(proxiedData) });
  };

  let execResults: any;

  const retries = step.retries ?? executionContext.retryConfig.attempts ?? 0;
  const delay = executionContext.retryConfig.delay ?? 0;

  // One-shot steps keep the legacy id. Repeated occurrences also include the run id so
  // occurrences inside different nested child runs (e.g. foreach within a foreach item) differ.
  const legacyRetryOperationId = `workflow.${workflowId}.step.${step.id}`;
  const retryOperationId =
    scopeOperationId(legacyRetryOperationId, executionContext) === legacyRetryOperationId
      ? legacyRetryOperationId
      : scopeOperationId(`workflow.${workflowId}.run.${runId}.step.${step.id}`, executionContext);

  // Use executeStepWithRetry to handle retry logic
  // Default engine: internal retry loop
  // Inngest engine: throws RetryAfterError for external retry handling
  const stepRetryResult = await engine.executeStepWithRetry(
    retryOperationId,
    async () => {
      if (validationError) {
        throw validationError;
      }

      const retryCount = engine.getOrGenerateRetryCount(step.id);

      let timeTravelSteps: string[] = [];
      if (timeTravel && timeTravel.steps.length > 0) {
        timeTravelSteps = timeTravel.steps[0] === step.id ? timeTravel.steps.slice(1) : [];
      }

      let suspended: { payload: any } | undefined;
      let bailed: { payload: any } | undefined;
      const contextMutations: {
        suspendedPaths: Record<string, number[]>;
        resumeLabels: Record<string, { stepId: string; foreachIndex?: number }>;
        stateUpdate: any;
        stateBase?: Record<string, unknown>;
        stateDelta?: Record<string, unknown>;
        requestContextUpdate: Record<string, any> | null;
      } = {
        suspendedPaths: {},
        resumeLabels: {},
        stateUpdate: null,
        requestContextUpdate: null,
      };

      // For nested workflow steps, pass raw mastra - the nested workflow will
      // register it on its own engine and wrap it fresh for its own steps.
      // For regular steps, wrap mastra with current step span for proper tracing.
      const isNestedWorkflow = step.component === 'WORKFLOW';
      const mastraForStep = engine.mastra
        ? isNestedWorkflow
          ? engine.mastra
          : wrapMastra(engine.mastra, { currentSpan: stepSpan })
        : undefined;

      let completedNestedOutput: {
        found: boolean;
        value?: unknown;
        state?: unknown;
        base?: Record<string, unknown>;
      } = { found: false };
      if (isNestedWorkflow && persistedNestedRunId && engine.mastra) {
        const workflowsStore = await engine.mastra.getStorage()?.getStore('workflows');
        // The nested run has this run's version, which is 2 when this run has a journal.
        if (journal) {
          const nestedRun = { workflowName: step.id, runId: persistedNestedRunId };
          const stored = await workflowsStore?.loadWorkflowRunHeader(nestedRun);
          if (stored?.header.status === 'success') {
            // The header alone has no state; read it only once the run is known to be finished.
            const run = await workflowsStore?.loadWorkflowRun({ ...nestedRun, successfulSteps: 'summary' });
            // The state the nested run's last drive started from: the one it parked with, which
            // this run already took in, or its start state if it never parked.
            const base =
              stored.startStateSeq === undefined
                ? undefined
                : await workflowsStore?.loadWorkflowRunState({ ...nestedRun, seq: stored.startStateSeq });
            completedNestedOutput = {
              found: true,
              value: stored.header.result,
              state: run?.state,
              base: base ?? undefined,
            };
          }
        } else {
          const snapshot = await workflowsStore?.loadWorkflowSnapshot({
            workflowName: step.id,
            runId: persistedNestedRunId,
            storageVersion: 1,
          });
          if (snapshot?.status === 'success') {
            // The state the nested run started from, recorded when this run parked on it.
            const meta = stepResults[step.id]?.suspendPayload?.__workflow_meta;
            completedNestedOutput = {
              found: true,
              value: snapshot.result,
              state: snapshot.value,
              base:
                executionContext.foreachIndex !== undefined
                  ? meta?.foreachOutput?.[executionContext.foreachIndex]?.suspendPayload?.__workflow_meta?.startState
                  : meta?.startState,
            };
          }
        }
      }

      if (completedNestedOutput.found) {
        // The finished run isn't run again, so its state changes are merged as its run would have.
        const { stateData, validationError: stateValidationError } = await validateStepStateData({
          stateData: completedNestedOutput.state,
          step,
          validateInputs: engine.options?.validateInputs ?? true,
        });
        if (stateValidationError) {
          throw stateValidationError;
        }
        contextMutations.stateUpdate = stateData;
        // Merging against the state the nested run started from replays only its own changes, so
        // keys another step changed while it ran keep their newer value instead of reverting to the
        // nested run's copy, and changes it handed back before parking aren't applied twice.
        contextMutations.stateBase = completedNestedOutput.base;
        if (engine.requiresDurableContextSerialization()) {
          contextMutations.requestContextUpdate = engine.serializeRequestContext(requestContext);
        }
        return {
          output: completedNestedOutput.value,
          suspended,
          bailed,
          contextMutations,
          nestedWflowStepPaused: !!perStep,
        };
      }

      // A nested run hands back its state with the version of this run's state it started from.
      const setState = async (state: any, base?: Record<string, unknown>) => {
        const { stateData, validationError: stateValidationError } = await validateStepStateData({
          stateData: state,
          step,
          validateInputs: engine.options?.validateInputs ?? true,
        });
        if (stateValidationError) {
          throw stateValidationError;
        }
        contextMutations.stateUpdate = stateData;
        // Replacing the pending state also drops pending updateState changes, so an earlier update
        // can't override this call when the step's mutations are applied.
        contextMutations.stateDelta = undefined;
        contextMutations.stateBase = base;
      };

      // The state as this step sees it, with its own setState and updateState changes, in call order:
      // the pending state replaces what earlier calls left, then the delta applies on top.
      const stateView = (): Record<string, any> => {
        const base = contextMutations.stateUpdate
          ? { ...executionContext.state, ...contextMutations.stateUpdate }
          : executionContext.state;
        if (!contextMutations.stateDelta) return base;
        const view = { ...base };
        applyStateDelta(view, contextMutations.stateDelta);
        return view;
      };

      const mergeIntoStateView = (update: Record<string, unknown> | null | undefined) => {
        const changes = update ?? {};
        const merged = { ...stateView() };
        applyStateDelta(merged, changes);
        return { changes, merged };
      };

      // updateState merges its top-level keys into the state and validates the result.
      // Only the keys it was given change: a key the step's stateSchema strips isn't set.
      const updateState = async (update: Record<string, unknown> | null | undefined) => {
        const { changes, merged } = mergeIntoStateView(update);
        const { stateData, validationError: stateValidationError } = await validateStepStateData({
          stateData: merged,
          step,
          validateInputs: engine.options?.validateInputs ?? true,
        });
        if (stateValidationError) {
          throw stateValidationError;
        }
        // Record only the given keys, so a key set to undefined is removed when the step's mutations
        // are applied instead of becoming an own property that holds undefined.
        const delta = { ...contextMutations.stateDelta };
        for (const [key, value] of Object.entries(changes)) {
          if (value === undefined) delta[key] = undefined;
          else if (Object.prototype.hasOwnProperty.call(stateData, key)) delta[key] = stateData[key];
        }
        contextMutations.stateDelta = delta;
      };

      // A nested run hands back its whole state, so its partial update is merged first.
      const updateNestedState = async (update: Record<string, unknown> | null | undefined) => {
        const { merged } = mergeIntoStateView(update);
        await setState(merged);
      };

      const stepParams = {
        runId: nestedRunId ?? runId,
        resourceId,
        workflowId,
        parentWorkflow: isNestedWorkflow
          ? {
              workflowId,
              runId,
              stepId: step.id,
              foreachIndex: executionContext.foreachIndex,
              ...(occurrenceScope ? { occurrenceScope } : {}),
            }
          : undefined,
        mastra: mastraForStep,
        requestContext,
        actor,
        inputData,
        state: executionContext.state,
        // A nested workflow hands back its state through the internal path, as on v1.
        setState: (state: any) => setState(state),
        updateState: (state: any) => (isNestedWorkflow ? updateNestedState(state) : updateState(state)),
        retryCount,
        resumeData: resumeDataToUse,
        suspendData: suspendDataToUse,
        ...createObservabilityContext({ currentSpan: stepSpan }),
        getInitData: () => stepResults?.input as any,
        ...buildStepResultAccessors(engine, runId, stepResults),
        suspend: async (suspendPayload?: any, suspendOptions?: SuspendOptions): Promise<void> => {
          const { suspendData, validationError: suspendValidationError } = await validateStepSuspendData({
            suspendData: suspendPayload,
            step,
            validateInputs: engine.options?.validateInputs ?? true,
          });
          if (suspendValidationError) {
            throw suspendValidationError;
          }
          // Capture mutations for return value (needed for Inngest replay)
          contextMutations.suspendedPaths[step.id] = executionContext.executionPath;
          // Also apply directly for Default engine
          executionContext.suspendedPaths[step.id] = executionContext.executionPath;

          if (suspendOptions?.resumeLabel) {
            const resumeLabel = Array.isArray(suspendOptions.resumeLabel)
              ? suspendOptions.resumeLabel
              : [suspendOptions.resumeLabel];
            for (const label of resumeLabel) {
              const labelData = {
                stepId: step.id,
                foreachIndex: executionContext.foreachIndex,
              };
              // Capture for return value
              contextMutations.resumeLabels[label] = labelData;
              // Apply directly for Default engine
              executionContext.resumeLabels[label] = labelData;
            }
          }

          suspended = { payload: suspendData };
        },
        bail: (result: any) => {
          bailed = { payload: result };
        },
        abort: () => {
          abortController?.abort(WORKFLOW_CANCELLED_SYMBOL);
        },
        // Only pass resume data if this step was actually suspended before
        // This prevents pending nested workflows from trying to resume instead of start
        // In foreach, stepResults[step.id] is shared by all iterations, so also require that
        // this iteration itself suspended; otherwise it would claim a sibling's child run.
        resume:
          stepResults[step.id]?.status === 'suspended' && (foreachIndex === undefined || nestedIterationSuspendPayload)
            ? {
                steps: resume?.steps?.slice(1) || [],
                resumePayload: resume?.resumePayload,
                runId: (nestedIterationSuspendPayload ?? stepResults[step.id]?.suspendPayload)?.__workflow_meta?.runId,
                label: resume?.label,
                forEachIndex: resume?.forEachIndex,
              }
            : undefined,
        // Only pass restart data if this step is part of activeStepsPath
        // This prevents pending nested workflows from trying to restart instead of start
        // A foreach item's nested run gets a fresh id unless one was recorded, so an item that was
        // running at the crash has no stored run to restart and starts over instead (COR-1501).
        restart: !!restart?.activeStepsPath?.[step.id] && (foreachIndex === undefined || !!persistedNestedRunId),
        timeTravel:
          timeTravelSteps.length > 0
            ? {
                inputData: timeTravel?.inputData,
                steps: timeTravelSteps,
                nestedStepResults: timeTravel?.nestedStepResults,
                resumeData: timeTravel?.resumeData,
              }
            : undefined,
        [PUBSUB_SYMBOL]: pubsub,
        [STREAM_FORMAT_SYMBOL]: executionContext.format,
        [PARENT_STATE_SYMBOL]:
          isNestedWorkflow && journal
            ? (((state: unknown) => journal.baseFor(state)) satisfies ParentStateLink)
            : undefined,
        [HAND_BACK_STATE_SYMBOL]: isNestedWorkflow ? setState : undefined,
        engine: engine.getEngineContext(),
        abortSignal: abortController?.signal,
        outputWriter,
        // Disable scorers must be explicitly set to false they are on by default
        scorers: disableScorers === false ? undefined : step.scorers,
        validateInputs: engine.options?.validateInputs,
        perStep,
      };
      const output = await runStep(
        defineLazyWriter(
          defineStateAccessors(stepParams, stateView, !!journal && !isNestedWorkflow),
          () =>
            new ToolStream(
              {
                prefix: 'workflow-step',
                callId: stepCallId,
                name: step.id,
                runId,
              },
              outputWriter,
            ),
        ),
      );

      // Capture requestContext state after step execution (only for engines that need it)
      if (engine.requiresDurableContextSerialization()) {
        contextMutations.requestContextUpdate = engine.serializeRequestContext(requestContext);
      }

      const isNestedWorkflowStep = step.component === 'WORKFLOW';

      const nestedWflowStepPaused = isNestedWorkflowStep && perStep;

      return { output, suspended, bailed, contextMutations, nestedWflowStepPaused };
    },
    { retries, delay, stepSpan, workflowId, runId },
  );

  // Check if step execution failed
  if (!stepRetryResult.ok) {
    execResults = stepRetryResult.error;
  } else {
    const { result: durableResult } = stepRetryResult;

    // Apply context mutations from the durable operation result
    // For Default: these were already applied during execution, this is a no-op
    // For Inngest: on replay, the wrapped function didn't re-execute, so we restore from the memoized result
    Object.assign(executionContext.suspendedPaths, durableResult.contextMutations.suspendedPaths);
    Object.assign(executionContext.resumeLabels, durableResult.contextMutations.resumeLabels);

    // Restore requestContext from memoized result (only for engines that need it)
    if (engine.requiresDurableContextSerialization() && durableResult.contextMutations.requestContextUpdate) {
      requestContext.clear();
      for (const [key, value] of Object.entries(durableResult.contextMutations.requestContextUpdate)) {
        requestContext.set(key, value);
      }
    }

    if (step.scorers) {
      await runScorersForStep({
        engine,
        scorers: step.scorers,
        runId,
        input: inputData,
        output: durableResult.output,
        workflowId,
        stepId: step.id,
        requestContext,
        disableScorers,
        ...createObservabilityContext({ currentSpan: stepSpan }),
      });
    }

    if (durableResult.suspended) {
      execResults = {
        status: 'suspended',
        suspendPayload: durableResult.suspended.payload,
        ...(durableResult.output ? { suspendOutput: durableResult.output } : {}),
        suspendedAt: Date.now(),
      };
    } else if (durableResult.bailed) {
      execResults = { status: 'bailed', output: durableResult.bailed.payload, endedAt: Date.now() };
    } else if (durableResult.nestedWflowStepPaused) {
      execResults = { status: 'paused' };
    } else {
      execResults = { status: 'success', output: durableResult.output, endedAt: Date.now() };
    }
  }

  delete executionContext.activeStepsPath[step.id];

  if (!skipEmits) {
    const emitOperationId = scopeOperationId(
      `workflow.${workflowId}.run.${runId}.step.${step.id}.emit_result`,
      executionContext,
    );
    await engine.wrapDurableOperation(emitOperationId, async () => {
      await emitStepResultEvents({
        stepId: step.id,
        stepCallId,
        // Emit uses the same omit+merge as the persisted stepResult below so
        // watch events and snapshots agree on cleared prior completion fields.
        execResults: { ...omitPriorCompletionFields(stepInfo), ...execResults } as StepResult<any, any, any, any>,
        pubsub,
        runId,
      });
    });
  }

  if (execResults.status != 'failed') {
    await engine.endStepSpan({
      span: stepSpan,
      operationId: scopeOperationId(`workflow.${workflowId}.run.${runId}.step.${step.id}.span.end`, executionContext),
      endOptions: {
        ...workflowTermination(execResults),
        output: execResults.output,
        attributes: {
          status: execResults.status,
        },
      },
    });
  }

  if (nestedRunId) {
    execResults.metadata = { ...execResults.metadata, nestedRunId };
  }

  const stepResult = {
    ...omitPriorCompletionFields(stepInfo),
    ...execResults,
  } as StepResult<any, any, any, any>;

  return {
    result: stepResult,
    stepResults: { [step.id]: stepResult },
    mutableContext: {
      ...engine.buildMutableContext({
        ...executionContext,
        state: stepRetryResult.ok
          ? (stepRetryResult.result.contextMutations.stateUpdate ?? executionContext.state)
          : executionContext.state,
      }),
      stateBase: stepRetryResult.ok ? stepRetryResult.result.contextMutations.stateBase : undefined,
      stateDelta: stepRetryResult.ok ? stepRetryResult.result.contextMutations.stateDelta : undefined,
    },
    // Serialize requestContext only for engines that restore it from
    // serialized results (Inngest memoization); the default engine keeps
    // the original reference and never reads this field, so serializing
    // here would probe every stored value with JSON.stringify on every step.
    requestContext: engine.requiresDurableContextSerialization()
      ? engine.serializeRequestContext(requestContext)
      : undefined,
  };
}

export interface RunScorersParams extends ObservabilityContext {
  engine: DefaultExecutionEngine;
  scorers: DynamicArgument<MastraScorers>;
  runId: string;
  input: any;
  output: any;
  requestContext: RequestContext;
  workflowId: string;
  stepId: string;
  disableScorers?: boolean;
}

export async function runScorersForStep(params: RunScorersParams): Promise<void> {
  const { engine, scorers, runId, input, output, workflowId, stepId, requestContext, disableScorers, ...rest } = params;
  const observabilityContext = resolveObservabilityContext(rest);

  let scorersToUse = scorers;
  if (typeof scorersToUse === 'function') {
    try {
      scorersToUse = await resolveDynamicArgument(scorersToUse, { requestContext });
    } catch (e) {
      const errorInstance = getErrorFromUnknown(e, { serializeStack: false });
      const mastraError = new MastraError(
        {
          id: 'WORKFLOW_FAILED_TO_FETCH_SCORERS',
          domain: ErrorDomain.MASTRA_WORKFLOW,
          category: ErrorCategory.USER,
          details: {
            runId,
            workflowId,
            stepId,
          },
        },
        errorInstance,
      );
      engine.getLogger()?.trackException(mastraError);
      engine.getLogger()?.error('Error fetching scorers: ' + errorInstance?.stack);
    }
  }

  if (!disableScorers && scorersToUse && Object.keys(scorersToUse || {}).length > 0) {
    for (const [_id, scorerObject] of Object.entries(scorersToUse || {})) {
      if (engine.mastra) {
        scorerObject.scorer.__registerMastra(engine.mastra);
        engine.mastra.addScorer(scorerObject.scorer, undefined, { source: 'code' });
      }
      runScorer({
        mastra: engine.mastra,
        scorerId: scorerObject.scorer.id,
        scorerObject: scorerObject,
        runId: runId,
        input: input,
        output: output,
        requestContext,
        entity: {
          id: workflowId,
          stepId: stepId,
        },
        structuredOutput: true,
        source: 'LIVE',
        entityType: 'WORKFLOW',
        ...observabilityContext,
      });
    }
  }
}

/**
 * Emit step result events (suspended, result, finish).
 * Shared between Default and Inngest execution engines.
 */
export async function emitStepResultEvents(params: {
  stepId: string;
  stepCallId?: string;
  execResults: StepResult<any, any, any, any>;
  pubsub: PubSub;
  runId: string;
}): Promise<void> {
  const { stepId, stepCallId, execResults, pubsub, runId } = params;
  const payloadBase = stepCallId ? { id: stepId, stepCallId } : { id: stepId };

  if (execResults.status === 'suspended') {
    await pubsub.publish(`workflow.events.v2.${runId}`, {
      type: 'watch',
      runId,
      data: { type: 'workflow-step-suspended', payload: { ...payloadBase, ...execResults } },
    });
  } else {
    await pubsub.publish(`workflow.events.v2.${runId}`, {
      type: 'watch',
      runId,
      data: { type: 'workflow-step-result', payload: { ...payloadBase, ...execResults } },
    });
    await pubsub.publish(`workflow.events.v2.${runId}`, {
      type: 'watch',
      runId,
      data: { type: 'workflow-step-finish', payload: { ...payloadBase, metadata: {} } },
    });
  }
}
