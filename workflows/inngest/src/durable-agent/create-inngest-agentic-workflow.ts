import {
  buildDeferredStepFinishChunk,
  durableStopConditionSteps,
  withoutReportParts,
  withoutRunHookParts,
} from '@internal/core/durable';
import {
  createDurableBackgroundTaskCheckStep,
  createDurableGoalStep,
  createDurableIsTaskCompleteStep,
  createDurableLLMExecutionStep,
  createDurableLLMMappingStep,
  createDurableToolCallStep,
  DURABLE_STOP_WHEN_ERROR_ID,
  DurableAgentDefaults,
  DurableStepIds,
  emitAbortEvent,
  emitChunkEvent,
  emitErrorEvent,
  emitFinishEvent,
  fireDurableAbortHooks,
  fireDurableErrorHooks,
  fireDurableFinishHooks,
  fireDurableStepFinishHooks,
  runDurableFinishSideEffects,
  modelConfigSchema,
  modelListEntrySchema,
  durableAgenticOutputSchema,
  baseIterationStateSchema,
  createBaseIterationStateUpdate,
  diffResponseMessages,
  durableFinishEvent,
  durableReportModel,
  durableReportSteps,
  durableStepFinishEvent,
  AGENT_STREAM_TOPIC,
  resolveDurableToolCallConcurrency,
  executeDurableAgentScorers,
  getLiveRunRequestContext,
  getRunRegistryEntry,
  loadCheckpointScopeGrant,
  loadRunStoredMessages,
  takeRunScorerInstances,
  pruneAgentLoopSnapshot,
  readRunDeadline,
  recordCompletedStepsUsage,
  restoreRequestContext,
  restoreRunDefaults,
} from '@mastra/core/agent/durable';
import type {
  DurableAgenticExecutionOutput,
  DurableAgenticWorkflowInput,
  DurableLLMStepOutput,
  DurableToolCallOutput,
  DurableToolCallInput,
  ResponseMessagesCursor,
} from '@mastra/core/agent/durable';
import { MessageList } from '@mastra/core/agent/message-list';
import { RequestContext } from '@mastra/core/di';
import { ErrorCategory, ErrorDomain, getErrorFromUnknown, MastraError } from '@mastra/core/error';
import type { PubSub } from '@mastra/core/events';
import { isMastraTimeoutError, MastraTimeoutError } from '@mastra/core/loop';
import type { Mastra } from '@mastra/core/mastra';
import { InternalSpans } from '@mastra/core/observability';
import type { AIModelGenerationSpan, ExportedSpan, SpanType } from '@mastra/core/observability';
import type { RunFence } from '@mastra/core/storage';
import { ChunkFrom } from '@mastra/core/stream';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { PUBSUB_SYMBOL } from '@mastra/core/workflows/_constants';
import type { BaseContext, Inngest } from 'inngest';
import { z } from 'zod';

import { RESUME_CLAIM_DISPATCH_LEASE_MS } from '../durable-event-payload';
import { init } from '../index';
import {
  agentLoopTermination,
  executionFailureTermination,
  generationUsage,
  liveSegmentSpan,
  segmentSpanData,
} from '../observability-compat';
import { InngestPubSub } from '../pubsub';
import type { InngestFlowControlConfig } from '../types';
import type { InngestWorkflow } from '../workflow';

// Suspended snapshots back human-in-the-loop resume. Terminal statuses are also
// persisted so a finished run's snapshot replaces its stale suspended one and
// resume() rejects it instead of re-running the suspended tool.
const PERSISTED_SNAPSHOT_STATUSES = new Set<string>([
  'suspended',
  'success',
  'failed',
  'canceled',
  'bailed',
  'tripwire',
]);

/**
 * Input schema for the durable agentic workflow.
 * Extends base with observability fields for Inngest.
 */
const durableAgenticInputSchema = z.object({
  runId: z.string(),
  agentId: z.string(),
  agentName: z.string().optional(),
  messageListState: z.any(),
  initialUntaggedSystemMessages: z.array(z.any()).optional(),
  toolsMetadata: z.array(z.any()),
  modelConfig: modelConfigSchema,
  modelList: z.array(modelListEntrySchema).optional(),
  options: z.any(),
  state: z.any(),
  messageId: z.string(),
  // JSON-safe snapshot of the caller's request context. Inngest runs durable
  // steps on a separate worker process, so this snapshot is the only way the
  // rebuild path can recover request-scoped configuration.
  requestContextEntries: z.record(z.string(), z.any()).optional(),
  inputTripwire: baseIterationStateSchema.shape.inputTripwire,
  // Observability fields (Inngest-specific)
  agentSpanData: z.any().optional(),
  modelSpanData: z.any().optional(),
  stepIndex: z.number().optional(),
});

// Output schema imported from shared (durableAgenticOutputSchema)

/**
 * Options for creating an Inngest durable agentic workflow
 */
export interface InngestDurableAgenticWorkflowOptions {
  /** Inngest client instance */
  inngest: Inngest;
  /** Maximum number of agentic loop iterations */
  maxSteps?: number;
  /** Inngest function-level retries for the agentic loop and iteration functions (defaults to 0) */
  retries?: InngestFlowControlConfig['retries'];
}

/**
 * Iteration state schema - extends base with observability fields.
 */
const iterationStateSchema = baseIterationStateSchema.extend({
  // This loop threads step records through the iteration payload
  accumulatedSteps: z.array(z.any()),
  // Fallback model list; the shared base state update does not carry it
  modelList: z.array(modelListEntrySchema).optional(),
  // Observability - exported span data for agent run
  agentSpanData: z.any().optional(),
  // Observability - exported span data for model generation (ONE span for entire run)
  modelSpanData: z.any().optional(),
  // Step index for continuation across iterations (maintains step: 0, 1, 2, ...)
  stepIndex: z.number(),
});

type IterationState = z.infer<typeof iterationStateSchema> & {
  agentSpanData?: ExportedSpan<SpanType.AGENT_RUN>;
  modelSpanData?: ExportedSpan<SpanType.MODEL_GENERATION>;
};

