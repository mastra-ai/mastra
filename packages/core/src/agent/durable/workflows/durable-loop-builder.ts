import { z } from 'zod';
import { ErrorCategory, ErrorDomain, getErrorFromUnknown, MastraError } from '../../../error';
import type { PubSub } from '../../../events/pubsub';
import { BaseAgenticLoopBuilder } from '../../../loop/base-loop-builder';
import type { LoopContinuationPredicate } from '../../../loop/base-loop-builder';
import type { LoopIterationState, LoopRuntime } from '../../../loop/loop-runtime';
import { LOCAL_MODEL_REQUEST_KEY } from '../../../loop/run-scope-keys';
import { decideContinuation } from '../../../loop/shared/continuation-core';
import { agentLoopTermination } from '../../../loop/shared/execution-outcome';
import { drainSignalsToTranscript } from '../../../loop/shared/steps/signal-drain-core';
import { getAbortReason, isMastraTimeoutError } from '../../../loop/timeout';
import { pruneAgentLoopSnapshot } from '../../../loop/workflows/prune-snapshot';
import type { StepResultReads } from '../../../loop/workflows/prune-snapshot';
import type { Mastra } from '../../../mastra';
import { InternalSpans } from '../../../observability';
import type { AIModelGenerationSpan, ObservabilityInstance, Span, SpanType } from '../../../observability';
import { calculateObservedUsage, isUsageIncomplete, subtractReportedUsage } from '../../../observability/usage';
import { currentRunGeneration } from '../../../storage/run-fencing';
import { ChunkFrom } from '../../../stream/types';
import { PUBSUB_SYMBOL } from '../../../workflows/constants';
import { createEventedWorkflow, createWorkflow } from '../../../workflows/create';
import { markNonRedeliverable } from '../../../workflows/evented/helpers';
import { markFrameworkCondition } from '../../../workflows/framework-condition';
import type { ShouldPersistSnapshotFn } from '../../../workflows/types';
import { createStep } from '../../../workflows/workflow';
import type { SerializedMessageListState } from '../../message-list/state';
import { normalizeToolOutput } from '../../message-list/utils/unwrap-legacy-tool-output';
import { restoreRequestContext } from '../../request-context-snapshot';
import { runHookUsage } from '../../run-hooks';
import { readDurableRunScopeGrant } from '../../scopes';
import type { CreatedAgentSignal } from '../../signals';
import { diffResponseMessages } from '../../streams/response-messages';
import type { ResponseMessagesCursor } from '../../streams/response-messages';
import {
  AGENT_STREAM_TOPIC,
  DURABLE_STOP_WHEN_ERROR_ID,
  DurableStepIds,
  DurableAgentDefaults,
  MAP_FINAL_OUTPUT_STEP_ID,
} from '../constants';
import {
  getExecutionClaim,
  isExecutionFenceError,
  isForeignExecutionContext,
  watchExecutionLoss,
  withExecutionFence,
} from '../execution-fence';
import { withExecutionStreamProducer } from '../execution-stream-publisher';
import {
  getLiveRunRequestContext,
  getRunRegistryEntry,
  globalRunRegistry,
  takeRunScorerInstances,
} from '../run-registry';
import { liveOrRebuiltAgentSpan, liveSegmentSpan, segmentSpanData } from '../segment-spans';
import {
  CONSUMED_SIGNAL_IDS_KEY,
  closeStoredSignalRun,
  inputSignalIds,
  storedSignalDrain,
} from '../stored-signal-drain';
import type { StoredSignalDrain } from '../stored-signal-drain';
import {
  durableFinishEvent,
  durableReportModel,
  durableReportSteps,
  durableStepFinishEvent,
  emitChunkEvent,
  emitFinishEvent,
  emitIterationCompleteEvent,
  TERMINAL_REQUEST_REASONS,
} from '../stream-adapter';
import { ON_SUSPEND_HOOKS_TOPIC, publishesToReplay } from '../suspension-publishes';
import type {
  DurableToolCallInput,
  DurableAgenticWorkflowInput,
  DurableAgenticExecutionOutput,
  DurableLLMStepOutput,
  DurableToolCallOutput,
} from '../types';
import { leavesOutputProcessorsToCaller } from '../utils/call-output-processors';
import {
  fireCapturedSuspendHooks,
  fireDurableFinishHooks,
  fireDurableStepFinishHooks,
  recordCompletedStepsUsage,
  withRunUsage,
} from '../utils/fire-run-hooks';
import type { CapturedSuspendHooks } from '../utils/fire-run-hooks';
import { restoreRunDefaults } from '../utils/run-defaults';
import { createRunMessageList } from '../utils/run-message-list';
import { runDurableFinishSideEffects } from './finalize-run';
import {
  modelConfigSchema,
  modelListEntrySchema,
  durableAgenticOutputSchema,
  baseIterationStateSchema,
  durableOptionsSchema,
  createBaseIterationStateUpdate,
  resolveDurableToolCallConcurrency,
  toolCallsRunSideBySide,
  executeDurableAgentScorers,
  dehydrateSnapshotTranscripts,
  hydrateMessageListState,
  loadRunStoredMessages,
  openMessageListState,
  readMessageListState,
  releaseMessageListState,
  dehydrateMessageListState,
  storeMessageListState,
  buildDeferredStepFinishChunk,
  durableStopConditionSteps,
  loadAccumulatedSteps,
  loadRunConstants,
  storeAccumulatedSteps,
  expandDurableSteps,
  carriedSpanClocks,
} from './shared';
import { awaitCompletionPublishes, markRunEnded } from './shared/background-results';
import {
  createDurableBackgroundTaskCheckStep,
  createDurableGoalStep,
  createDurableIsTaskCompleteStep,
  createDurableLLMExecutionStep,
  createDurableToolCallStep,
  createDurableLLMMappingStep,
} from './steps';

const COLLECT_TOOL_RESULTS_STEP_ID = 'collect-tool-results';

/**
 * The outer step that publishes FINISH. Recovery reads its saved status to tell
 * whether FINISH already went out before a crash.
 */

/**
 * Copies step params with some fields overridden, keeping accessors intact.
 * A spread would invoke the lazy `writer` getter (see `defineLazyWriter`) and
 * allocate a ToolStream the step never uses.
 */
function withParams<T extends object, O extends object>(params: T, overrides: O): Omit<T, keyof O> & O {
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(params);
  for (const [key, value] of Object.entries(overrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true, writable: true };
  }
  return Object.defineProperties({}, descriptors) as Omit<T, keyof O> & O;
}

export { MAP_FINAL_OUTPUT_STEP_ID };

/**
 * Options for creating a durable agentic workflow
 */
export interface DurableAgenticWorkflowOptions {
  /** Maximum number of agentic loop iterations */
  maxSteps?: number;
  /**
   * Which workflow execution engine runs the loop. `'evented'` builds both
   * the outer loop and the inner single-iteration workflow on the evented
   * execution engine (pubsub + WorkflowEventProcessor); `'default'` (the
   * default) uses the in-process default engine.
   */
  engine?: 'default' | 'evented';
  /**
   * Snapshot-persistence policy applied to both the outer agentic-loop
   * workflow and the inner single-iteration workflow. When omitted, the
   * factory keeps the historical policy of persisting
   * `pending | paused | suspended | running`.
   *
   * `DurableAgent.createWorkflow()` always injects a policy here — user
   * provided, or a recovery-aware default that persists `running` only when
   * `recovery.durableAgents: 'auto'` is configured.
   */
  shouldPersistSnapshot?: ShouldPersistSnapshotFn;
  /**
   * Sets `autoStorageVersion` on the outer loop workflow, so new runs are
   * stored as version 2 where the engine and store support it. The
   * iteration workflow's runs are nested, so they follow the outer run.
   */
  autoStorageVersion?: boolean;
}

/**
 * Historical default persistence policy for durable agent workflows.
 *
 * A persisted snapshot record supports both:
 *  - `resumeStream()` after a suspend (records with status
 *    `pending` / `paused` / `suspended`)
 *  - boot-time recovery of orphaned RUNNING runs after a process restart,
 *    via `DurableAgent.recoverActiveRuns()` — this requires the row to
 *    actually be stamped `running` while the loop is in-flight (issue #19056).
 *
 * The engine's persist path guards against overwriting a `suspended` /
 * `paused` snapshot with a later `running` update from the same run (see
 * `persistStepUpdate` in workflows/handlers/entry.ts), so it is safe to
 * return true for `running` here.
 */
export const defaultShouldPersistSnapshot: ShouldPersistSnapshotFn = params => {
  return (
    params.workflowStatus === 'pending' ||
    params.workflowStatus === 'paused' ||
    params.workflowStatus === 'suspended' ||
    params.workflowStatus === 'running'
  );
};

/**
 * Input schema for the durable agentic workflow.
 * Extends base schema with model list for fallback support.
 */
