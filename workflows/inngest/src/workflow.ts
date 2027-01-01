import {
  DURABLE_STOP_WHEN_ERROR_ID,
  emitErrorEvent,
  fireDurableErrorHooks,
  getRunRegistryEntry,
  restoreRequestContext,
} from '@mastra/core/agent/durable';
import { RequestContext } from '@mastra/core/di';
import { getErrorFromUnknown } from '@mastra/core/error';
import { PubSub } from '@mastra/core/events';
import type { Event, EventCallback, SubscribeOptions } from '@mastra/core/events';
import type { Mastra } from '@mastra/core/mastra';
import * as coreObservability from '@mastra/core/observability';
import { SpanType, EntityType, getOrCreateSpan } from '@mastra/core/observability';
import type { RunFence, WorkflowRuns } from '@mastra/core/storage';
import { Workflow, getEntryWorkflow, isSingleStepEntry } from '@mastra/core/workflows';
import type {
  Step,
  StepResult,
  WorkflowConfig,
  StepFlowEntry,
  WorkflowResult,
  WorkflowRunState,
  WorkflowStreamEvent,
  Run,
} from '@mastra/core/workflows';
import { NonRetriableError } from 'inngest';
import type { Inngest } from 'inngest';
import { RESUME_CLAIM_RUN_LEASE_MS } from './durable-event-payload';
import { InngestExecutionEngine } from './execution-engine';
import {
  compactNestedWorkflowResult,
  NESTED_WORKFLOW_OUTPUT_MODE,
  resolveNestedWorkflowOutputMode,
} from './nested-workflow-output';
import {
  endFailedSegmentSpans,
  segmentEndedBySuspension,
  segmentSpanData,
  workflowResumeTracingContext,
  workflowTermination,
} from './observability-compat';
import { InngestPubSub } from './pubsub';
import { InngestRun } from './run';
import type {
  InngestEngineType,
  InngestFlowControlConfig,
  InngestFlowCronConfig,
  InngestWorkflowConfig,
} from './types';

function durableAgentWorkflowError(error: unknown): { error: Error; delivery?: 'reject' } {
  const serialized = error as {
    code?: unknown;
    id?: unknown;
    name?: unknown;
    message?: unknown;
    stepId?: unknown;
    details?: { name?: unknown; message?: unknown };
    cause?: { name?: unknown; message?: unknown };
  };
  const isMarkedStopWhenError =
    serialized?.code === DURABLE_STOP_WHEN_ERROR_ID || serialized?.id === DURABLE_STOP_WHEN_ERROR_ID;
  // Inngest's serve transport serializes predicate failures as StepErrors and drops
  // the MastraError id/details. Keep this prefix in sync with the memoized step id
  // in create-inngest-agentic-workflow.ts; any failure in that step is classified
  // as a stopWhen failure.
  const isStopWhenStepError = typeof serialized?.stepId === 'string' && serialized.stepId.startsWith('stop-when-');
  if (isMarkedStopWhenError || isStopWhenStepError) {
    const normalized = new Error(
      typeof serialized.details?.message === 'string'
        ? serialized.details.message
        : typeof serialized.cause?.message === 'string'
          ? serialized.cause.message
          : typeof serialized.message === 'string'
            ? serialized.message
            : 'Workflow execution failed',
    );
    normalized.name =
      typeof serialized.details?.name === 'string'
        ? serialized.details.name
        : typeof serialized.cause?.name === 'string'
          ? serialized.cause.name
          : typeof serialized.name === 'string'
            ? serialized.name
            : 'Error';
    return { error: normalized, delivery: 'reject' };
  }
  return { error: getErrorFromUnknown(error, { fallbackMessage: 'Workflow execution failed' }) };
}

/**
 * Resolves the nested `InngestWorkflow` wrapped by a graph entry, if any.
 * Handles both plain single-step entries and `loop` / `foreach` entries whose
 * body is a `SingleStepEntry` wrapper (so `{ type: 'step', step: workflow }`
 * bodies are unwrapped correctly).
 */
function getNestedInngestWorkflow(entry: StepFlowEntry): InngestWorkflow | null {
  let nested: unknown = null;
  if (entry.type === 'loop' || entry.type === 'foreach') {
    nested = getEntryWorkflow(entry.step);
  } else if (isSingleStepEntry(entry)) {
    nested = getEntryWorkflow(entry);
  }
  return nested instanceof InngestWorkflow ? nested : null;
}

class WorkflowEventPolicyPubSub extends PubSub {
  constructor(
    private readonly pubsub: PubSub,
    private readonly emitWorkflowEvents: boolean,
  ) {
    super();
  }

  publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }): Promise<void> {
    if (!this.emitWorkflowEvents && topic.startsWith('workflow.events.v2.')) return Promise.resolve();
    return this.pubsub.publish(topic, event, options);
  }

  subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions): Promise<void> {
    return this.pubsub.subscribe(topic, cb, options);
  }

  unsubscribe(topic: string, cb: EventCallback): Promise<void> {
    return this.pubsub.unsubscribe(topic, cb);
  }

  flush(): Promise<void> {
    return this.pubsub.flush();
  }

  clearTopic(topic: string): Promise<void> {
    return this.pubsub.clearTopic(topic);
  }

  get supportedModes() {
    return this.pubsub.supportedModes;
  }

  get supportsNativeBatching(): boolean {
    return this.pubsub.supportsNativeBatching;
  }

  get supportsOffsets(): boolean {
    return this.pubsub.supportsOffsets;
  }

  override __replaysTopic(topic: string): boolean {
    return this.pubsub.__replaysTopic(topic);
  }

  getHistory(topic: string, offset?: number): Promise<Event[]> {
    return this.pubsub.getHistory(topic, offset);
  }

  subscribeWithReplay(topic: string, cb: EventCallback): Promise<void> {
    return this.pubsub.subscribeWithReplay(topic, cb);
  }

  subscribeFromOffset(topic: string, offset: number, cb: EventCallback): Promise<void> {
    return this.pubsub.subscribeFromOffset(topic, offset, cb);
  }
}

export class InngestWorkflow<
  TEngineType = InngestEngineType,
  TSteps extends Step<string, any, any, any, any, any, TEngineType, any>[] = Step<
    string,
    unknown,
    unknown,
    unknown,
    unknown,
    unknown,
    TEngineType,
    unknown
  >[],
  TWorkflowId extends string = string,
  TState = unknown,
  TInput = unknown,
  TOutput = unknown,
  TPrevSchema = TInput,
  TRequestContext extends Record<string, any> | unknown = unknown,