/**
 * Create a durable agentic workflow using Inngest.
 *
 * This workflow implements the agentic loop pattern in a durable way using
 * Inngest's execution engine:
 *
 * 1. LLM Execution Step - Calls the LLM and gets response/tool calls
 * 2. Tool Call Steps (foreach) - Executes each tool call individually with suspend support
 * 3. LLM Mapping Step - Merges tool results back into state
 * 4. Loop - Continues if more tool calls are needed (dowhile)
 *
 * All state flows through workflow input/output, making it durable across
 * process restarts and execution engine replays.
 *
 * @param options - Configuration options
 * @returns An InngestWorkflow instance that implements the agentic loop
 */
/** Prefix for Inngest engine workflow IDs to avoid collision with other engines */
const INNGEST_ENGINE_PREFIX = 'inngest';

/** Inngest-prefixed workflow IDs */
export const InngestDurableStepIds = {
  AGENTIC_EXECUTION: `${INNGEST_ENGINE_PREFIX}:${DurableStepIds.AGENTIC_EXECUTION}`,
  AGENTIC_LOOP: `${INNGEST_ENGINE_PREFIX}:${DurableStepIds.AGENTIC_LOOP}`,
} as const;

/** Run ownership key of the claim an InngestAgent resume holds on the loop run. */
export const resumeClaimKey = (runId: string) => `${InngestDurableStepIds.AGENTIC_LOOP}:resume-claim:${runId}`;

/**
 * The store a resume claim lives in. A claim needs an atomic status change and a lease, so a
 * claim whose resume died can be taken over; without both, resumes are not claimed at all.
 */
export async function resumeClaimStore(mastra: Mastra | undefined) {
  const store = await mastra?.getStorage()?.getStore('workflows');
  if (!store?.supportsConcurrentUpdates?.()) return undefined;
  const fencing = await Promise.resolve()
    .then(() => store.supportsRunFencing())
    .catch(() => false);
  return fencing ? store : undefined;
}

export const setLoopStatus = (
  store: NonNullable<Awaited<ReturnType<typeof resumeClaimStore>>>,
  runId: string,
  status: WorkflowRunState['status'],
  expectedStatus: WorkflowRunState['status'],
) =>
  store.updateWorkflowState({
    workflowName: InngestDurableStepIds.AGENTIC_LOOP,
    runId,
    opts: { status, expectedStatus },
  });

/**
 * The agent span this execution reports under: live in this process, else rebuilt. A loop step's own
 * span is internal with no live parent, so spans and scores made in the step take this one instead.
 */
function segmentAgentSpan(
  requestContext: RequestContext,
  state: Parameters<typeof segmentSpanData>[2] & { runId: string },
  registry: ReturnType<typeof getRunRegistryEntry>,
  mastra: Mastra | undefined,
) {
  const { agentSpanData } = segmentSpanData(requestContext, state.runId, state, registry);
  return (
    liveSegmentSpan(agentSpanData, registry?.resumeAgentSpan, registry?.agentSpan) ??
    (agentSpanData
      ? mastra?.observability?.getSelectedInstance({ requestContext })?.rebuildSpan(agentSpanData)
      : undefined)
  );
}

/**
 * Ends a resumed segment Inngest failed or cancelled, which never reaches the finalize step that
 * would: marks the run failed or canceled, ends its stream and releases its claim. The run is not
 * parked again, since a nested segment Inngest did not cancel can still be running its tools.
 */
function createResumeClaimReleaseFunction(inngest: Inngest, workflow: InngestWorkflow) {
  const loopEvent = `workflow.${InngestDurableStepIds.AGENTIC_LOOP}`;
  return inngest.createFunction(
    {
      id: `${loopEvent}.resume-claim-release`,
      triggers: [
        { event: 'inngest/function.failed', if: `event.data.event.name == '${loopEvent}'` },
        { event: 'inngest/function.cancelled', if: `event.data.event.name == '${loopEvent}'` },
      ],
    },
    async ({ event }) => {
      const original = (event.data as { event?: { data?: Record<string, any> } }).event?.data;
      const claim: RunFence | undefined = original?.resume?.claim;
      const mastra = workflow.mastra;
      const store = await resumeClaimStore(mastra);
      if (!original?.runId || !claim || !store) return;
      // Fails once finalize released the claim or a later resume took it over. A renewed claim also
      // keeps a takeover out until this release is done.
      const held = await store.renewRunOwnership({ ...claim, leaseMs: RESUME_CLAIM_DISPATCH_LEASE_MS });
      if (!held.renewed) return;
      const cancelled = event.name === 'inngest/function.cancelled';
      await setLoopStatus(store, original.runId, cancelled ? 'canceled' : 'failed', 'running');
      const message = (event.data as { error?: { message?: string } }).error?.message;
      const failure = new Error(message ?? 'The resumed agent run failed.');
      // The resume event carries no agent, so the hooks read the run from its snapshot. A failed read throws before
      // the end is published and the claim released, so Inngest runs this again instead of dropping the report.
      const snapshot = await store.loadWorkflowSnapshot({
        runId: original.runId,
        workflowName: InngestDurableStepIds.AGENTIC_LOOP,
      });
      const input = snapshot?.context?.input as DurableAgenticWorkflowInput | undefined;
      let report: (() => Promise<void>) | undefined;
      if (input?.agentId) {
        // The resumed segment holds the scopes the run's checkpoints narrowed it to, not the ones it started with.
        const scopeGrant = await loadCheckpointScopeGrant(store, snapshot ?? undefined, {
          iterationWorkflowName: InngestDurableStepIds.AGENTIC_EXECUTION,
          nestedRunId:
            snapshot?.context?.[InngestDurableStepIds.AGENTIC_EXECUTION]?.suspendPayload?.__workflow_meta?.runId,
        });
        const hookEvent = {
          mastra,
          agentId: input.agentId,
          runId: original.runId,
          threadId: input.state?.threadId,
          resourceId: input.state?.resourceId,
          // The live keys, such as the signed-in user, come from the caller that resumed the run, as on its steps.
          requestContext: restoreRequestContext(
            input.requestContextEntries,
            new RequestContext(Object.entries(original.requestContext ?? {})),
            undefined,
            scopeGrant,
          ),
        };
        const agentLookup = {
          agentVersionId: input.agentVersionId,
          logger: mastra?.getLogger?.(),
          options: input.options,
        };
        report = () =>
          cancelled
            ? fireDurableAbortHooks(hookEvent, agentLookup)
            : fireDurableErrorHooks(hookEvent, agentLookup, failure);
      }
      const defaultPubsub = new InngestPubSub(inngest, workflow.id, mastra?.getLogger?.());
      const pubsub = workflow.__getPubsubFactory()?.(defaultPubsub) ?? defaultPubsub;
      try {
        if (cancelled) {
          await emitAbortEvent(pubsub, original.runId, { steps: [], text: '' });
        } else {
          await emitErrorEvent(pubsub, original.runId, failure);
        }
      } catch (error) {
        mastra?.getLogger?.()?.warn?.(`[InngestAgent] run ${original.runId} failed to publish its end`, error);
      }
      // Best effort: the run's subscribers see its end without waiting for a slow hook. The claim stays held until
      // the hooks settle, so a later resume can't start while they run.
      await report?.();
      await store.releaseRunOwnership(claim);
    },
  );
}