const durableAgenticInputSchema = z.object({
  __workflowKind: z.literal('durable-agent'),
  runId: z.string(),
  agentId: z.string(),
  agentName: z.string().optional(),
  signalsStored: z.boolean().optional(),
  holdsThreadInStorage: z.boolean().optional(),
  // Exact stored version id the run resolved to at start time; resume()/recover()
  // read it from the persisted workflow input to pin the run to that version
  // (#22128). Absent for purely code-defined agents.
  agentVersionId: z.string().optional(),
  messageListState: z.any(),
  toolsMetadata: z.array(z.any()),
  modelConfig: modelConfigSchema,
  // Model list for fallback support (when agent configured with array of models)
  modelList: z.array(modelListEntrySchema).optional(),
  // Serializable scorers configuration, resolved from Mastra by name at runtime
  scorers: z.record(z.string(), z.any()).optional(),
  options: durableOptionsSchema,
  state: z.any(),
  messageId: z.string(),
  // Exported AGENT_RUN / MODEL_GENERATION span data, threaded so the run shares one trace
  agentSpanData: z.any().optional(),
  modelSpanData: z.any().optional(),
  // Starting step index for continuation across iterations
  stepIndex: z.number().optional(),
  // JSON-safe snapshot of requestContext.entries() so durable steps can read
  // it (e.g. is-task-complete scorers pass it as customContext).
  requestContextEntries: z.record(z.string(), z.any()).optional(),
  inputTripwire: baseIterationStateSchema.shape.inputTripwire,
});

/**
 * Schema for the iteration state that flows through the dowhile loop.
 * Extends base schema with model list for fallback support.
 */
const iterationStateSchema = baseIterationStateSchema.extend({
  agentVersionId: z.string().optional(),
  // Model list for fallback support
  modelList: z.array(z.any()).optional(),
});

/**
 * Compile-time contract check: the durable between-iterations state must stay
 * assignable to the engine-agnostic {@link LoopIterationState} shape that
 * shared continuation logic operates on (both loops converge on it).
 */
type SatisfiesLoopIterationState<T extends LoopIterationState> = T;

type IterationState = SatisfiesLoopIterationState<z.infer<typeof iterationStateSchema>>;

/**
 * Durable resolution of the shared {@link LoopRuntime} contract. Live handles
 * (abort signal, `stopWhen`/`onIterationComplete` closures, the pre-bound
 * signal drain) come from the in-process run registry — closures can't cross
 * the wire — and the transport comes from the engine's predicate params.
 */
interface DurableLoopRuntime extends LoopRuntime {
  /** Always resolved on the durable loop: run options ?? builder default. */
  maxSteps: number;
  /** Present when the run streams through a pubsub transport. */
  pubsub?: PubSub;
}

/**
 * Whether a reader that attaches mid-run can read the run's earlier events. Steps publish on the
 * engine's bus, but `observe()` reads through the agent's own stream bus, which has no replay
 * when the agent was created with `cache: false`; both have to keep the topic.
 */
function runTopicReplays(rt: DurableLoopRuntime): boolean {
  const topic = AGENT_STREAM_TOPIC(rt.runId);
  if (!rt.pubsub?.__replaysTopic(topic)) return false;
  // Not `getAgentById`, which reports a missing agent as an error; this runs on every step.
  const agent = Object.values(rt.mastra?.listAgents() ?? {}).find(registered => registered.id === rt.agentId);
  // An agent not registered here leaves the engine's bus to go by.
  const agentBus = (agent as { pubsub?: Partial<PubSub> } | undefined)?.pubsub ?? agent?.__getStreamBus?.()?.pubsub;
  return agentBus?.__replaysTopic?.(topic) ?? true;
}

/**
 * Builds the durable agent loop on the shared `BaseAgenticLoopBuilder` shape.
 *
 * The durable loop implements the same agentic loop pattern as the main loop
 * (LLM execution → tool-call foreach → mapping → background check → signal
 * drain → isTaskComplete → goal, wrapped in a dowhile) but flows all state
 * through workflow input/output so it is durable across process restarts and
 * execution engine replays.
 *
 * Every method delegates to the durable step files; behavior shared with the
 * main loop lives in the shared step cores (`loop/shared`), not in a common
 * superclass.
 */
export class DurableAgenticLoopBuilder extends BaseAgenticLoopBuilder {
  readonly #options?: DurableAgenticWorkflowOptions;
  readonly #maxSteps: number;
  readonly #shouldPersistSnapshot: ShouldPersistSnapshotFn;

  constructor(options?: DurableAgenticWorkflowOptions) {
    // The durable loop resolves its runtime from the run registry and
    // serialized iteration state rather than per-run params.
    super();
    this.#options = options;
    this.#maxSteps = options?.maxSteps ?? DurableAgentDefaults.MAX_STEPS;
    this.#shouldPersistSnapshot = options?.shouldPersistSnapshot ?? defaultShouldPersistSnapshot;
  }

  /**
   * Engine selection: EventedAgent opts into the evented execution engine;
   * DurableAgent stays on the default in-process engine.
   */
  protected override workflowFactory(): typeof createWorkflow {
    return this.#options?.engine === 'evented' ? createEventedWorkflow : createWorkflow;
  }

  /**
   * Engine-aware snapshot pruning. The `running`-only history strip (#20747)
   * keeps what a crash-restart reads back, including `stepResultReads`: steps
   * that read an earlier step's result via `getStepResultAsync` (reader → sources).
   * The evented engine also reads persisted step results during normal
   * execution, but the only such reads are the declared ones below, so the
   * strip keeps exactly what it reads. Retaining *all* terminal history instead
   * (the old blanket `retainRunningHistory`) copied every completed step's
   * payload/output and ballooned snapshots into a heap OOM on long runs
   * (COR-1431). What remains then stores messages memory already holds as refs
   * (see `dehydrateSnapshotTranscripts`).
   */
  protected pruneSnapshotHook(stepResultReads: StepResultReads = {}): typeof pruneAgentLoopSnapshot {
    return args => dehydrateSnapshotTranscripts(pruneAgentLoopSnapshot({ ...args, stepResultReads }));
  }

  // ── Runtime hooks ──────────────────────────────────────────────────────

  /**
   * Resolve the runtime from serialized iteration state + the run registry
   * (see {@link DurableLoopRuntime}). Cross-process engines (e.g. Inngest
   * after a worker restart) won't have a registry entry; every
   * registry-derived field is then undefined and the loop falls back to
   * maxSteps-only continuation.
   *
   * Callable from both the continuation predicate (inputData = iteration
   * state) and steps inside the iteration workflow (inputData = an
   * intermediate execution shape without run identity); the latter falls
   * back to init data, which inside the iteration workflow is the iteration
   * state itself.
   */
  protected override resolveRuntime(predicateParams: any): DurableLoopRuntime {
    const state = (predicateParams.inputData ?? {}) as Partial<IterationState>;
    const initData = predicateParams.getInitData() as DurableAgenticWorkflowInput;
    const mastra = predicateParams.mastra as Mastra | undefined;
    const runId = state.runId ?? initData.runId;
    const registryEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
    const agentId = state.agentId ?? initData.agentId;
    const pubsub = predicateParams[PUBSUB_SYMBOL] as PubSub | undefined;
    return {
      runId,
      agentId,
      agentName: state.agentName ?? initData.agentName,
      threadId: initData?.state?.threadId,
      resourceId: initData?.state?.resourceId,
      maxSteps: state.options?.maxSteps ?? initData.options?.maxSteps ?? this.#maxSteps,
      mastra,
      logger: mastra?.getLogger?.(),
      abortSignal: registryEntry?.abortSignal,
      stopWhen: registryEntry?.stopWhen,
      onIterationComplete: registryEntry?.onIterationComplete,
      // runId is pre-bound at registry-entry creation; scope defaults to
      // 'pending' in the underlying stream runtime.
      drainPendingSignals: registryEntry?.drainPendingSignals,
      pubsub:
        pubsub &&
        withExecutionStreamProducer(pubsub, {
          runId,
          agentId,
          mastra,
          claim: getExecutionClaim(predicateParams.requestContext, runId),
          // The iteration that wrote a tripwire part keeps its deferred step-finish off the thread.
          threadState: { closed: state.threadTripwire === true },
        }),
    };
  }