> extends Workflow<TEngineType, TSteps, TWorkflowId, TState, TInput, TOutput, TPrevSchema, TRequestContext> {
  #mastra: Mastra;
  public inngest: Inngest;

  private function: ReturnType<Inngest['createFunction']> | undefined;
  private cronFunction: ReturnType<Inngest['createFunction']> | undefined;
  private readonly flowControlConfig?: InngestFlowControlConfig;
  private readonly functionRetries: NonNullable<InngestFlowControlConfig['retries']>;
  private readonly cronConfig?: InngestFlowCronConfig<TInput, TState>;
  /**
   * Optional override that lets a host (e.g. `createInngestAgent`) route topics
   * while retaining the workflow-local `InngestPubSub` as the default.
   */
  #pubsubFactory?: (defaultPubsub: PubSub) => PubSub;
  #emitWorkflowEvents = true;
  /** Functions a host (e.g. the durable agent loop) serves alongside this workflow's own. */
  #hostFunctions: ReturnType<Inngest['createFunction']>[] = [];

  constructor(
    params: InngestWorkflowConfig<
      TWorkflowId,
      TState,
      TInput,
      TOutput,
      TSteps & Step<string, any, any, any, any, any, InngestEngineType, any>[],
      TRequestContext
    >,
    inngest: Inngest,
  ) {
    const {
      concurrency,
      rateLimit,
      throttle,
      debounce,
      priority,
      retries,
      cron,
      inputData,
      initialState,
      ...workflowParams
    } = params;

    super(workflowParams as WorkflowConfig<TWorkflowId, TState, TInput, TOutput, TSteps, TRequestContext>);

    this.engineType = 'inngest';

    const flowControlEntries = Object.entries({ concurrency, rateLimit, throttle, debounce, priority }).filter(
      ([_, value]) => value !== undefined,
    );

    this.flowControlConfig = flowControlEntries.length > 0 ? Object.fromEntries(flowControlEntries) : undefined;
    this.functionRetries = retries ?? 0;

    this.#mastra = params.mastra!;
    this.inngest = inngest;

    if (cron) {
      this.cronConfig = { cron, inputData, initialState };
    }
  }

  async listWorkflowRuns(args?: {
    fromDate?: Date;
    toDate?: Date;
    perPage?: number | false;
    page?: number;
    resourceId?: string;
  }) {
    const storage = this.#mastra?.getStorage();
    if (!storage) {
      this.logger.debug('Cannot get workflow runs. Mastra engine is not initialized');
      return { runs: [], total: 0 };
    }

    const workflowsStore = await storage.getStore('workflows');
    if (!workflowsStore) {
      return { runs: [], total: 0 };
    }
    return workflowsStore.listWorkflowRuns({ workflowName: this.id, ...(args ?? {}) }) as unknown as WorkflowRuns;
  }

  /**
   * Override the PubSub used inside the durable workflow function. The factory
   * receives the workflow's own default `InngestPubSub`, allowing hosts to route
   * selected topics elsewhere while preserving workflow-local channels.
   *
   * The factory is propagated to every nested `InngestWorkflow` in the step
   * graph. Nested workflows resolve their own default pubsub at runtime and pass
   * it through the same factory.
   */
  __setPubsubFactory(factory: (defaultPubsub: PubSub) => PubSub) {
    this.#pubsubFactory = factory;
    const updateNested = (step: StepFlowEntry) => {
      const nested = getNestedInngestWorkflow(step);
      if (nested) {
        nested.__setPubsubFactory(factory);
      } else if (step.type === 'parallel' || step.type === 'conditional') {
        for (const subStep of step.steps) {
          updateNested(subStep);
        }
      }
    };
    for (const step of this.executionGraph.steps) {
      updateNested(step);
    }
  }

  override commit() {
    const committed = super.commit();
    if (this.#pubsubFactory) {
      this.__setPubsubFactory(this.#pubsubFactory);
    }
    this.__setEmitWorkflowEvents(this.#emitWorkflowEvents);
    return committed;
  }

  __addHostFunctions(functions: ReturnType<Inngest['createFunction']>[]) {
    this.#hostFunctions.push(...functions);
  }

  __setEmitWorkflowEvents(enabled: boolean) {
    this.#emitWorkflowEvents = enabled;
    const updateNested = (step: StepFlowEntry) => {
      const nested = getNestedInngestWorkflow(step);
      if (nested) {
        nested.__setEmitWorkflowEvents(enabled);
      } else if (step.type === 'parallel' || step.type === 'conditional') {
        for (const subStep of step.steps) {
          updateNested(subStep);
        }
      }
    };
    for (const step of this.executionGraph.steps) {
      updateNested(step);
    }
  }

  /**
   * Test-only accessor for the configured pubsub factory. Lets tests verify that
   * a host (e.g. `createInngestAgent`) wired the workflow to its agent pubsub
   * without having to drive a real Inngest invocation.
   */
  __getPubsubFactory(): ((defaultPubsub: PubSub) => PubSub) | undefined {
    return this.#pubsubFactory;
  }

  /** @internal Exposed for focused wiring tests. */
  __getEmitWorkflowEvents(): boolean {
    return this.#emitWorkflowEvents;
  }

  __registerMastra(mastra: Mastra) {
    super.__registerMastra(mastra);
    this.#mastra = mastra;
    this.executionEngine.__registerMastra(mastra);
    const updateNested = (step: StepFlowEntry) => {
      const nested = getNestedInngestWorkflow(step);
      if (nested) {
        nested.__registerMastra(mastra);
      } else if (step.type === 'parallel' || step.type === 'conditional') {
        for (const subStep of step.steps) {
          updateNested(subStep);
        }
      }
    };

    if (this.executionGraph.steps.length) {
      for (const step of this.executionGraph.steps) {
        updateNested(step);
      }
    }
  }

  async createRun(options?: {
    runId?: string;
    resourceId?: string;
    disableScorers?: boolean;
    pubsub?: PubSub;
  }): Promise<Run<TEngineType, TSteps, TState, TInput, TOutput, TRequestContext>> {
    const runIdToUse = options?.runId || globalThis.crypto.randomUUID();

    // Return a new Run instance with object parameters
    const existingInMemoryRun = this.runs.get(runIdToUse);
    // A cached run takes the resourceId passed here, as a new one does.
    if (existingInMemoryRun && options?.resourceId !== undefined) {
      (existingInMemoryRun as { resourceId?: string }).resourceId = options.resourceId;
    }
    const newRun = new InngestRun<TEngineType, TSteps, TState, TInput, TOutput, TRequestContext>(
      {
        workflowId: this.id,
        runId: runIdToUse,
        resourceId: options?.resourceId,
        executionEngine: this.executionEngine,
        executionGraph: this.executionGraph,
        serializedStepGraph: this.serializedStepGraph,
        mastra: this.#mastra,
        retryConfig: this.retryConfig,
        cleanup: () => this.runs.delete(runIdToUse),
        workflowSteps: this.steps,
        workflowEngineType: this.engineType,
        validateInputs: this.options.validateInputs,
      },
      this.inngest,
    );
    const run = (existingInMemoryRun ?? newRun) as Run<TEngineType, TSteps, TState, TInput, TOutput, TRequestContext>;

    this.runs.set(runIdToUse, run);

    const shouldPersistSnapshot = this.options.shouldPersistSnapshot({
      workflowStatus: run.workflowRunStatus,
      stepResults: {},
    });

    const existingStoredRun = await this.getWorkflowRunById(runIdToUse, {
      withNestedWorkflows: false,
    });

    // Check if run exists in persistent storage (not just in-memory)
    const existsInStorage = existingStoredRun && !existingStoredRun.isFromInMemory;

    if (!existsInStorage && shouldPersistSnapshot) {
      const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
      await workflowsStore?.persistWorkflowSnapshot({
        workflowName: this.id,
        runId: runIdToUse,
        resourceId: options?.resourceId,
        snapshot: {
          runId: runIdToUse,
          status: 'pending',
          value: {},
          context: {},
          activePaths: [],
          activeStepsPath: {},
          waitingPaths: {},
          serializedStepGraph: this.serializedStepGraph,
          suspendedPaths: {},
          resumeLabels: {},
          result: undefined,
          error: undefined,
          timestamp: Date.now(),
        },
      });
    }

    return run;
  }

  /**
   * Records a run Inngest gave up on as failed. Only a row still marked live is
   * rewritten: a run that failed in its own code already wrote a richer terminal
   * snapshot in finalize, and a suspended row stays resumable.
   */
  async #markRunFailed(runId: string, error: unknown) {
    const workflowsStore = await this.#mastra?.getStorage()?.getStore('workflows');
    if (!workflowsStore) return;
    const run = await workflowsStore.getWorkflowRunById({ runId, workflowName: this.id });
    const snapshot = typeof run?.snapshot === 'string' ? undefined : run?.snapshot;
    if (!snapshot || !['running', 'pending', 'waiting'].includes(snapshot.status)) return;
    await workflowsStore.persistWorkflowSnapshot({
      workflowName: this.id,
      runId,
      resourceId: run?.resourceId,
      expectedStatus: ['running', 'pending', 'waiting'],
      snapshot: {
        ...snapshot,
        status: 'failed',
        activePaths: [],
        activeStepsPath: {},
        error: getErrorFromUnknown(error, { fallbackMessage: 'Inngest run failed' }),
        timestamp: Date.now(),
      },
    });
  }

  //createCronFunction is only called if cronConfig.cron is defined.
  private createCronFunction() {
    if (this.cronFunction) {
      return this.cronFunction;
    }
    this.cronFunction = this.inngest.createFunction(
      {
        id: `workflow.${this.id}.cron`,
        retries: this.functionRetries,
        // Not scoped by `match` like the event-triggered function above: a cron
        // trigger carries no event data to match a runId against, and the run
        // is created inside the function, so the canceller has no id to name.
        cancelOn: [{ event: `cancel.workflow.${this.id}` }],
        triggers: { cron: this.cronConfig?.cron ?? '' },
        ...this.flowControlConfig,
      },
      async () => {
        const run = await this.createRun();
        // @ts-expect-error - cron inputData type mismatch
        const result = await run.start({
          inputData: this.cronConfig?.inputData,
          initialState: this.cronConfig?.initialState,
        });
        return { result, runId: run.runId };
      },
    );
    return this.cronFunction;
  }

  /**
   * Gets the durable Inngest function that executes this workflow.
   *
   * @returns The memoized Inngest function for this workflow.
   */
  getFunction(): ReturnType<Inngest['createFunction']> {
    if (this.function) {
      return this.function;
    }

    // Step-code errors are retried at the step level via executeStepWithRetry (step.retries or
    // retryConfig.attempts) and fail their step.run() as NonRetriableError, so function-level retries
    // never re-run failed step code. Function-level retries cover failed SDK requests (process restart,
    // OOM, 5xx/timeout) and transient errors in other durable operations such as spans and event
    // publishing; they default to 0 and are configurable via `retries`.
    this.function = this.inngest.createFunction(
      {
        id: `workflow.${this.id}`,
        retries: this.functionRetries,
        // `match` scopes the cancellation to the run the cancel event names.
        // Without it Inngest cancels every in-flight run of this function, and
        // since all durable agents share one function, cancelling a single run
        // tore down every other run in the deployment — only the targeted run's
        // snapshot was marked canceled, so the rest simply vanished.
        // Every event that triggers this function carries `data.runId`, and
        // `Run.cancel()` sends the same field.
        cancelOn: [{ event: `cancel.workflow.${this.id}`, match: 'data.runId' }],
        // Inngest calls this once it gives up on a run. The handler's finalize step is
        // what records a terminal snapshot, so a run that dies before reaching it
        // (worker crash, retries exhausted on a failed request) would otherwise stay
        // `running` in storage forever.
        // A resumed InngestAgent segment carries a resume claim; the resume-claim release function
        // ends those under the claim, so a stale segment cannot fail a run a later resume took over.
        onFailure: async ({ event, error }) => {
          const original = event.data?.event?.data;
          if (typeof original?.runId !== 'string' || original.resume?.claim) return;
          await this.#markRunFailed(original.runId, error);
        },
        triggers: { event: `workflow.${this.id}` },
        // Spread flow control configuration
        ...this.flowControlConfig,
      },
      /**
       * Executes a workflow invocation from its Inngest trigger event.
       *
       * @param context - The Inngest event, durable step tools, and current attempt.
       * @returns The workflow result and run identifier returned to Inngest.
       */
      async ({ event, step, attempt, runId: inngestRunId }) => {
        let {
          inputData,
          initialState,
          runId,
          resourceId,
          resume,
          outputOptions,
          format,
          timeTravel,
          perStep,
          tracingOptions,
          parentSampled,
          actor,
          parentStream,
          nestedWorkflowOutputMode: requestedNestedWorkflowOutputMode,
        } = event.data;
        const nestedWorkflowOutputMode = resolveNestedWorkflowOutputMode(requestedNestedWorkflowOutputMode);
        const shouldCompactNestedWorkflowOutput = nestedWorkflowOutputMode === NESTED_WORKFLOW_OUTPUT_MODE.COMPACT;

        if (!runId) {
          // Reached when a trigger event arrives without a run id — an event sent
          // directly rather than through `createRun()`, which always supplies one.
          // The id generated here never reaches the trigger event that `cancelOn`
          // matches against, so `cancel.workflow.${this.id}` cannot target this
          // run. Warn rather than reject: an unnamed run is still a valid way to
          // start a workflow, it just can't be cancelled by id afterwards.
          runId = await step.run(`workflow.${this.id}.runIdGen`, async () => {
            return globalThis.crypto.randomUUID();
          });
          this.logger.warn?.(
            `Workflow "${this.id}" was triggered without a runId, so run "${runId}" cannot be cancelled by id. ` +
              `Send \`data.runId\` on the trigger event (or start the run with createRun()) to make it cancellable.`,
          );
        }

        // An InngestAgent resume runs under a claim on the run, held for the whole segment once it starts.
        // A claim a later resume took over before this event ran leaves nothing to run. Checked once, in
        // a step, because the segment releases the claim before its last invocation replays.
        const resumeClaim: RunFence | undefined = resume?.claim;
        if (resumeClaim) {
          const held = await step.run(`workflow.${this.id}.resume-claim`, async () => {
            const store = await this.#mastra?.getStorage()?.getStore('workflows');
            const lease = await store?.renewRunOwnership({ ...resumeClaim, leaseMs: RESUME_CLAIM_RUN_LEASE_MS });
            return lease?.renewed ?? true;
          });
          if (!held) return { result: undefined, runId };
        }

        if (resume && (initialState === undefined || resume.stepResults === undefined)) {
          const workflowsStore = await this.#mastra?.getStorage()?.getStore('workflows');
          const snapshot = await workflowsStore?.loadWorkflowSnapshot({
            workflowName: this.id,
            runId,
          });

          initialState ??= snapshot?.value;
          if (resume.stepResults === undefined && snapshot?.context !== undefined) {
            const stepResults = { ...snapshot.context };
            const resumedId = resume.steps?.[0];
            const resumesForeach = this.executionGraph.steps.some(
              entry =>
                entry.type === 'foreach' &&
                (entry.step.type === 'step' ? entry.step.step.id : entry.step.id) === resumedId,
            );
            if (resumesForeach) {
              // Each item's start write replaces the foreach's stored record, so a later replay would
              // lose the finished items. Only this record is memoized: the whole snapshot can exceed
              // Inngest's step output limit.
              stepResults[resumedId] = await step.run(
                `workflow.${this.id}.resume-foreach.${resumedId}`,
                async () => snapshot.context[resumedId],
              );
            }
            resume = { ...resume, stepResults };
          }
        }

        // Create InngestPubSub instance. Publishes go through `inngest.realtime.publish()`
        // (Inngest SDK v4 client API), which auto-includes the current runId from the
        // function's async context.
        //
        // The default is constructed with `this.id` so workflow-event channels stay
        // workflow-local (InngestPubSub encodes the workflowId in `workflow:<id>:<runId>`).
        // Hosts (e.g. `createInngestAgent`) can override via `__setPubsubFactory` to
        // wrap this default - typically with a `CachingPubSub` so `observe()` can replay
        // cached history - without disturbing per-workflow channel isolation.
        const defaultPubsub = new InngestPubSub(this.inngest, this.id, this.logger);
        const configuredPubsub: PubSub = this.#pubsubFactory?.(defaultPubsub) ?? defaultPubsub;
        const pubsub = new WorkflowEventPolicyPubSub(configuredPubsub, this.#emitWorkflowEvents);

        // Create requestContext before execute so we can reuse it in finalize
        const requestContext: RequestContext = new RequestContext(Object.entries(event.data.requestContext ?? {}));

        // Store mastra reference for use in proxy closure
        const mastra = this.#mastra;
        const tracingPolicy = this.options.tracingPolicy;

        // Create the workflow root span durably - exports SPAN_STARTED immediately on first execution
        // On replay, returns memoized ExportedSpan data without re-creating the span
        // The result also marks the function run as giving each foreach item its own operation ids.
        // This step runs before any foreach and is memoized, so a run that started before the marker
        // existed never gets it and keeps the ids its finished items are stored under.
        const runStart = await step.run(`workflow.${this.id}.span.start`, async () => {
          const marker = { indexForeachOperations: true };
          if (!mastra?.observability?.getSelectedInstance({ requestContext })) return marker;

          // A resume continues the suspended run's trace: same sampling decision, nested under its span.
          const suspendedTracingContext = resume
            ? (
                await (
                  await mastra.getStorage()?.getStore('workflows')
                )?.loadWorkflowSnapshot({
                  workflowName: this.id,
                  runId,
                })
              )?.tracingContext
            : undefined;
          const span = getOrCreateSpan({
            type: SpanType.WORKFLOW_RUN,
            outcome: null,
            name: resume ? `workflow run: '${this.id}' (resumed)` : `workflow run: '${this.id}'`,
            entityType: EntityType.WORKFLOW_RUN,
            entityId: this.id,
            entityName: this.id,
            input: inputData,
            metadata: {
              resourceId,
              runId,
              ...(resume ? { resumed: true, resumedFromSpanId: suspendedTracingContext?.spanId } : {}),
            },
            tracingPolicy,
            tracingOptions,
            requestContext,
            resumeFrom: suspendedTracingContext,
            // A nested run repeats the decision of the run that invoked it.
            samplingDecision: parentSampled,
            mastra,
          });

          return { ...(span?.snapshot?.() ?? span?.exportSpan()), ...marker };
        });
        const { indexForeachOperations = false, ...spanData } = runStart ?? {};
        const workflowSpanData = 'id' in spanData ? spanData : undefined;

        const engine = new InngestExecutionEngine(
          this.#mastra,
          step,
          attempt,
          this.options,
          parentStream,
          inngestRunId,
          workflowSpanData,
          indexForeachOperations,
        );

        let result: WorkflowResult<TState, TInput, TOutput, TSteps>;
        try {
          result = await engine.execute<TState, TInput, WorkflowResult<TState, TInput, TOutput, TSteps>>({
            workflowId: this.id,
            runId,
            resourceId,
            graph: this.executionGraph,
            serializedStepGraph: this.serializedStepGraph,
            input: inputData,
            initialState,
            pubsub,
            retryConfig: this.retryConfig,
            requestContext,
            actor,
            resume,
            timeTravel,
            perStep,
            format,
            abortController: new AbortController(),
            // For Inngest, we don't pass workflowSpan - step spans use tracingIds instead
            workflowSpan: undefined,
            // Pass tracing IDs for durable span operations
            tracingIds: workflowSpanData
              ? {
                  traceId: workflowSpanData.traceId,
                  workflowSpanId: workflowSpanData.id,
                  sampled: workflowResumeTracingContext(workflowSpanData)?.sampled,
                }
              : undefined,
            outputOptions,
            outputWriter: async (chunk: WorkflowStreamEvent) => {
              try {
                await pubsub.publish(`workflow.events.v2.${runId}`, {
                  type: 'watch',
                  runId,
                  data: chunk,
                });
              } catch (err) {
                this.logger.debug?.('Failed to publish watch event:', err);
              }
              // Nested functions have workflow-local channels; send writer chunks
              // directly to the outermost run without forwarding lifecycle events.
              if (this.#emitWorkflowEvents && parentStream) {
                try {
                  await defaultPubsub.publishWorkflowWatchTo(parentStream.workflowId, parentStream.runId, chunk);
                } catch (err) {
                  this.logger.debug?.('Failed to publish parent watch event:', err);
                }
              }
            },
          });
        } catch (executionError) {
          // Execution threw an exception (not just returned failed status)
          // Create a failed result to pass to finalize
          result = {
            status: 'failed',
            steps: {},
            state: initialState ?? {},
            error: executionError instanceof Error ? executionError : new Error(String(executionError)),
          } as WorkflowResult<TState, TInput, TOutput, TSteps>;
        }

        const returnedResult = shouldCompactNestedWorkflowOutput ? compactNestedWorkflowResult(result) : result;

        // Final step to invoke lifecycle callbacks and end workflow span.
        // This step is memoized by step.run.
        let finalizeError: unknown;
        let finalizeErrored = false;
        try {
          /**
           * Finalizes workflow lifecycle reporting in a memoized Inngest step.
           *
           * @returns The workflow result, or only its status for compact nested invocations.
           */
          const finalizeWorkflow = async () => {
            // For durable agent workflows, emit error event on failure so the
            // client's stream can receive the error and close properly. A resume
            // event carries the resume payload as `inputData`, so read the agent
            // input from the restored step results instead.
            const durableAgentInput = [inputData, resume?.stepResults?.input].find(
              input => input?.__workflowKind === 'durable-agent' && input.runId,
            );
            if (result.status === 'failed' && durableAgentInput) {
              const { error, delivery } = durableAgentWorkflowError(result.error);
              // Before the ERROR event reports the failure to the caller, as on the regular loop.
              // An iteration's nested workflow carries the agent input too; its failure fails the
              // run's own workflow, which reports it.
              if (!parentStream) {
                await fireDurableErrorHooks(
                  {
                    mastra,
                    agentId: durableAgentInput.agentId,
                    runId: durableAgentInput.runId,
                    threadId: durableAgentInput.state?.threadId,
                    resourceId: durableAgentInput.state?.resourceId,
                    requestContext: restoreRequestContext(
                      durableAgentInput.requestContextEntries,
                      requestContext,
                      undefined,
                      durableAgentInput.state?.scopeGrant,
                    ),
                  },
                  { agentVersionId: durableAgentInput.agentVersionId, logger: this.logger },
                  error,
                  getRunRegistryEntry(durableAgentInput.runId, mastra)?.completedStepsUsage,
                  getRunRegistryEntry(durableAgentInput.runId, mastra)?.failedStepUsage,
                );
              }
              try {
                await emitErrorEvent(pubsub, durableAgentInput.runId, error, undefined, delivery);
              } catch (e) {
                this.logger.debug?.('Failed to emit error event:', e);
              }
            }

            if (result.status !== 'paused') {
              // Invoke lifecycle callbacks (onFinish and onError)
              await engine.invokeLifecycleCallbacksInternal({
                status: result.status,
                result: 'result' in result ? result.result : undefined,
                error: 'error' in result ? result.error : undefined,
                steps: result.steps,
                tripwire: 'tripwire' in result ? result.tripwire : undefined,
                runId,
                workflowId: this.id,
                resourceId,
                input: inputData,
                requestContext,
                state: result.state ?? initialState ?? {},
              });
            }

            // End the workflow span with appropriate status
            // The workflow span was already created and SPAN_STARTED was exported in the span.start step
            if (workflowSpanData) {
              const observability = mastra?.observability?.getSelectedInstance({ requestContext });
              if (observability) {
                // Rebuild the span from cached data to call end/error
                const workflowSpan = observability.rebuildSpan(workflowSpanData);

                if (result.status === 'failed') {
                  const failure = getErrorFromUnknown(result.error, { fallbackMessage: 'Workflow execution failed' });
                  const origin = coreObservability.getSpanErrorOrigin?.(result.error);
                  if (origin) coreObservability.setSpanErrorOrigin?.(failure, origin);
                  workflowSpan.error({
                    ...workflowTermination(result),
                    error: failure,
                    attributes: { status: 'failed' },
                  });
                  const recordedOrigin = coreObservability.getSpanErrorOrigin?.(failure);
                  if (recordedOrigin) coreObservability.setSpanErrorOrigin?.(result.error, recordedOrigin);
                } else {
                  workflowSpan.end({
                    ...workflowTermination(result),
                    output: result.status === 'success' ? result.result : undefined,
                    attributes: { status: result.status },
                  });
                }
              }
            }

            // Ensure final snapshot is persisted BEFORE publishing workflow-finish
            // This fixes a race condition where getRunOutput reads the snapshot before it's fully written
            const shouldPersistFinalSnapshot = this.options.shouldPersistSnapshot({
              workflowStatus: result.status,
              stepResults: result.steps,
            });
            if (shouldPersistFinalSnapshot) {
              const workflowsStore = await mastra?.getStorage()?.getStore('workflows');
              if (workflowsStore) {
                // For suspended workflows, read existing snapshot to preserve suspendedPaths and resumeLabels
                // which were set correctly by the handlers during execution
                let existingSnapshot:
                  | { suspendedPaths?: Record<string, number[]>; resumeLabels?: Record<string, any> }
                  | undefined;
                if (result.status === 'suspended') {
                  existingSnapshot =
                    (await workflowsStore.loadWorkflowSnapshot({
                      workflowName: this.id,
                      runId,
                    })) ?? undefined;
                }

                const finalSnapshot: WorkflowRunState = {
                  runId,
                  status: result.status,
                  value: result.state ?? initialState ?? {},
                  context: toSnapshotContext(result.steps),
                  // InngestAgent resumes only claim a suspension written here, which they tell apart
                  // from the engine's earlier writes by this empty path.
                  activePaths: [],
                  activeStepsPath: {},
                  serializedStepGraph: this.serializedStepGraph,
                  suspendedPaths: existingSnapshot?.suspendedPaths ?? {},
                  waitingPaths: {},
                  resumeLabels: existingSnapshot?.resumeLabels ?? result.resumeLabels ?? {},
                  result: result.status === 'success' ? toSnapshotResult(result.result) : undefined,
                  error: result.status === 'failed' ? result.error : undefined,
                  requestContext: requestContext.toJSON(),
                  tracingContext: workflowResumeTracingContext(workflowSpanData),
                  timestamp: Date.now(),
                };

                await workflowsStore.persistWorkflowSnapshot({
                  workflowName: this.id,
                  runId,
                  resourceId,
                  snapshot: this.options.pruneSnapshot
                    ? this.options.pruneSnapshot({ snapshot: finalSnapshot, workflowStatus: result.status })
                    : finalSnapshot,
                });
              }
            }

            // The run is parked or finished again, so the next resume may claim it.
            if (resumeClaim) {
              await (await mastra?.getStorage()?.getStore('workflows'))?.releaseRunOwnership(resumeClaim);
            }

            // Publish workflow-finish event for realtime subscribers (best-effort)
            try {
              await pubsub.publish(`workflow.events.v2.${runId}`, {
                type: 'watch',
                runId,
                data: {
                  type: 'workflow-finish',
                  payload: {
                    status: result.status,
                    result: result.status === 'success' ? result.result : undefined,
                    error: result.status === 'failed' ? result.error : undefined,
                  },
                },
              });
            } catch (publishError) {
              this.logger.debug?.('Failed to publish workflow-finish event:', publishError);
            }

            // Last, so an Inngest retry of this step cannot end the run's spans twice. Only the first iteration's
            // state keeps the workflow kind.
            const agentState =
              durableAgentInput ??
              [inputData, resume?.stepResults?.input].find(input => input?.iterationCount !== undefined && input.runId);
            let segmentEnded = false;
            if (result.status === 'failed' && agentState && !engine.segmentEnded) {
              const steps = result.steps as Record<string, any>;
              segmentEnded = segmentEndedBySuspension(
                segmentSpanData(requestContext, agentState.runId, agentState),
                steps,
              );
              endFailedSegmentSpans({
                mastra,
                requestContext,
                runId: agentState.runId,
                state: agentState,
                steps,
                error: durableAgentWorkflowError(result.error).error,
                live: getRunRegistryEntry(agentState.runId, mastra),
              });
            }

            // Throw after span ended for failed workflows
            if (result.status === 'failed') {
              throw new NonRetriableError(`Workflow failed`, {
                cause: {
                  ...(shouldCompactNestedWorkflowOutput ? { ...returnedResult, runId } : result),
                  __mastraSpanErrorOrigin: coreObservability.getSpanErrorOrigin?.(result.error),
                  ...(segmentEnded ? { __mastraSegmentEnded: true } : {}),
                },
              });
            }

            return shouldCompactNestedWorkflowOutput ? { status: result.status } : result;
          };
          await step.run(`workflow.${this.id}.finalize`, finalizeWorkflow);
        } catch (error) {
          finalizeErrored = true;
          finalizeError = error;
        } finally {
          // Keep this outside step.run memoization, but guaranteed on all paths.
          const observability = mastra?.observability?.getSelectedInstance({ requestContext });
          if (observability) {
            try {
              await observability.flush();
            } catch (flushError) {
              this.logger.debug?.('Failed to flush observability:', flushError);
            }
          }
        }

        if (finalizeErrored) {
          throw finalizeError;
        }

        return { result: returnedResult, runId };
      },
    );
    return this.function;
  }

  getNestedFunctions(steps: StepFlowEntry[]): ReturnType<Inngest['createFunction']>[] {
    return steps.flatMap(step => {
      const nested = getNestedInngestWorkflow(step);
      if (nested) {
        return [nested.getFunction(), ...nested.getNestedFunctions(nested.executionGraph.steps)];
      }
      if (step.type === 'parallel' || step.type === 'conditional') {
        return this.getNestedFunctions(step.steps);
      }

      return [];
    });
  }

  getFunctions(): ReturnType<Inngest['createFunction']>[] {
    return [
      this.getFunction(),
      ...(this.cronConfig?.cron ? [this.createCronFunction()] : []),
      ...this.getNestedFunctions(this.executionGraph.steps),
      ...this.#hostFunctions,
    ];
  }
}

/**
 * Converts runtime step results to the serialized context shape expected by WorkflowRunState.
 * StepResult is a structural subset of SerializedStepResult (widening), so no data
 * transformation is needed — this bridges the generic type mismatch at the persistence boundary.
 */
function toSnapshotContext(steps: Record<string, StepResult<any, any, any, any>>): WorkflowRunState['context'] {
  return steps as unknown as WorkflowRunState['context'];
}

/**
 * Converts a workflow output value to the record shape expected by WorkflowRunState.result.
 * Workflow outputs are generic (TOutput) but the snapshot schema stores them as Record<string, any>.
 */
function toSnapshotResult(output: unknown): WorkflowRunState['result'] {
  return output as WorkflowRunState['result'];
}