export function createInngestDurableAgenticWorkflow(options: InngestDurableAgenticWorkflowOptions) {
  const workflow = createAgenticLoopWorkflow(options);
  // The chained `.commit()` builder loses the InngestWorkflow subtype, so cast back.
  const inngestWorkflow = workflow as unknown as InngestWorkflow;
  inngestWorkflow.__addHostFunctions([createResumeClaimReleaseFunction(options.inngest, inngestWorkflow)]);
  return workflow;
}

function createAgenticLoopWorkflow(options: InngestDurableAgenticWorkflowOptions) {
  const { inngest, maxSteps = DurableAgentDefaults.MAX_STEPS, retries } = options;
  const { createWorkflow } = init(inngest);

  // Create the LLM execution step - tools and model are resolved from Mastra at runtime
  const llmExecutionStep = createDurableLLMExecutionStep();

  // Create the tool call step - each tool call runs as its own step with suspend support
  const toolCallStep = createDurableToolCallStep();

  // Create the LLM mapping step - reuse from core
  const llmMappingStep = createDurableLLMMappingStep();

  // Create the background task check step
  const backgroundTaskCheckStep = createDurableBackgroundTaskCheckStep();

  // Create the single iteration workflow (LLM -> Tool Calls -> Mapping)
  const singleIterationWorkflow = createWorkflow({
    id: InngestDurableStepIds.AGENTIC_EXECUTION,
    retries,
    inputSchema: iterationStateSchema,
    outputSchema: iterationStateSchema,
    options: {
      tracingPolicy: {
        // Mark all workflow spans as internal so they're hidden in traces
        // This makes the trace structure match regular agents (agent_run -> model_generation -> tool_call)
        internal: InternalSpans.WORKFLOW,
      },
      shouldPersistSnapshot: ({ workflowStatus }) => PERSISTED_SNAPSHOT_STATUSES.has(workflowStatus),
      pruneSnapshot: pruneAgentLoopSnapshot,
      evaluatePersistencePredicateBeforeDurableOperation: true,
      validateInputs: false,
      emitStepEvents: false,
    },
    steps: [],
  })
    // Step 0: Convert iteration state to LLM input format
    .map(
      async ({ inputData }) => {
        const state = inputData as IterationState;
        return {
          runId: state.runId,
          agentId: state.agentId,
          agentName: state.agentName,
          messageListState: state.messageListState,
          initialUntaggedSystemMessages: state.initialUntaggedSystemMessages,
          toolsMetadata: state.toolsMetadata,
          modelConfig: state.modelConfig,
          modelList: state.modelList,
          options: state.options,
          state: state.state,
          messageId: state.messageId,
          // Pass the request context snapshot so dynamic model/tool resolvers
          // see the caller's context on every iteration, not just the first.
          requestContextEntries: state.requestContextEntries,
          inputTripwire: state.inputTripwire,
          // Pass agent span data so model spans can use it as parent
          agentSpanData: state.agentSpanData,
          // Pass model span data (ONE span for entire agent run)
          modelSpanData: state.modelSpanData,
          // First-chunk clock carried from earlier iterations (first write wins)
          completionStartTime: state.completionStartTime,
          timeToFirstTokenMs: state.timeToFirstTokenMs,
          // Pass step index for continuation (step: 0, 1, 2, ...)
          stepIndex: state.stepIndex,
          accumulatedSteps: state.accumulatedSteps,
          accumulatedUsage: state.accumulatedUsage,
        };
      },
      { id: 'map-to-llm-input' },
    )
    // Step 1: Execute LLM
    .then(llmExecutionStep)
    // Step 2: Extract tool calls as array for foreach (forward model_step span for nesting)
    .map(
      async ({ inputData, getInitData }) => {
        const llmOutput = inputData as DurableLLMStepOutput;
        const toolCalls = llmOutput.toolCalls ?? [];
        const state = getInitData() as IterationState | undefined;
        // More than one of these calls can suspend at once, on workers that share no memory, so
        // none of them reports the step's model usage. The last execution of the run does.
        const sideBySide =
          toolCalls.length > 1 &&
          resolveDurableToolCallConcurrency({
            options: state?.options,
            toolsMetadata: state?.toolsMetadata,
            toolCalls,
          }) > 1;
        return toolCalls.map(toolCall => ({
          ...toolCall,
          stepSpanData: llmOutput.stepSpanData,
          completionStartTime: llmOutput.completionStartTime,
          timeToFirstTokenMs: llmOutput.timeToFirstTokenMs,
          stepUsage: llmOutput.stepResult?.totalUsage,
          response: llmOutput.response,
          ...(sideBySide ? { sideBySide } : {}),
        })) as DurableToolCallInput[];
      },
      { id: 'extract-tool-calls' },
    )
    // Step 3: Execute each tool call individually (with suspend support).
    // Tool result/error PubSub emission is handled by createDurableToolCallStep.
    // Concurrency is resolved per run at execution time from the serialized
    // iteration state (never a shared mutable object — the workflow instance is
    // reused across runs and Inngest replays memoized steps): approval/suspend
    // tool sets run sequentially, otherwise the run's `toolCallConcurrency`
    // applies (default 10). Mirrors @mastra/core's behavior after #9704.
    .foreach(toolCallStep, {
      concurrency: ({ inputData, getInitData }) => {
        const state = getInitData() as IterationState | undefined;
        return resolveDurableToolCallConcurrency({
          options: state?.options,
          toolsMetadata: state?.toolsMetadata,
          toolCalls: inputData as DurableToolCallInput[],
        });
      },
    })
    // Step 4: Collect tool results and bundle with LLM output for mapping step.
    // Span bookkeeping happens elsewhere: each tool call creates its own live
    // TOOL_CALL span (createDurableToolCallStep, via the forwarded stepSpanData),
    // and the shared llmMappingStep ends the MODEL_STEP span and emits
    // tool-result MODEL_CHUNK events.
    .map(
      async ({ inputData, getStepResult, getInitData }) => {
        const toolResults = inputData as DurableToolCallOutput[];
        const llmOutput = getStepResult(llmExecutionStep.id) as DurableLLMStepOutput;
        const initData = getInitData() as IterationState;

        return {
          llmOutput,
          toolResults,
          runId: initData.runId,
          agentId: initData.agentId,
          // A processor retry rotates the response message id; carry it forward as core does.
          messageId: llmOutput?.stepResult?.messageId ?? initData.messageId,
          state: llmOutput?.state ?? initData.state,
        };
      },
      { id: 'collect-tool-results' },
    )
    // Step 5: Map tool results back to state
    .then(llmMappingStep)
    // Step 6: Check for pending background tasks
    .then(backgroundTaskCheckStep)
    // Step 7: Map back to iteration state format using shared function
    .map(
      async ({ inputData, getInitData }) => {
        const executionOutput = inputData as DurableAgenticExecutionOutput;
        const initData = getInitData() as IterationState;

        // Use shared function for base state update
        const baseUpdate = createBaseIterationStateUpdate({
          currentState: initData,
          executionOutput,
        });

        // Extend with Inngest-specific observability fields
        const newIterationState: IterationState = {
          ...baseUpdate,
          modelList: initData.modelList,
          // Preserve agent span data for observability
          agentSpanData: initData.agentSpanData,
          // Preserve model span data (ONE span for entire agent run)
          modelSpanData: initData.modelSpanData,
          // Increment step index for next iteration (step: 0 → 1 → 2 → ...)
          stepIndex: initData.stepIndex + 1,
        };

        return newIterationState;
      },
      { id: 'update-iteration-state' },
    )
    // Step 8: isTaskComplete scorers, then goal evaluation, as in core's durable loop.
    // Both read their closures from the in-process run registry and no-op without them.
    .then(createDurableIsTaskCompleteStep(maxSteps))
    .then(createDurableGoalStep())
    .commit();

  // Create the main agentic loop workflow with dowhile
  return (
    createWorkflow({
      id: InngestDurableStepIds.AGENTIC_LOOP,
      retries,
      inputSchema: durableAgenticInputSchema,
      outputSchema: durableAgenticOutputSchema,
      options: {
        tracingPolicy: {
          // Mark all workflow spans as internal so they're hidden in traces
          // This makes the trace structure match regular agents (agent_run -> model_generation -> tool_call)
          internal: InternalSpans.WORKFLOW,
        },
        shouldPersistSnapshot: ({ workflowStatus }) => PERSISTED_SNAPSHOT_STATUSES.has(workflowStatus),
        pruneSnapshot: pruneAgentLoopSnapshot,
        evaluatePersistencePredicateBeforeDurableOperation: true,
        validateInputs: false,
        emitStepEvents: false,
      },
      steps: [],
    })
      // Initialize iteration state from input
      // The AGENT_RUN span is created BEFORE the workflow starts (in InngestAgent.stream)
      // and passed via input.agentSpanData so the agent_run is the root of the trace
      .map(
        async ({ inputData }) => {
          const input = inputData as DurableAgenticWorkflowInput;
          const initialMessageList = new MessageList().deserialize(input.messageListState);

          // Use the agent span data passed from InngestAgent.stream()
          // This span was created before the workflow started, making it the trace root
          const agentSpanData = input.agentSpanData as ExportedSpan<SpanType.AGENT_RUN> | undefined;
          // Use the model span data passed from InngestAgent.stream()
          // This ensures ONE model_generation span contains all steps (like regular agents)
          const modelSpanData = input.modelSpanData as ExportedSpan<SpanType.MODEL_GENERATION> | undefined;

          const iterationState: IterationState = {
            ...input,
            initialUntaggedSystemMessages: initialMessageList.getSystemMessages(),
            iterationCount: 0,
            accumulatedSteps: [],
            accumulatedUsage: {
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
            },
            generationReportedUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            lastStepResult: undefined,
            agentSpanData,
            modelSpanData,
            stepIndex: input.stepIndex ?? 0,
          };
          return iterationState;
        },
        { id: 'init-iteration-state' },
      )
      // Run the agentic loop with dowhile
      .dowhile(singleIterationWorkflow, async params => {
        const { inputData, engine, mastra } = params;
        const state = inputData as IterationState;
        const tracingRegistry = getRunRegistryEntry(state.runId, mastra);
        const pubsub = (params as any)[PUBSUB_SYMBOL] as PubSub | undefined;
        const { step, inngestRunId } = engine as { step: BaseContext<Inngest>['step']; inngestRunId?: string };
        // What onError reports if this process ends the run at its deadline or stopWhen throws. A failed step
        // reports its own usage.
        if (state.lastStepResult?.reason !== 'error') {
          recordCompletedStepsUsage(state.runId, mastra, state.accumulatedUsage);
        }
        const initData = params.getInitData() as DurableAgenticWorkflowInput;

        const emitStepFinish = async (isContinued: boolean) => {
          if (state.lastStepResult) {
            state.lastStepResult.isContinued = isContinued;
          }
          const deferredChunk = buildDeferredStepFinishChunk(state, isContinued);
          state.deferredStepFinishChunk = undefined;
          if (deferredChunk) {
            // Carry the step's response messages so `onStepFinish(event).response.messages` and
            // `output.steps[i].response.messages` match the regular loop (#26780), as core does:
            // only the part that changed since the previous step-finish, which readers rebuild. The
            // diff is built inside the memoized step, so replays reuse it rather than recompute it,
            // and the cursor it returns travels with the iteration state. Each Inngest function run
            // (the first one, and each resume) starts with the whole list.
            const previousCursor = state.responseMessagesCursor;
            const nextCursor: ResponseMessagesCursor | null = await step.run(
              `emit-step-finish-${state.runId}-${state.iterationCount}`,
              async () => {
                let list: MessageList | undefined;
                let cursor: ResponseMessagesCursor | null = null;
                try {
                  list = new MessageList({}).deserialize(state.messageListState);
                  if (pubsub) {
                    const producer = `inngest:${state.runId}:${inngestRunId ?? ''}`;
                    let sent: ResponseMessagesCursor | { producer: string } =
                      previousCursor?.producer === producer ? previousCursor : { producer };
                    // A reader that attaches mid-run on a bus that keeps no history can only place whole lists.
                    if ('fingerprints' in sent && !pubsub.__replaysTopic(AGENT_STREAM_TOPIC(state.runId))) {
                      sent = { ...sent, fingerprints: [] };
                    }
                    const result = diffResponseMessages(sent, list.get.response.aiV5.model());
                    deferredChunk.payload._durableResponseMessagesDiff = result.diff;
                    cursor = result.cursor;
                  }
                } catch (error) {
                  mastra
                    ?.getLogger?.()
                    ?.warn?.(`[InngestDurableAgent] Could not rebuild step-finish messages: ${error}`);
                }
                // In the memoized step, so a replay does not report the step again, and before the chunk,
                // so run hooks and the defaults' onStepFinish finish before the caller's onStepFinish, as on
                // the regular loop.
                await fireDurableStepFinishHooks(
                  {
                    mastra,
                    agentId: state.agentId,
                    runId: state.runId,
                    threadId: state.state?.threadId,
                    resourceId: state.state?.resourceId,
                    requestContext: restoreRequestContext(
                      state.requestContextEntries,
                      params.requestContext,
                      getLiveRunRequestContext(
                        getRunRegistryEntry(state.runId, mastra),
                        state.runId,
                        params.requestContext,
                      ),
                      state.state?.scopeGrant,
                    ),
                  },
                  {
                    agentVersionId: initData.agentVersionId,
                    logger: mastra?.getLogger?.(),
                    options: state.options ?? initData.options,
                    stepContext: params.requestContext,
                  },
                  {
                    finishReason: deferredChunk.payload?.stepResult?.reason ?? 'unknown',
                    steps: state.accumulatedSteps,
                    accumulatedUsage: state.accumulatedUsage,
                    servedBy: state.lastResponse?.servedBy,
                    report: () =>
                      durableStepFinishEvent({
                        runId: state.runId,
                        runSteps: state.accumulatedSteps,
                        chunk: deferredChunk,
                        messageList: list,
                        model: durableReportModel(initData.modelConfig),
                      }),
                  },
                );
                if (!pubsub) return null;
                await emitChunkEvent(pubsub, state.runId, deferredChunk);
                return cursor;
              },
            );
            if (nextCursor) state.responseMessagesCursor = nextCursor;
          }
        };

        // A tool the total deadline or abort() stopped ends the run. The flag travels on iteration state
        // because this predicate can run on a worker that never received the abort request.
        if (state.deadlineTimeout || state.runAborted) {
          if (tracingRegistry) tracingRegistry.tracingStopCause = 'model_finished';
          await emitStepFinish(false);
          return false;
        }

        // bail() from a delegation hook is a hard stop. The flag travels on
        // serialized iteration state (set by the tool-call step, aggregated by
        // llm-mapping), so it survives the wire to this cross-process predicate.
        // The stop cause travels on the state, so the final step classifies the run on a worker
        // that never held this registry entry. The registry copy is the final step's fallback.
        const recordStopCause = (cause: NonNullable<IterationState['tracingStopCause']>) => {
          state.tracingStopCause = cause;
          if (tracingRegistry) tracingRegistry.tracingStopCause = cause;
        };

        if (state.delegationBailed) {
          recordStopCause(state.lastStepResult?.isContinued ? 'delegation' : 'model_finished');
          await emitStepFinish(false);
          return false;
        }

        // Check if we should continue
        const shouldContinue = state.lastStepResult?.isContinued === true;
        // Use maxSteps from options (per-request), falling back to workflow-level default
        const effectiveMaxSteps = state.options?.maxSteps ?? maxSteps;
        const underMaxSteps = state.iterationCount < effectiveMaxSteps;

        if (!shouldContinue) {
          recordStopCause('model_finished');
          await emitStepFinish(false);
          return false;
        }

        // stopWhen is a closure parked on the in-process run registry; on a
        // cross-worker resume the entry is absent, so a stopWhen from the Agent's
        // defaultOptions is resolved again and a call's own falls back to maxSteps.
        // The lookup happens inside a memoized step so Inngest replays reuse the
        // recorded decision (even on a worker without the registry entry) instead
        // of re-invoking (possibly stateful) user predicates. The `stop-when-`
        // prefix is also the serve transport's failure classifier because Inngest
        // StepError serialization drops the MastraError id/details; keep it in sync
        // with durableAgentWorkflowError in workflow.ts.
        const decision = step.run(`stop-when-${state.runId}-${state.iterationCount}`, async () => {
          const { stopWhen } = await restoreRunDefaults({
            mastra,
            runId: state.runId,
            agentId: state.agentId,
            agentVersionId: initData.agentVersionId,
            options: state.options,
            requestContext: () =>
              restoreRequestContext(
                state.requestContextEntries,
                params.requestContext,
                undefined,
                state.state?.scopeGrant,
              ),
            stepContext: params.requestContext,
            logger: mastra?.getLogger?.(),
          });
          if (!stopWhen || state.accumulatedSteps.length === 0) {
            return false;
          }
          // Hand stopWhen the full step content stream.steps reports, not the
          // compacted snapshot records, with AI SDK tool-result parts as toolResults.
          const steps = durableStopConditionSteps(state.accumulatedSteps) as any;
          const conditionList = Array.isArray(stopWhen) ? stopWhen : [stopWhen];
          if (underMaxSteps) {
            const conditions = await Promise.all(
              conditionList.map(async condition => {
                try {
                  return await condition({ steps });
                } catch (error) {
                  const originalError = getErrorFromUnknown(error);
                  throw new MastraError(
                    {
                      id: DURABLE_STOP_WHEN_ERROR_ID,
                      domain: ErrorDomain.AGENT,
                      category: ErrorCategory.USER,
                      text: originalError.message,
                      details: { name: originalError.name, message: originalError.message },
                    },
                    originalError,
                  );
                }
              }),
            );
            return conditions.some(Boolean);
          }

          if (conditionList.length === 0) {
            return false;
          }

          // On the last allowed step the run stops either way; conditions only decide
          // whether the caller or the budget gets the credit. Bound evaluation so a
          // throwing or pending predicate cannot block terminal finish delivery.
          const POST_BUDGET_STOP_WHEN_TIMEOUT_MS = 250;
          const safeWarn = (message: string, details?: Record<string, unknown>) => {
            try {
              mastra?.getLogger?.()?.warn(message, details);
            } catch {
              // A failing logger must never block terminal delivery or leak an unhandled rejection.
            }
          };
          let loggedRejection = false;
          const logPostBudgetFailure = (reason: unknown) => {
            if (loggedRejection) return;
            loggedRejection = true;
            safeWarn('A stopWhen condition failed after the step budget ran out; ignoring its result', {
              runId: state.runId,
              error: reason,
            });
          };

          return await new Promise<boolean>(resolve => {
            let settled = false;
            let remaining = conditionList.length;
            const finish = (matched: boolean) => {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              resolve(matched);
            };

            const timeout = setTimeout(() => {
              safeWarn(
                'A stopWhen condition did not settle after the step budget ran out; attributing stop to maxSteps',
                { runId: state.runId },
              );
              finish(false);
            }, POST_BUDGET_STOP_WHEN_TIMEOUT_MS);

            for (const condition of conditionList) {
              const evalPromise = (async () => Boolean(await condition({ steps })))();
              void evalPromise.then(
                matched => {
                  remaining -= 1;
                  if (matched) {
                    finish(true);
                  } else if (remaining === 0) {
                    finish(false);
                  }
                },
                reason => {
                  logPostBudgetFailure(reason);
                  remaining -= 1;
                  if (remaining === 0) {
                    finish(false);
                  }
                },
              );
            }
          });
        });
        const stopped = await decision.catch((error: unknown) => {
          // stopWhen threw: the step it was asked about completed, and no onStepFinish reported it.
          recordCompletedStepsUsage(state.runId, mastra, state.accumulatedUsage, state.accumulatedSteps.at(-1)?.usage);
          throw error;
        });

        // stopWhen also runs on the last allowed step: the run stops there either way, but a
        // match says the caller ended it, not the step budget (#29612).
        if (stopped || !underMaxSteps) {
          recordStopCause(stopped ? 'stop_condition' : 'max_steps');
          await emitStepFinish(false);
          return false;
        }
        await emitStepFinish(true);
        return true;
      })
      // Map final state to output format, close agent span, and emit finish event
      .map(
        async params => {
          const { inputData, mastra, requestContext, tracingContext } = params;
          const state = inputData as IterationState;
          const tracingRegistry = getRunRegistryEntry(state.runId, mastra);
          const initData = params.getInitData() as DurableAgenticWorkflowInput;
          const agentSpan = segmentAgentSpan(requestContext, state, tracingRegistry, mastra);

          // Access pubsub via symbol to emit finish event
          const pubsub = (params as any)[PUBSUB_SYMBOL] as PubSub | undefined;

          // A run its total deadline aborted ends as the deadline error, not an abort. The abort
          // reaches this worker either through the caller's composed signal (same process) or as a
          // timeout abort request over pubsub (another worker). A worker that saw neither still has the
          // deadline carried on request context: past it, the caller has already reported the timeout.
          // A run the caller aborted first stays an abort: the caller's deadline stopped with it.
          const resolveDeadlineError = () => {
            const abortReason = tracingRegistry?.abortSignal?.aborted ? tracingRegistry.abortSignal.reason : undefined;
            const carriedDeadline = readRunDeadline(requestContext);
            return isMastraTimeoutError(abortReason) && abortReason.timeoutType === 'total'
              ? abortReason
              : state.deadlineTimeout
                ? new MastraTimeoutError(state.deadlineTimeout)
                : !state.runAborted && carriedDeadline && Date.now() >= carriedDeadline.at
                  ? new MastraTimeoutError({ timeoutType: 'total', timeoutMs: carriedDeadline.timeoutMs })
                  : undefined;
          };
          const sideEffectsDeadlineError = resolveDeadlineError();

          // Extract final text from last step
          const lastStep = state.accumulatedSteps[state.accumulatedSteps.length - 1];
          let finalText = lastStep?.text;

          // Run finish side effects directly. This mapping already executes inside the
          // engine's durable step boundary (`inngestStep.run`), so
          // wrapping this call in `params.engine.step.run(...)` would create a nested
          // Inngest step, which the Inngest protocol does not support: the nested step's
          // callback never executes and its promise never settles, hanging the run and
          // silently skipping output processors, memory persistence, and title generation.
          const finishResult = await runDurableFinishSideEffects({
            runId: state.runId,
            // The scopes the run holds now, which a tool may have narrowed, and the processors' durableState as the
            // last model step left it. The run's start has neither.
            initData: {
              ...initData,
              state: {
                ...initData.state,
                scopeGrant: state.state?.scopeGrant,
                processorState: state.state?.processorState,
              },
            },
            messageListState: state.messageListState,
            mastra,
            requestContext,
            tracingContext: agentSpan ? { currentSpan: agentSpan } : tracingContext,
            logger: mastra?.getLogger?.(),
            messageId: state.messageId,
            outputResult: {
              text: finalText ?? '',
              usage: state.accumulatedUsage,
              finishReason: sideEffectsDeadlineError
                ? 'error'
                : state.runAborted
                  ? 'abort'
                  : (state.lastStepResult?.reason ?? 'unknown'),
              steps: state.accumulatedSteps.map(step => withoutRunHookParts(withoutReportParts(step))),
            },
          });
          const textRewritten = !!lastStep && finishResult.outputTextChanged;
          if (lastStep && finishResult.outputTextChanged) {
            lastStep.text = finishResult.outputText;
            finalText = finishResult.outputText;
          }

          const tripwire = finishResult.tripwire;
          if (pubsub && !tripwire) {
            for (const chunk of finishResult.structuredOutputChunks ?? []) {
              await emitChunkEvent(pubsub, state.runId, { ...chunk, runId: state.runId } as any);
            }
          }
          if (pubsub) {
            for (const chunk of finishResult.outputResultChunks ?? []) {
              await emitChunkEvent(pubsub, state.runId, chunk, true);
            }
          }
          if (tripwire && pubsub) {
            await emitChunkEvent(pubsub, state.runId, {
              type: 'tripwire',
              runId: state.runId,
              from: ChunkFrom.AGENT,
              payload: tripwire,
            });
          }

          // generateTitle.emitEvent: hold FINISH until the title is saved, then stream it as a
          // transient chunk so consumers see it before the stream closes (as core does).
          if (pubsub && !tripwire && finishResult.titleForStream) {
            const title = await finishResult.titleForStream;
            if (title && initData.state?.threadId) {
              await emitChunkEvent(pubsub, state.runId, {
                type: 'data-thread-title',
                data: { threadId: initData.state.threadId, title },
                transient: true,
              });
            }
          }

          // The deadline can expire while the side effects or the title generation run; the caller
          // has then already reported the timeout, so the run must end as it here too.
          const deadlineError = sideEffectsDeadlineError ?? resolveDeadlineError();

          const finalOutput = {
            messageListState: finishResult.messageListState,
            messageId: state.messageId,
            stepResult: tripwire
              ? { ...(state.lastStepResult ?? { warnings: [] }), reason: 'tripwire' as const, isContinued: false }
              : deadlineError
                ? { ...(state.lastStepResult ?? { warnings: [] }), reason: 'error' as const, isContinued: false }
                : state.runAborted
                  ? { ...(state.lastStepResult ?? { warnings: [] }), reason: 'abort' as const, isContinued: false }
                  : state.lastStepResult || {
                      reason: 'stop',
                      warnings: [],
                      isContinued: false,
                    },
            output: {
              text: finalText,
              usage: state.accumulatedUsage,
              steps: state.accumulatedSteps,
            },
            state: state.state,
          };

          // End MODEL_GENERATION span with final output (children before parent)
          // This span was created BEFORE the workflow started and stayed open for all iterations.
          // Same shape as the core durable agent: `text` and the run's `toolCalls` are the output,
          // usage goes to the attributes through the tracker so consumers find it where every
          // other model span puts it.
          const observability = mastra?.observability?.getSelectedInstance({ requestContext });
          // Resumed segments carry their own clocks beside their fresh spans.
          const registry = getRunRegistryEntry(state.runId, mastra);
          // A tripwire keeps its own classification; otherwise a deadline-stopped run ends its spans as
          // the timeout failure rather than a normal loop finish.
          const deadlineTermination =
            deadlineError && !tripwire ? executionFailureTermination(deadlineError) : undefined;
          // The pair this execution reports under: the run's first, or the one its resume carried.
          const { agentSpanData, modelSpanData, carried } = segmentSpanData(
            requestContext,
            state.runId,
            state,
            registry,
          );
          // The loop state's clocks belong to the run's first pair, so a carried pair gets its own or none.
          const firstPairClocks = carried ? undefined : state;
          const completionClock = registry?.resumeModelSpan
            ? registry.resumeCompletionStartTime
            : firstPairClocks?.completionStartTime;
          const timeToFirstTokenMs = registry?.resumeModelSpan
            ? registry.resumeTimeToFirstTokenMs
            : firstPairClocks?.timeToFirstTokenMs;
          const clocks = {
            ...(completionClock ? { completionStartTime: new Date(completionClock) } : {}),
            ...(timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs } : {}),
          };
          // The state carries the facts across workers; the registry is the fallback for
          // runs whose snapshots predate those fields.
          const finishReason = finalOutput.stepResult?.reason;
          const stopCause = state.tracingStopCause ?? registry?.tracingStopCause;
          const recordedTermination = state.tracingTermination ?? registry?.tracingTermination;
          if (!stopCause && (finishReason === 'stop' || finishReason === 'tool-calls')) {
            mastra
              ?.getLogger?.()
              ?.warn?.(
                `[InngestDurableAgent] Run ${state.runId} has no recorded stop cause; its span outcome is unknown`,
              );
          }
          const runTripwire = tripwire ?? state.lastStepResult?.tripwire ?? initData.inputTripwire;
          const termination = deadlineTermination
            ? deadlineTermination
            : ['tripwire', 'error'].includes(finishReason ?? '') && recordedTermination
              ? recordedTermination
              : agentLoopTermination({
                  stopCause,
                  delegationFailure: state.tracingDelegationFailure ?? registry?.tracingDelegationFailure,
                  finishReason,
                  tripwire: runTripwire,
                  maxSteps: state.options?.maxSteps ?? maxSteps,
                });
          if (modelSpanData) {
            const modelSpan =
              liveSegmentSpan(modelSpanData, registry?.resumeModelSpan, registry?.modelSpan) ??
              (observability?.rebuildSpan(modelSpanData) as AIModelGenerationSpan | undefined);
            // A hidden generation reports its usage on its parent; a rebuilt one has no live parent.
            if (modelSpan?.isInternal) modelSpan.parent ??= agentSpan;
            const toolCalls = state.accumulatedSteps.flatMap(step =>
              ((step.toolCalls ?? []) as DurableToolCallInput[]).map(tc => ({
                toolCallId: tc.toolCallId,
                toolName: tc.toolName,
                args: tc.args,
              })),
            );
            const { usageIncomplete, usage } = generationUsage(
              state.accumulatedUsage,
              state.accumulatedSteps,
              state.generationReportedUsage,
            );
            // The span was opened for the run's first model, maybe on another worker. Name the
            // model that answered, so the generation and its cost are not booked on a model that failed.
            const servedBy = state.lastResponse?.servedBy;
            const servedName = servedBy && `llm: '${servedBy.modelId}'`;
            if (servedName && modelSpan && modelSpan.name !== servedName) modelSpan.update({ name: servedName });
            modelSpan?.createTracker()?.endGeneration({
              ...termination,
              output: { text: finalText, object: finishResult.object, ...(toolCalls.length ? { toolCalls } : {}) },
              attributes: {
                finishReason: state.lastStepResult?.reason || 'stop',
                ...(usageIncomplete ? { usageIncomplete: true } : {}),
                ...clocks,
                responseId: state.lastResponse?.id,
                responseModel: state.lastResponse?.modelId,
                ...(servedBy ? { model: servedBy.modelId, provider: servedBy.provider } : {}),
              },
              usage,
              // Cost the provider reported itself is used in place of an estimate.
              stepProviderMetadata: state.reportedCosts
                ?.slice(state.generationReportedSteps ?? 0)
                .map(cost => cost ?? undefined),
            });
          }

          // End AGENT_RUN span with final output
          if (agentSpanData) {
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

          const finishData = {
            output: finalOutput.output,
            stepResult: finalOutput.stepResult,
            ...(textRewritten && { textRewritten }),
            ...(stopCause && { stopCause }),
          };

          // Read before FINISH: once the run ends, the caller can drop its registry entry.
          const finishEntry = getRunRegistryEntry(state.runId, mastra);
          const hookEvent = {
            mastra,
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
          const agentLookup = {
            agent: finishEntry?.agent,
            agentVersionId: initData.agentVersionId,
            logger: mastra?.getLogger?.(),
            options: state.options ?? initData.options,
            stepContext: requestContext,
            entry: finishEntry,
          };

          // Memory is saved above, so the deadline error goes out after the turn is stored. The caller's
          // process reports the same error at the deadline; its stream keeps one of them.
          if (pubsub && deadlineError) {
            await emitErrorEvent(pubsub, state.runId, deadlineError);
          } else if (pubsub) {
            await emitFinishEvent(pubsub, state.runId, finishData);
          }

          // After FINISH, so a slow hook or defaults callback can't keep the caller waiting past the run's
          // deadline and fail a run that finished. This step is memoized, so a replay does not report the run
          // again.
          if (!deadlineError) {
            await fireDurableFinishHooks(hookEvent, agentLookup, {
              finishReason: finalOutput.stepResult.reason,
              text: finalText ?? '',
              accumulatedUsage: state.accumulatedUsage,
              report: async () =>
                durableFinishEvent<any>({
                  runId: state.runId,
                  model: durableReportModel(initData.modelConfig),
                  data: finishData,
                  steps: await durableReportSteps(finalOutput.output.steps, state.runId),
                  messages: finishResult.finishMessages?.nonUser ?? [],
                  object: finishResult.object,
                  usedFallbackValue: undefined,
                  error: undefined,
                  request: undefined,
                  response: {
                    id: state.lastResponse?.id,
                    modelId: state.lastResponse?.modelId,
                    messages: finishResult.finishMessages?.nonUser ?? [],
                  },
                }),
              reportAbort: async () => ({
                steps: await durableReportSteps(finalOutput.output.steps),
                text: finalText ?? '',
              }),
            });
          } else if (state.lastStepResult?.reason !== 'error') {
            // A model step that failed has already reported the failure.
            await fireDurableErrorHooks(hookEvent, agentLookup, deadlineError, state.accumulatedUsage);
          }

          return finalOutput;
        },
        { id: 'map-final-output' },
      )
      // Execute scorers (fire-and-forget, doesn't affect main result)
      .map(
        async params => {
          const { inputData, getInitData, mastra, requestContext, tracingContext } = params;
          const initData = getInitData() as DurableAgenticWorkflowInput;
          // A score read from this step's own span would name a span that is never stored.
          const agentSpan = segmentAgentSpan(
            requestContext,
            initData,
            getRunRegistryEntry(initData.runId, mastra),
            mastra,
          );
          void executeDurableAgentScorers({
            initData,
            finalOutput: inputData,
            mastra,
            requestContext,
            tracingContext: agentSpan ? { currentSpan: agentSpan } : tracingContext,
            loadStoredMessages: loadRunStoredMessages(params),
            // Call-time and defaultOptions scorers are parked in-process by instance; name
            // resolution alone misses any scorer Mastra never registered (#27579).
            scorerInstances: takeRunScorerInstances(initData.runId, mastra),
          }).catch(error => mastra?.getLogger?.()?.warn?.(`[DurableAgent] Skipped scorers: ${error}`));

          return inputData;
        },
        { id: 'execute-scorers' },
      )
      .commit()
  );
}
