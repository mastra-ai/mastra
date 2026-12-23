import { DurableStepIds } from '../../agent/durable/constants';
import { isExecutionFenceError, isStorageFencedExecution } from '../../agent/durable/execution-fence';
import { TripWire } from '../../agent/trip-wire';
import { CONTROLLER_RUN_BINDING_KEY, controllerRunBindingSchema } from '../../agent-controller/worker-run-binding';
import type { ActorSignal } from '../../auth/ee';
import { MastraBase } from '../../base';
import type { RequestContext } from '../../di';
import { MastraError, MastraNonRetryableError, ErrorDomain, ErrorCategory } from '../../error';
import { getErrorFromUnknown } from '../../error/utils.js';
import { CachingPubSub } from '../../events/caching-pubsub';
import type { PubSub } from '../../events/pubsub';
import { reachesOtherProcesses } from '../../events/reach';
import { isRunLocalTopic } from '../../events/topics';
import { RegisteredLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import type { TracingContext, TracingPolicy } from '../../observability';
import { EntityType, SpanType, createObservabilityContext } from '../../observability';
import { withSpanErrorAttempt } from '../../observability/context-storage';
import { executeWithContext } from '../../observability/utils';
import { ToolStream } from '../../tools/stream';
import type { StepExecutionParentWorkflow } from '../../worker/types';
import { PUBSUB_SYMBOL, STREAM_FORMAT_SYMBOL } from '../constants';
import { runAgentEntry, runClassifierEntry, runMappingEntry, runToolEntry } from '../entry-executors';
import { workflowTermination, completeWorkflowSpan } from '../execution-outcome';
import { copyState, equalsStateCopy } from '../nested-state';
import { getHydratedStepResult, hydrateStepResults, storageV2StepResultAccessors } from '../run-journal';
import { getStepResult, getStepResultAsync } from '../step';
import type { InnerOutput, LoopConditionFunction, SuspendOptions } from '../step';
import { getEntryComponent, getEntryId, getEntrySchemas } from '../step-entry';
import type { SingleStepEntry, StepFlowEntry, StepResult } from '../types';
import {
  validateStepInput,
  validateStepStateData,
  applyStateDelta,
  toPortableStateDelta,
  createDeprecationProxy,
  omitPriorSuspensionFields,
  runCountDeprecationMessage,
  validateStepSuspendData,
  defineStateAccessors,
} from '../utils';
import type { PortableStateDelta } from '../utils';
import { keepsRunLogsInProcess } from './setup-warning';
import { currentStorageVersion } from './workflow-event-processor/storage-scope';

export class StepExecutor extends MastraBase {
  protected mastra?: Mastra;
  #stepPubsub?: PubSub;
  constructor({ mastra }: { mastra?: Mastra }) {
    super({ name: 'StepExecutor', component: RegisteredLogger.WORKFLOW });
    this.mastra = mastra;
    // Workflow event processors construct executors without registering them,
    // so adopt the Mastra logger here or warnings fall back to an ERROR-level console logger.
    const logger = mastra?.getLogger?.();
    if (logger) {
      this.__setLogger(logger);
    }
  }

  __registerMastra(mastra: Mastra) {
    this.mastra = mastra;
    const logger = mastra?.getLogger();
    if (logger) {
      this.__setLogger(logger);
    }
  }

  /**
   * The PubSub handed to step execution contexts as `[PUBSUB_SYMBOL]`.
   *
   * The evented engine runs each step on whichever worker claims the event, and
   * durable agent steps publish their `agent.stream.<runId>` frames on that
   * context pubsub. When it is `mastra.pubsub` directly, those frames bypass the
   * cache entirely and reach the transport unnumbered, so nothing can be
   * replayed or resumed from an offset — the duplicates and hangs COR-1474
   * reports.
   *
   * Reusing an existing `CachingPubSub`, or wrapping the bus with one that
   * shares `mastra.serverCache`, puts every frame through one append path.
   *
   * A process-local cache only numbers a run's frames correctly in the process
   * that holds the run's log. Behind a cross-process transport, a worker
   * numbering the same run from 0 in its own cache would have observers drop
   * its frames as late duplicates. So with a process-local cache behind a
   * cross-process transport, steps only append to logs this process already
   * holds. The caller writes the run's `start` frame before any step runs, so
   * steps in the caller's process are numbered (#28324) and steps on other
   * workers publish unnumbered (live-only). Mastra warns about that setup when
   * the evented agent is registered (`warnProcessLocalServerCache`).
   */
  getStepPubsub(): PubSub {
    if (this.#stepPubsub) return this.#stepPubsub;
    const inner = this.mastra!.pubsub;
    const cache = this.mastra?.serverCache;
    if (inner instanceof CachingPubSub) {
      this.#stepPubsub = inner;
    } else if (cache) {
      this.#stepPubsub = new CachingPubSub(inner, cache, {
        // Run-local watch events are per-process fan-out (often megabytes of
        // cumulative step results) and must never land in a shared cache.
        shouldCache: topic => !isRunLocalTopic(topic),
        extendExistingLogsOnly: keepsRunLogsInProcess(inner, cache),
        logger: this.logger,
      });
    } else {
      this.#stepPubsub = inner;
    }
    return this.#stepPubsub;
  }

  /**
   * Creates an output writer function that publishes chunks to the workflow event stream.
   * @param runId - The workflow run ID
   * @returns An async function that writes chunks to the pubsub
   */
  private createOutputWriter(runId: string): (chunk: unknown) => Promise<void> {
    return async (chunk: unknown) => {
      try {
        if (this.mastra?.pubsub) {
          await this.mastra.pubsub.publish(`workflow.events.v2.${runId}`, {
            type: 'watch',
            runId,
            data: chunk,
          });
        }
      } catch (err) {
        // Non-critical: streaming events are observational
        // Errors here should not fail step execution
        this.logger.debug('Failed to publish workflow watch event', { runId, error: err });
      }
    };
  }

  /**
   * The `getStepResult` / `getStepResultAsync` pair for step code. In a storage v2 run, sync
   * `getStepResult` throws and `getStepResultAsync` reads a stubbed step from storage.
   */
  #stepResultAccessors(
    workflowName: string,
    runId: string,
    stepResults: Record<string, StepResult<any, any, any, any>>,
    storageVersion: 1 | 2,
  ): { getStepResult: (step: any) => any; getStepResultAsync: (step: any) => Promise<any> } {
    if (storageVersion !== 2) {
      return {
        getStepResult: getStepResult.bind(this, stepResults),
        getStepResultAsync: getStepResultAsync.bind(this, stepResults),
      };
    }
    const loadSteps = async (stepIds: string[]) =>
      (await this.mastra?.getStorage()?.getStore('workflows'))?.loadWorkflowRunSteps({ workflowName, runId, stepIds });
    const hydrate = (stepIds: string[]) => hydrateStepResults({ runId, loadSteps }, stepResults, stepIds);
    return storageV2StepResultAccessors(step => getHydratedStepResult(stepResults, step, hydrate));
  }

  async execute(params: {
    workflowId: string;
    entry: SingleStepEntry;
    runId: string;
    input?: any;
    resumeData?: any;
    stepResults: Record<string, StepResult<any, any, any, any>>;
    state: Record<string, any>;
    requestContext: RequestContext;
    parentWorkflow?: StepExecutionParentWorkflow;
    /** Caller identity, forwarded to step/tool/agent execution contexts (parity with the default engine). */
    actor?: ActorSignal;
    retryCount?: number;
    foreachIdx?: number;
    validateInputs?: boolean;
    abortController?: AbortController;
    perStep?: boolean;
    format?: 'legacy' | 'vnext';
    /** Tracing context for span nesting */
    tracingContext?: TracingContext;
    /** Workflow tracing policy, used to mark the step's span internal/external. */
    tracingPolicy?: TracingPolicy;
    /** The run's storage version. Defaults to the dispatch's. */
    storageVersion?: 1 | 2;
  }): Promise<StepResult<any, any, any, any>> {
    const { entry, stepResults, runId, retryCount = 0, perStep } = params;
    let { requestContext } = params;
    const stepId = getEntryId(entry);
    const errorAttemptId = `${runId}:${stepId}:${params.foreachIdx ?? ''}:attempt:${retryCount}`;
    const schemas = getEntrySchemas(entry, this.mastra);
    const storageVersion = params.storageVersion ?? currentStorageVersion();
    const isNestedWorkflowStep = getEntryComponent(entry) === 'WORKFLOW';

    // Use provided abortController or create a new one for backwards compatibility
    const abortController = params.abortController ?? new AbortController();

    let suspended: { payload: any } | undefined;
    let bailed: { payload: any } | undefined;
    const startedAt = Date.now();
    const { inputData, validationError } = await validateStepInput({
      prevOutput: typeof params.foreachIdx === 'number' ? params.input?.[params.foreachIdx] : params.input,
      step: schemas,
      validateInputs: params.validateInputs ?? true,
    });

    let stepInfo: {
      startedAt: number;
      payload: any;
      resumePayload?: any;
      resumedAt?: number;
      [key: string]: any;
    } = {
      ...stepResults[stepId],
      startedAt,
      // Store the input as the step received it, as the default engine does. Resume feeds this
      // payload back into the step, so a `{}` stand-in for `null` or `undefined` input would fail
      // a nullable or optional inputSchema and change what the step sees on resume.
      payload: typeof params.foreachIdx === 'number' ? params.input : inputData,
    };

    // Keep the route in the running checkpoint until execution completes, but
    // do not propagate recovery-only metadata into the completed step result.
    if (stepInfo.metadata?.__restartConditional) {
      const { __restartConditional, ...metadata } = stepInfo.metadata;
      stepInfo.metadata = metadata;
    }

    if (params.resumeData !== undefined) {
      stepInfo.resumePayload = params.resumeData;
      stepInfo.resumedAt = Date.now();
      // Strip __workflow_meta from suspendPayload when step is resumed
      // This metadata is only needed during suspend, not in the final completed result
      if (stepInfo.suspendPayload && '__workflow_meta' in stepInfo.suspendPayload) {
        const { __workflow_meta, ...userSuspendPayload } = stepInfo.suspendPayload;
        stepInfo.suspendPayload = userSuspendPayload;
      }
    }

    // Extract suspend data if this step was previously suspended
    let suspendDataToUse =
      params.stepResults[stepId]?.status === 'suspended' ? params.stepResults[stepId]?.suspendPayload : undefined;

    // A suspended foreach step's step-level suspendPayload only carries the FIRST suspended
    // iteration's payload. A foreach item reads only its own record, so it never sees a sibling's
    // data (e.g. another tool call's suspended run id); an item that never suspended gets none.
    // Records suspended by earlier versions have no `foreachOutput`; the item's own output slot
    // holds the same record there.
    if (suspendDataToUse && typeof params.foreachIdx === 'number') {
      const iterationResult =
        suspendDataToUse.__workflow_meta?.foreachOutput?.[params.foreachIdx] ??
        (params.stepResults[stepId] as { output?: any[] } | undefined)?.output?.[params.foreachIdx];
      suspendDataToUse = iterationResult?.status === 'suspended' ? iterationResult.suspendPayload : undefined;
    }

    // Filter out internal workflow metadata before exposing to step code
    if (suspendDataToUse && '__workflow_meta' in suspendDataToUse) {
      const { __workflow_meta, ...userSuspendData } = suspendDataToUse;
      suspendDataToUse = userSuspendData;
    }

    // Track state updates - don't mutate params.state in place
    // This matches the default engine's behavior where setState captures
    // the update and applies it AFTER the step completes
    let stateUpdate: Record<string, any> | undefined;
    // Track only the keys explicitly written via setState() so parallel branch
    // aggregation can merge sibling updates key-by-key instead of clobbering
    // each other with full snapshots (#22319)
    let stateDelta: Record<string, any> | undefined;
    // Copied before the step runs, since a step may change `state` in place and then pass it to setState().
    const startState: Record<string, unknown> = copyState(params.state ?? {});

    // The evented engine, unlike the default engine, has no per-step span.
    // Emit the WORKFLOW_STEP span here so the step's child spans nest under it
    // and traces match the default engine.
    const workflowStepSpan = params.tracingContext?.currentSpan?.createChildSpan({
      type: SpanType.WORKFLOW_STEP,
      outcome: null,
      name: `workflow step: '${stepId}'`,
      entityType: EntityType.WORKFLOW_STEP,
      entityId: stepId,
      input: inputData,
      tracingPolicy: params.tracingPolicy,
      requestContext,
    });
    const stepTracingContext: TracingContext = workflowStepSpan
      ? { currentSpan: workflowStepSpan }
      : (params.tracingContext ?? {});

    try {
      if (validationError) {
        throw validationError;
      }
      requestContext = await this.#restoreController(
        params.workflowId,
        stepResults,
        requestContext,
        abortController.signal,
      );

      const callId = globalThis.crypto.randomUUID();
      const outputWriter = this.createOutputWriter(runId);

      const stepOutput = await executeWithContext({
        span: stepTracingContext.currentSpan,
        fn: () =>
          withSpanErrorAttempt(errorAttemptId, () => {
            const executionContext = createDeprecationProxy(
              defineStateAccessors(
                {
                  workflowId: params.workflowId,
                  runId,
                  mastra: this.mastra!,
                  requestContext,
                  actor: params.actor,
                  inputData,
                  state: params.state,
                  setState: async (newState: Record<string, any>) => {
                    // Capture state update - don't mutate params.state in place
                    // This matches default engine behavior where state changes
                    // are applied AFTER the step completes, not during execution
                    stateUpdate = { ...(stateUpdate ?? params.state), ...newState };
                    // `setState({ ...state, key })` also passes the keys it only copied. Leave those out, so
                    // they don't overwrite what a parallel branch wrote to them meanwhile.
                    const written = { ...stateDelta };
                    for (const [key, value] of Object.entries(newState ?? {})) {
                      const unchanged = Object.hasOwn(startState, key) && equalsStateCopy(startState[key], value);
                      if (Object.hasOwn(written, key) || !unchanged) written[key] = value;
                    }
                    stateDelta = written;
                  },
                  updateState: async (changes: Record<string, any>) => {
                    // Merge into the state the step sees, validate the merged state, then record only
                    // the keys it was given so sibling branches keep their own writes.
                    const merged = { ...(stateUpdate ?? params.state) };
                    applyStateDelta(merged, changes ?? {});
                    const { stateData, validationError } = await validateStepStateData({
                      stateData: merged,
                      step: schemas,
                      validateInputs: params.validateInputs ?? true,
                    });
                    if (validationError) {
                      throw validationError;
                    }
                    const written: Record<string, any> = {};
                    for (const [key, value] of Object.entries(changes ?? {})) {
                      if (value === undefined) written[key] = undefined;
                      else if (Object.prototype.hasOwnProperty.call(stateData, key)) written[key] = stateData[key];
                    }
                    // The view drops deleted keys; the delta keeps them as `undefined` so branch merges delete them too.
                    stateUpdate = { ...(stateUpdate ?? params.state) };
                    applyStateDelta(stateUpdate, written);
                    stateDelta = { ...stateDelta, ...written };
                  },
                  retryCount,
                  resumeData: params.resumeData,
                  suspendData: suspendDataToUse,
                  getInitData: () => stepResults?.input as any,
                  ...this.#stepResultAccessors(params.workflowId, runId, stepResults, storageVersion),
                  suspend: async (suspendPayload: unknown, suspendOptions?: SuspendOptions): Promise<InnerOutput> => {
                    const { suspendData, validationError } = await validateStepSuspendData({
                      suspendData: suspendPayload,
                      step: schemas,
                      validateInputs: params.validateInputs ?? true,
                    });
                    if (validationError) {
                      throw validationError;
                    }
                    // Build resume labels if provided
                    const resumeLabels: Record<string, { stepId: string; foreachIndex?: number }> = {};
                    if (suspendOptions?.resumeLabel) {
                      const labels = Array.isArray(suspendOptions.resumeLabel)
                        ? suspendOptions.resumeLabel
                        : [suspendOptions.resumeLabel];
                      for (const label of labels) {
                        resumeLabels[label] = {
                          stepId,
                          foreachIndex: params.foreachIdx,
                        };
                      }
                    }
                    suspended = {
                      payload: {
                        ...suspendData,
                        __workflow_meta: {
                          runId,
                          path: [stepId],
                          foreachIndex: params.foreachIdx,
                          resumeLabels: Object.keys(resumeLabels).length > 0 ? resumeLabels : undefined,
                        },
                      },
                    };
                  },
                  bail: (result: any): InnerOutput => {
                    bailed = { payload: result };
                  },
                  writer: new ToolStream(
                    {
                      prefix: 'workflow-step',
                      callId,
                      name: stepId,
                      runId,
                    },
                    outputWriter,
                  ),
                  abort: (): InnerOutput => {
                    abortController?.abort();
                  },
                  [PUBSUB_SYMBOL]: this.getStepPubsub(),
                  [STREAM_FORMAT_SYMBOL]: params.format,
                  engine: {},
                  abortSignal: abortController?.signal,
                  ...createObservabilityContext(stepTracingContext),
                },
                () => stateUpdate ?? params.state,
                storageVersion === 2 && !isNestedWorkflowStep,
              ),
              {
                paramName: 'runCount',
                deprecationMessage: runCountDeprecationMessage,
                logger: this.logger,
              },
            );
            switch (entry.type) {
              case 'step':
                return entry.step.execute(executionContext);
              case 'agent':
                return runAgentEntry(entry, executionContext, this.mastra);
              case 'tool':
                return runToolEntry(entry, executionContext, this.mastra);
              case 'classifier':
                return runClassifierEntry(entry, executionContext);
              case 'mapping':
                return runMappingEntry(entry, executionContext);
            }
          }),
      });

      const nestedWflowStepPaused = isNestedWorkflowStep && perStep;

      const endedAt = Date.now();

      // Use stateUpdate if setState was called, otherwise use original state
      const finalState = stateUpdate ?? params.state;

      const baseStepInfo = omitPriorSuspensionFields(stepInfo) as typeof stepInfo;
      let finalResult: StepResult<any, any, any, any> & {
        __state?: Record<string, any>;
        __stateDelta?: PortableStateDelta;
      };
      if (suspended) {
        finalResult = {
          ...baseStepInfo,
          status: 'suspended',
          suspendedAt: endedAt,
          ...(stepOutput ? { suspendOutput: stepOutput } : {}),
          __state: finalState,
        };

        if (suspended.payload) {
          finalResult.suspendPayload = suspended.payload;
        }
      } else if (bailed) {
        finalResult = {
          ...baseStepInfo,
          // @ts-expect-error - bailed status not in type
          status: 'bailed',
          endedAt,
          output: bailed.payload,
          __state: finalState,
        };
      } else if (nestedWflowStepPaused) {
        finalResult = {
          ...baseStepInfo,
          status: 'paused',
          __state: finalState,
        };
      } else {
        finalResult = {
          ...baseStepInfo,
          status: 'success',
          endedAt,
          output: stepOutput,
          __state: finalState,
        };
      }

      if (stateDelta) {
        finalResult.__stateDelta = toPortableStateDelta(stateDelta);
      }

      completeWorkflowSpan(workflowStepSpan, {
        end: {
          ...workflowTermination(finalResult),
          ...(finalResult.status === 'success' ? { output: stepOutput } : {}),
          attributes: { status: finalResult.status },
        },
      });

      return finalResult;
    } catch (error: any) {
      const endedAt = Date.now();

      const errorInstance = getErrorFromUnknown(error, {
        serializeStack: false,
        fallbackMessage: 'Unknown step execution error',
      });

      withSpanErrorAttempt(errorAttemptId, () =>
        workflowStepSpan?.recordError?.(errorInstance, { occurrenceId: errorAttemptId }),
      );

      completeWorkflowSpan(workflowStepSpan, {
        error: {
          ...workflowTermination(
            error instanceof TripWire
              ? { status: 'tripwire', tripwire: { reason: error.message, processorId: error.processorId } }
              : { status: 'failed', error: errorInstance },
          ),
          error: errorInstance,
        },
      });

      if (isExecutionFenceError(error) && this.mastra && reachesOtherProcesses(this.mastra.pubsub)) {
        if (isStorageFencedExecution(requestContext, runId, params.parentWorkflow)) throw error;
      }

      // Log the error for observability (matching default engine behavior)
      const mastraError = new MastraError(
        {
          id: 'WORKFLOW_STEP_INVOKE_FAILED',
          domain: ErrorDomain.MASTRA_WORKFLOW,
          category: ErrorCategory.USER,
          details: { workflowId: params.workflowId, runId: params.runId, stepId },
        },
        errorInstance,
      );
      // A processor tripwire is an intentional block, not a failure: log it quietly without a stack.
      // Check `error` not `errorInstance` (see below).
      if (error instanceof TripWire) {
        this.logger?.debug(`Step ${stepId} stopped by tripwire`, {
          stepId,
          processorId: error.processorId,
          reason: error.message,
        });
      } else {
        this.logger?.trackException(mastraError);
        this.logger?.error(`Error executing step ${stepId}: ` + errorInstance?.stack);
      }

      return {
        ...(omitPriorSuspensionFields(stepInfo) as typeof stepInfo),
        status: 'failed',
        endedAt,
        error: errorInstance,
        ...(error instanceof MastraNonRetryableError && { nonRetryable: true as const }),
        // Preserve TripWire data as plain object for proper serialization
        // Important: Check `error` not `errorInstance` because getErrorFromUnknown
        // converts the error and loses the prototype chain
        tripwire:
          error instanceof TripWire
            ? {
                reason: error.message,
                retry: error.options?.retry,
                metadata: error.options?.metadata,
                processorId: error.processorId,
              }
            : undefined,
      };
    }
  }

  async evaluateConditions(params: {
    workflowId: string;
    step: Extract<StepFlowEntry, { type: 'conditional' }>;
    runId: string;
    input?: any;
    resumeData?: any;
    stepResults: Record<string, StepResult<any, any, any, any>>;
    state: Record<string, any>;
    requestContext: RequestContext;
    actor?: ActorSignal;
    retryCount?: number;
    abortController?: AbortController;
  }): Promise<number[]> {
    const { step, stepResults, runId, requestContext, retryCount = 0 } = params;

    const abortController = params.abortController ?? new AbortController();

    const results = await Promise.all(
      step.conditions.map(async condition => {
        try {
          return await this.evaluateCondition({
            workflowId: params.workflowId,
            condition,
            runId,
            requestContext,
            actor: params.actor,
            inputData: params.input,
            state: params.state,
            retryCount,
            resumeData: params.resumeData,
            abortController,
            stepResults,
            iterationCount: 0,
          });
        } catch (e) {
          const errorInstance = getErrorFromUnknown(e, { serializeStack: false });
          const mastraError = new MastraError(
            {
              id: 'WORKFLOW_CONDITION_EVALUATION_FAILED',
              domain: ErrorDomain.MASTRA_WORKFLOW,
              category: ErrorCategory.USER,
              details: { workflowId: params.workflowId, runId },
            },
            errorInstance,
          );
          const logger = this.mastra?.getLogger();
          logger?.trackException(mastraError);
          logger?.error('Error evaluating condition: ' + errorInstance.stack);
          return false;
        }
      }),
    );

    const idxs = results.reduce<number[]>((acc, result, idx) => {
      if (result) {
        acc.push(idx);
      }

      return acc;
    }, []);

    return idxs;
  }

  /**
   * After a handoff, the run's controller can arrive without its methods. Restores it from the binding captured
   * at run preparation, not the incoming context, for the same agent and thread.
   */
  async #restoreController(
    workflowId: string,
    stepResults: Record<string, StepResult<any, any, any, any>>,
    requestContext: RequestContext,
    signal: AbortSignal,
  ): Promise<RequestContext> {
    if (workflowId !== DurableStepIds.AGENTIC_LOOP && workflowId !== DurableStepIds.AGENTIC_EXECUTION) {
      return requestContext;
    }
    const live = requestContext.get('controller') as { getState?: unknown } | undefined;
    const initial = stepResults.input as
      | {
          agentId?: string;
          runId?: string;
          state?: { threadId?: string; resourceId?: string };
          requestContextEntries?: Record<string, unknown>;
        }
      | undefined;
    const binding = initial?.requestContextEntries?.[CONTROLLER_RUN_BINDING_KEY];
    if (!initial || binding === undefined || typeof live?.getState === 'function') return requestContext;
    const parsed = controllerRunBindingSchema.parse(binding);
    if (
      initial.agentId !== parsed.agentId ||
      initial.state?.threadId !== parsed.threadId ||
      initial.state.resourceId !== parsed.resourceId
    ) {
      throw new Error('Controller binding does not match this durable run');
    }
    const controller = this.mastra?.getAgentControllerById(parsed.controllerId);
    if (!controller) throw new Error('Controller is not registered on this worker');
    return controller.__restoreWorkerRequestContext(requestContext, parsed, signal, initial.runId);
  }

  async evaluateCondition({
    workflowId,
    condition,
    runId,
    inputData,
    resumeData,
    stepResults,
    state,
    requestContext,
    actor,
    abortController,
    retryCount = 0,
    iterationCount,
    storageVersion = currentStorageVersion(),
  }: {
    workflowId: string;
    condition: LoopConditionFunction<any, any, any, any, any, any>;
    runId: string;
    inputData?: any;
    resumeData?: any;
    stepResults: Record<string, StepResult<any, any, any, any>>;
    state: Record<string, any>;
    requestContext: RequestContext;
    actor?: ActorSignal;
    abortController: AbortController;
    retryCount?: number;
    iterationCount: number;
    /** The run's storage version. Defaults to the dispatch's. */
    storageVersion?: 1 | 2;
  }): Promise<boolean> {
    // The condition can run on a worker that ran no step of the run, so restore the controller here too.
    requestContext = await this.#restoreController(workflowId, stepResults, requestContext, abortController.signal);
    const callId = globalThis.crypto.randomUUID();
    const outputWriter = this.createOutputWriter(runId);

    return condition(
      createDeprecationProxy(
        defineStateAccessors(
          {
            workflowId,
            runId,
            mastra: this.mastra!,
            requestContext,
            actor,
            inputData,
            state,
            retryCount,
            resumeData: resumeData,
            getInitData: () => stepResults?.input as any,
            ...this.#stepResultAccessors(workflowId, runId, stepResults, storageVersion),
            bail: (() => {}) as () => InnerOutput,
            writer: new ToolStream(
              {
                prefix: 'workflow-step',
                callId,
                name: 'condition',
                runId,
              },
              outputWriter,
            ),
            abort: (): InnerOutput => {
              abortController?.abort();
            },
            [PUBSUB_SYMBOL]: this.getStepPubsub(),
            [STREAM_FORMAT_SYMBOL]: undefined, // TODO
            engine: {},
            abortSignal: abortController?.signal,
            // TODO
            ...createObservabilityContext(),
            iterationCount,
          },
          () => state,
          storageVersion === 2,
        ),
        {
          paramName: 'runCount',
          deprecationMessage: runCountDeprecationMessage,
          logger: this.logger,
        },
      ),
    );
  }

  async resolveSleep(params: {
    workflowId: string;
    step: Extract<StepFlowEntry, { type: 'sleep' }>;
    runId: string;
    input?: any;
    resumeData?: any;
    stepResults: Record<string, StepResult<any, any, any, any>>;
    state?: Record<string, any>;
    requestContext: RequestContext;
    actor?: ActorSignal;
    retryCount?: number;
    abortController?: AbortController;
    /** The run's storage version. Defaults to the dispatch's. */
    storageVersion?: 1 | 2;
  }): Promise<number> {
    const { step, stepResults, runId, requestContext, retryCount = 0 } = params;
    const currentState = params.state ?? stepResults?.__state ?? {};
    const storageVersion = params.storageVersion ?? currentStorageVersion();

    const abortController = params.abortController ?? new AbortController();

    if (step.duration) {
      return step.duration;
    }

    if (!step.fn) {
      return 0;
    }

    try {
      const callId = globalThis.crypto.randomUUID();
      const outputWriter = this.createOutputWriter(runId);

      return await step.fn(
        createDeprecationProxy(
          defineStateAccessors(
            {
              workflowId: params.workflowId,
              runId,
              mastra: this.mastra!,
              requestContext,
              actor: params.actor,
              inputData: params.input,
              state: currentState,
              setState: async (newState: Record<string, any>) => {
                Object.assign(currentState, newState);
              },
              updateState: async (changes: Record<string, any>) => {
                applyStateDelta(currentState, changes ?? {});
              },
              retryCount,
              resumeData: params.resumeData,
              getInitData: () => stepResults?.input as any,
              ...this.#stepResultAccessors(params.workflowId, runId, stepResults, storageVersion),
              suspend: async (_suspendPayload: any): Promise<any> => {
                throw new Error('Not implemented');
              },
              bail: (_result: any) => {
                throw new Error('Not implemented');
              },
              abort: (): InnerOutput => {
                abortController?.abort();
              },
              writer: new ToolStream(
                {
                  prefix: 'workflow-step',
                  callId,
                  name: step.id,
                  runId,
                },
                outputWriter,
              ),
              [PUBSUB_SYMBOL]: this.getStepPubsub(),
              [STREAM_FORMAT_SYMBOL]: undefined, // TODO
              engine: {},
              abortSignal: abortController?.signal,
              // TODO
              ...createObservabilityContext(),
            },
            () => currentState,
            storageVersion === 2,
          ),
          {
            paramName: 'runCount',
            deprecationMessage: runCountDeprecationMessage,
            logger: this.logger,
          },
        ),
      );
    } catch (e) {
      this.mastra?.getLogger()?.error('error evaluating condition', e);
      return 0;
    }
  }

  async resolveSleepUntil(params: {
    workflowId: string;
    step: Extract<StepFlowEntry, { type: 'sleepUntil' }>;
    runId: string;
    input?: any;
    resumeData?: any;
    stepResults: Record<string, StepResult<any, any, any, any>>;
    state?: Record<string, any>;
    requestContext: RequestContext;
    actor?: ActorSignal;
    retryCount?: number;
    abortController?: AbortController;
    /** The run's storage version. Defaults to the dispatch's. */
    storageVersion?: 1 | 2;
  }): Promise<number> {
    const { step, stepResults, runId, requestContext, retryCount = 0 } = params;
    const currentState = params.state ?? stepResults?.__state ?? {};
    const storageVersion = params.storageVersion ?? currentStorageVersion();

    const abortController = params.abortController ?? new AbortController();

    if (step.date) {
      return step.date.getTime() - Date.now();
    }

    if (!step.fn) {
      return 0;
    }

    try {
      const callId = globalThis.crypto.randomUUID();
      const outputWriter = this.createOutputWriter(runId);

      const result = await step.fn(
        createDeprecationProxy(
          defineStateAccessors(
            {
              workflowId: params.workflowId,
              runId,
              mastra: this.mastra!,
              requestContext,
              actor: params.actor,
              inputData: params.input,
              state: currentState,
              setState: async (newState: Record<string, any>) => {
                Object.assign(currentState, newState);
              },
              updateState: async (changes: Record<string, any>) => {
                applyStateDelta(currentState, changes ?? {});
              },
              retryCount,
              resumeData: params.resumeData,
              getInitData: () => stepResults?.input as any,
              ...this.#stepResultAccessors(params.workflowId, runId, stepResults, storageVersion),
              suspend: async (_suspendPayload: any): Promise<any> => {
                throw new Error('Not implemented');
              },
              bail: (_result: any) => {
                throw new Error('Not implemented');
              },
              abort: (): InnerOutput => {
                abortController?.abort();
              },
              writer: new ToolStream(
                {
                  prefix: 'workflow-step',
                  callId,
                  name: step.id,
                  runId,
                },
                outputWriter,
              ),
              [PUBSUB_SYMBOL]: this.getStepPubsub(),
              [STREAM_FORMAT_SYMBOL]: undefined, // TODO
              engine: {},
              abortSignal: abortController?.signal,
              // TODO
              ...createObservabilityContext(),
            },
            () => currentState,
            storageVersion === 2,
          ),
          {
            paramName: 'runCount',
            deprecationMessage: runCountDeprecationMessage,
            logger: this.logger,
          },
        ),
      );

      return result.getTime() - Date.now();
    } catch (e) {
      this.mastra?.getLogger()?.error('error evaluating condition', e);
      return 0;
    }
  }
}