  /**
   * The store-backed drain for a step or the loop predicate, when the run's
   * signals are read from the store here. `state()` is the consumed set to
   * save with the transcript once the drain claimed.
   */
  #storedSignalDrain(
    params: { getInitData(): unknown; getState(keys?: readonly string[]): Promise<unknown>; requestContext?: any },
    rt: DurableLoopRuntime,
  ) {
    const claim = storedSignalDrain({
      mastra: rt.mastra,
      runId: rt.runId,
      input: params.getInitData() as Parameters<typeof storedSignalDrain>[0]['input'],
      requestContext: params.requestContext,
      getState: keys => params.getState(keys),
    });
    if (!claim) return undefined;
    let drained: StoredSignalDrain | undefined;
    return {
      drain: async (): Promise<CreatedAgentSignal[]> => {
        if (rt.abortSignal?.aborted) return [];
        drained = await claim();
        return drained?.signals ?? [];
      },
      state: () => drained?.state,
      /**
       * Call with the transcript holding what the drain took, before its state is saved, so a total deadline this
       * process runs from then on saves those signals with the transcript.
       */
      captureForDeadline: (messageListState: SerializedMessageListState) => {
        const entry = getRunRegistryEntry(rt.runId, rt.mastra);
        if (entry?.timeoutTotalMs) entry.completedStepsState = JSON.parse(JSON.stringify(messageListState));
      },
    };
  }

  /**
   * TODO: always use pubsub, it's better
   * Chunk transport: publish through pubsub instead of enqueueing onto a live
   * stream controller. No-op when the run has no pubsub transport — callers
   * that must not consume input without a transport (signal drain) guard on
   * `pubsub` before draining.
   */
  protected override emitChunk(runtime: DurableLoopRuntime, chunk: unknown): void | Promise<void> {
    if (!runtime.pubsub) return;
    return emitChunkEvent(runtime.pubsub, runtime.runId, chunk as any);
  }

  /**
   * Publish a signal part the loop drained into the transcript. Plain enqueues signal parts past the
   * output processors, so they are final as produced and go out marked processed.
   */
  #emitSignalPart(
    runtime: DurableLoopRuntime,
    params: { getInitData(): unknown; requestContext?: any },
    chunk: unknown,
  ): void | Promise<void> {
    if (!runtime.pubsub) return;
    // A process without the call's own outputProcessors leaves every chunk to the reader, unmarked.
    const leaves = leavesOutputProcessorsToCaller(
      (params.getInitData() as DurableAgenticWorkflowInput).options,
      getRunRegistryEntry(runtime.runId, runtime.mastra),
      params.requestContext,
      runtime.runId,
    );
    return emitChunkEvent(runtime.pubsub, runtime.runId, chunk as any, leaves ? undefined : true);
  }

  // ── Step factories ─────────────────────────────────────────────────────
  // Tools and model are resolved from Mastra at runtime; the workflow is
  // created once at startup and reused for all runs.

  protected override llmExecutionStep() {
    return createDurableLLMExecutionStep();
  }

  /** Each tool call runs as its own step with suspend support. */
  protected override toolCallStep() {
    return createDurableToolCallStep({ publishSuspensionAfterSave: this.#options?.engine === 'evented' });
  }

  protected override llmMappingStep() {
    return createDurableLLMMappingStep();
  }

  protected override backgroundTaskCheckStep() {
    return createDurableBackgroundTaskCheckStep();
  }

  /**
   * Mirrors the non-durable `signalDrainStep` which drains signals queued
   * during tool execution. Behavior lives in `drainSignalsToTranscript`
   * (shared with the main loop); this override owns the
   * serialization glue: the `MessageList` is materialized lazily from
   * serialized state only once signals actually arrive (drain-first
   * ordering), and re-serialized into the projected output. Signals are
   * appended to the transcript even without a pubsub transport (`emitChunk`
   * no-ops), matching prior behavior. Signals only queue in the process
   * running the agent, so other processes skip the step.
   */
  protected override signalDrainStep() {
    return createStep({
      id: `${DurableStepIds.AGENTIC_EXECUTION}-signal-drain`,
      inputSchema: z.any(),
      outputSchema: z.any(),
      execute: async stepParams => {
        const execOutput = stepParams.inputData as Record<string, any>;
        if (execOutput.stepResult?.signalPreempted && !execOutput.stepResult.isContinued) return execOutput;
        const rt = this.resolveRuntime(stepParams);
        const stored = this.#storedSignalDrain(stepParams, rt);
        const drainPendingSignals = stored?.drain ?? rt.drainPendingSignals;
        if (!drainPendingSignals) return execOutput;
        try {
          const messageListState = await readMessageListState(stepParams, execOutput);
          let drainList: ReturnType<typeof createRunMessageList> | undefined;
          const list = () => (drainList ??= createRunMessageList({ mastra: rt.mastra }).deserialize(messageListState));
          const outcome = await drainSignalsToTranscript({
            drainPendingSignals,
            rotateResponseMessageId: sealMessageId => list().rotateResponseMessageId(sealMessageId),
            addSignal: signal => list().addSignal(signal),
            emitChunk: chunk => this.#emitSignalPart(rt, stepParams, chunk),
            sealMessageId: execOutput.messageId,
            // Durable's shipped contract: drain is best-effort — redelivery
            // re-runs this site and signals stay queued on failure.
            errorPolicy: 'best-effort',
            logger: rt.logger,
          });
          if (!outcome.drained || !drainList) return execOutput;
          const drainedState = drainList.serialize();
          stored?.captureForDeadline(drainedState);
          return {
            ...execOutput,
            ...(await storeMessageListState(stepParams, drainedState, stored?.state())),
            messageId: outcome.nextMessageId,
            stepResult: {
              ...execOutput.stepResult,
              messageId: outcome.nextMessageId,
              // Aligned with the main loop's signal-drain step.
              reason: 'other',
              isContinued: true,
            },
          };
        } catch {
          // Best-effort: transcript mutations are local to this step's
          // drainList, so returning execOutput drops them cleanly.
          return execOutput;
        }
      },
    });
  }

  /**
   * The isTaskComplete evaluation step (mirrors the non-durable
   * createIsTaskCompleteStep). Lives as a real step (not predicate logic)
   * so it shows up in workflow traces and produces a proper state transition.
   */
  protected override isTaskCompleteStep() {
    return createDurableIsTaskCompleteStep(this.#maxSteps);
  }

  /**
   * The goal evaluation step — mirrors the non-durable `createGoalStep`.
   * Runs after isTaskComplete so the goal judge sees whether isTaskComplete
   * already stopped the loop.
   */
  protected override goalStep() {
    return createDurableGoalStep();
  }

  // ── Composition ────────────────────────────────────────────────────────

  /**
   * The single iteration workflow (LLM -> Tool Calls -> Mapping).
   * Note: tool-call foreach concurrency is resolved per run at execution time
   * (see resolveDurableToolCallConcurrency) — approval/suspend flows force
   * sequential execution; otherwise the run's `toolCallConcurrency` applies.
   * This deliberately differs from the main loop, which resolves concurrency
   * once at loop build from the active tool set (#15978): the durable workflow
   * graph is built once and shared across runs, so anything per-run must be a
   * resolver evaluated at execution time.
   */
  override buildIterationWorkflow() {
    // Every step that calls a model, runs tools, or writes memory checks that
    // its execution still owns the run (#23734), so a superseded execution
    // stops at the next step boundary instead of overwriting the new owner.
    const llmExecutionStep = withExecutionFence(this.llmExecutionStep());
    const toolCallStep = withExecutionFence(this.toolCallStep());
    const llmMappingStep = withExecutionFence(this.llmMappingStep());
    const backgroundTaskCheckStep = withExecutionFence(this.backgroundTaskCheckStep());
    const signalDrainStep = withExecutionFence(this.signalDrainStep());
    const isTaskCompleteStep = withExecutionFence(this.isTaskCompleteStep());
    const goalStep = withExecutionFence(this.goalStep());
    const executeLLM = llmExecutionStep.execute;
    llmExecutionStep.execute = async stepParams => {
      // On abort this step stores both the transcript and the step records. On
      // storage v1 the default engine keeps only a step's last setState, so each
      // write carries the ones before it.
      let written: Record<string, unknown> = {};
      const params = withParams(stepParams, {
        setState: async (update: Record<string, unknown>) => {
          written = { ...written, ...update };
          await stepParams.setState(written);
        },
      });
      const llmOutput = await executeLLM(params);
      if (llmOutput && llmOutput.stepResult.reason === 'abort') {
        const initData = params.getInitData() as IterationState;
        // Preserve transcript, step records, usage and span bookkeeping, then
        // finish only this iteration. The outer loop still runs its normal
        // terminal side effects. `getState` includes this step's `setState`
        // changes, so each store builds on the state the previous one wrote.
        const executionOutput = await llmMappingStep.execute(
          withParams(params, {
            bail: params.bail<unknown>,
            inputData: {
              llmOutput,
              toolResults: [],
              runId: initData.runId,
              agentId: initData.agentId,
              messageId: initData.messageId,
              state: llmOutput.state ?? initData.state,
            },
          }),
        );
        if (!executionOutput) return executionOutput;
        const { accumulatedSteps, ...update } = createBaseIterationStateUpdate({
          currentState: { ...initData, accumulatedSteps: await loadAccumulatedSteps(params, initData) },
          executionOutput,
        });
        return params.bail<IterationState>({
          ...update,
          ...(await storeAccumulatedSteps(params, accumulatedSteps)),
          agentVersionId: initData.agentVersionId,
          ...(initData.signalsStored ? { signalsStored: true } : {}),
          ...(initData.holdsThreadInStorage ? { holdsThreadInStorage: true } : {}),
          modelList: initData.modelList,
        });
      }
      return llmOutput;
    };

    return (
      this.workflowFactory()({
        id: DurableStepIds.AGENTIC_EXECUTION,
        inputSchema: iterationStateSchema,
        outputSchema: iterationStateSchema,
        options: {
          // Injectable persistence policy (see DurableAgenticWorkflowOptions).
          // The default persists `pending | paused | suspended | running`;
          // `DurableAgent` injects a recovery-aware policy that persists
          // `running` only when crash recovery is enabled.
          shouldPersistSnapshot: this.#shouldPersistSnapshot,
          // When the effective policy excludes `running`, resume claims cannot
          // be written, so per-resume de-dup warnings would fire on every HITL
          // resume. The durable resume path serializes its own resumes, so
          // acknowledge unclaimed resumes. Harmless when `running` is persisted:
          // claims still land and de-dup still works.
          allowUnclaimedResumes: true,
          // A superseded execution must leave the stored run to its new owner
          // (the evented engine otherwise merges, marks failed, or deletes it).
          isOwnershipLostError: isExecutionFenceError,
          isForeignExecution: isForeignExecutionContext,
          watchExecutionLoss,
          // Agent-loop snapshots are pure resume artifacts — strip everything a
          // resume never reads. The declared reads below cover every
          // same-iteration step-result read (see pruneSnapshotHook).
          pruneSnapshot: this.pruneSnapshotHook({
            [toolCallStep.id]: [llmExecutionStep.id],
            [COLLECT_TOOL_RESULTS_STEP_ID]: [llmExecutionStep.id],
          }),
          validateInputs: false,
          // Deliberate divergence from the main loop (#21529): the workflow
          // engine's own step events repeatedly serialized cumulative
          // conversation state and paused the run between model steps.
          // Agent-stream lifecycle chunks are unaffected — llm-execution emits
          // step-start and llm-mapping emits the deferred step-finish straight
          // to pubsub. Main's in-process loop workflow pays no serialization
          // cost for engine step events, so it doesn't set this.
          emitStepEvents: false,
          // Default engine only: nested runs created by execute() reuse the
          // parent run's pubsub so inner events reach the outer subscriber.
          // On the evented engine this flag is a structural no-op — the engine
          // always publishes on the shared `mastra.pubsub`, and the agent's
          // CachingPubSub follows that bus (Phase 2 Item 5). Toggling it to
          // `false` changes nothing there.
          sharePubsub: true,
          // Nothing waits on this nested run by its own id; the agent starts and resumes the outer loop.
          publishNestedFinish: false,
          // Generic boot-time restart must not re-drive agent loops — recovery
          // is owned by the dedicated opt-in path (`recovery.durableAgents:
          // 'auto'`) with leasing/fencing (issue #22598).
          autoRestartActiveRuns: false,
          // Internal durable-agent execution plumbing — hide workflow spans;
          // the agent/tool/model spans within still surface for users.
          tracingPolicy: {
            internal: InternalSpans.WORKFLOW,
          },
        },
      })
        // Step 0: Convert iteration state to LLM input format
        .map(
          async ({ inputData }) => {
            const state = inputData as IterationState;
            return {
              runId: state.runId,
              agentId: state.agentId,
              agentVersionId: state.agentVersionId,
              agentName: state.agentName,
              ...(state.signalsStored ? { signalsStored: true } : {}),
              ...(state.holdsThreadInStorage ? { holdsThreadInStorage: true } : {}),
              messageListState: state.messageListState,
              initialUntaggedSystemMessages: state.initialUntaggedSystemMessages,
              modelConfig: state.modelConfig,
              modelList: state.modelList,
              options: state.options,
              state: state.state,
              messageId: state.messageId,
              requestContextEntries: state.requestContextEntries,
              inputTripwire: state.inputTripwire,
              stepIndex: state.iterationCount,
              signalPreempted: state.lastStepResult?.signalPreempted,
              // Processor hooks receive the running step list (#24293) — the
              // llm-execution step reads it for stepNumber/steps parity with
              // the main loop. Absent when the run keeps it in workflow state.
              accumulatedSteps: state.accumulatedSteps,
              accumulatedUsage: state.accumulatedUsage,
              agentSpanData: state.agentSpanData,
              modelSpanData: state.modelSpanData,
              completionStartTime: state.completionStartTime,
              timeToFirstTokenMs: state.timeToFirstTokenMs,
            };
          },
          { id: 'map-to-llm-input' },
        )
        // Step 1: Execute LLM
        .then(llmExecutionStep)
        // Step 2: Extract tool calls as array for foreach. A foreach sends every item on each item's
        // event, so the items carry the model_step span's id and each tool step looks the span up.
        .map(
          async params => {
            const llmOutput = params.inputData as DurableLLMStepOutput;
            const state = params.getInitData() as IterationState | undefined;
            const sideBySide = toolCallsRunSideBySide({
              options: state?.options,
              toolsMetadata: (await loadRunConstants(params, state)).toolsMetadata,
              toolCalls: llmOutput.toolCalls,
            });
            return (llmOutput.toolCalls ?? []).map(toolCall => ({
              ...toolCall,
              scopeGrant: llmOutput.state?.scopeGrant,
              stepSpanId: (llmOutput.stepSpanData as { id?: string } | undefined)?.id,
              completionStartTime: llmOutput.completionStartTime,
              timeToFirstTokenMs: llmOutput.timeToFirstTokenMs,
              // A suspended step never emits step-finish, so its usage rides on the suspension chunk.
              stepUsage: llmOutput.stepResult?.totalUsage,
              response: llmOutput.response,
              ...(sideBySide ? { sideBySide } : {}),
            })) as DurableToolCallInput[];
          },
          { id: 'extract-tool-calls' },
        )
        // Step 3: Execute each tool call individually (with suspend support).
        // Concurrency is resolved per run from the serialized iteration state:
        // approval/suspend-capable tool sets run sequentially, everything else
        // honors the run's `toolCallConcurrency` (default 10). The workflow graph
        // is shared across runs, so this must be a resolver — never a mutated
        // shared options object.
        .foreach(toolCallStep, {
          concurrency: ({ inputData, getInitData }) => {
            const state = getInitData() as IterationState | undefined;
            const toolCalls = inputData as DurableToolCallInput[];
            // A resolver can't read workflow state. When the run keeps toolsMetadata there,
            // extract-tool-calls already checked the calls against it and marked calls that run side by side.
            if (!state?.toolsMetadata && toolCalls?.length > 1 && !toolCalls.some(toolCall => toolCall.sideBySide)) {
              return 1;
            }
            return resolveDurableToolCallConcurrency({
              options: state?.options,
              toolsMetadata: state?.toolsMetadata,
              toolCalls,
            });
          },
        })
        // Step 4: Collect tool results and bundle with LLM output for mapping step
        .map(
          async ({ inputData, getStepResultAsync, getInitData }) => {
            const toolResults = inputData as DurableToolCallOutput[];
            // Direct read of an earlier step: declared to pruneSnapshotHook above
            // so snapshot pruning keeps it for a crash-restart.
            const llmOutput = (await getStepResultAsync(llmExecutionStep.id)) as DurableLLMStepOutput;
            const initData = getInitData() as IterationState;
            const state = llmOutput?.state ?? initData.state;
            const scopes = readDurableRunScopeGrant(state?.scopeGrant).filter(scope =>
              toolResults.every(result => readDurableRunScopeGrant(result.scopeGrant).includes(scope)),
            );

            return {
              llmOutput,
              toolResults,
              runId: initData.runId,
              agentId: initData.agentId,
              messageId: llmOutput?.stepResult?.messageId ?? initData.messageId,
              state: { ...state, scopeGrant: { version: 1 as const, scopes } },
            };
          },
          { id: COLLECT_TOOL_RESULTS_STEP_ID },
        )
        // Step 5: Map tool results back to state
        .then(llmMappingStep)
        // Step 6: Check for pending background tasks
        .then(backgroundTaskCheckStep)
        // Step 6.5: Drain signals that were queued while tool execution was running
        // within this iteration. Mirrors the non-durable `signalDrainStep` which
        // sits between backgroundTaskCheckStep and isTaskCompleteStep.
        .then(signalDrainStep)
        // Step 7: Map back to iteration state format using shared function
        .map(
          async params => {
            const executionOutput = params.inputData as DurableAgenticExecutionOutput;
            const initData = params.getInitData() as IterationState;

            // Use shared function for base state update
            const { accumulatedSteps, ...baseUpdate } = createBaseIterationStateUpdate({
              currentState: { ...initData, accumulatedSteps: await loadAccumulatedSteps(params, initData) },
              executionOutput,
            });

            // Extend with core-specific fields
            const newIterationState: IterationState = {
              ...baseUpdate,
              ...(await storeAccumulatedSteps(params, accumulatedSteps)),
              agentVersionId: initData.agentVersionId,
              ...(initData.signalsStored ? { signalsStored: true } : {}),
              ...(initData.holdsThreadInStorage ? { holdsThreadInStorage: true } : {}),
              modelList: initData.modelList,
            };

            return newIterationState;
          },
          { id: 'update-iteration-state' },
        )
        // Step 8: Evaluate user-supplied isTaskComplete scorers (if any). Runs as
        // a real step so it shows up in traces and may mutate lastStepResult /
        // messageListState before the dowhile predicate decides whether to loop
        // again. No-op when the run has no policy configured.
        .then(isTaskCompleteStep)
        // Step 9: Goal evaluation. Mirrors the non-durable createGoalStep — judges
        // whether the thread's active objective is satisfied or should continue.
        // No-op when no goal is configured or no active objective exists.
        .then(goalStep)
        .commit()
    );
  }

  /**
   * The dowhile predicate: abort check, feedback two-phase stop, stopWhen
   * evaluation, delegation bail, inter-iteration signal drain, the
   * onIterationComplete hook, response-message boundary rotation, and the
   * iteration-complete observability event.
   */
  protected override buildContinuationPredicate(): LoopContinuationPredicate {
    return async (params: any) => {
      const state = params.inputData as IterationState;
      const steps = await loadAccumulatedSteps(params, state);
      const initData = params.getInitData() as DurableAgenticWorkflowInput;
      const rt = this.resolveRuntime(params);
      const runDefaults = await restoreRunDefaults({
        mastra: rt.mastra,
        runId: rt.runId,
        agentId: rt.agentId,
        agentVersionId: state.agentVersionId ?? initData.agentVersionId,
        options: state.options ?? initData.options,
        requestContext: () =>
          restoreRequestContext(
            state.requestContextEntries ?? initData.requestContextEntries,
            params.requestContext,
            undefined,
            state.state?.scopeGrant,
          ),
        stepContext: params.requestContext,
        logger: rt.logger,
      });
      rt.stopWhen = runDefaults.stopWhen;
      rt.onIterationComplete = runDefaults.onIterationComplete;

      // Opened once per step; the abort exits below emit before it is opened.
      let transcript: Awaited<ReturnType<typeof openMessageListState>> | undefined;
      const emitStepFinish = async (isContinued: boolean) => {
        if (state.lastStepResult) {
          state.lastStepResult.isContinued = isContinued;
        }

        const deferredChunk = buildDeferredStepFinishChunk({ ...state, accumulatedSteps: steps }, isContinued);
        state.deferredStepFinishChunk = undefined;
        if (!deferredChunk) return;

        // Carry the step's response messages so `onStepFinish(event).response.messages` and
        // `output.steps[i].response.messages` match the regular loop (#26780). Only the part that
        // changed since the previous step-finish is sent; readers rebuild the list. The cursor
        // travels with the iteration state, so a step on another worker continues it, and each
        // execution of the run (each claim: start, resume, recovery) starts over with the whole list.
        let nextCursor: ResponseMessagesCursor | undefined;
        let list: ReturnType<typeof createRunMessageList> | undefined;
        try {
          list = createRunMessageList({ mastra: rt.mastra }).deserialize(
            (transcript ?? (await openMessageListState(params, state))).read(),
          );
          const producer =
            getExecutionClaim(params.requestContext, state.runId)?.executionId ??
            `${state.runId}:${currentRunGeneration(state.runId) ?? 0}`;
          let cursor: ResponseMessagesCursor | { producer: string } =
            state.responseMessagesCursor?.producer === producer ? state.responseMessagesCursor : { producer };
          // A reader that attaches mid-run on a bus that keeps no history can only place whole lists.
          if ('fingerprints' in cursor && !runTopicReplays(rt)) {
            cursor = { ...cursor, fingerprints: [] };
          }
          const { diff, cursor: next } = diffResponseMessages(cursor, list.get.response.aiV5.model());
          deferredChunk.payload._durableResponseMessagesDiff = diff;
          nextCursor = next;
        } catch (error) {
          rt.logger?.warn?.(`[DurableAgent] Could not rebuild step-finish messages: ${error}`);
        }

        // Before the chunk, so run hooks and the defaults' onStepFinish finish before the caller's
        // onStepFinish, as on the regular loop. A failed step is reported by onError.
        const finishReason: string = deferredChunk.payload?.stepResult?.reason ?? 'unknown';
        if (finishReason !== 'error') recordCompletedStepsUsage(rt.runId, rt.mastra, state.accumulatedUsage);
        await fireDurableStepFinishHooks(
          {
            mastra: rt.mastra,
            agentId: rt.agentId,
            runId: rt.runId,
            threadId: rt.threadId,
            resourceId: rt.resourceId,
            requestContext: restoreRequestContext(
              state.requestContextEntries ?? initData.requestContextEntries,
              params.requestContext,
              getLiveRunRequestContext(getRunRegistryEntry(rt.runId, rt.mastra), rt.runId, params.requestContext),
              state.state?.scopeGrant,
            ),
          },
          {
            agentVersionId: state.agentVersionId ?? initData.agentVersionId,
            logger: rt.logger,
            options: state.options ?? initData.options,
            stepContext: params.requestContext,
          },
          {
            finishReason,
            steps,
            accumulatedUsage: state.accumulatedUsage,
            servedBy: state.lastResponse?.servedBy,
            report: () =>
              durableStepFinishEvent({
                runId: state.runId,
                runSteps: steps,
                chunk: deferredChunk,
                messageList: list,
                model: durableReportModel(initData.modelConfig),
              }),
          },
        );

        try {
          // The one chunk of a run that is not final at the source: it goes out unmarked, and the
          // starting process's reader runs the output processors over it. ChannelReplyStreamProcessor
          // pairs step-finish with the step's earlier parts, so it needs the state of the process that
          // ran the model step, after the step's tools ran. This process may hold neither, and the model
          // step runs before the tools. Processor state shared across servers is Linear COR-1401. The
          // step-finish of a failed step goes out the same way (llm-execution's emitFatalErrorBail).
          await this.emitChunk(rt, deferredChunk);
          if (nextCursor) state.responseMessagesCursor = nextCursor;
        } catch (error) {
          rt.logger?.warn?.(`[DurableAgent] Failed to emit deferred step-finish: ${error}`);
          // The event may have reached the log anyway: number the next one after it, and make it
          // the whole list so readers don't need to know which list this one gave.
          if (nextCursor) state.responseMessagesCursor = { ...nextCursor, fingerprints: [] };
        }
      };

      // ── Abort check ────────────────────────────────────────────────
      // If the abort signal has fired, stop the loop immediately.
      // The llm-execution step may have already emitted the ABORT event
      // and returned a clean output, but the signal may also have fired
      // between steps (e.g. inside a tool). Override the stepResult
      // reason so the FINISH event carries 'abort' and the client sees
      // the correct finishReason.
      if (rt.abortSignal?.aborted) {
        // A run-level budget expiry (`modelSettings.timeout.totalMs`, #21724)
        // is a failure, not a cancellation. If the budget expired between
        // steps (e.g. inside a tool call), run one more llm-execution
        // iteration: its early abort guard routes total timeouts through the
        // fatal error path (error chunk + stepResult.reason 'error'), after
        // which this guard sees reason 'error' and stops the loop keeping
        // that reason intact.
        const abortReason = getAbortReason(rt.abortSignal);
        const isTotalTimeout = isMastraTimeoutError(abortReason) && abortReason.timeoutType === 'total';
        if (isTotalTimeout && state.lastStepResult?.reason !== 'error') {
          await emitStepFinish(true);
          return true;
        }
        // The parked step completed before the run-level abort was observed. Emit its own outcome
        // before recording the abort on loop state so consumers keep the completed step boundary.
        await emitStepFinish(state.lastStepResult?.isContinued === true);
        if (state.lastStepResult) {
          state.lastStepResult.reason = isTotalTimeout ? 'error' : 'abort';
        }
        return false;
      }

      // The transcript lives in workflow state, or on the iteration state for
      // runs that thread it through step payloads. Writes below land on
      // whichever object holds it; both persist into the next iteration.
      transcript = await openMessageListState(params, state);

      // ── Inter-iteration signal drain ──────────────────────────────
      // Mirror the non-durable agentic-loop predicate: drain pending
      // signals that were queued while the previous iteration was
      // running. If signals are present, mark a response boundary,
      // rotate the messageId, add them to the transcript, emit them
      // to the stream, and force continuation so the LLM sees them.
      // Runs before the continuation decision (matching the main loop) so
      // stopWhen still applies to a signal-forced turn.
      // Behavior shared with the main-loop predicate via
      // `drainSignalsToTranscript`; this site owns the pubsub guard (don't
      // consume signals without a transport to emit them on) and the
      // serialize/deserialize glue. Drain is best-effort: failures inside the
      // core resolve to `drained: false` and the next iteration runs with the
      // un-drained state.
      let drainForcedContinue = false;
      const stored = this.#storedSignalDrain(params, rt);
      const drainPendingSignals = stored?.drain ?? rt.drainPendingSignals;
      if (rt.pubsub && drainPendingSignals) {
        try {
          let drainList: ReturnType<typeof createRunMessageList> | undefined;
          const list = () => (drainList ??= createRunMessageList({ mastra: rt.mastra }).deserialize(transcript.read()));
          const drainOutcome = await drainSignalsToTranscript({
            drainPendingSignals,
            rotateResponseMessageId: () => list().rotateResponseMessageId(),
            addSignal: signal => list().addSignal(signal),
            emitChunk: chunk => this.#emitSignalPart(rt, params, chunk),
            // Durable's shipped contract: drain is best-effort — redelivery
            // re-runs this site and signals stay queued on failure.
            errorPolicy: 'best-effort',
            logger: rt.logger,
          });
          const consumed = stored?.state();
          if (drainOutcome.drained && drainList) {
            state.messageId = drainOutcome.nextMessageId;
            const drainedState = drainList.serialize();
            stored?.captureForDeadline(drainedState);
            transcript.write(drainedState, consumed);

            // Force continuation — the LLM must see the injected signals
            if (state.lastStepResult) {
              state.lastStepResult.isContinued = true;
            }
            drainForcedContinue = true;
          }
        } catch {
          // serialize() is best-effort too; state keeps the pre-drain
          // messageListState if it throws.
        }
      }

      if (state.lastStepResult?.signalPreempted) return state.lastStepResult.isContinued === true;

      const runMaxSteps = rt.maxSteps;

      // Lazy message-list rehydration for the onIterationComplete hook: the
      // callback's messages snapshot and any injected feedback share one
      // instance, re-serialized into state when feedback lands. Only
      // deserialized when the hook actually runs.
      let callbackListInstance: ReturnType<typeof createRunMessageList> | undefined;
      const callbackList = () => {
        if (!callbackListInstance) {
          callbackListInstance = createRunMessageList({ mastra: rt.mastra });
          try {
            callbackListInstance.deserialize(transcript.read());
          } catch {
            // If deserialization fails, callback sees empty messages
          }
        }
        return callbackListInstance;
      };

      // Shared continuation decision: two-phase feedback stop, stopWhen (read
      // from the in-process registry — the predicate is a closure and can't
      // survive the wire; cross-process engines fall back to maxSteps only),
      // delegation bail, and the onIterationComplete ladder (see
      // `decideContinuation` for the per-engine policy). This engine (and
      // evented/inngest, which inherit through this builder) runs the
      // `durable` ladder — hard stops, gated stopWhen, and the two-phase
      // stop past stopWhen, all grounded in persisted step records under
      // at-least-once redelivery. `runMaxSteps` is always finite here, so
      // the default ladder's hasFiniteMaxSteps question never arises.
      const stopWhen = rt.stopWhen
        ? (Array.isArray(rt.stopWhen) ? rt.stopWhen : [rt.stopWhen]).map(condition => async (context: any) => {
            try {
              return await (condition as (context: any) => boolean | PromiseLike<boolean>)(context);
            } catch (error) {
              const originalError = getErrorFromUnknown(error);
              // A throwing predicate is deterministic; redelivering the event would only rerun it.
              throw markNonRedeliverable(
                new MastraError(
                  {
                    id: DURABLE_STOP_WHEN_ERROR_ID,
                    domain: ErrorDomain.AGENT,
                    category: ErrorCategory.USER,
                    text: originalError.message,
                    details: { name: originalError.name, message: originalError.message },
                  },
                  originalError,
                ),
              );
            }
          })
        : undefined;
      const decision = await decideContinuation({
        policy: { mode: 'durable' },
        pendingFeedbackStop: state.pendingFeedbackStop ?? false,
        llmWantsToContinue: state.lastStepResult?.isContinued === true || drainForcedContinue,
        // Processor retry steps re-run the same step, so only real LLM steps count against maxSteps.
        // Retries stay bounded by maxProcessorRetries.
        underMaxSteps: steps.filter(s => s.finishReason !== 'retry').length < runMaxSteps,
        steps: durableStopConditionSteps(steps),
        stopWhen,
        consumeDelegationBail: () => {
          if (state.delegationBailed) {
            // Reset the flag so it doesn't carry forward
            state.delegationBailed = false;
            return true;
          }
          return false;
        },
        backgroundTaskPending: state.backgroundTaskPending,
        onIterationComplete: rt.onIterationComplete,
        buildIterationContext: isFinal => {
          const lastStep = steps[steps.length - 1];
          return {
            iteration: steps.length,
            maxIterations: runMaxSteps,
            text: lastStep?.text ?? '',
            toolCalls: (lastStep?.toolCalls ?? []).map((tc: any) => ({
              id: tc.toolCallId || tc.id || '',
              name: tc.toolName || tc.name || '',
              args: (tc.args || {}) as Record<string, unknown>,
            })),
            toolResults: (lastStep?.toolResults ?? []).map((tr: any) => ({
              id: tr.toolCallId || tr.id || '',
              name: tr.toolName || tr.name || '',
              result: normalizeToolOutput(tr.result).output,
              error: tr.error,
            })),
            isFinal,
            finishReason: lastStep?.finishReason ?? 'unknown',
            runId: state.runId,
            threadId: rt.threadId,
            resourceId: rt.resourceId,
            agentId: rt.agentId,
            agentName: rt.agentName ?? rt.agentId,
            messages: callbackList().get.all.db(),
          };
        },
        injectFeedback: feedback => {
          // Inject feedback as a synthetic assistant message so the LLM
          // sees it on the next turn. Mirror the regular agent: mark it
          // with completionResult.suppressFeedback so isTaskComplete
          // scorers skip it.
          const feedbackId = rt.mastra?.generateId?.() ?? globalThis.crypto?.randomUUID?.() ?? `msg_${Date.now()}`;
          callbackList().add(
            {
              id: feedbackId,
              createdAt: new Date(),
              type: 'text',
              role: 'assistant',
              content: {
                parts: [{ type: 'text', text: feedback }],
                metadata: {
                  mode: 'stream',
                  iterationFeedback: true,
                  completionResult: { suppressFeedback: true },
                },
                format: 2,
              },
            } as any,
            'response',
          );
          // Re-serialize the updated messageList
          transcript.write(callbackList().serialize());
        },
        logger: rt.logger,
      }).catch(async error => {
        if ((error as { id?: unknown })?.id !== DURABLE_STOP_WHEN_ERROR_ID) {
          await emitStepFinish(state.lastStepResult?.isContinued === true);
        } else {
          // What onError reports when stopWhen throws: the step it was asked about completed, and no onStepFinish
          // reported it.
          recordCompletedStepsUsage(rt.runId, rt.mastra, state.accumulatedUsage);
          withRunUsage(error, { usage: runHookUsage(steps.at(-1)?.usage) });
        }
        throw error;
      });

      state.pendingFeedbackStop = decision.nextPendingFeedbackStop;
      state.tracingStopCause = decision.stopCause;
      // Also on the registry, which the final step still falls back to.
      const tracingRegistry = getRunRegistryEntry(state.runId, rt.mastra);
      if (tracingRegistry) tracingRegistry.tracingStopCause = decision.stopCause;
      const isFinal = decision.isFinal;
      await emitStepFinish(!isFinal);

      // Like Agent, ordinary iterations keep the same response message; the next LLM step opens
      // a step-start boundary inside it (#26332).

      // Emit an iteration-complete event for observability. This fires after
      // every iteration (including the last one) so client-side callbacks
      // (via stream-adapter) can track progress. The in-process callback
      // above has already been evaluated and its result applied to the
      // continuation decision.
      if (rt.pubsub) {
        const lastStep = steps[steps.length - 1];
        await emitIterationCompleteEvent(rt.pubsub, state.runId, {
          iteration: state.iterationCount,
          maxIterations: runMaxSteps,
          text: lastStep?.text,
          toolCalls: lastStep?.toolCalls,
          toolResults: lastStep?.toolResults,
          isFinal,
          finishReason: lastStep?.finishReason,
          runId: state.runId,
          threadId: rt.threadId,
          resourceId: rt.resourceId,
          agentId: initData.agentId,
          agentName: initData.agentName,
        });
      }

      return !isFinal;
    };
  }

  /**
   * The outer loop workflow: init iteration state → dowhile(single iteration,
   * continuation predicate) → finalize (output mapping, memory persistence,
   * finish event, span closure) → fire-and-forget scorers.
   */
  override build() {
    return (
      this.workflowFactory()({
        id: DurableStepIds.AGENTIC_LOOP,
        inputSchema: durableAgenticInputSchema,
        outputSchema: durableAgenticOutputSchema,
        options: {
          // Same injectable policy as the iteration workflow above.
          shouldPersistSnapshot: this.#shouldPersistSnapshot,
          // See the iteration workflow comment above — the effective
          // policy may exclude `running`, in which case resume claims cannot
          // be de-duplicated.
          allowUnclaimedResumes: true,
          // listSuspendedRuns() reads this row's status, so a resume must flip it
          // off `suspended` even when `running` checkpoints are skipped (#27619).
          persistResumeClaim: true,
          isOwnershipLostError: isExecutionFenceError,
          isForeignExecution: isForeignExecutionContext,
          watchExecutionLoss,
          // Agent-loop snapshots are pure resume artifacts — strip everything a
          // resume never reads. This loop reads iteration state from workflow
          // `value`, so it has no declared step-result reads (see pruneSnapshotHook).
          // Runs stored as v2 (see autoStorageVersion) skip this.
          pruneSnapshot: this.pruneSnapshotHook(),
          autoStorageVersion: this.#options?.autoStorageVersion,
          // Snapshots written up to the end reference this process's saved
          // rows, so release them only once the run has persisted its result.
          // A suspended run releases too: it may wait indefinitely, and on
          // resume `hydrate` reloads the rows it references from storage.
          onFinish: ({ getInitData }) => {
            releaseMessageListState({ getInitData });
          },
          validateInputs: false,
          // Engine step events off for the same reason as the iteration
          // workflow (#21529) — see singleIterationWorkflow.
          emitStepEvents: false,
          // Generic boot-time restart must not re-drive agent loops — recovery
          // is owned by the dedicated opt-in path (`recovery.durableAgents:
          // 'auto'`) with leasing/fencing (issue #22598).
          autoRestartActiveRuns: false,
          // The native evented engine saves a suspension after the tool step that raised it returns, so
          // the step captures its prompts and they are published here, once it can be answered (COR-1627).
          ...(this.#options?.engine === 'evented'
            ? {
                onSuspendPersisted: async ({ runId, pubsub, requestContext, result, mastra }) => {
                  const claim = getExecutionClaim(requestContext, runId);
                  const captured = publishesToReplay(result, runId, claim?.executionId);
                  if (captured.publishes.length === 0) return;
                  const agentId = claim?.agentId ?? captured.agentId;
                  // Through the producer the step would have published with, which also writes the thread.
                  const target = agentId
                    ? withExecutionStreamProducer(pubsub, {
                        runId,
                        agentId,
                        mastra: mastra as Mastra | undefined,
                        claim,
                      })
                    : pubsub;
                  const publishes = captured.publishes;
                  for (const { topic, event } of publishes) {
                    if (topic === ON_SUSPEND_HOOKS_TOPIC) {
                      await fireCapturedSuspendHooks(event as CapturedSuspendHooks, {
                        mastra: mastra as Mastra | undefined,
                        requestContext,
                        logger: mastra?.getLogger?.(),
                      });
                      continue;
                    }
                    try {
                      await target.publish(topic, event as Parameters<PubSub['publish']>[1]);
                    } catch (error) {
                      mastra?.getLogger?.()?.error?.(`Couldn't publish a suspension event of run ${runId}`, { error });
                    }
                  }
                },
              }
            : {}),
          // Internal durable-agent execution plumbing — see singleIterationWorkflow.
          tracingPolicy: {
            internal: InternalSpans.WORKFLOW,
          },
        },
      })
        // Initialize iteration state from input
        .map(
          async params => {
            const {
              messageListState: inputMessageListState,
              toolsMetadata,
              agentSpanData,
              ...input
            } = params.inputData as DurableAgenticWorkflowInput;
            // A restart reads the input back from a snapshot, which keeps saved messages as refs.
            const messageListState = await hydrateMessageListState(params, inputMessageListState);
            const initialMessageList = createRunMessageList({
              mastra: params.mastra as Mastra | undefined,
            }).deserialize(messageListState);
            // The transcript and the step records ride in workflow state from
            // here on: each persisted snapshot then holds one copy (in `value`)
            // rather than one per step payload. Steps read and update them
            // there. One write: on storage v1 the default engine keeps only a
            // step's last setState. The run's constants are stored there too
            // (see loadRunConstants).
            await params.setState({
              accumulatedSteps: [],
              messageListState: await dehydrateMessageListState(params, messageListState),
              initialUntaggedSystemMessages: initialMessageList.getSystemMessages(),
              toolsMetadata,
              ...(agentSpanData ? { agentSpanData } : {}),
              // A follow-up turn starts with its first signal as input. When memory didn't save that
              // signal's row before the start, the run's first request claims it with the rest, so
              // listing it here keeps it from being added twice and lets the run's close settle it.
              ...(input.signalsStored
                ? { [CONSUMED_SIGNAL_IDS_KEY]: inputSignalIds(initialMessageList, messageListState) }
                : {}),
            });
            const iterationState: IterationState = {
              ...input,
              iterationCount: 0,
              accumulatedUsage: {
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
              },
              usageAggregationVersion: 1,
              generationReportedUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
              lastStepResult: undefined,
            };
            return iterationState;
          },
          { id: 'init-iteration-state' },
        )
        // Run the agentic loop with dowhile
        .dowhile(this.buildIterationWorkflow(), markFrameworkCondition(this.buildContinuationPredicate()))
        // Map final state to output format, run output processors, persist memory, emit finish
        .map(
          async params => {
            const { inputData, mastra, requestContext, tracingContext } = params;
            const state = inputData as IterationState;
            const initData = params.getInitData() as DurableAgenticWorkflowInput;

            const runPubsub = (params as any)[PUBSUB_SYMBOL] as PubSub | undefined;
            const pubsub =
              runPubsub &&
              withExecutionStreamProducer(runPubsub, {
                runId: state.runId,
                agentId: state.agentId,
                mastra,
                claim: getExecutionClaim(requestContext, state.runId),
                // After a tripwire part, the finish chunks and FINISH stay off the thread, including after this
                // step's own tripwire, which closes the state as it is written.
                threadState: { closed: state.threadTripwire === true },
              });
            const logger = mastra?.getLogger?.();

            const storedSteps = await loadAccumulatedSteps(params, state);
            const steps = expandDurableSteps(storedSteps);

            // Extract final text from last step
            const lastStep = storedSteps[storedSteps.length - 1];
            let finalText = lastStep?.text;

            const messageListState = await readMessageListState(params, state);

            // Read before the finish side effects: saving moves messages out of the input/response
            // sets, and plain builds its finish envelope before saving too.
            const finalMessageList = createRunMessageList({}).deserialize(messageListState);
            const finishMessages = {
              all: finalMessageList.get.all.aiV5.model(),
              user: finalMessageList.get.input.aiV5.model(),
              nonUser: finalMessageList.get.response.aiV5.model(),
            };

            const reg = getRunRegistryEntry(initData.runId, mastra as Mastra | undefined);
            let observability: ObservabilityInstance | undefined;
            let segment: ReturnType<typeof segmentSpanData> | undefined;
            let agentSpan: Span<SpanType.AGENT_RUN> | undefined;
            try {
              observability = (mastra as Mastra | undefined)?.observability?.getSelectedInstance({ requestContext });
              segment = segmentSpanData(requestContext, initData.runId, initData, reg);
              agentSpan = liveOrRebuiltAgentSpan(segment.agentSpanData, reg, observability);
            } catch (error) {
              logger?.warn?.(`[DurableAgent] Error resolving the run span: ${error}`);
            }

            const finishResult = await runDurableFinishSideEffects({
              runId: state.runId,
              initData: { ...initData, state: state.state },
              messageListState,
              mastra: mastra as Mastra | undefined,
              requestContext,
              tracingContext: agentSpan ? { currentSpan: agentSpan } : tracingContext,
              logger,
              messageId: state.messageId,
              outputResult: {
                text: finalText ?? '',
                usage: state.accumulatedUsage,
                finishReason: state.lastStepResult?.reason ?? 'unknown',
                steps,
              },
            });
            const rewrittenStepTexts = finishResult.rewrittenStepTexts;
            const textRewritten = !!lastStep && (finishResult.outputTextChanged || !!rewrittenStepTexts);
            if (rewrittenStepTexts) {
              for (const [index, text] of rewrittenStepTexts.entries()) {
                storedSteps[index] = { ...storedSteps[index]!, text };
                steps[index] = { ...steps[index]!, text };
              }
              finalText = finishResult.outputText;
            } else if (lastStep && finishResult.outputTextChanged) {
              lastStep.text = finishResult.outputText;
              steps[steps.length - 1] = { ...steps[steps.length - 1]!, text: finishResult.outputText };
              finalText = finishResult.outputText;
            }

            const tripwire = finishResult.tripwire;
            // A process without the call's own outputProcessors leaves every chunk to the reader, unmarked.
            const finalMark = leavesOutputProcessorsToCaller(
              initData.options,
              getRunRegistryEntry(state.runId, mastra as Mastra | undefined),
              requestContext,
              state.runId,
            )
              ? undefined
              : true;
            if (pubsub && !tripwire) {
              // The structuring model's chunks are final: plain's StructuredOutputProcessor enqueues them
              // past the output processors, so readers must not run processors over them again. They
              // stay after step-finish, where the structuring pass runs (D2).
              for (const chunk of finishResult.structuredOutputChunks ?? []) {
                await emitChunkEvent(pubsub, state.runId, { ...chunk, runId: state.runId } as any, true);
              }
            }

            if (pubsub) {
              for (const chunk of finishResult.outputResultChunks ?? []) {
                await emitChunkEvent(pubsub, state.runId, chunk, true);
              }
            }

            if (tripwire && pubsub) {
              // Marked processed: plain enqueues a processor's tripwire past the output processors.
              await emitChunkEvent(
                pubsub,
                state.runId,
                { type: 'tripwire', runId: state.runId, from: ChunkFrom.AGENT, payload: tripwire },
                finalMark,
              );
            }

            // generateTitle.emitEvent: hold FINISH until the title is saved, then stream it as a
            // transient chunk so consumers see it before the stream closes (as the in-process loop does).
            if (pubsub && !tripwire && finishResult.titleForStream) {
              const title = await finishResult.titleForStream;
              if (title && initData.state?.threadId) {
                // Marked processed: plain writes the title through the finish writer, past the output processors.
                await emitChunkEvent(
                  pubsub,
                  state.runId,
                  { type: 'data-thread-title', data: { threadId: initData.state.threadId, title }, transient: true },
                  finalMark,
                );
              }
            }

            const finalOutput = {
              messageListState: finishResult.messageListState,
              messageId: state.messageId,
              stepResult: tripwire
                ? { ...(state.lastStepResult ?? { warnings: [] }), reason: 'tripwire' as const, isContinued: false }
                : state.lastStepResult || {
                    reason: 'stop',
                    warnings: [],
                    isContinued: false,
                  },
              output: {
                text: finalText,
                usage: state.accumulatedUsage,
                // Saved with the run, so keep tool outputs compacted; the stream adapter expands them.
                steps: storedSteps,
              },
              state: state.state,
            };

            // The state carries the facts across workers; the registry is the fallback for
            // runs whose snapshots predate those fields.
            const stopCause = state.tracingStopCause ?? reg?.tracingStopCause;

            // Before FINISH: the process that started the run reacts to it by looking for the thread's
            // next turn, and a send after the close gets `run-closed` instead of waiting on this run.
            const closing = closeStoredSignalRun({
              mastra: mastra as Mastra | undefined,
              runId: state.runId,
              input: initData,
              requestContext,
              state: () => params.getState([CONSUMED_SIGNAL_IDS_KEY]),
            });
            if (closing) await closing;

            // Background results this process is still processing go out before FINISH, after which no
            // reader takes them. At the limit each call still pending gets a fixed tool-error instead, so
            // the stream ends with an outcome for every call; its result, already saved, is then not
            // published. Publishes in another process are not seen here (COR-1710).
            if (
              !(await awaitCompletionPublishes(getRunRegistryEntry(state.runId, mastra as Mastra | undefined), {
                abandonAtLimit: true,
              }))
            ) {
              logger?.warn?.('[DurableAgent] Background task results are still being processed at the end of the run', {
                runId: state.runId,
              });
            }

            // A background result that finishes from here on goes out unprocessed: no reader takes it.
            markRunEnded(state.runId, mastra as Mastra | undefined);

            const finishData = {
              output: finalOutput.output,
              stepResult: finalOutput.stepResult,
              messages: finishResult.finishMessages ?? finishMessages,
              ...(textRewritten && { textRewritten }),
              ...(stopCause && { stopCause }),
            };
            const finishReason = finalOutput.stepResult?.reason;

            // A failed run is reported by onError, where it failed; an aborted one by onAbort. The run hooks'
            // agent and context are read before FINISH, after which the process that started the run can drop
            // its registry entry.
            const finishEntry = getRunRegistryEntry(state.runId, mastra as Mastra | undefined);
            const finishHookEvent = {
              mastra: mastra as Mastra | undefined,
              agentId: state.agentId,
              runId: state.runId,
              threadId: initData.state?.threadId,
              resourceId: initData.state?.resourceId,
              requestContext: restoreRequestContext(
                state.requestContextEntries ?? initData.requestContextEntries,
                requestContext,
                getLiveRunRequestContext(finishEntry, state.runId, requestContext),
                state.state?.scopeGrant,
              ),
            };

            if (pubsub) {
              await emitFinishEvent(pubsub, state.runId, finishData);
            }

            // After FINISH, so a slow hook or defaults callback can't keep the caller waiting past the run's
            // deadline and fail a run that finished.
            await fireDurableFinishHooks(
              finishHookEvent,
              {
                agent: finishEntry?.agent,
                agentVersionId: state.agentVersionId ?? initData.agentVersionId,
                logger,
                options: state.options ?? initData.options,
                stepContext: requestContext,
                entry: finishEntry,
              },
              {
                finishReason: finishReason ?? 'unknown',
                text: finalText ?? '',
                accumulatedUsage: state.accumulatedUsage,
                report: async () =>
                  durableFinishEvent<any>({
                    runId: state.runId,
                    model: durableReportModel(initData.modelConfig),
                    data: finishData,
                    steps: await durableReportSteps(finalOutput.output.steps, state.runId),
                    messages: finishData.messages?.nonUser ?? [],
                    object: finishResult.object,
                    // Known only to the caller's stream, which parsed the object.
                    usedFallbackValue: undefined,
                    error: undefined,
                    // The provider request, when this process ran the run's last model call.
                    request: TERMINAL_REQUEST_REASONS.includes(finishReason ?? '')
                      ? finishEntry?.runScope?.get(LOCAL_MODEL_REQUEST_KEY)
                      : undefined,
                    response: {
                      id: state.lastResponse?.id,
                      modelId: state.lastResponse?.modelId,
                      messages: finishData.messages?.nonUser ?? [],
                    },
                  }),
                reportAbort: async () => ({
                  steps: await durableReportSteps(finalOutput.output.steps),
                  text: finalText ?? '',
                }),
              },
            );

            // Keep title generation inside the workflow lifecycle so durable workers do not
            // abandon it, but wait only after FINISH has released stream/generate callers.
            await finishResult.titleGeneration;

            const recordedTermination = state.tracingTermination ?? reg?.tracingTermination;
            if (!stopCause && (finishReason === 'stop' || finishReason === 'tool-calls')) {
              logger?.warn?.(
                `[DurableAgent] Run ${state.runId} has no recorded stop cause; its span outcome is unknown`,
              );
            }
            const runTripwire = tripwire ?? state.lastStepResult?.tripwire ?? initData.inputTripwire;
            const termination =
              ['tripwire', 'error'].includes(finishReason ?? '') && recordedTermination
                ? recordedTermination
                : agentLoopTermination({
                    stopCause,
                    delegationFailure: state.tracingDelegationFailure ?? reg?.tracingDelegationFailure,
                    finishReason,
                    tripwire: runTripwire,
                    maxSteps: initData.options?.maxSteps,
                  });

            // End MODEL_GENERATION then AGENT_RUN once at completion. After a resume the
            // originals were ended as `suspended`, so end the pair the resume carried.
            try {
              // Rebuilt spans end from snapshots taken at run start, so the clocks the
              // steps carried are applied here.
              const clocks = carriedSpanClocks(reg, state, segment?.carried);
              if (observability) {
                const modelSpanData = segment?.modelSpanData;
                if (modelSpanData) {
                  const modelSpan =
                    liveSegmentSpan(modelSpanData, reg?.resumeModelSpan, reg?.modelSpan) ??
                    (observability.rebuildSpan(modelSpanData) as AIModelGenerationSpan | undefined);
                  // A hidden generation reports its usage on its parent; a rebuilt one has no live parent.
                  if (modelSpan?.isInternal) modelSpan.parent ??= agentSpan;
                  // Surface every tool call made during the run so exporters (e.g. PostHog)
                  // see the same { toolCallId, toolName, args } shape as the in-process loop.
                  const toolCalls = steps.flatMap(step =>
                    ((step.toolCalls ?? []) as DurableToolCallInput[]).map(tc => ({
                      toolCallId: tc.toolCallId,
                      toolName: tc.toolName,
                      args: tc.args,
                    })),
                  );
                  const usageIncomplete = isUsageIncomplete(state.accumulatedUsage);
                  // The span was opened for the run's first model. Name the model that answered,
                  // so the generation and its cost are not booked on a model that failed.
                  const servedBy = state.lastResponse?.servedBy;
                  const servedName = servedBy && `llm: '${servedBy.modelId}'`;
                  if (servedName && modelSpan && modelSpan.name !== servedName) modelSpan.update({ name: servedName });
                  modelSpan?.createTracker()?.endGeneration({
                    ...termination,
                    output: {
                      text: finalText,
                      object: finishResult.object,
                      toolCalls: toolCalls.length ? toolCalls : undefined,
                    },
                    attributes: {
                      finishReason: finalOutput.stepResult?.reason,
                      ...(usageIncomplete ? { usageIncomplete: true } : {}),
                      ...clocks,
                      responseId: state.lastResponse?.id,
                      responseModel: state.lastResponse?.modelId,
                      ...(servedBy ? { model: servedBy.modelId, provider: servedBy.provider } : {}),
                    },
                    usage: subtractReportedUsage(
                      usageIncomplete ? calculateObservedUsage(steps) : state.accumulatedUsage,
                      state.generationReportedUsage,
                    ),
                    // Cost the provider reported itself is used in place of an estimate.
                    stepProviderMetadata: state.reportedCosts
                      ?.slice(state.generationReportedSteps ?? 0)
                      .map(cost => cost ?? undefined),
                  });
                }
                agentSpan?.end({
                  ...termination,
                  output: {
                    text: finalText,
                    object: finishResult.object,
                    ...(runTripwire ? { tripwire: runTripwire } : {}),
                  },
                  attributes: {
                    ...clocks,
                    ...(runTripwire
                      ? {
                          tripwireAbort: {
                            reason: runTripwire.reason,
                            processorId: runTripwire.processorId,
                            retry: runTripwire.retry,
                            metadata: runTripwire.metadata,
                          },
                        }
                      : {}),
                  },
                });
              }
            } catch (error) {
              logger?.warn?.(`[DurableAgent] Error ending observability spans: ${error}`);
            }

            // A recovery that finds this step saved ends its own spans with the same outcome and
            // republishes FINISH with the same stop cause.
            return { ...finalOutput, tracingTermination: termination, ...(stopCause && { stopCause }) };
          },
          { id: MAP_FINAL_OUTPUT_STEP_ID },
        )
        // Execute scorers (fire-and-forget, doesn't affect main result)
        .map(
          async params => {
            const { inputData, getInitData, mastra, requestContext, tracingContext } = params;
            const initData = getInitData() as DurableAgenticWorkflowInput;
            if (initData.scorers && Object.keys(initData.scorers).length > 0) {
              try {
                // Both transcripts may come back from a snapshot that keeps saved messages as refs.
                const [initial, final] = await Promise.all([
                  hydrateMessageListState(params, initData.messageListState),
                  hydrateMessageListState(params, inputData.messageListState),
                ]);
                const reg = getRunRegistryEntry(initData.runId, mastra as Mastra | undefined);
                const { agentSpanData } = segmentSpanData(requestContext, initData.runId, initData, reg);
                const agentSpan = liveOrRebuiltAgentSpan(
                  agentSpanData,
                  reg,
                  (mastra as Mastra | undefined)?.observability?.getSelectedInstance({ requestContext }),
                );
                void executeDurableAgentScorers({
                  initData: { ...initData, messageListState: initial },
                  finalOutput: { ...inputData, messageListState: final },
                  mastra: mastra as Mastra | undefined,
                  requestContext,
                  tracingContext: agentSpan ? { currentSpan: agentSpan } : tracingContext,
                  loadStoredMessages: loadRunStoredMessages(params),
                  scorerInstances: takeRunScorerInstances(initData.runId, mastra as Mastra | undefined),
                }).catch(error => mastra?.getLogger?.()?.warn?.(`[DurableAgent] Skipped scorers: ${error}`));
              } catch (error) {
                mastra?.getLogger?.()?.warn?.(`[DurableAgent] Skipped scorers: ${error}`);
              }
            }

            return inputData;
          },
          { id: 'execute-scorers' },
        )
        .commit()
    );
  }
}
