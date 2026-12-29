import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import type { ToolChoice, ToolSet } from '@internal/ai-sdk-v5';
import { expandDurableSteps } from '@internal/core/durable';
import { z } from 'zod';
import { ErrorCategory, ErrorDomain, MastraError } from '../../../../error';
import { serializeError } from '../../../../events/codec/error';
import type { PubSub } from '../../../../events/pubsub';
import { validateModelTimeoutSettings } from '../../../../llm/model/model-settings';
import { mergeProviderOptions } from '../../../../llm/model/provider-options';
import { resolveApiProviderId } from '../../../../llm/model/router';
import { resolveResponseModelId } from '../../../../llm/model/server-side-fallback';
import type { SharedProviderOptions } from '../../../../llm/model/shared.types';
import { ConsoleLogger } from '../../../../logger';
import { LOCAL_MODEL_REQUEST_KEY, STEP_MODEL_MESSAGES_KEY } from '../../../../loop/run-scope-keys';
import { applyAutoResumeSystemMessage } from '../../../../loop/shared/auto-resume-system-message';
import { backgroundOutcomesInPrompt, snapshotBackgroundOutcomes } from '../../../../loop/shared/background-outcomes';
import { buildLlmPromptArgs } from '../../../../loop/shared/build-llm-prompt-args';
import { composeStepInput } from '../../../../loop/shared/compose-step-input';
import { agentLoopTermination, executionFailureTermination } from '../../../../loop/shared/execution-outcome';
import { injectBackgroundTaskPrompt } from '../../../../loop/shared/inject-background-task-prompt';
import { trackOpenReasoning, watchInterruptibleStream } from '../../../../loop/shared/interruptible-stream';
import { buildMemoryHeaders, mergeLlmCallHeaders } from '../../../../loop/shared/merge-llm-call-headers';
import { persistUnavailableAttachments } from '../../../../loop/shared/persist-unavailable-attachments';
import { readToolResultFromMessageList } from '../../../../loop/shared/read-tool-result';
import { recordTerminalErrorMessage } from '../../../../loop/shared/record-terminal-error-message';
import { remapReusedToolCallIds } from '../../../../loop/shared/remap-reused-tool-call-ids';
import { snapshotSignalOutcome } from '../../../../loop/shared/signal-outcome';
import { STEP_CONTENT_CHUNK_TYPES } from '../../../../loop/shared/step-content-chunk-types';
import { processAndEmitChunk } from '../../../../loop/shared/steps/process-chunk-core';
import {
  TERMINAL_FINISH_REASONS,
  TOOL_CALL_TERMINAL_FINISH_REASONS,
} from '../../../../loop/shared/terminal-finish-reasons';
import { applyToolPayloadTransformToChunk } from '../../../../loop/shared/tool-payload-transform';
import { getAbortReason, isMastraTimeoutError } from '../../../../loop/timeout';
import type { MastraTimeoutError } from '../../../../loop/timeout';
import { buildMessagesFromChunks } from '../../../../loop/workflows/agentic-execution/build-messages-from-chunks';
import type { CollectedChunk } from '../../../../loop/workflows/agentic-execution/build-messages-from-chunks';
import { getToolResultInvocationState } from '../../../../loop/workflows/agentic-execution/provider-tool-result-state';
import { endPendingProviderToolSpan } from '../../../../loop/workflows/agentic-execution/provider-tool-spans';
import type { PendingProviderToolCall } from '../../../../loop/workflows/agentic-execution/provider-tool-spans';
import type { Mastra } from '../../../../mastra';
import { createRunScope } from '../../../../mastra/run-scope';
import type {
  AIModelGenerationSpan,
  ExportedSpan,
  IModelSpanTracker,
  AnySpan,
  Span,
  SpanType,
} from '../../../../observability';
import { EntityType, createObservabilityContext } from '../../../../observability';
import type { SpanTermination } from '../../../../observability/types/outcome';
import { extractUsageMetrics } from '../../../../observability/usage';
import { executeWithContextSync, getRootExportSpan } from '../../../../observability/utils';
import type { CachedLLMStepResponse } from '../../../../processors';
import { checkDurableStates } from '../../../../processors/durable-state';
import { PrepareStepProcessor } from '../../../../processors/processors/prepare-step';
import { resolveMaxProcessorRetries } from '../../../../processors/retry-budget';
import type { ProcessorState } from '../../../../processors/runner';
import { ProcessorRunner } from '../../../../processors/runner';
import type { ProcessorLateSignalSink } from '../../../../processors/send-signal';
import {
  needsTrailingAssistantGuard,
  removeTrailingAssistantGuardContinuations,
} from '../../../../processors/trailing-assistant-guard';
import { getToolDefinitionsForTracing } from '../../../../stream/aisdk/v5/compat/prepare-tools';
import { execute, isRetryableModelError, sendsNativeResponseFormat } from '../../../../stream/aisdk/v5/execute';
import { isTruncatedToolCall, MastraModelOutput, persistProcessorDataChunk } from '../../../../stream/base/output';
import { StructuredOutputAccumulator } from '../../../../stream/base/output-format-handlers';
import type { StructuredOutputFinalization } from '../../../../stream/base/output-format-handlers';
import type {
  ChunkType,
  LanguageModelUsage,
  MastraFinishReason,
  ReasoningChunk,
  SourceChunk,
  TextDeltaPayload,
  ToolCallPayload,
} from '../../../../stream/types';
import { ChunkFrom } from '../../../../stream/types';
import { withToolPayloadTransformProviderMetadata } from '../../../../tools/payload-transform';
import {
  findProviderToolByName,
  inferProviderExecuted,
  withInferredProviderExecuted,
} from '../../../../tools/provider-tool-utils';
import type { ToolToConvert } from '../../../../tools/tool-builder/builder';
import { isMastraTool } from '../../../../tools/toolchecks';
import type { CoreTool } from '../../../../tools/types';
import { createMastraProxy, makeProcessorCoreTool } from '../../../../utils';
import { PUBSUB_SYMBOL } from '../../../../workflows/constants';
import type { ExecuteFunctionParams } from '../../../../workflows/step';
import type { DefaultEngineType } from '../../../../workflows/types';
import { createStep } from '../../../../workflows/workflow';
import { getInitialSignalEchoes } from '../../../helpers';
import { isDownloadAssetsError } from '../../../message-list/prompt/download-assets';
import { addRunHookUsage, runHookUsage } from '../../../run-hooks';
import { startRunStep } from '../../../run-lease-fence';
import { narrowDurableRunScopeGrant, restoreRunAgentScopes } from '../../../scopes';
import { createSignal } from '../../../signals';
import type { AgentSignalInput } from '../../../signals';
import type { ChunkEventStructuredOutputMarks } from '../../../streams/events';
import { TripWire } from '../../../trip-wire';
import type { StructuredOutputOptions } from '../../../types';
import { isSupportedLanguageModel } from '../../../utils';
import { ensureRemoteAbortListener, publishSignalAvailable, readRunDeadline } from '../../abort-transport';
import { DurableStepIds } from '../../constants';
import { ExecutionFence, getExecutionOwnershipGuard } from '../../execution-fence';
import {
  endRunSpansWithError,
  getLiveRunRequestContext,
  getRunRegistryEntry,
  getStepSegment,
  markRunActive,
} from '../../run-registry';
import { segmentAgentSpan, segmentSpanData } from '../../segment-spans';
import { CONSUMED_SIGNAL_IDS_KEY, durableRunSignalsStore, storedSignalDrain } from '../../stored-signal-drain';
import {
  createStepStartChunk,
  emitChunkEvent,
  emitIterationStartEvent,
  publishStepStartChunk,
} from '../../stream-adapter';
import { restoreStructuredOutputSchema, toLiveStructuredOutputSchema } from '../../structured-output-null-transform';
import type {
  DurableAgenticWorkflowInput,
  DurableLLMStepOutput,
  DurableToolCallInput,
  SerializableDurableState,
} from '../../types';
import { leavesOutputProcessorsToCaller } from '../../utils/call-output-processors';
import { applyCarriedProcessorState, readCarriedProcessorState } from '../../utils/carried-processor-state';
import { fireDurableErrorHooks } from '../../utils/fire-run-hooks';
import {
  resolveRuntimeDependencies,
  resolveModelFromListEntry,
  restoreRequestContext,
} from '../../utils/resolve-runtime';
import { restoreRunDefaults } from '../../utils/run-defaults';
import { createRunMessageList } from '../../utils/run-message-list';
import { loadAccumulatedSteps } from '../shared/accumulated-steps';
import { carriedSpanClocks } from '../shared/iteration-state';
import { readMessageListState, storeMessageListState } from '../shared/message-list-state';
import { reportedCost } from '../shared/reported-cost';
import { loadRunConstants } from '../shared/run-constants';
import {
  accumulatedUsageSchema,
  baseIterationStateSchema,
  durableOptionsSchema,
  responseRecordSchema,
} from '../shared/schemas';

/**
 * Detect a run-level budget expiry (`modelSettings.timeout.totalMs`, #21724
 * parity port). Total timeouts must surface as run *failures* — not clean
 * aborts and never retries/fallbacks — matching the main loop, where the
 * total-timeout race rejects the stream with the `MastraTimeoutError`.
 *
 * Step budgets (`timeoutType: 'step'`) are deliberately excluded: they are
 * handled inside the shared `execute()` (no same-model retry, fall back to
 * the next model) and must not kill the whole run.
 */
function resolveTotalTimeoutAbort(signal: AbortSignal | undefined, error?: Error): MastraTimeoutError | undefined {
  const reason = getAbortReason(signal);
  if (isMastraTimeoutError(reason) && reason.timeoutType === 'total') return reason;
  if (isMastraTimeoutError(error) && error.timeoutType === 'total') return error;
  return undefined;
}

class DurableOutputProcessorError extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = 'DurableOutputProcessorError';
  }
}

class DurableChunkPublishError extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = 'DurableChunkPublishError';
  }
}

/**
 * Input schema for the durable LLM execution step
 */
const durableLLMInputSchema = z.object({
  runId: z.string(),
  agentId: z.string(),
  agentVersionId: z.string().optional(),
  agentName: z.string().optional(),
  signalsStored: z.boolean().optional(),
  holdsThreadInStorage: z.boolean().optional(),
  messageListState: z.any(), // SerializedMessageListState
  initialUntaggedSystemMessages: z.array(z.any()).optional(),
  modelConfig: z.object({
    provider: z.string(),
    modelId: z.string(),
    specificationVersion: z.string().optional(),
    originalConfig: z.union([z.string(), z.record(z.string(), z.any())]).optional(),
    settings: z.record(z.string(), z.any()).optional(),
    providerOptions: z.record(z.string(), z.any()).optional(),
  }),
  // Model list for fallback support (when agent configured with array of models)
  modelList: z
    .array(
      z.object({
        id: z.string(),
        config: z.object({
          provider: z.string(),
          modelId: z.string(),
          specificationVersion: z.string().optional(),
          originalConfig: z.union([z.string(), z.record(z.string(), z.any())]).optional(),
          settings: z.record(z.string(), z.any()).optional(),
          providerOptions: z.record(z.string(), z.any()).optional(),
        }),
        maxRetries: z.number(),
        enabled: z.boolean(),
      }),
    )
    .optional(),
  options: durableOptionsSchema,
  state: z.any(),
  messageId: z.string(),
  // JSON-safe request context snapshot, forwarded from iteration state so the
  // rebuild-from-Mastra path resolves the model and tools with the caller's
  // context rather than an empty one.
  requestContextEntries: z.record(z.string(), z.any()).optional(),
  inputTripwire: baseIterationStateSchema.shape.inputTripwire,
  // Agent span data for model span parenting
  agentSpanData: z.any().optional(),
  // Model span data (ONE span for entire agent run, created before workflow)
  modelSpanData: z.any().optional(),
  // First-chunk clock carried from earlier iterations (first write wins)
  completionStartTime: z.coerce.date().optional(),
  // Time to first token of the inference that streamed that chunk, carried the same way
  timeToFirstTokenMs: z.number().optional(),
  // Step index for continuation (step: 0, 1, 2, ...)
  stepIndex: z.number().optional(),
  signalPreempted: z.boolean().optional(),
  // Step results from previous iterations, passed to processor hooks as `steps`
  accumulatedSteps: z.array(z.any()).optional(),
  // Usage of the run's earlier steps, reported with a failure that ends the run here
  accumulatedUsage: accumulatedUsageSchema.optional(),
});

/**
 * Output schema for the durable LLM execution step.
 *
 * Declared for type/schema honesty: no engine validates step outputs today
 * (`validateInputs: false` in both loop builders, no output-side validation
 * in the workflows engine), but Zod would strip undeclared fields if
 * validation is ever (re-)enabled — declare new output fields here.
 */
const durableLLMOutputSchema = z.object({
  // Absent when the run keeps the transcript in workflow state.
  messageListState: z.any().optional(),
  text: z.string().optional(),
  // Element shape mirrors DurableToolCallInput / the tool-call step's input schema.
  toolCalls: z.array(
    z.object({
      toolCallId: z.string(),
      toolName: z.string(),
      args: z.record(z.string(), z.any()).optional(),
      argsParseError: z.string().optional(),
      providerMetadata: z.record(z.string(), z.any()).optional(),
      providerExecuted: z.boolean().optional(),
      output: z.any().optional(),
      activeTools: z.array(z.string()).nullable().optional(),
      offered: z.boolean().optional(),
      requireApproval: z.boolean().optional(),
      hasSuspendSchema: z.boolean().optional(),
      stepSpanData: z.any().optional(),
    }),
  ),
  stepResult: z.object({
    reason: z.string(),
    warnings: z.array(z.any()),
    isContinued: z.boolean(),
    signalPreempted: z.boolean().optional(),
    totalUsage: z.any().optional(),
    tripwire: z.any().optional(),
    messageId: z.string().optional(),
  }),
  metadata: z.any(),
  reasoning: z.array(z.any()).optional(),
  sources: z.array(z.any()).optional(),
  emittedToolArgs: z.record(z.string(), z.any()).optional(),
  processorRetryCount: z.number().optional(),
  processorRetryFeedback: z.string().optional(),
  releasedToolResultIds: z.array(z.string()).optional(),
  state: z.any(),
  // Step index used in this execution (for tracking)
  stepIndex: z.number().optional(),
  // Exported span data forwarded to downstream steps for trace nesting/closing
  modelSpanData: z.any().optional(),
  stepSpanData: z.any().optional(),
  stepFinishPayload: z.any().optional(),
  // Deferred step-finish chunk carried until the loop predicate has resolved
  // the actual continuation decision.
  deferredStepFinishChunk: z.any().optional(),
  // This step wrote a tripwire part to the run's produced thread stream (set by withExecutionFence)
  threadTripwire: z.boolean().optional(),
  // When this step's inference streamed its first chunk; the loop keeps the first one
  completionStartTime: z.coerce.date().optional(),
  // Time to first token of the inference that streamed that chunk; kept with it
  timeToFirstTokenMs: z.number().optional(),
  // Provider id and serving model of the response, only when the provider sent one
  response: responseRecordSchema.optional(),
  // Outcome of a step that ended the run itself, carried to the final step through the state
  tracingTermination: z.custom<SpanTermination>().optional(),
});

/**
 * Options for creating the durable LLM execution step
 */
export interface DurableLLMExecutionStepOptions {
  // No options needed - tools and model are resolved from Mastra at runtime
}

type LLMExecutionParams = ExecuteFunctionParams<
  unknown,
  z.infer<typeof durableLLMInputSchema>,
  z.infer<typeof durableLLMOutputSchema>,
  unknown,
  unknown,
  DefaultEngineType
>;

/**
 * The step's reasoning entries and sources, built from its published chunks as the regular loop
 * builds them for its step result: one reasoning entry per span, with the span's text joined. Only
 * the process that ran the model has the chunks, and another process may report the step.
 */
function stepReportParts(chunks: CollectedChunk[], runId: string): Pick<DurableLLMStepOutput, 'reasoning' | 'sources'> {
  const reasoning = new Map<string, ReasoningChunk>();
  const sources: SourceChunk[] = [];
  for (const { type, payload } of chunks) {
    if (type === 'source') {
      sources.push({ type, runId, from: ChunkFrom.AGENT, payload });
    } else if (type === 'reasoning-start') {
      reasoning.set(payload.id, {
        type: 'reasoning',
        runId,
        from: ChunkFrom.AGENT,
        payload: { id: payload.id, providerMetadata: payload.providerMetadata, text: '' },
      });
    } else if (type === 'reasoning-delta' || type === 'reasoning-end') {
      const entry = reasoning.get(payload.id);
      if (!entry) continue;
      if (type === 'reasoning-delta') entry.payload.text += payload.text;
      if (payload.providerMetadata) entry.payload.providerMetadata = payload.providerMetadata;
    }
  }
  return {
    ...(reasoning.size > 0 ? { reasoning: [...reasoning.values()] } : {}),
    ...(sources.length > 0 ? { sources } : {}),
  };
}

/** The arguments the step's tool-call chunks were published with, where an output processor changed the model's. */
function emittedToolArgs(
  chunks: CollectedChunk[],
  toolCalls: DurableToolCallInput[],
): Pick<DurableLLMStepOutput, 'emittedToolArgs'> {
  const changed: Record<string, unknown> = {};
  for (const { type, payload } of chunks) {
    if (type !== 'tool-call') continue;
    const call = toolCalls.find(toolCall => toolCall.toolCallId === payload.toolCallId);
    if (call && JSON.stringify(payload.args) !== JSON.stringify(call.args)) changed[call.toolCallId] = payload.args;
  }
  return Object.keys(changed).length > 0 ? { emittedToolArgs: changed } : {};
}

type StepLifetime = {
  closed: boolean;
  onClose?: () => void;
  scopeGrant?: () => SerializableDurableState['scopeGrant'];
  processorState?: () => SerializableDurableState['processorState'];
};

/** Close on failure too, so retained callbacks never write to an abandoned step. */
function withStepLifetime<Params, Result extends { state?: SerializableDurableState }>(
  execute: (params: Params, lifetime: StepLifetime) => Promise<Result>,
) {
  return async (params: Params): Promise<Result> => {
    const lifetime: StepLifetime = { closed: false };
    try {
      const result = await execute(params, lifetime);
      const processorState = lifetime.processorState?.();
      return result.state && (lifetime.scopeGrant || processorState)
        ? {
            ...result,
            state: {
              ...result.state,
              ...(lifetime.scopeGrant ? { scopeGrant: lifetime.scopeGrant() } : {}),
              ...(processorState ? { processorState } : {}),
            },
          }
        : result;
    } finally {
      lifetime.closed = true;
      lifetime.onClose?.();
    }
  };
}

/** Whether a call's tool name matches a tool by its key, provider name or id, as the tool step looks it up. */
function hasTool(tools: Record<string, any> | undefined, toolName: string): boolean {
  return (
    !!tools?.[toolName] ||
    !!findProviderToolByName(tools as any, toolName) ||
    Object.values(tools ?? {}).some(tool => tool?.id === toolName)
  );
}

/**
 * Create a durable LLM execution step.
 *
 * This step:
 * 1. Deserializes the MessageList from workflow input
 * 2. Resolves tools and model from the runtime context
 * 3. Executes the LLM call
 * 4. Emits streaming chunks via pubsub
 * 5. Returns serialized state for the next step
 *
 * The key difference from the non-durable version is that all state
 * flows through the workflow input/output, and non-serializable
 * dependencies are resolved at execution time.
 */
export function createDurableLLMExecutionStep(_options?: DurableLLMExecutionStepOptions) {
  return createStep({
    id: DurableStepIds.LLM_EXECUTION,
    inputSchema: durableLLMInputSchema,
    outputSchema: durableLLMOutputSchema,
    execute: withStepLifetime(async (params: LLMExecutionParams, stepLifetime) => {
      const { inputData, mastra, tracingContext, abortSignal } = params;
      const ownership = getExecutionOwnershipGuard(params);

      // Access pubsub via symbol
      const pubsub = (params as any)[PUBSUB_SYMBOL] as PubSub | undefined;

      const typedInput = inputData as DurableAgenticWorkflowInput & z.infer<typeof durableLLMInputSchema>;
      const { agentId, messageId, options: execOptions } = typedInput;
      const runId = typedInput.runId;
      const liveRequestContext = getLiveRunRequestContext(
        getRunRegistryEntry(runId, mastra as Mastra | undefined),
        runId,
        params.requestContext,
      );
      const requestContext = liveRequestContext ?? params.requestContext;
      const scopeGrant = typedInput.state?.scopeGrant;
      restoreRunAgentScopes(requestContext, scopeGrant, Boolean(liveRequestContext));
      stepLifetime.scopeGrant = () => narrowDurableRunScopeGrant(scopeGrant, requestContext);
      const logger = mastra?.getLogger?.();
      if (pubsub) await emitIterationStartEvent(pubsub, runId, inputData.stepIndex ?? 0);

      // The run's constants never change, so the step and a cold rebuild's trace parent share one read.
      // A failed read is forgotten, so the step's own read still tries again as it did before.
      let runConstantsRead: ReturnType<typeof loadRunConstants> | undefined;
      const readRunConstants = () =>
        (runConstantsRead ??= loadRunConstants(params, inputData).catch(error => {
          runConstantsRead = undefined;
          throw error;
        }));

      // 1. Resolve runtime dependencies (tools from Mastra)
      const resolved = await resolveRuntimeDependencies({
        mastra: mastra as Mastra,
        runId,
        agentId,
        input: { ...typedInput, messageListState: await readMessageListState(params, typedInput) },
        requestContext,
        stepSegment: getStepSegment(runId, params.requestContext),
        logger,
        restoreTrace: {
          caller: 'model-step',
          stepIndex: inputData.stepIndex ?? 0,
          parent: async () =>
            mastra?.observability?.getSelectedInstance({ requestContext })
              ? segmentAgentSpan(
                  mastra as Mastra,
                  requestContext,
                  runId,
                  { ...inputData, agentSpanData: (await readRunConstants()).agentSpanData },
                  getRunRegistryEntry(runId, mastra as Mastra | undefined),
                )
              : undefined,
        },
      });
      // Another process may have run the earlier steps. Their processors' durableState then replaces this process's.
      applyCarriedProcessorState(
        getRunRegistryEntry(runId, mastra as Mastra | undefined),
        typedInput.state?.processorState,
      );
      stepLifetime.processorState = () =>
        readCarriedProcessorState(getRunRegistryEntry(runId, mastra as Mastra | undefined));
      // Kept on the run's registry entry too, where this step reads the tool payload transform.
      const runDefaults = await restoreRunDefaults({
        mastra: mastra as Mastra | undefined,
        runId,
        agentId,
        agentVersionId: typedInput.agentVersionId,
        options: execOptions,
        requestContext: () =>
          restoreRequestContext(
            typedInput.requestContextEntries,
            params.requestContext,
            liveRequestContext,
            scopeGrant,
          ),
        stepContext: params.requestContext,
        logger,
      });

      const {
        messageList,
        tools,
        model: resolvedModel,
        modelList: resolvedModelList,
        // Processors rebuilt from the agent when the per-process registry was
        // empty (cross-process worker). resolveRuntimeDependencies also writes
        // these back into globalRunRegistry, so `registryEntry?.inputProcessors`
        // below is populated too — these are the direct fallback if the entry is
        // evicted (TTL) or absent, restoring the SkillsProcessor /
        // WorkspaceInstructionsProcessor in the cross-process system prompt.
        inputProcessors: resolvedInputProcessors,
        llmRequestInputProcessors: resolvedLlmRequestInputProcessors,
        outputProcessors: resolvedOutputProcessors,
      } = resolved;

      // Serialization ends this list's writable lifetime, before asynchronous
      // storage begins. Later sends must use the run queue, whose drain owns
      // transcript insertion, message rotation and the single stream echo.
      // Set once this step took signals from the store, so they are saved with the transcript holding them.
      let consumedSignalsState: Record<string, unknown> | undefined;
      const storeStepTranscript = () => {
        stepLifetime.closed = true;
        return storeMessageListState(params, messageList.serialize(), consumedSignalsState);
      };
      const signalOwner = getRunRegistryEntry(runId, mastra as Mastra | undefined);
      // A call that passed its own outputProcessors holds them only in the process that prepared the run.
      // Anywhere else this step runs no output processors, not even the agent's own, which the call
      // replaced, and publishes every chunk unmarked, so the starting process's reader applies them.
      const leavesOutputToCaller = leavesOutputProcessorsToCaller(execOptions, signalOwner, requestContext, runId);
      /** The mark for chunks that are final where they are produced, unless the reader still processes them. */
      const finalMark = leavesOutputToCaller ? undefined : true;
      // A run that keeps its signals in storage stores them itself, from whichever process runs this step. The ids
      // depend only on this step's input, so a redelivered step that sends the same signals finds their rows
      // instead of adding new ones. A redelivered step whose processors send different signals keeps the rows of
      // the first attempt under those ids.
      const storedLateSignals =
        !signalOwner?.enqueuePendingSignal && typedInput.state?.threadId && typedInput.state?.resourceId
          ? durableRunSignalsStore({ mastra: mastra as Mastra | undefined, runId, input: typedInput, requestContext })
          : undefined;
      let lateSignalIndex = 0;
      const enqueuePendingSignal =
        signalOwner?.enqueuePendingSignal ??
        (storedLateSignals
          ? async (signalInput: AgentSignalInput) => {
              const signal = createSignal({
                ...signalInput,
                id: signalInput.id ?? `${runId}:${inputData.stepIndex ?? 0}:${messageId}:late-${lateSignalIndex++}`,
              });
              const queue = await storedLateSignals;
              if (!queue) throw new Error(`Processor signal was not delivered to run ${runId}`);
              const written = await queue.store.enqueuePendingSignal({
                message: signal.toDBMessage({ threadId: queue.threadId, resourceId: queue.resourceId }),
                toRunId: runId,
              });
              if (written !== 'accepted') throw new Error(`Processor signal was not delivered to run ${runId}`);
              // No queue listener hears a row stored here. The processor that sent it outlived its step, so the
              // request to interrupt is the latest step's in this process, as a queued signal's listener does.
              getRunRegistryEntry(runId, mastra as Mastra | undefined)?.interruptStepForSignals?.([
                signal.toDataPart().data,
              ]);
              // The run's next request may execute in another process.
              if (pubsub) {
                void publishSignalAvailable(pubsub, runId, signal.id).catch(error =>
                  logger?.warn?.('Could not announce a stored signal to the run executing it', {
                    runId,
                    signalId: signal.id,
                    error,
                  }),
                );
              }
              return signal;
            }
          : undefined);
      // A storage-backed run's live entry carries no queue of its own; threadless runs still keep theirs on it.
      const lateSignalSink: ProcessorLateSignalSink | undefined =
        enqueuePendingSignal || (signalOwner && typedInput.signalsStored)
          ? {
              isClosed: () => stepLifetime.closed,
              send: async signalInput => {
                // A step without the run's live entry here sends only to storage, which rejects a closed run.
                if (!signalOwner && enqueuePendingSignal) return enqueuePendingSignal(signalInput);
                // Threadless runs have no thread-runtime queue. Keep their signals
                // on the live run entry; the next LLM step drains it identically.
                if (
                  !signalOwner ||
                  getRunRegistryEntry(runId, mastra as Mastra | undefined) !== signalOwner ||
                  (signalOwner.executionFence &&
                    (ExecutionFence.getLocalActive(runId) !== signalOwner.executionFence ||
                      signalOwner.executionFence.isLost())) ||
                  signalOwner.abortSignal?.aborted
                ) {
                  throw new Error(`Cannot send processor signal: run ${runId} is no longer active`);
                }
                if (enqueuePendingSignal && typedInput.state?.threadId && typedInput.state?.resourceId) {
                  return enqueuePendingSignal(signalInput);
                }
                const signal = createSignal(signalInput);
                (signalOwner.pendingProcessorSignals ??= []).push(signal);
                return signal;
              },
            }
          : undefined;

      // 1a-bis. Become responsive to abort requests from other processes. The
      // caller that owns `abort()` may live on a different pod entirely, so
      // without this the run has no way to hear it. Must happen before the
      // abort check below so a request that arrives mid-step is honoured.
      // A transport failure here costs remote abortability, not the run itself,
      // so it is logged rather than thrown.
      if (pubsub) {
        try {
          // The deadline belongs to this execution segment, not the cached run context.
          await ensureRemoteAbortListener(pubsub, runId, mastra, readRunDeadline(params.requestContext));
        } catch (error) {
          ownership?.throwIfLost();
          logger?.warn?.('Failed to subscribe to cross-process abort requests', {
            runId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // The previous iteration's step has ended, maybe on another worker.
      const runEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
      if (runEntry) runEntry.openStepSpan = runEntry.openStepSpanData = undefined;

      let request: any = {};

      // Declared here because the early bails below reach processTerminalChunk before the count is read from history
      let processorRetryCount = 0;

      /**
       * Runs the step's terminal error through the output processors, as plain does once nothing
       * recovered the failure. A processor may observe or rewrite it, but a reader must still learn
       * that the step failed, so a processor that drops or blocks the chunk, or throws, leaves the
       * original chunk to publish. Plain falls back the same way and enqueues the result past the
       * processors, so it is published marked processed. A rewrite that is no longer the same kind of
       * chunk (an error chunk without an Error) falls back too, since readers fail the step from it.
       * @returns The chunk to publish, and whether it is final here
       */
      const processTerminalChunk = async <T extends { type: string; payload: any }>(
        chunk: T,
        isValid: (processed: T) => boolean = () => true,
      ): Promise<{ chunk: T; final: boolean }> => {
        if (leavesOutputToCaller) return { chunk, final: false };
        const entry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
        const outputProcessors = entry?.outputProcessors ?? resolvedOutputProcessors ?? [];
        if (outputProcessors.length === 0) return { chunk, final: true };
        // Processors without their states (an entry evicted mid-step): the reader runs them on the chunk.
        if (!entry?.processorStates) return { chunk, final: false };
        // The processors get a copy: one that edits the chunk in place (clearing its error) and returns
        // it must not change the original, which stays the fallback.
        const offered = { ...chunk, payload: { ...chunk.payload } };
        try {
          const { part } = await new ProcessorRunner({
            lateSignalSink,
            inputProcessors: [],
            outputProcessors,
            logger: logger as any,
            agentName: typedInput.agentName ?? typedInput.agentId,
            agent: entry.agent,
            processorStates: entry.processorStates,
          }).processPart(
            offered as unknown as ChunkType,
            entry.processorStates,
            // Plain hands processors the message list and the step's tracing context here too.
            createObservabilityContext(tracingContext),
            requestContext,
            messageList,
            processorRetryCount,
          );
          const processed = part as unknown as T | null | undefined;
          return {
            chunk: processed && processed.type === chunk.type && isValid(processed) ? processed : chunk,
            final: true,
          };
        } catch (processorError) {
          ownership?.throwIfLost();
          logger?.debug?.(`Output processor failed on the terminal ${chunk.type} chunk: ${processorError}`, { runId });
          return { chunk, final: true };
        }
      };
      let terminateAttemptSpans: ((termination: SpanTermination) => void) | undefined;
      let tracingTermination: SpanTermination | undefined;
      const recordTermination = (termination: SpanTermination) => {
        tracingTermination = termination;
        // The registry copy keeps older @mastra/inngest finalizers working in-process.
        const registry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
        if (registry) registry.tracingTermination = termination;
      };
      // Emit error + step-finish chunks and return a bail response. This
      // mirrors the regular agent which sets stepResult.reason = 'error' and
      // emits a deferred error chunk rather than crashing the loop. Used by
      // the exhausted-models path and by run-level timeout expiry (#21724).
      const emitFatalErrorBail = async (
        fatalError: Error,
        modelId: string,
        {
          signalPreempted = false,
          modelRejectedBeforeStream = false,
          structuredOutputError = false,
          attemptUsage,
          failedAttemptUsage,
        }: {
          signalPreempted?: boolean;
          modelRejectedBeforeStream?: boolean;
          /** Marks the error chunk as a structured-output failure for readers. */
          structuredOutputError?: boolean;
          /** Usage of a model call that completed before the step failed; plain reports it. */
          attemptUsage?: any;
          /** Usage a failed attempt reported; only run hooks count it, in the total onError reports. */
          failedAttemptUsage?: LanguageModelUsage;
        } = {},
      ): Promise<DurableLLMStepOutput> => {
        ownership?.throwIfLost();
        // Even an empty failing request must replace the previous step's request.
        getRunRegistryEntry(runId, mastra as Mastra | undefined)?.runScope?.set(LOCAL_MODEL_REQUEST_KEY, request);
        const usage = attemptUsage ?? {
          inputTokens: undefined,
          outputTokens: undefined,
          totalTokens: undefined,
        };
        // This bail returns a finish result. Record the failure now, but let finalization
        // end the roots with accumulated usage and output, including on evented workers.
        const termination = executionFailureTermination(fatalError);
        recordTermination(termination);
        terminateAttemptSpans?.(termination);
        // A total timeout can tear down the workflow before its finish mapping runs.
        endRunSpansWithError(runId, fatalError, {
          mastra: mastra as Mastra | undefined,
          endSpan: isMastraTimeoutError(fatalError) && fatalError.timeoutType === 'total',
        });

        // Emit the deferred error chunk so consumers see it
        let reportedError: unknown = fatalError;
        if (pubsub) {
          const errorChunk = await processTerminalChunk(
            { type: 'error', runId, from: ChunkFrom.AGENT, payload: { error: fatalError } },
            processed => processed.payload?.error instanceof Error,
          );
          reportedError = errorChunk.chunk.payload.error;
          await emitChunkEvent(
            pubsub,
            runId,
            {
              ...errorChunk.chunk,
              // Serialize explicitly: a raw Error JSON-stringifies to `{}` on plain
              // transports, which destroys the producer stack and makes crashes
              // unattributable on the consumer side. Own fields (statusCode, ...)
              // are kept so the caller sees the full provider error.
              payload: { ...errorChunk.chunk.payload, error: serializeError(errorChunk.chunk.payload.error) },
            } as ChunkType,
            errorChunk.final || undefined,
            structuredOutputError ? { structuredOutputError: true } : undefined,
          );

          if (!signalPreempted) {
            // Emit step-finish so MastraModelOutput resolves finishReason to 'error'. Unmarked and
            // unprocessed here, like the deferred step-finish the loop predicate publishes: the starting
            // process's reader runs the output processors over every step-finish of a run, because
            // ChannelReplyStreamProcessor pairs it with the step's earlier parts and needs that
            // process's state, which a failed step's cleanup needs too (COR-1401).
            await emitChunkEvent(pubsub, runId, {
              type: 'step-finish',
              runId,
              from: ChunkFrom.AGENT,
              payload: {
                stepResult: {
                  reason: 'error',
                  isContinued: false,
                  // Plain supplies an empty array for a rejected request, but omits it for stream errors.
                  ...(modelRejectedBeforeStream && !isMastraTimeoutError(fatalError) ? { warnings: [] } : {}),
                },
                output: { usage },
                metadata: {},
              },
            });
          }
        }

        // The run ends here, before its FINISH reports the failure to the caller. The failed attempt's own
        // usage is added to the run's usage so far.
        const failedUsage = runHookUsage(attemptUsage ?? failedAttemptUsage);
        await fireDurableErrorHooks(
          {
            mastra: mastra as Mastra | undefined,
            agentId,
            runId,
            threadId: typedInput.state?.threadId,
            resourceId: typedInput.state?.resourceId,
            requestContext: restoreRequestContext(
              typedInput.requestContextEntries,
              params.requestContext,
              liveRequestContext,
              scopeGrant,
            ),
          },
          {
            agentVersionId: typedInput.agentVersionId,
            logger,
            options: typedInput.options,
            stepContext: params.requestContext,
          },
          reportedError,
          // A failed attempt that reported no usage adds nothing; it must not leave earlier totals unknown.
          Object.keys(failedUsage).length
            ? addRunHookUsage(runHookUsage(typedInput.accumulatedUsage), failedUsage)
            : typedInput.accumulatedUsage,
          failedUsage,
        );

        return {
          ...(await storeStepTranscript()),
          text: '',
          toolCalls: [],
          stepResult: {
            reason: 'error',
            warnings: [],
            isContinued: false,
            ...(signalPreempted ? { signalPreempted: true } : {}),
            ...(attemptUsage ? { totalUsage: attemptUsage } : {}),
          },
          metadata: { modelId },
          state: typedInput.state,
          tracingTermination,
        } satisfies DurableLLMStepOutput;
      };

      // 1b. Check for abort signal before doing any work. If the signal is
      // already aborted (e.g. pre-aborted before the loop starts), return a
      // clean output so the dowhile predicate sees isContinued: false and
      // stops the loop. The FINISH event will be emitted by the finalization
      // block with stepResult.reason: 'abort' (set by the predicate's abort
      // guard). We intentionally do NOT emit an ABORT event here because
      // that would close the stream before the FINISH event arrives.
      const selectedAbortSignal = getRunRegistryEntry(runId, mastra as Mastra | undefined)?.abortSignal ?? abortSignal;
      const executionAbortSignalEarly = ownership?.composeSignal(selectedAbortSignal) ?? selectedAbortSignal;
      ownership?.throwIfLost();
      if (executionAbortSignalEarly?.aborted) {
        // A run-level budget expiry between iterations (e.g. while a tool
        // call was running) must fail the run, not settle it as a clean
        // abort (#21724).
        const earlyTimeout = resolveTotalTimeoutAbort(executionAbortSignalEarly);
        if (earlyTimeout) {
          return emitFatalErrorBail(earlyTimeout, typedInput.modelConfig?.modelId ?? 'unknown', {
            signalPreempted: inputData.signalPreempted === true,
          });
        }
        return {
          ...(await storeStepTranscript()),
          text: '',
          toolCalls: [],
          stepResult: {
            reason: 'abort',
            warnings: [],
            isContinued: false,
            ...(inputData.signalPreempted ? { signalPreempted: true } : {}),
          },
          metadata: {},
          state: typedInput.state,
        } satisfies DurableLLMStepOutput;
      }

      // 1c. Check for tripwire from processInput (initial input processing).
      // If an input processor called abort() during preparation, the tripwire
      // data is stored on the registry entry, with a serialized fallback for
      // separate workers. Emit a tripwire chunk and bail before calling the model.
      const registryTripwire =
        getRunRegistryEntry(runId, mastra as Mastra | undefined)?.tripwire ?? typedInput.inputTripwire;
      if (registryTripwire) {
        // Clear it so it doesn't fire again on a subsequent iteration (shouldn't
        // happen since the loop will stop, but belt-and-suspenders).
        const entry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
        if (entry) entry.tripwire = undefined;
        recordTermination(agentLoopTermination({ tripwire: registryTripwire }));

        logger?.warn?.('Input processor tripwire triggered (from preparation)', {
          agent: agentId,
          reason: registryTripwire.reason,
          processorId: registryTripwire.processorId,
          retry: registryTripwire.retry,
        });

        if (pubsub) {
          // Marked processed: plain enqueues a processor's tripwire past the output processors.
          await emitChunkEvent(
            pubsub,
            runId,
            {
              type: 'tripwire',
              runId,
              from: ChunkFrom.AGENT,
              payload: {
                reason: registryTripwire.reason || '',
                retry: registryTripwire.retry,
                metadata: registryTripwire.metadata,
                processorId: registryTripwire.processorId,
              },
            },
            finalMark,
          );
        }

        return {
          ...(await storeStepTranscript()),
          text: '',
          toolCalls: [],
          stepResult: {
            reason: 'tripwire' as const,
            warnings: [],
            isContinued: false,
          },
          metadata: {},
          state: typedInput.state,
          tracingTermination,
        } satisfies DurableLLMStepOutput;
      }

      // 2. Determine if we have a model list for fallback support
      const hasModelList = typedInput.modelList && typedInput.modelList.length > 0;

      // 3. Build the model list - either from explicit list or single model
      // For single model case (no modelList), we use the resolved model directly
      // which supports mock models and directly-provided models
      const modelList = hasModelList
        ? typedInput.modelList!.filter(m => m.enabled)
        : [
            {
              id: `${typedInput.modelConfig.provider}/${typedInput.modelConfig.modelId}`,
              config: typedInput.modelConfig,
              // Agent-level maxRetries rides on serialized options (there is
              // no modelList entry to carry it for single-model agents).
              maxRetries: typedInput.options?.agentMaxRetries ?? 0,
              enabled: true,
            },
          ];

      if (modelList.length === 0) {
        throw new Error('No enabled models available for execution');
      }

      // 4. Execute with model fallback - try each model in the list with retries.
      // Errors recovered inside this ladder (per-attempt retry / model
      // rotation) are never emitted as chunks, so output processors only ever
      // see the attempt that succeeds; only the terminal exhausted-models
      // error is published. Main needed an explicit guard to keep recovered
      // errors away from processors (#21738) — durable is immune by
      // construction, don't port that guard here.
      let lastError: Error | undefined;
      // Usage the latest attempt's provider reported before that attempt failed.
      let lastAttemptUsage: LanguageModelUsage | undefined;
      let modelRejectedBeforeStream = false;
      let skipUnavailableAttachments = false;
      const maxProcessorRetries = resolveMaxProcessorRetries({
        maxProcessorRetries: typedInput.options?.maxProcessorRetries,
        hasErrorProcessors: Boolean(getRunRegistryEntry(runId, mastra as Mastra | undefined)?.errorProcessors?.length),
        hasConfiguredErrorProcessors: Boolean(typedInput.options?.hasErrorProcessors),
        agentId,
        logger,
      });

      // Hoisted: a retry must keep the id an error processor rotated to.
      let currentMessageId = messageId;
      const rotateResponseMessageId = () => {
        currentMessageId = messageList.rotateResponseMessageId(currentMessageId);
        return currentMessageId;
      };

      // Input queued while this step's model request has produced only reasoning cancels
      // the request (not the run), and the step returns so the loop asks again with that input.
      const signalRegistry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
      const interruption = new AbortController();
      let interruptionOutcome: SpanTermination = { outcome: 'interrupted', stopReason: 'signal_received' };
      let interruptible = false;
      signalRegistry?.stopStepSignalListener?.();
      const interruptForSignals = (signals?: Parameters<typeof snapshotSignalOutcome>[0]) => {
        if (interruptible && !executionAbortSignalEarly?.aborted && !interruption.signal.aborted) {
          interruptionOutcome = {
            outcome: 'interrupted',
            stopReason: 'signal_received',
            stopReasonContext: snapshotSignalOutcome(signals),
          };
          interruption.abort(new Error('Interrupted by a queued signal'));
        }
      };
      const isInTranscript = (signalId: string) => messageList.get.all.db().some(message => message.id === signalId);
      // A storage-backed run's sender notifies after its insert committed, so this request's claim may already hold
      // every signal it names.
      const stopListening = signalRegistry?.subscribePendingSignals?.(signals => {
        if (signals?.length && signals.every(signal => isInTranscript(signal.id))) return;
        interruptForSignals(signals);
      });
      if (signalRegistry) signalRegistry.stopStepSignalListener = stopListening;
      const releaseStepListener = () => {
        stopListening?.();
        // The listener's closures hold the whole step, so a finished run must not keep them.
        if (signalRegistry && signalRegistry.stopStepSignalListener === stopListening) {
          delete signalRegistry.stopStepSignalListener;
        }
      };
      stepLifetime.onClose = releaseStepListener;
      // Ids announced on the run's control topic before this step's request starts. Their rows committed before the
      // announcement, so a claim that missed one only ran too early.
      const hintedSignalIds = new Set<string>();
      // A worker has no queue listener, but hints and late processor signals still reach a storage-backed run's step.
      const listensForSignals = !!stopListening || (!!signalRegistry && typedInput.signalsStored === true);
      if (signalRegistry && typedInput.signalsStored) {
        signalRegistry.interruptStepForSignals = interruptForSignals;
        // The hint carries only the id: the next request's claim reads the row itself.
        const onSignalAvailable = (signalId: string) => {
          if (!interruptible) {
            hintedSignalIds.add(signalId);
            return;
          }
          // The subscription is live, so a hint can arrive after its signal already reached this request. A signal
          // re-sent with an id the transcript already holds (a transient signal, or a caller reusing an id) is
          // taken at the next drain point instead of cutting the request.
          if (!isInTranscript(signalId)) interruptForSignals([{ id: signalId }]);
        };
        signalRegistry.onSignalAvailable = onSignalAvailable;
        // A signal stored after this step ended must not interrupt a request it no longer makes.
        stepLifetime.onClose = () => {
          releaseStepListener();
          if (signalRegistry.interruptStepForSignals === interruptForSignals) {
            delete signalRegistry.interruptStepForSignals;
          }
          if (signalRegistry.onSignalAvailable === onSignalAvailable) delete signalRegistry.onSignalAvailable;
        };
      }
      const throwIfInterrupted = () => {
        ownership?.throwIfLost();
        if (interruption.signal.aborted) throw interruption.signal.reason;
      };
      const openReasoningIds = new Set<string>();
      // Each durable attempt opens its own MODEL_STEP; a cancelled one ends both its spans here.
      let endAttemptSpans: (() => void) | undefined;
      // The attempt's first-chunk clocks. Every step output returned after the model call
      // carries them, since the finalizer ends the rebuilt spans with the loop state's copy.
      let recordClocks: (() => { completionStartTime?: Date; timeToFirstTokenMs?: number }) | undefined;
      // Ends the attempt's inference span with the error before a retry or fallback opens its own.
      let failInference: ((error: Error) => void) | undefined;
      const finishInterruptedRequest = async (error: unknown, modelId: string): Promise<DurableLLMStepOutput> => {
        ownership?.throwIfLost();
        stopListening?.();
        endAttemptSpans?.();
        for (const state of signalRegistry?.processorStates?.values() ?? []) {
          state.streamParts.splice(processorPartCounts.get(state) ?? 0);
        }
        if (pubsub) {
          for (const id of openReasoningIds) {
            await emitChunkEvent(
              pubsub,
              runId,
              { type: 'reasoning-end', runId, from: ChunkFrom.AGENT, payload: { id } },
              finalMark,
            );
          }
        }
        const totalTimeout = resolveTotalTimeoutAbort(
          executionAbortSignalEarly,
          error instanceof Error ? error : undefined,
        );
        if (totalTimeout) return emitFatalErrorBail(totalTimeout, modelId, { signalPreempted: true });
        return {
          ...(await storeStepTranscript()),
          text: '',
          toolCalls: [],
          stepResult: {
            reason: 'other',
            warnings: [],
            isContinued: executionAbortSignalEarly?.aborted !== true,
            signalPreempted: true,
          },
          metadata: { modelId },
          state: typedInput.state,
          ...recordClocks?.(),
        };
      };
      // Processor retries are read from the step history: each rejected step is recorded with
      // finishReason 'retry' and the tripwire that rejected it. Only consecutive retries count.
      // API-error retries happen inside this step and add to the same count, as in Agent.
      const previousSteps = await loadAccumulatedSteps(params, inputData);
      const runConstants = await readRunConstants();
      for (let i = previousSteps.length - 1; i >= 0 && previousSteps[i]?.finishReason === 'retry'; i--) {
        processorRetryCount++;
      }
      const lastStep = previousSteps.at(-1);
      const processorRetryFeedback = lastStep?.finishReason === 'retry' ? lastStep.tripwire?.reason : undefined;

      // Preparation leaves the input signals to echo on its own process's registry entry. A process that claimed
      // the run's first step without preparing it rebuilds them from the serialized list, before this step adds
      // signals of its own, so subscribers still see the signal that started the run. Only the first request echoes
      // them: a later one, or one replacing a preempted first request, may run where the first request did not, and
      // drops the prepared echoes it finds there.
      const isFirstRequest = (inputData.stepIndex ?? 0) === 0 && !inputData.signalPreempted;
      const preparedEchoes = signalRegistry?.initialSignalEchoes?.splice(0);
      const initialEchoes = isFirstRequest ? (preparedEchoes ?? getInitialSignalEchoes(messageList)) : [];
      if (signalRegistry) signalRegistry.initialSignalEchoes = [];

      // The abort reason from a processor-requested retry goes at the end of the conversation
      // as a reminder signal (mirrors the main loop). The response message id is rotated first
      // so the retry streams into a new message after the signal.
      if (processorRetryFeedback) {
        rotateResponseMessageId();
        const feedbackSignal = messageList.addSignal(
          createSignal({
            type: 'reactive',
            tagName: 'system-reminder',
            contents: processorRetryFeedback,
          }),
        );
        if (pubsub) {
          // Marked processed: plain enqueues signal parts past the output processors.
          await emitChunkEvent(pubsub, runId, feedbackSignal.toDataPart(), finalMark);
        }
      }
      // Pre-run signals join the first request. Later requests also take signals
      // queued since the loop's last drain: they arrived before this step subscribed, so they
      // could not interrupt it, and this is the request they would restart.
      // A run that keeps its signals in storage takes every signal waiting for it, whatever the request.
      const storedRead = executionAbortSignalEarly?.aborted
        ? undefined
        : storedSignalDrain({
            mastra: mastra as Mastra | undefined,
            runId,
            input: typedInput,
            requestContext,
            getState: keys => params.getState(keys),
          });
      let storedSignals = storedRead ? await storedRead() : undefined;
      // Hints the one more claim below looked for. A row it didn't find was cancelled, or the hint was a duplicate or
      // named an unknown id, so waiting for the next step changes nothing for it.
      const soughtSignalIds = new Set<string>();
      // A signal announced while the claim ran may have committed after the claim read the store. One more claim
      // takes it into this request. Its rows join the first claim's, which a run closed in between no longer returns.
      if (
        storedRead &&
        storedSignals &&
        [...hintedSignalIds].some(
          id => !storedSignals!.state[CONSUMED_SIGNAL_IDS_KEY].includes(id) && !isInTranscript(id),
        )
      ) {
        for (const id of hintedSignalIds) soughtSignalIds.add(id);
        const first = storedSignals;
        const second = await storedRead();
        const taken = new Set(first.state[CONSUMED_SIGNAL_IDS_KEY]);
        const added = (second?.signals ?? []).filter(signal => !taken.has(signal.id));
        storedSignals = {
          signals: [...first.signals, ...added],
          state: { [CONSUMED_SIGNAL_IDS_KEY]: [...taken, ...added.map(signal => signal.id)] },
        };
      }
      if (storedSignals) consumedSignalsState = storedSignals.state;
      const queuedSignals = [
        ...(storedSignals?.signals ?? []),
        ...((inputData.stepIndex ?? 0) === 0 ? (signalRegistry?.drainPendingSignals?.('pre-run') ?? []) : []),
        ...(isFirstRequest ? [] : (signalRegistry?.drainPendingSignals?.('pending') ?? [])),
        ...(signalRegistry?.pendingProcessorSignals?.splice(0) ?? []),
      ];
      if (queuedSignals.length) rotateResponseMessageId();
      // Later requests keep arrival order: observational memory may already have read past the input a message
      // would be placed before, and would then never show that message to a later turn.
      const admittedSignals = isFirstRequest
        ? messageList.addSignalsInSendOrder(queuedSignals)
        : queuedSignals.map(signal => messageList.addSignal(signal));
      // Subscribed before the drain above, so nothing queued in between is missed.
      interruptible = true;
      // A hint no claim above looked for, such as one heard during the one more claim, names a row they may have
      // missed. Cutting this request short lets the next step claim it, as a hint during the request would.
      const missedHint = [...hintedSignalIds].find(id => !soughtSignalIds.has(id) && !isInTranscript(id));
      if (missedHint) interruptForSignals([{ id: missedHint }]);
      const processorPartCounts = new Map<ProcessorState, number>(
        [...(signalRegistry?.processorStates?.values() ?? [])].map(state => [state, state.streamParts.length]),
      );
      if (pubsub) {
        for (const signal of [...initialEchoes, ...admittedSignals]) {
          // Marked processed: plain enqueues signal parts past the output processors.
          await emitChunkEvent(pubsub, runId, signal.toDataPart(), finalMark);
        }
      }
      // Mirror Agent: later iterations continue the same assistant message behind a step-start
      // boundary, so sequential tool steps aren't replayed as parallel calls (#26332).
      // What a total deadline that cuts this step off saves: the list as it enters the step. That is the
      // completed steps plus what was added between steps (completion-check feedback, signals).
      const deadlineEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
      if (deadlineEntry?.timeoutTotalMs) {
        deadlineEntry.completedStepsState = JSON.parse(JSON.stringify(messageList.serialize()));
      }
      const iterationBoundary = previousSteps.length > 0 ? messageList.openStepBoundary().boundary : undefined;
      let terminalAttemptContext:
        | {
            recordTerminalError: (error: unknown) => void;
          }
        | undefined;

      for (let modelIndex = 0; modelIndex < modelList.length; modelIndex++) {
        const modelEntry = modelList[modelIndex]!;
        // Same precedence as the in-process loop (llm-execution-step.ts): an
        // explicitly configured agent-level maxRetries wins; otherwise the
        // call-time modelSettings.maxRetries applies. Serialized fallback-list
        // entries always carry a folded per-model value, so they keep it.
        const entryConfigured = hasModelList || (typedInput.options?.agentMaxRetriesConfigured ?? false);
        const maxRetries = entryConfigured
          ? modelEntry.maxRetries || 0
          : (typedInput.options?.modelSettings?.maxRetries ?? modelEntry.maxRetries ?? 0);

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          let modelRequestRejected = false;
          lastAttemptUsage = undefined;
          ownership?.throwIfLost();
          request = {};
          // Capture this attempt before processors can rotate the active id. The
          // fallback callback covers failures before a stream can materialize;
          // it resolves currentMessageId only when the terminal error is known.
          const attemptMessageId = currentMessageId;
          terminalAttemptContext = {
            recordTerminalError: error => {
              recordTerminalErrorMessage({
                messageList,
                attemptId: attemptMessageId,
                activeId: currentMessageId,
                error,
              });
            },
          };

          // Declared outside the try so the outer catch can persist
          // already-streamed partial output on abort (#22593). Assigned inside
          // once streaming state exists; undefined means nothing streamed yet.
          const textDeltas: string[] = [];
          let materializeStreamedMessages: (() => void) | undefined;
          let removeAttemptAbortListener: (() => void) | undefined;
          let deferredStepFinishChunk: any = null;
          const prepareDeferredStepFinishChunk = ({
            reason,
            isContinued,
            tripwire,
          }: {
            reason?: DurableLLMStepOutput['stepResult']['reason'];
            isContinued: boolean;
            tripwire?: DurableLLMStepOutput['stepResult']['tripwire'];
          }) => {
            if (!deferredStepFinishChunk) return undefined;

            deferredStepFinishChunk = {
              ...deferredStepFinishChunk,
              payload: {
                ...deferredStepFinishChunk.payload,
                ...(reason === 'retry' && tripwire ? { processorRetryFeedback: tripwire.reason } : {}),
                stepResult: {
                  ...deferredStepFinishChunk.payload?.stepResult,
                  ...(reason ? { reason } : {}),
                  isContinued,
                  ...(reason === 'retry' && tripwire
                    ? {
                        retryReason: tripwire.reason,
                        retryMetadata: tripwire.metadata,
                        retryProcessorId: tripwire.processorId,
                      }
                    : {}),
                },
                ...(tripwire ? { output: { ...deferredStepFinishChunk.payload?.output, steps: [{ tripwire }] } } : {}),
              },
            };
            return deferredStepFinishChunk;
          };
          try {
            // Resolve the model - for single model case (no modelList), use resolved model
            // For model list case, try registry first (works with mock models), then config resolution (for Inngest)
            const model = !hasModelList
              ? resolvedModel
              : (resolvedModelList?.find(m => m.id === modelEntry.id)?.model ??
                (await resolveModelFromListEntry(modelEntry, mastra as Mastra)));

            // Check if model is supported
            if (!isSupportedLanguageModel(model)) {
              const hint = (model as any).__metadataOnly
                ? ' The model could not be resolved from the run registry or Mastra instance.'
                : '';
              throw new Error(
                `Unsupported model version: ${(model as any).specificationVersion}. Model must implement doStream.${hint}`,
              );
            }

            // 5. Prepare tools - cast through unknown as CoreTool and ToolSet are structurally compatible at runtime
            let currentModel = model;
            let currentTools = tools as unknown as ToolSet;
            // Set when a processor chose this step's tools, so a tool missing from them was not offered.
            let processorsSetTools = false;
            let currentToolChoice = execOptions.toolChoice as ToolChoice<ToolSet> | undefined;
            let currentActiveTools = execOptions.activeTools;
            // Per-entry settings shallow-merge over call-time settings, timeout
            // fields included — same precedence as the in-process loop.
            const entrySettings = modelEntry.config.settings;
            let currentModelSettings: Record<string, unknown> = {
              ...execOptions.modelSettings,
              ...entrySettings,
              ...(execOptions.modelSettings?.timeout || entrySettings?.timeout
                ? { timeout: { ...execOptions.modelSettings?.timeout, ...entrySettings?.timeout } }
                : {}),
            };
            let currentProviderOptions: SharedProviderOptions | undefined = mergeProviderOptions(
              execOptions.providerOptions,
              modelEntry.config.providerOptions,
            ) as SharedProviderOptions | undefined;

            // 6. Rebuild MODEL_GENERATION span from passed data
            // For durable execution, ONE model_generation span is created BEFORE the workflow starts
            // and passed through each iteration. This ensures all steps are children of the same span.
            const observability = mastra?.observability?.getSelectedInstance({ requestContext });

            // The run's first pair comes from the run's constants and the iteration state (seeded in
            // preparation.ts); a resume or recovery carries its own pair on the request context.
            const resumeRegistry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
            const segment = segmentSpanData(
              requestContext,
              runId,
              { ...inputData, agentSpanData: runConstants.agentSpanData },
              resumeRegistry,
            );
            const inputModelSpanData = segment.modelSpanData;
            // Rebuilt spans come from the run-start snapshot, so re-apply the carried
            // first-chunk clocks before the tracker sees them; otherwise a later
            // step would overwrite them mid-run. The loop state carries the originals'
            // clocks; a resumed segment has fresh spans, so its clocks live on the
            // registry beside them.
            const carriedClocks = carriedSpanClocks(resumeRegistry, inputData, segment.carried);
            const withCarriedClocks = <T extends ExportedSpan<SpanType.MODEL_GENERATION | SpanType.AGENT_RUN>>(
              data: T,
            ): T => {
              // Both values travel together; a span that already has the clock keeps its pair.
              if (!carriedClocks?.completionStartTime || data.attributes?.completionStartTime) return data;
              return { ...data, attributes: { ...data.attributes, ...carriedClocks } };
            };
            recordClocks = () => {
              const completionStartTime = modelSpanTracker?.getCompletionStartTime?.();
              const timeToFirstTokenMs = modelSpanTracker?.getTimeToFirstTokenMs?.();
              if (resumeRegistry?.resumeModelSpan && completionStartTime && !resumeRegistry.resumeCompletionStartTime) {
                resumeRegistry.resumeCompletionStartTime = completionStartTime;
                resumeRegistry.resumeTimeToFirstTokenMs = timeToFirstTokenMs;
              }
              return { completionStartTime, timeToFirstTokenMs };
            };
            const modelSpan = inputModelSpanData
              ? (observability?.rebuildSpan(withCarriedClocks(inputModelSpanData)) as AIModelGenerationSpan | undefined)
              : undefined;

            // On remote engines (Inngest) the step's tracingContext span is not part of the
            // exported trace, so parent client-tool spans on the rebuilt AGENT_RUN span instead.
            const inputAgentSpanData = segment.agentSpanData;
            const agentRunSpan = inputAgentSpanData
              ? (observability?.rebuildSpan(withCarriedClocks(inputAgentSpanData)) as AnySpan | undefined)
              : undefined;

            // Create model span tracker for MODEL_STEP and MODEL_CHUNK spans
            const modelSpanTracker: IModelSpanTracker | undefined = modelSpan?.createTracker({
              agentRunSpan: agentRunSpan as Span<SpanType.AGENT_RUN> | undefined,
            });
            const recordProcessedChunk = (chunk: ChunkType) => {
              try {
                // A provider tool's stream can leave the flag off its call or its result, and a
                // deferred result arrives in a later step invocation than its call.
                modelSpanTracker?.recordChunk?.(withInferredProviderExecuted(chunk, resolveToolDef));
              } catch {
                // Optional tracing must not prevent accepted output from reaching the caller.
              }
            };
            // A processor can still reject the response, so its step-finish is recorded after
            // that decision. A response that a processor rejects or fails on records no content.
            let heldStepFinish: Extract<ChunkType, { type: 'step-finish' }> | undefined;
            const recordStepFinish = (reason?: 'tripwire' | 'retry') => {
              const chunk = heldStepFinish;
              heldStepFinish = undefined;
              if (!chunk) return;
              recordProcessedChunk(
                reason
                  ? {
                      ...chunk,
                      payload: { ...chunk.payload, stepResult: { ...chunk.payload.stepResult, reason: reason as any } },
                    }
                  : chunk,
              );
            };
            failInference = error => {
              heldStepFinish = undefined;
              modelSpanTracker?.failInference?.(error);
            };
            // Older observability releases expose only the step snapshot API.
            // Preserve their cleanup path without requiring a package upgrade.
            const endAttempt = (termination: SpanTermination) => {
              // Cancellation can end the attempt before a processor approves the response.
              heldStepFinish = undefined;
              if (modelSpanTracker?.endAttempt) {
                modelSpanTracker.endAttempt(termination);
              } else {
                const stepData = modelSpanTracker?.exportCurrentStep();
                if (stepData) observability?.rebuildSpan(stepData)?.end(termination);
              }
            };
            endAttemptSpans = () => {
              modelSpanTracker?.interruptInference?.(interruptionOutcome);
              endAttempt(interruptionOutcome);
            };

            // Set the step index for continuation (step: 0, 1, 2, ...)
            // This ensures step numbering continues across agentic loop iterations
            const stepIndex = inputData.stepIndex ?? 0;
            modelSpanTracker?.setStepIndex(stepIndex);
            // The logical step includes input processors, even when they reject
            // the attempt before any provider request is made.
            modelSpanTracker?.startStep();
            terminateAttemptSpans = termination => {
              endAttempt(termination);
            };
            const endTripwireSpans = (
              cause: TripWire | NonNullable<Parameters<typeof agentLoopTermination>[0]['tripwire']>,
            ) => {
              const termination = agentLoopTermination({
                tripwire:
                  cause instanceof TripWire
                    ? {
                        reason: cause.message,
                        processorId: cause.processorId,
                        retry: cause.options?.retry,
                        metadata: cause.options?.metadata,
                      }
                    : cause,
              });
              recordTermination(termination);
              endAttempt(termination);
            };

            // Build structured output for AI SDK if configured. Held in a `let`
            // because `composeStepInput` (driven by input processors / prepareStep)
            // is allowed to replace `structuredOutput` for this iteration.
            const structuredOutputConfig = restoreStructuredOutputSchema(execOptions.structuredOutput);
            let structuredOutput =
              structuredOutputConfig?.schema &&
              !structuredOutputConfig?.structuringModelConfig &&
              !structuredOutputConfig?.hasStructuringModel
                ? {
                    schema: structuredOutputConfig.schema,
                    jsonPromptInjection: structuredOutputConfig.jsonPromptInjection,
                    instructions: structuredOutputConfig.instructions,
                  }
                : undefined;

            const registryEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
            const selectedRunAbortSignal = registryEntry?.abortSignal ?? abortSignal;
            if (selectedRunAbortSignal) {
              const endAbortedAttempt = () => {
                const reason = getAbortReason(selectedRunAbortSignal);
                terminateAttemptSpans?.(
                  isMastraTimeoutError(reason)
                    ? executionFailureTermination(reason)
                    : { outcome: 'abort', stopReason: 'caller_cancelled' },
                );
              };
              selectedRunAbortSignal.addEventListener('abort', endAbortedAttempt, { once: true });
              removeAttemptAbortListener = () => selectedRunAbortSignal.removeEventListener('abort', endAbortedAttempt);
              if (selectedRunAbortSignal.aborted) endAbortedAttempt();
            }
            const runAbortSignal = ownership?.composeSignal(selectedRunAbortSignal) ?? selectedRunAbortSignal;
            const executionAbortSignal = listensForSignals
              ? runAbortSignal
                ? AbortSignal.any([runAbortSignal, interruption.signal])
                : interruption.signal
              : runAbortSignal;
            const baseInputProcessors = registryEntry?.inputProcessors ?? resolvedInputProcessors ?? [];
            // Use `llmRequestInputProcessors` (uncombined) because combined
            // (workflow-wrapped) processors are skipped by
            // `ProcessorRunner.runProcessLLMRequest`. Fall back to
            // `inputProcessors` for backward compatibility.
            const llmRequestInputProcessors =
              registryEntry?.llmRequestInputProcessors ??
              registryEntry?.inputProcessors ??
              resolvedLlmRequestInputProcessors ??
              resolvedInputProcessors ??
              [];
            // Output processors likewise fall back to the rebuilt list when the
            // per-process registry is empty (cross-process worker).
            const effectiveOutputProcessors = leavesOutputToCaller
              ? []
              : (registryEntry?.outputProcessors ?? resolvedOutputProcessors ?? []);
            const prepareStep = registryEntry?.prepareStep ?? runDefaults.prepareStep;
            const stepInputProcessors = prepareStep
              ? [...baseInputProcessors, new PrepareStepProcessor({ prepareStep })]
              : baseInputProcessors;
            // Whether this step can make its chunks final. Processors without their states happen only
            // when the entry was evicted mid-step; the reader then runs them on unmarked chunks.
            const publishesFinal =
              !leavesOutputToCaller && (effectiveOutputProcessors.length === 0 || !!registryEntry?.processorStates);
            let toolResultRunner: ProcessorRunner | undefined;
            const getToolResultRunner = (): ProcessorRunner => {
              toolResultRunner ??= new ProcessorRunner({
                lateSignalSink,
                inputProcessors: [],
                outputProcessors: effectiveOutputProcessors,
                logger: logger as any,
                agentName: typedInput.agentName ?? typedInput.agentId,
                agent: registryEntry?.agent,
                processorStates: registryEntry?.processorStates,
              });
              return toolResultRunner;
            };
            const outputStreamWriter = pubsub
              ? {
                  custom: async (
                    data: { type: string; data?: unknown; transient?: boolean },
                    writerOptions?: { messageId?: string },
                  ) => {
                    ownership?.throwIfLost();
                    persistProcessorDataChunk(messageList, writerOptions?.messageId ?? currentMessageId, data);
                    try {
                      await emitChunkEvent(pubsub, runId, data as any, true);
                    } catch (error) {
                      ownership?.throwIfLost();
                      throw new DurableChunkPublishError(error);
                    }
                  },
                }
              : undefined;
            // A processor blocked data a hook wrote in this attempt, so readers already got a tripwire.
            let writtenChunkBlocked = false;
            /**
             * Publishes what a processor hook other than processOutputStream wrote (processInputStep,
             * processLLMRequest, processToolResult, processOutputStep, a processor-injected tool).
             * Plain routes that data through `outputWriter`, which runs the output processors on it,
             * so it is processed here and published marked processed. A processor that blocks the data
             * publishes a tripwire, as plain's outputWriter does; the step goes on, as plain's does, but
             * publishes no structured result after it (see writtenChunkBlocked).
             * With `saveTo`, a non-transient data part is saved under that message id as the processors
             * accepted it, as plain's outputWriter saves it: redacted, or not at all when dropped.
             */
            const publishAndSaveWrittenChunk = async (data: { type: string }, saveTo?: string) => {
              if (!pubsub) return;
              if (effectiveOutputProcessors.length > 0 && registryEntry?.processorStates) {
                await processAndEmitChunk(data as ChunkType, {
                  retryCount: processorRetryCount,
                  runner: getToolResultRunner(),
                  processorStates: registryEntry.processorStates,
                  requestContext,
                  messageList,
                  streamWriter: outputStreamWriter,
                  // No tracing context, like plain's outputWriter: the hook that wrote the data owns the span.
                  emitChunk: async chunk => {
                    if (chunk.type === 'tripwire') writtenChunkBlocked = true;
                    if (saveTo) persistProcessorDataChunk(messageList, saveTo, chunk);
                    await emitChunkEvent(pubsub, runId, chunk, true);
                  },
                });
                return;
              }
              // Without their states (entry evicted mid-step) the processors only run on the reader's
              // copy, so a part they might redact is not saved unprocessed.
              if (saveTo && effectiveOutputProcessors.length === 0)
                persistProcessorDataChunk(messageList, saveTo, data);
              await emitChunkEvent(pubsub, runId, data as ChunkType, publishesFinal || undefined);
            };
            const publishWrittenChunk = (data: { type: string }) => publishAndSaveWrittenChunk(data);

            // Match the plain loop: per-step system-message overrides are scoped
            // to one model attempt, while tagged processor-owned buckets remain.
            messageList.replaceAllSystemMessages(
              runConstants.initialUntaggedSystemMessages ?? messageList.getSystemMessages(),
            );

            if (needsTrailingAssistantGuard(currentModel, stepInputProcessors)) {
              // Plain routes these writes through outputWriter under the step's message, so they are saved too.
              const inputStepWriter = pubsub
                ? { custom: (data: { type: string }) => publishAndSaveWrittenChunk(data, currentMessageId) }
                : undefined;
              const runner = new ProcessorRunner({
                lateSignalSink,
                inputProcessors: stepInputProcessors,
                outputProcessors: effectiveOutputProcessors,
                errorProcessors: registryEntry?.errorProcessors ?? [],
                logger: logger as any,
                agentName: typedInput.agentName ?? typedInput.agentId,
                agent: registryEntry?.agent,
                processorStates: registryEntry?.processorStates,
              });
              try {
                const processInputStepResult = await runner.runProcessInputStep({
                  llmRequestProcessorIds: ProcessorRunner.getLLMRequestProcessorIds(llmRequestInputProcessors),
                  messageList,
                  runId,
                  stepNumber: stepIndex,
                  steps: expandDurableSteps(previousSteps),
                  tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
                  requestContext,
                  memory: registryEntry?.memory,
                  resourceId: typedInput.state?.resourceId,
                  threadId: typedInput.state?.threadId,
                  model: currentModel,
                  messageId: currentMessageId,
                  rotateResponseMessageId,
                  tools: currentTools,
                  toolChoice: currentToolChoice,
                  providerOptions: currentProviderOptions,
                  activeTools: currentActiveTools,
                  modelSettings: currentModelSettings,
                  structuredOutput: structuredOutput as any,
                  retryCount: processorRetryCount,
                  abortSignal: runAbortSignal,
                  writer: inputStepWriter,
                });
                ownership?.throwIfLost();
                processorsSetTools = !!processInputStepResult.tools && processInputStepResult.tools !== currentTools;
                const merged = composeStepInput(
                  {
                    messageId: currentMessageId,
                    model: currentModel,
                    tools: currentTools,
                    toolChoice: currentToolChoice,
                    activeTools: currentActiveTools,
                    providerOptions: currentProviderOptions,
                    modelSettings: currentModelSettings,
                    structuredOutput,
                  },
                  processInputStepResult,
                );
                currentMessageId = merged.messageId;
                currentModel = merged.model as typeof currentModel;
                currentTools = merged.tools as ToolSet;
                currentToolChoice = merged.toolChoice as ToolChoice<ToolSet> | undefined;
                currentActiveTools = merged.activeTools;
                currentProviderOptions = merged.providerOptions;
                currentModelSettings = merged.modelSettings ?? {};
                structuredOutput = merged.structuredOutput;

                // Processors (e.g. ToolSearchProcessor) can inject per-step meta-tools
                // like `search_tools` / `load_tool`. In the non-durable Agent the same
                // step that shows these tools to the model also executes them, so a
                // per-step tool map is enough. The DurableAgent instead runs tool calls
                // in a SEPARATE workflow step that resolves tools from the run registry
                // (see tool-call.ts). Without a write-back, those processor-injected
                // tools are missing there and the call fails with ToolNotFoundError
                // (issue #19571).
                //
                // Convert any raw Mastra tools the processor returned into CoreTool form
                // (mirroring the non-durable llm-execution-step) and merge them into the
                // run registry so the durable tool-call step can resolve and execute them.
                if (processInputStepResult.tools) {
                  const boundLogger = logger || new ConsoleLogger({ level: 'error' });
                  const convertedTools: Record<string, CoreTool> = {};
                  for (const [name, tool] of Object.entries(currentTools as Record<string, unknown>)) {
                    if (isMastraTool(tool)) {
                      convertedTools[name] = makeProcessorCoreTool(
                        tool as unknown as ToolToConvert,
                        {
                          name,
                          runId,
                          threadId: typedInput.state?.threadId,
                          resourceId: typedInput.state?.resourceId,
                          logger: boundLogger,
                          mastra: mastra ? createMastraProxy({ mastra, logger: boundLogger }) : undefined,
                          memory: registryEntry?.memory,
                          agentName: typedInput.agentName ?? agentId,
                          agentId,
                          requestContext,
                          workspace: registryEntry?.workspace,
                          model: currentModel,
                          toolSchemaCompat: registryEntry?.agent?.getToolSchemaCompat(),
                          requireApproval: (tool as any).requireApproval,
                          backgroundConfig: (tool as any).background,
                          agentBackgroundConfig: registryEntry?.backgroundTasksConfig,
                          // Emit context.writer.write() / .custom() output through pubsub,
                          // matching how the durable tool-call step builds its writer.
                          outputWriter: pubsub
                            ? async (chunk: any) => {
                                await publishWrittenChunk(chunk as ChunkType);
                              }
                            : undefined,
                        },
                        undefined,
                        execOptions.autoResumeSuspendedTools,
                        Boolean(registryEntry?.backgroundTaskManager),
                      );
                    } else {
                      convertedTools[name] = tool as CoreTool;
                    }
                  }
                  currentTools = convertedTools as unknown as ToolSet;
                  if (registryEntry) {
                    // Keep the full toolset this step started from so the NEXT step
                    // (via resolveRuntimeDependencies) and its processors see the
                    // complete catalog. Without this, a processor that withholds
                    // tools (ToolSearchProcessor with includeResolvedTools) would
                    // shrink the registry to `search_tools` on step 1 and the tool
                    // it auto-loaded could never surface on step 2 (issue #22933).
                    registryEntry.baseTools = tools;
                    // Store the exact per-step snapshot rather than merging onto the
                    // previous step's set. `currentTools` already starts from the full
                    // toolset resolved at the top of this step, so a snapshot keeps the
                    // static tools while dropping processor-injected tools the current
                    // step no longer exposes (e.g. a ToolSearchProcessor entry that hit
                    // its TTL). Merging would leave those stale tools executable by the
                    // tool-call step even though the model was never shown them.
                    registryEntry.tools = convertedTools;
                  }
                } else if (registryEntry?.baseTools) {
                  // No processor narrowed this step, so the model sees the full
                  // toolset; make the tool-call step resolve from the same set
                  // instead of a previous step's narrowed snapshot.
                  registryEntry.tools = registryEntry.baseTools;
                }
              } catch (error) {
                ownership?.throwIfLost();
                // Handle TripWire from processInputStep — emit tripwire chunk and
                // bail the step, mirroring the regular agent's buildTripWireBailResponse.
                // Return a bail output with reason: 'tripwire' so the dowhile loop
                // stops gracefully and emits a proper finish event.
                if (error instanceof TripWire) {
                  const tripwire = {
                    reason: error.message,
                    retry: error.options?.retry,
                    metadata: error.options?.metadata,
                    processorId: error.processorId,
                  };
                  endTripwireSpans(error);
                  logger?.warn?.('Streaming input processor tripwire triggered', {
                    reason: error.message,
                    processorId: error.processorId,
                    retry: error.options?.retry,
                  });
                  if (pubsub) {
                    // Marked processed: plain enqueues a processor's tripwire past the output processors.
                    await emitChunkEvent(
                      pubsub,
                      runId,
                      {
                        type: 'tripwire',
                        runId,
                        from: ChunkFrom.AGENT,
                        payload: {
                          processorId: error.processorId,
                          reason: error.message,
                          retry: error.options?.retry,
                          metadata: error.options?.metadata,
                        },
                      },
                      finalMark,
                    );
                  }
                  // Return a bail response instead of throwing — the dowhile
                  // predicate will see isContinued: false and stop the loop,
                  // then emitFinishEvent will emit reason: 'tripwire'.
                  return {
                    ...(await storeStepTranscript()),
                    text: '',
                    toolCalls: [],
                    stepResult: {
                      reason: 'tripwire' as const,
                      tripwire,
                      warnings: [],
                      isContinued: false,
                    },
                    metadata: {
                      modelId: currentModel.modelId,
                    },
                    state: typedInput.state,
                    tracingTermination,
                  } satisfies DurableLLMStepOutput;
                }
                logger?.error?.('Error in processInputStep processors:', error);
                throw error;
              }
            }

            // `downloadRetries` / `downloadConcurrency` are internal-only on the
            // non-durable path today (not exposed through AgentExecutionOptions),
            // so durable also relies on the MessageList defaults here. If those
            // ever become user-facing they should be plumbed in identically.
            const messageListPromptArgs = await buildLlmPromptArgs({
              model: currentModel,
              skipUnavailableAttachments,
            });
            const llmPromptForModel =
              currentModel.specificationVersion === 'v4'
                ? messageList.get.all.aiV7.llmPrompt
                : currentModel.specificationVersion === 'v3'
                  ? messageList.get.all.aiV6.llmPrompt
                  : messageList.get.all.aiV5.llmPrompt;
            // `skipBgTaskWait` marks an `untilIdle` inner run, the only reader of these outcomes. Taken
            // before the prompt is built so an outcome that lands meanwhile is never counted as sent.
            const backgroundOutcomes = typedInput.options?.skipBgTaskWait
              ? snapshotBackgroundOutcomes(messageList)
              : undefined;
            let inputMessages = (await llmPromptForModel(messageListPromptArgs)) as LanguageModelV2Prompt;
            const builtPrompt = inputMessages;
            // Identify OM's prompt message by its source ID and position before request
            // processors run. Equal text in real user messages is not synthetic context.
            const dbMessages = messageList.get.all.db();
            const continuationIndex = dbMessages.findIndex(message => message.id === 'om-continuation');
            let omContinuationPrompt: LanguageModelV2Prompt[number] | undefined;
            if (continuationIndex !== -1) {
              const precedingMessages = createRunMessageList({ mastra });
              precedingMessages.add(dbMessages.slice(0, continuationIndex), 'input');
              const precedingUserCount = precedingMessages.get.all.aiV5
                .model()
                .filter(message => message.role === 'user' && message.content.length > 0).length;
              omContinuationPrompt = inputMessages.filter(message => message.role === 'user')[precedingUserCount];
              // Keep source identity in supported Mastra metadata so request processors
              // can clone or reorder messages without changing their prompt shape.
              if (omContinuationPrompt) {
                omContinuationPrompt.providerOptions = {
                  ...omContinuationPrompt.providerOptions,
                  mastra: { ...omContinuationPrompt.providerOptions?.mastra, messageId: 'om-continuation' },
                };
              }
            }
            removeTrailingAssistantGuardContinuations(messageList);
            await persistUnavailableAttachments({
              messageList,
              memory: getRunRegistryEntry(runId, mastra as Mastra | undefined)?.memory,
              readOnly: typedInput.state?.memoryConfig?.readOnly,
              logger,
            });

            // Inject the auto-resume directive into the leading system message when
            // there are suspended tools waiting for resumption (parity with the
            // non-durable agentic-execution step).
            inputMessages = applyAutoResumeSystemMessage({
              autoResume: execOptions.autoResumeSuspendedTools,
              inputMessages,
              messages: messageList.get.all.db(),
            });

            // Tell the model about background-task capabilities when a
            // background-task manager is wired in. Mirrors the non-durable
            // agentic-execution step so background-enabled tools surface the
            // same `_background` guidance to the LLM.
            inputMessages = injectBackgroundTaskPrompt({
              inputMessages,
              backgroundTaskManager: registryEntry?.backgroundTaskManager,
              tools: currentTools,
              agentBackgroundConfig: registryEntry?.backgroundTasksConfig,
            });

            // Run `processLLMRequest` for any input processors that implement it.
            // This hook lets processors rewrite the outbound prompt transiently
            // without persisting changes back to the message list, or short-circuit
            // the call entirely by returning a cached response.
            // Mirrors loop/workflows/agentic-execution/llm-execution-step.ts.
            let cachedResponse: CachedLLMStepResponse | undefined;
            // Create a single ProcessorRunner shared between processLLMRequest
            // and processLLMResponse so processor state (e.g. cache keys stashed
            // in the request hook) is available in the response hook.
            const requestStepRunner =
              llmRequestInputProcessors.length > 0
                ? new ProcessorRunner({
                    lateSignalSink,
                    inputProcessors: llmRequestInputProcessors,
                    outputProcessors: [],
                    logger: logger as any,
                    agentName: typedInput.agentName ?? typedInput.agentId,
                    agent: registryEntry?.agent,
                    processorStates: registryEntry?.processorStates,
                  })
                : undefined;
            // Plain routes these writes through outputWriter under the step's message, so they are saved too.
            const requestStepWriter = pubsub
              ? { custom: (data: { type: string }) => publishAndSaveWrittenChunk(data, currentMessageId) }
              : undefined;
            if (requestStepRunner) {
              try {
                const requestStepResult = await requestStepRunner.runProcessLLMRequest({
                  prompt: inputMessages,
                  model: currentModel,
                  apiProviderId: await resolveApiProviderId(currentModel),
                  messageList,
                  workspace: registryEntry?.workspace,
                  // A native structured-output request under toolChoice 'none' sends no tools (see prepareToolsAndToolChoice).
                  tools:
                    currentToolChoice === 'none' && sendsNativeResponseFormat(structuredOutput, currentModel)
                      ? {}
                      : currentTools,
                  activeTools: currentActiveTools,
                  providerOptions: currentProviderOptions,
                  stepNumber: inputData.stepIndex ?? 0,
                  steps: expandDurableSteps(previousSteps),
                  retryCount: processorRetryCount,
                  requestContext,
                  tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
                  writer: requestStepWriter,
                  abortSignal: runAbortSignal,
                });
                ownership?.throwIfLost();
                inputMessages = requestStepResult.prompt;
                cachedResponse = requestStepResult.response;
              } catch (error) {
                ownership?.throwIfLost();
                if (error instanceof TripWire) {
                  endTripwireSpans(error);
                  logger?.warn?.('Streaming request processor tripwire triggered', {
                    reason: error.message,
                    processorId: error.processorId,
                    retry: error.options?.retry,
                  });
                  // Emit a tripwire chunk and return a bail response so the
                  // dowhile loop stops gracefully with reason: 'tripwire'.
                  if (pubsub) {
                    // Marked processed: plain enqueues a processor's tripwire past the output processors.
                    await emitChunkEvent(
                      pubsub,
                      runId,
                      {
                        type: 'tripwire',
                        runId,
                        from: ChunkFrom.AGENT,
                        payload: {
                          processorId: error.processorId,
                          reason: error.message,
                          retry: error.options?.retry,
                          metadata: error.options?.metadata,
                        },
                      },
                      finalMark,
                    );
                  }
                  return {
                    ...(await storeStepTranscript()),
                    text: '',
                    toolCalls: [],
                    stepResult: {
                      reason: 'tripwire' as const,
                      warnings: [],
                      isContinued: false,
                    },
                    metadata: {
                      modelId: currentModel.modelId,
                    },
                    state: typedInput.state,
                    tracingTermination,
                  } satisfies DurableLLMStepOutput;
                }
                logger?.error?.('Error in processLLMRequest processors:', error);
                throw error;
              }
            }

            // Share the effective prompt with agent tools without putting it on the wire.
            // OM's synthetic continuation is not part of the parent's conversation.
            const delegationMessages = omContinuationPrompt
              ? inputMessages.filter(
                  message =>
                    message !== omContinuationPrompt &&
                    message.providerOptions?.mastra?.messageId !== 'om-continuation',
                )
              : inputMessages;
            if (registryEntry) {
              registryEntry.runScope ??= createRunScope();
              registryEntry.runScope.set(STEP_MODEL_MESSAGES_KEY, delegationMessages);
            }
            // A cached reply may come from a different prompt under a custom cache key, so it never
            // counts as having answered a background result.
            const backgroundResultTaskIds =
              backgroundOutcomes && !cachedResponse
                ? backgroundOutcomesInPrompt(backgroundOutcomes, builtPrompt, inputMessages)
                : [];

            // Enable defer mode - step-finish won't auto-close the step span
            // This allows us to export the step span and close it later after tool execution
            modelSpanTracker?.setDeferStepClose(true);

            // 7. Track state during streaming
            let warnings: any[] = [];
            let rawResponse: any = {};
            const toolCalls: DurableToolCallInput[] = [];
            let finishReason: string = 'stop';
            let usage: any = { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined };
            let responseMetadata: any = {};
            // Tracks whether this attempt produced any actual model output.
            // Used to detect a zero-output stream that finishes with reason
            // 'other' (#21897, ported from the regular loop's #22273 fix).
            let hasStepContent = false;

            // ── Client-tool observability + onInputStart / onInputDelta ──
            // Mirrors the regular agent's injectClientToolObservability / endClientToolObservabilitySpan
            // helpers. Creates CLIENT_TOOL_CALL spans for tools executed on the client side and
            // invokes the tool-level onInputStart / onInputDelta callbacks as chunks arrive.
            const clientToolArgsTextByToolCallId = new Map<string, string[]>();
            const clientToolObservabilityByToolCallId = new Map<
              string,
              { carrier: unknown; span: AnySpan; ended: boolean }
            >();
            // Cache resolved tool defs by toolCallId so `tool-call-delta` chunks
            // (which may carry only a toolCallId, no toolName) can still find the
            // tool resolved during the preceding `tool-call-input-streaming-start`.
            const resolvedToolByCallId = new Map<string, CoreTool>();
            const pendingProviderToolCallsByToolCallId = new Map<string, PendingProviderToolCall>();
            // Guards against a re-delivered tool-result minting a second span for the same call.
            const materializedProviderToolCallIds = new Set<string>();

            const resolveToolDef = (toolName: string): CoreTool | undefined => {
              const directTool = (currentTools as unknown as Record<string, CoreTool> | undefined)?.[toolName];
              if (directTool) return directTool;
              const registryTool = registryEntry?.tools?.[toolName];
              if (registryTool) return registryTool;
              // Resolve provider tools by model-facing name (e.g. 'web_search' → provider tool with id 'anthropic.web_search').
              // Check both currentTools and registryEntry.tools to match the durable tool-call step's resolution.
              const providerTool = findProviderToolByName(currentTools as any, toolName) as CoreTool | undefined;
              if (providerTool) return providerTool;
              return findProviderToolByName(registryEntry?.tools as any, toolName) as CoreTool | undefined;
            };

            // Tool calls Mastra runs (not provider-executed) continue the loop so the model sees
            // their results, even when the step reports `stop`: some models report `stop` alongside
            // tool calls (#33091, matches `hasPendingToolCalls` in the regular loop). `error`,
            // `length`, and `content-filter` stay terminal: re-sending reproduces the same failure,
            // truncation, or refusal (#17893, #29518). A client call still waiting on the caller
            // ends the turn in llm-mapping (#23295).
            const toolCallsContinueLoop = (): boolean => {
              if (toolCalls.length === 0) return false;
              const hasPendingToolCalls =
                toolCalls.some(
                  toolCall => !inferProviderExecuted(toolCall.providerExecuted, resolveToolDef(toolCall.toolName)),
                ) && !TOOL_CALL_TERMINAL_FINISH_REASONS.has(finishReason);
              return hasPendingToolCalls || !TERMINAL_FINISH_REASONS.includes(finishReason);
            };

            const endClientToolObservabilitySpan = (toolCallId: string, args?: unknown): void => {
              const entry = clientToolObservabilityByToolCallId.get(toolCallId);
              if (!entry || entry.ended) {
                clientToolArgsTextByToolCallId.delete(toolCallId);
                return;
              }
              entry.span.end(args !== undefined ? { metadata: { args } } : undefined);
              entry.ended = true;
              clientToolArgsTextByToolCallId.delete(toolCallId);
            };

            const parseClientToolArgsFromDeltas = (toolCallId: string): unknown | undefined => {
              const deltas = clientToolArgsTextByToolCallId.get(toolCallId);
              if (!deltas?.length) return undefined;
              const input = deltas.join('');
              if (!input) return undefined;
              try {
                return JSON.parse(input);
              } catch {
                return undefined;
              }
            };

            const injectClientToolObservability = ({
              toolCallId,
              toolName,
              args,
              providerExecuted,
              payload,
            }: {
              toolCallId: string;
              toolName: string;
              args?: unknown;
              providerExecuted?: boolean;
              payload: Record<string, unknown> & { observability?: unknown };
            }): { toolDef: CoreTool | undefined } => {
              const toolDef = resolveToolDef(toolName);
              const inferredProviderExecuted = inferProviderExecuted(providerExecuted, toolDef);
              const isClientTool =
                !inferredProviderExecuted && !(toolDef as { execute?: unknown } | undefined)?.execute;

              if (!isClientTool || !mastra || !tracingContext?.currentSpan) {
                return { toolDef };
              }

              const existingCarrier = clientToolObservabilityByToolCallId.get(toolCallId);
              if (existingCarrier) {
                payload.observability = existingCarrier.carrier;
                if (args !== undefined) {
                  endClientToolObservabilitySpan(toolCallId, args);
                }
                return { toolDef };
              }

              const proxy = (mastra as Mastra).observability?.getClientObservabilityProxy?.();
              if (!proxy) return { toolDef };

              try {
                const parentSpan = resolveAgentRunFallback(tracingContext.currentSpan as AnySpan);
                const clientToolSpan = (parentSpan as any).createChildSpan?.({
                  type: 'client_tool_call',
                  name: `client_tool: '${toolName}'`,
                  entityType: EntityType.TOOL,
                  entityId: toolName,
                  entityName: toolName,
                  attributes: {
                    toolDescription: (toolDef as { description?: string } | undefined)?.description,
                    toolType: 'client-tool',
                  },
                  ...(args !== undefined ? { input: args } : {}),
                });
                if (clientToolSpan) {
                  const carrier = proxy.inject(clientToolSpan);
                  const entry = { carrier, span: clientToolSpan as AnySpan, ended: false };
                  clientToolObservabilityByToolCallId.set(toolCallId, entry);
                  payload.observability = carrier;
                  if (args !== undefined) {
                    endClientToolObservabilitySpan(toolCallId, args);
                  }
                }
              } catch (err) {
                logger?.warn?.('[ClientObservabilityProxy] failed to create CLIENT_TOOL_CALL span', {
                  error: err instanceof Error ? err.message : String(err),
                  toolName,
                });
              }

              return { toolDef };
            };

            const resolveAgentRunFallback = (span: AnySpan): AnySpan =>
              span.type === ('agent_run' as string)
                ? span
                : ((agentRunSpan ?? (span as any).findParent?.('agent_run') ?? span) as AnySpan);

            const recordProviderToolCall = ({
              toolCallId,
              toolName,
              args,
              providerExecuted,
            }: {
              toolCallId: string;
              toolName: string;
              args?: unknown;
              providerExecuted?: boolean;
            }) => {
              if (!tracingContext?.currentSpan) return;

              const toolDef = resolveToolDef(toolName);
              const inferredProviderExecuted = inferProviderExecuted(providerExecuted, toolDef);
              if (!inferredProviderExecuted) return;
              const existingEntry = pendingProviderToolCallsByToolCallId.get(toolCallId);
              if (existingEntry) {
                if (args !== undefined && existingEntry.args === undefined) {
                  existingEntry.args = args;
                }
                return;
              }

              pendingProviderToolCallsByToolCallId.set(toolCallId, {
                toolName,
                args,
                startTime: new Date(),
                toolDescription: (toolDef as { description?: string } | undefined)?.description,
                fallbackParentSpan: resolveAgentRunFallback(tracingContext.currentSpan),
              });
            };

            const cleanupToolObservabilitySpans = (flushPendingProviderToolCalls: boolean) => {
              for (const [toolCallId, entry] of clientToolObservabilityByToolCallId.entries()) {
                if (!entry.ended) {
                  const parsedArgs = parseClientToolArgsFromDeltas(toolCallId);
                  entry.span.end(parsedArgs !== undefined ? { metadata: { args: parsedArgs } } : undefined);
                  entry.ended = true;
                }
              }
              clientToolArgsTextByToolCallId.clear();

              if (flushPendingProviderToolCalls) {
                for (const [toolCallId, pending] of pendingProviderToolCallsByToolCallId.entries()) {
                  endPendingProviderToolSpan({ toolCallId, pending, parentSpan: pending.fallbackParentSpan, logger });
                }
              }
              pendingProviderToolCallsByToolCallId.clear();
            };

            // Apply post-processor request-side context to MODEL_INFERENCE then
            // open the inference span immediately before the model call so its
            // startTime excludes any input processor work and tools /
            // availableTools / toolChoice reflect per-step mutations.
            // availableTools is derived from the serialized definitions so the
            // two can't disagree. responseFormat tracks the
            // actual structuredOutput payload sent to execute() — which is
            // undefined when structuringModelConfig routes through a separate
            // structuring step instead of asking the model for json_schema.
            // Skipped when tracing is off or the trace was not sampled (a
            // no-op span still hands out a tracker). The prompt is passed at
            // creation so MODEL_INFERENCE records what this call sent.
            const inferenceTools = modelSpanTracker?.getTracingContext()?.currentSpan?.isValid
              ? getToolDefinitionsForTracing({
                  tools: currentTools,
                  toolChoice: currentToolChoice,
                  activeTools: currentActiveTools,
                  specificationVersion: currentModel.specificationVersion,
                  stripToolsWhenNone: sendsNativeResponseFormat(structuredOutput, currentModel),
                })
              : undefined;
            modelSpanTracker?.setInferenceContext?.({
              parameters: currentModelSettings as Record<string, unknown> | undefined,
              providerOptions: currentProviderOptions as Record<string, unknown> | undefined,
              availableTools: inferenceTools?.map(tool => tool.name) ?? [],
              tools: inferenceTools,
              toolChoice: currentToolChoice,
              responseFormat: structuredOutput ? 'json_schema' : undefined,
            });
            // A queued signal that arrived during the processors cancels this request
            // before the model is called, and invalid timeout settings from a
            // processor fail it before the call too, so the step must not name a
            // model in either case (same order as the in-process loop). A cached
            // response replays without invoking the model, so it records no model either.
            throwIfInterrupted();
            validateModelTimeoutSettings(currentModelSettings?.timeout);
            modelSpanTracker?.startInference?.({
              request: {},
              inputMessages,
              messageId: currentMessageId,
              ...(cachedResponse ? {} : { modelId: currentModel.modelId, provider: currentModel.provider }),
            });
            let inferenceStartedAt: number | undefined;

            // Collect chunks for post-stream message building (via
            // buildMessagesFromChunks) and for the processLLMResponse hook
            // (pairs with processLLMRequest — lets processors like
            // ResponseCache persist the model's response). Always populated
            // so reasoning/text/tool parts are reconstructed in stream order,
            // including empty reasoning spans that carry providerMetadata
            // (e.g. OpenAI itemId) required by subsequent turns (#19365).
            const collectedChunks: CollectedChunk[] = [];
            // What a total deadline saves of this attempt if it cuts the step off: the text as published.
            if (registryEntry?.timeoutTotalMs) registryEntry.streamedStepText = [];

            // Materialize collected chunks into the messageList via the same
            // helper the regular Agent uses, preserving reasoning spans
            // (#19365) and modelId/provider/traceId metadata (#19891).
            // Called on the success path AND both abort returns: the
            // serialized messageListState is the only channel to finalize-run
            // persistence, so skipping this on abort would drop
            // already-streamed partial output (#22593). Keep this attempt's
            // materialization id stable if an error processor later rotates the
            // active id before the terminal-error branch runs.
            const materializationMessageId = currentMessageId;
            materializeStreamedMessages = () => {
              ownership?.throwIfLost();
              if (interruption.signal.aborted) return;
              const responseModelId = currentModel.modelId ?? responseMetadata?.modelId;
              const responseTraceId = getRootExportSpan(
                modelSpanTracker?.getTracingContext()?.currentSpan ?? tracingContext?.currentSpan,
              )?.externalTraceId;
              const responseModelMetadata =
                responseModelId || currentModel.provider || responseTraceId
                  ? {
                      metadata: {
                        ...(responseModelId ? { modelId: responseModelId } : {}),
                        ...(currentModel.provider ? { provider: currentModel.provider } : {}),
                        ...(responseTraceId ? { traceId: responseTraceId } : {}),
                      },
                    }
                  : undefined;
              const builtMessages = buildMessagesFromChunks({
                chunks: collectedChunks,
                messageId: materializationMessageId,
                tools: currentTools,
                responseModelMetadata,
              });
              if (builtMessages.length > 0) {
                for (const msg of builtMessages) {
                  messageList.add(msg, 'response');
                }

                // Sync the updated messageList to the in-process registry so
                // downstream steps (e.g. tool-call.ts's doFlush()) see the
                // assistant message when persisting before suspension.
                if (registryEntry) {
                  registryEntry.messageList = messageList;
                }
              }
            };
            terminalAttemptContext = {
              recordTerminalError: error => {
                materializeStreamedMessages?.();
                recordTerminalErrorMessage({
                  messageList,
                  attemptId: materializationMessageId,
                  activeId: currentMessageId,
                  error,
                });
              },
            };

            // 10. Execute LLM call (or replay cached response)
            let modelResult: ReturnType<typeof execute>;
            if (cachedResponse) {
              interruptible = false;
              // Short-circuit: replay cached chunks instead of calling the model.
              // Output processors are skipped on cache hit because the cached
              // chunks already reflect their effects from the original call.
              warnings = cachedResponse.warnings ?? [];
              request = cachedResponse.request ?? {};
              rawResponse = cachedResponse.rawResponse;
              modelSpanTracker?.updateStep?.({
                request: request || {},
                inputMessages,
                warnings: warnings || [],
                messageId: currentMessageId,
              });
              const replayChunks = cachedResponse.chunks;
              modelResult = new ReadableStream({
                start(ctrl) {
                  for (const chunk of replayChunks) {
                    ctrl.enqueue({
                      ...chunk,
                      runId,
                      from: ChunkFrom.AGENT,
                    });
                  }
                  ctrl.close();
                },
              }) as unknown as ReturnType<typeof execute>;
            } else {
              const releaseModelCallActivity = markRunActive(runId);
              try {
                inferenceStartedAt = Date.now();
                modelResult = executeWithContextSync({
                  span: modelSpanTracker?.getTracingContext()?.currentSpan,
                  fn: () =>
                    execute({
                      runId,
                      model: currentModel,
                      providerOptions: currentProviderOptions,
                      inputMessages,
                      tools: currentTools,
                      toolChoice: currentToolChoice,
                      activeTools: currentActiveTools,
                      options: { abortSignal: executionAbortSignal },
                      headers: mergeLlmCallHeaders({
                        memoryHeaders: buildMemoryHeaders({
                          threadId: typedInput.state?.threadId,
                          resourceId: typedInput.state?.resourceId,
                        }),
                        modelConfigHeaders: resolvedModelList?.find(m => m.id === modelEntry.id)?.headers,
                        callTimeHeaders:
                          registryEntry?.callTimeHeaders || currentModelSettings?.headers
                            ? {
                                ...(registryEntry?.callTimeHeaders as Record<string, string> | undefined),
                                ...(currentModelSettings?.headers as Record<string, string> | undefined),
                              }
                            : undefined,
                      }),
                      modelSettings: {
                        ...currentModelSettings,
                        maxRetries: 0,
                      },
                      includeRawChunks: execOptions.includeRawChunks,
                      methodType: 'stream',
                      structuredOutput: structuredOutput as any,
                      onRequestFailed: () => {
                        modelRequestRejected = true;
                      },
                      onResult: ({ warnings: w, request: r, rawResponse: rr }) => {
                        warnings = w || [];
                        request = r || {};
                        rawResponse = rr || {};
                        modelSpanTracker?.updateStep?.({
                          request,
                          inputMessages,
                          warnings,
                          messageId: currentMessageId,
                        });
                      },
                    }),
                });
              } finally {
                releaseModelCallActivity();
              }
            }

            const modelStream = remapReusedToolCallIds(
              modelResult as unknown as NodeReadableStream<ChunkType>,
              messageList,
              resolveToolDef,
            );
            const providerStream =
              listensForSignals && !cachedResponse
                ? watchInterruptibleStream(
                    modelStream as unknown as NodeReadableStream<ChunkType>,
                    interruption.signal,
                    () => (interruptible = false),
                  )
                : modelStream;

            // 10. Create output stream to process chunks
            // Note: We cast through any to handle the web/node ReadableStream type mismatch
            const outputStream = new MastraModelOutput({
              model: {
                modelId: currentModel.modelId,
                provider: currentModel.provider,
                version: currentModel.specificationVersion,
              },
              stream: providerStream as any,
              messageList,
              messageId: currentMessageId,
              options: {
                runId,
                tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
                requestContext,
              },
            });

            // 11. Process the stream and emit chunks via pubsub.
            // The inner LLM stream emits 'finish' but never 'step-finish' (durable calls
            // `execute` directly). Rewrite 'finish' -> 'step-finish' before the tracker so
            // MODEL_STEP / MODEL_INFERENCE close and the client buffers the step.
            const rawBaseStream = outputStream._getBaseStream();
            const baseStream = modelSpanTracker?.recordChunk
              ? (modelSpanTracker.wrapInferenceStream?.(rawBaseStream) ?? rawBaseStream)
              : rawBaseStream;
            const stepBoundaryStream = (baseStream as ReadableStream<any>).pipeThrough(
              new TransformStream<any, any>({
                transform(chunk, controller) {
                  if (chunk?.type === 'finish') {
                    controller.enqueue({ ...chunk, type: 'step-finish' });
                  } else {
                    controller.enqueue(chunk);
                  }
                },
              }),
            );
            // Wrap with ModelSpanTracker to create/close MODEL_STEP and MODEL_CHUNK spans
            const trackedStream = modelSpanTracker?.recordChunk
              ? stepBoundaryStream
              : (modelSpanTracker?.wrapStream(stepBoundaryStream) ?? stepBoundaryStream);

            // ── processToolResult support for provider-executed results (#14282 parity port) ──
            // Provider-executed tool results (same-stream or deferred) never reach
            // the tool-call step (the passthrough gate skips client execution), so
            // this is their only processToolResult site — mirrors the main loop's
            // llm-execution tool-result case. Lazy: most streams carry no
            // provider tool results.
            let toolResultTripwire: TripWire | null = null;
            let outputStreamBlocked = false;
            // A processOutputStream abort({ retry: true }) with a retry left. Its tripwire chunk is not
            // published, because readers stop at one; the step is retried like a processOutputStep rejection.
            let streamRetryTripwire: TripWire | undefined;
            const holdTripwireForRetry = (tripwire: {
              reason: string;
              retry?: boolean;
              metadata?: unknown;
              processorId?: string;
            }): boolean => {
              const maxProcessorRetries = typedInput.options?.maxProcessorRetries;
              if (!tripwire.retry || maxProcessorRetries === undefined || processorRetryCount >= maxProcessorRetries) {
                return false;
              }
              streamRetryTripwire = new TripWire(
                tripwire.reason,
                { retry: true, metadata: tripwire.metadata },
                tripwire.processorId,
              );
              return true;
            };
            // Tool results of earlier steps a processor held until this stream ended.
            const releasedToolResultIds: string[] = [];
            // Persist non-transient data-* chunks into the workflow-side
            // messageList before streaming them (#19375 parity, same as the
            // outputStepWriter below).
            const toolResultChunkWriter = pubsub
              ? {
                  custom: async (
                    data: { type: string; data?: unknown; transient?: boolean },
                    writerOptions?: { messageId?: string },
                  ) => {
                    ownership?.throwIfLost();
                    await publishAndSaveWrittenChunk(data, writerOptions?.messageId ?? currentMessageId);
                  },
                }
              : undefined;

            // Direct-mode structured output is built here, from the text this step publishes, so every
            // reader of the run stream gets `object` and `object-result`, also one without the schema
            // (COR-1547). Only text in final form may feed it: this process ran the output processors,
            // or none are configured. Otherwise the reader that runs the processors builds it, as before.
            // The live schema keeps Zod refinements and transforms; a remote worker has only the
            // persisted one, like finalize.
            const liveStructuredOutput = registryEntry?.structuredOutput;
            // A call that passed its own outputProcessors runs them only where the run was prepared.
            // Elsewhere this process publishes text those processors still rewrite in the reader, so
            // the reader builds the object from the processed text, as before.
            const lacksCallOutputProcessors = leavesOutputToCaller;
            // An input processor or prepareStep may give this step its own schema, live in this
            // process. Plain validates the step with it as given (no null transform), so this does too.
            // The caller's own schema object is not a step schema: the run keeps its null conversion
            // and the caller's reader validates again, as on plain.
            const stepStructuredOutput =
              structuredOutput?.schema &&
              structuredOutput.schema !== structuredOutputConfig?.schema &&
              structuredOutput.schema !== registryEntry?.callerStructuredOutputSchema
                ? (structuredOutput as StructuredOutputOptions<unknown>)
                : undefined;
            // A step that keeps the caller's schema may still set how a failed answer is handled. The
            // step's default options carry no errorStrategy or fallbackValue, so only a step that set
            // them has them; plain applies the step's, so this does too.
            const stepErrorHandling =
              !stepStructuredOutput &&
              structuredOutput &&
              ('errorStrategy' in structuredOutput || 'fallbackValue' in structuredOutput)
                ? (structuredOutput as StructuredOutputOptions<unknown>)
                : undefined;
            const objectAccumulator =
              pubsub &&
              structuredOutputConfig &&
              !structuredOutputConfig.structuringModelConfig &&
              !structuredOutputConfig.hasStructuringModel &&
              structuredOutput?.schema &&
              !stepStructuredOutput?.model &&
              !lacksCallOutputProcessors &&
              (effectiveOutputProcessors.length === 0 || registryEntry?.processorStates)
                ? new StructuredOutputAccumulator<unknown>({
                    structuredOutput: stepStructuredOutput
                      ? {
                          schema: stepStructuredOutput.schema,
                          errorStrategy: stepStructuredOutput.errorStrategy,
                          fallbackValue: stepStructuredOutput.fallbackValue,
                        }
                      : {
                          schema:
                            liveStructuredOutput?.schema ??
                            toLiveStructuredOutputSchema(
                              structuredOutputConfig.schema,
                              structuredOutputConfig.nullToUndefined,
                            ),
                          errorStrategy:
                            stepErrorHandling && 'errorStrategy' in stepErrorHandling
                              ? stepErrorHandling.errorStrategy
                              : liveStructuredOutput
                                ? liveStructuredOutput.errorStrategy
                                : structuredOutputConfig.errorStrategy,
                          fallbackValue:
                            stepErrorHandling && 'fallbackValue' in stepErrorHandling
                              ? stepErrorHandling.fallbackValue
                              : liveStructuredOutput
                                ? liveStructuredOutput.fallbackValue
                                : structuredOutputConfig.fallbackValue,
                        },
                    logger: logger as any,
                  })
                : undefined;
            // Publishes the attempt's final structured result once processOutputStep has settled; set
            // when the model stream ends with a result that is not a strict validation failure.
            let heldObjectResult: (() => Promise<void>) | undefined;
            /**
             * Publishes the partial object a text delta completes. Call it before publishing the delta:
             * the plain engine's transformer enqueues the object ahead of the text that completed it.
             * @returns The marks to publish the delta with, so readers do not build the object again
             */
            const publishObjectFor = async (chunk: ChunkType): Promise<ChunkEventStructuredOutputMarks | undefined> => {
              if (!pubsub || !objectAccumulator || chunk.type !== 'text-delta') return undefined;
              const objectChunk = await objectAccumulator.appendText(chunk);
              // Marked processed: the plain step forwards object chunks past the output processors.
              if (objectChunk) await emitChunkEvent(pubsub, runId, { ...objectChunk, runId } as ChunkType, true);
              return { structuredOutputBuilt: true };
            };

            /** Releases parts output processors still hold (e.g. a partial BatchPartsProcessor batch), so a stream ending mid-batch keeps its tail. */
            const releaseHeldParts = async () => {
              if (
                !pubsub ||
                outputStreamBlocked ||
                executionAbortSignal?.aborted ||
                effectiveOutputProcessors.length === 0 ||
                !registryEntry?.processorStates
              ) {
                return;
              }
              const released = await getToolResultRunner().flushHeldParts(
                registryEntry.processorStates,
                createObservabilityContext(modelSpanTracker?.getTracingContext() ?? tracingContext),
                requestContext,
                messageList,
                processorRetryCount,
                outputStreamWriter,
              );
              for (const r of released) {
                if (r.blocked) {
                  outputStreamBlocked = true;
                  if (
                    holdTripwireForRetry({
                      ...r.tripwireOptions,
                      reason: r.reason || 'Output processor blocked content',
                      processorId: r.processorId,
                    })
                  ) {
                    break;
                  }
                  endTripwireSpans({
                    reason: r.reason || 'Output processor blocked content',
                    processorId: r.processorId,
                    metadata: r.tripwireOptions?.metadata,
                  });
                  await emitChunkEvent(
                    pubsub,
                    runId,
                    {
                      type: 'tripwire',
                      runId,
                      from: ChunkFrom.AGENT,
                      payload: {
                        reason: r.reason || 'Output processor blocked content',
                        retry: r.tripwireOptions?.retry,
                        metadata: r.tripwireOptions?.metadata,
                        processorId: r.processorId,
                      },
                    },
                    finalMark,
                  );
                  break;
                }
                if (r.part == null) continue;
                trackOpenReasoning(r.part, openReasoningIds);
                // A held data part was not saved when written: the processors had not released it yet.
                persistProcessorDataChunk(messageList, currentMessageId, r.part);
                // Released text never passed through processAndEmitChunk, but it is part of the answer.
                const marks = await publishObjectFor(r.part);
                await emitChunkEvent(pubsub, runId, r.part, true, marks);
                if (r.part.type === 'tool-result') releasedToolResultIds.push(r.part.payload.toolCallId);
                collectedChunks.push({
                  type: r.part.type,
                  payload: 'payload' in r.part ? r.part.payload : undefined,
                  metadata: (r.part as { metadata?: Record<string, unknown> }).metadata,
                });
                if (r.part.type === 'text-delta') {
                  textDeltas.push(r.part.payload.text);
                  registryEntry?.streamedStepText?.push(r.part.payload.text);
                }
              }
            };

            // Whether the step's answer may be validated: an answer a processor blocked, a processToolResult
            // tripwire stopped, or the model stream failed is not judged; the step reports that instead, as
            // plain does.
            const answerIsFinal = () =>
              !!objectAccumulator &&
              !outputStreamBlocked &&
              !toolResultTripwire &&
              !executionAbortSignal?.aborted &&
              !outputStream.error;
            let answerValidation: StructuredOutputFinalization<unknown> | undefined;
            /**
             * Validates the step's answer once it has one. A step without an answer yet (e.g. blank text
             * so far) is checked again later, since processors may still add text.
             */
            const validateAnswer = async (
              accumulator: StructuredOutputAccumulator<unknown>,
              reason: MastraFinishReason,
            ) => {
              const lastPartial = await accumulator.flushPartial();
              if (pubsub && lastPartial) {
                await emitChunkEvent(pubsub, runId, { ...lastPartial, runId } as ChunkType, true);
              }
              return (answerValidation ??= await accumulator.finalize(reason));
            };

            /**
             * The model stream, except that tool calls it built from tool input the model never finished
             * (see isTruncatedToolCall) wait, with every chunk after them, until the step's answer is
             * validated. When the answer fails as truncated, the step fails, so it must not publish,
             * save, or run them. Plain validates before its stream finishes, so its stream drops them.
             */
            async function* withTruncatedToolCallsHeld(): AsyncGenerator<any> {
              const held: any[] = [];
              for await (const chunk of trackedStream as AsyncIterable<any>) {
                if (held.length > 0 || (objectAccumulator && isTruncatedToolCall(chunk))) held.push(chunk);
                else yield chunk;
              }
              if (held.length === 0) return;
              // The processed answer includes what processors still hold, so release it before validating.
              await releaseHeldParts();
              const stepFinish = held.find(chunk => chunk?.type === 'step-finish');
              const reason = stepFinish?.payload?.stepResult?.reason || stepFinish?.payload?.finishReason || 'stop';
              const validation =
                pubsub && objectAccumulator && answerIsFinal()
                  ? await validateAnswer(objectAccumulator, reason)
                  : undefined;
              for (const chunk of held) {
                if (!validation?.error || !isTruncatedToolCall(chunk)) yield chunk;
              }
            }

            const releaseStreamActivity = markRunActive(runId);
            // A run that loses its thread lease while this request streams lets the request finish before it stops.
            const settleRequest = startRunStep(registryEntry);
            try {
              let stepStartEmitted = false;
              // Stream driver — deliberate, permanent divergence from the
              // main loop: main commits chunks to
              // the message list and then emits them into its request-scoped
              // in-process stream; durable publishes to pubsub FIRST because
              // consumers are cross-process and must see chunks live, while
              // the authoritative commits land after the stream completes
              // (buildMessagesFromChunks below; tool results later in
              // llm-mapping, across a serialization boundary). Don't reorder
              // to match main — emit-after-commit would require buffering the
              // whole step.
              for await (const rawChunk of withTruncatedToolCallsHeld()) {
                ownership?.throwIfLost();
                if (!rawChunk) continue;

                // Mirror the regular agent: if the abort signal fired between
                // chunks, stop consuming the stream immediately so we don't
                // send additional data to the client after cancellation.
                if (executionAbortSignal?.aborted) break;

                // Emit step-start before the first stream chunk so the
                // ordering matches the regular agent: start → step-start → response-metadata → …
                // Published directly to pubsub — deliberate divergence from
                // the main loop, which injects step-start into its
                // request-scoped in-process pipeline via onResult
                // (#16687/#17370). That injection point cannot exist here
                // (durable steps serialize at their boundaries), and porting
                // it would double-emit lifecycle chunks. When this producer holds the
                // run's output processors, it runs them on step-start itself and
                // publishes it marked processed, like every other chunk: a consumer
                // sharing those processor states would otherwise hold a step-start
                // that arrives after the step's held parts were released (#28231).
                // Without them (process hop), consumers run processors on it.
                // Keep the full model request out of the durable event stream; the helper
                // preserves the canonical payload shape with an empty `request` object.
                if (!stepStartEmitted && pubsub) {
                  stepStartEmitted = true;
                  const stepStartChunk = createStepStartChunk(runId, {
                    stepId: DurableStepIds.LLM_EXECUTION,
                    messageId: currentMessageId,
                    startedAt: inferenceStartedAt,
                    modelId: currentModel.modelId,
                    provider: currentModel.provider,
                    warnings,
                    ...(backgroundResultTaskIds.length > 0 ? { backgroundResultTaskIds } : {}),
                  });
                  if (effectiveOutputProcessors.length > 0 && registryEntry?.processorStates) {
                    try {
                      await processAndEmitChunk(stepStartChunk, {
                        retryCount: processorRetryCount,
                        runner: getToolResultRunner(),
                        processorStates: registryEntry.processorStates,
                        // No tracing context: the consumer pipeline owns the
                        // processor spans. A model-step context here would end the
                        // consumer's span and open one under the model step.
                        observabilityContext: createObservabilityContext(),
                        requestContext,
                        messageList,
                        streamWriter: outputStreamWriter,
                        emitChunk: async chunk => {
                          if (chunk.type === 'tripwire') {
                            outputStreamBlocked = true;
                            if (holdTripwireForRetry(chunk.payload)) return;
                            endTripwireSpans(chunk.payload);
                          }
                          try {
                            if (chunk.type === 'step-start') {
                              await publishStepStartChunk(pubsub, runId, chunk, true, inputData.stepIndex ?? 0);
                            } else {
                              persistProcessorDataChunk(messageList, currentMessageId, chunk);
                              await emitChunkEvent(pubsub, runId, chunk, true);
                            }
                          } catch (error) {
                            ownership?.throwIfLost();
                            throw new DurableChunkPublishError(error);
                          }
                        },
                        onProcessorError: error => {
                          throwIfInterrupted();
                          if (error instanceof DurableChunkPublishError) {
                            throw error.cause;
                          }
                          throw new DurableOutputProcessorError(error);
                        },
                      });
                    } catch (error) {
                      ownership?.throwIfLost();
                      throwIfInterrupted();
                      if (error instanceof DurableOutputProcessorError) {
                        const processorError = error.cause instanceof Error ? error.cause : error;
                        terminalAttemptContext?.recordTerminalError(processorError);
                        return emitFatalErrorBail(processorError, currentModel.modelId);
                      }
                      throw error;
                    }
                    if (outputStreamBlocked) {
                      break;
                    }
                  } else {
                    // Without output processors the chunk is already final, so readers must not run theirs.
                    await publishStepStartChunk(
                      pubsub,
                      runId,
                      stepStartChunk,
                      publishesFinal || undefined,
                      inputData.stepIndex ?? 0,
                    );
                  }
                }

                // ── Deferred provider-executed tool results (#14282 parity port) ──
                // When a provider tool is deferred (e.g. Anthropic web_search called
                // alongside a client tool), the tool-call arrives in step N and is
                // committed to the messageList as state:'call'; the tool-result only
                // arrives in step N+1's stream. Patch the existing call part to
                // state:'result' here so the real data reaches durable history —
                // without this the invocation stays 'call' forever (the tool-call
                // step's passthrough gate skips client execution for provider tools).
                // For same-stream results no matching part exists yet, so
                // updateToolInvocation returns false and buildMessagesFromChunks
                // handles the merge from the mutated collected chunk.
                //
                // Run processToolResult BEFORE the raw result is emitted, collected,
                // or persisted — this engine emits eagerly, so the hook must run
                // pre-emission to honor the "scan before history / next LLM call"
                // guarantee and so streaming clients see the post-processor value.
                // Presence check (not truthiness): a tool legitimately returning
                // `null` still triggers processors.
                //
                // `transformTools` / `deferredEnrichedChunk` are hoisted above the
                // patch block because deferred-result patching needs the payload
                // transform to run BEFORE `updateToolInvocation`: the enrichment
                // below builds a NEW clientChunk object (it never mutates
                // rawChunk), so reading `rawChunk.metadata` at patch time would
                // always see undefined and silently drop the transcript transform
                // state for deferred results (L18b residual). The client-emission
                // path reuses the enriched chunk so the transform runs once.
                //
                // Use the per-step `currentTools` (post-`prepareStep` and input
                // processors) rather than the registry-level tool list — that way
                // any tool-level `transformToolPayload` added or replaced for the
                // current step is honoured, instead of being silently skipped.
                const transformTools = currentTools as unknown as Record<string, CoreTool> | undefined;
                let deferredEnrichedChunk: typeof rawChunk | undefined;
                // Partial provider results (e.g. OpenAI image_generation partial images) are only
                // streamed; the final result is processed, saved and ends the provider span.
                if (
                  rawChunk.type === 'tool-result' &&
                  rawChunk.payload &&
                  !rawChunk.payload.preliminary &&
                  'result' in (rawChunk.payload as any)
                ) {
                  const resultPayload = rawChunk.payload as any;
                  const resultToolDef = resolveToolDef(resultPayload.toolName);
                  const resultProviderExecuted = inferProviderExecuted(resultPayload.providerExecuted, resultToolDef);

                  if (effectiveOutputProcessors.length > 0) {
                    try {
                      await getToolResultRunner().runProcessToolResult({
                        steps: expandDurableSteps(previousSteps),
                        messages: messageList.get.all.db(),
                        messageList,
                        stepNumber: previousSteps.length,
                        toolName: resultPayload.toolName,
                        toolCallId: resultPayload.toolCallId,
                        toolArgs: resultPayload.args,
                        result: resultPayload.result,
                        providerExecuted: resultProviderExecuted,
                        requestContext,
                        retryCount: processorRetryCount,
                        tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
                        writer: toolResultChunkWriter,
                        abortSignal: runAbortSignal,
                      });
                      ownership?.throwIfLost();
                      // Sync any processor mutation (via messageList.updateToolInvocation)
                      // back into the chunk so the emitted client chunk and the
                      // collected chunk both carry the post-processor value.
                      const postProcessorResult = readToolResultFromMessageList(messageList, resultPayload.toolCallId);
                      if (postProcessorResult !== undefined && postProcessorResult !== resultPayload.result) {
                        resultPayload.result = postProcessorResult;
                      }
                    } catch (error) {
                      ownership?.throwIfLost();
                      if (error instanceof TripWire) {
                        logger?.warn?.('Tool result processor tripwire triggered', {
                          reason: error.message,
                          processorId: error.processorId,
                          retry: error.options?.retry,
                        });
                        // Stop consuming the stream: the raw result is never emitted,
                        // collected, or persisted. The post-stream join below emits
                        // the tripwire chunk and bails with reason 'tripwire'.
                        toolResultTripwire = error;
                        break;
                      }
                      logger?.error?.('Error in processToolResult processors:', error);
                      throw error;
                    }
                  }

                  // Run the payload transform now (post-processor value already
                  // synced into the payload) so the patch below can persist the
                  // transform's transcript state. Same policy/tools inputs as the
                  // client-emission enrichment further down, which reuses this
                  // chunk instead of transforming again.
                  if (registryEntry?.toolPayloadTransform || transformTools) {
                    deferredEnrichedChunk = await applyToolPayloadTransformToChunk(rawChunk, {
                      policy: registryEntry?.toolPayloadTransform,
                      tools: transformTools,
                      logger: logger as any,
                    });
                  }

                  // Patch the deferred tool-call to state:'result' with the
                  // (possibly post-processor-mutated) value. Args/result stay
                  // raw — display-layer transforms live only in the transform
                  // metadata, applied to the transcript at drain time.
                  messageList.updateToolInvocation({
                    type: 'tool-invocation',
                    toolInvocation: {
                      toolCallId: resultPayload.toolCallId,
                      toolName: resultPayload.toolName,
                      args: resultPayload.args,
                      ...getToolResultInvocationState(resultPayload),
                    },
                    providerMetadata: withToolPayloadTransformProviderMetadata(
                      resultPayload.providerMetadata,
                      (deferredEnrichedChunk as { metadata?: Record<string, unknown> } | undefined)?.metadata,
                    ),
                    providerExecuted: resultProviderExecuted,
                  });
                }

                // Enrich tool-related chunks with the in-process payload transform
                // policy (mirrors the non-durable agentic-execution layer). The
                // policy lives on the run registry; serializable `targets` shadow
                // travels with the workflow input. No-op for non-tool chunks or
                // when no policy is configured for this run.
                //
                // IMPORTANT: the transformed chunk is only used for client-facing
                // emission. Internal tool-call state (args persisted into
                // `toolCalls`, downstream tool execution) MUST be built from the
                // untransformed `rawChunk` so display-layer redactions/rewrites
                // do not leak into actual tool inputs.
                //
                // Deferred tool-result chunks were already enriched in the patch
                // block above (`deferredEnrichedChunk`) — reuse that result
                // instead of transforming the chunk again here.
                const clientChunk =
                  deferredEnrichedChunk ??
                  (registryEntry?.toolPayloadTransform || transformTools
                    ? await applyToolPayloadTransformToChunk(rawChunk, {
                        policy: registryEntry?.toolPayloadTransform,
                        tools: transformTools,
                        logger: logger as any,
                      })
                    : rawChunk);

                // ── Client-tool observability injection ──
                // For tool-call streaming chunks, inject CLIENT_TOOL_CALL spans
                // and collect deltas so the span can be ended with parsed args.
                //
                // IMPORTANT: inject into `clientChunk.payload` (the published
                // chunk), not `rawChunk.payload`. When a payload transform is
                // active, `clientChunk` is a new object — mutating `rawChunk`
                // would lose the observability carrier on the wire.
                let toolInputStartToolDef: CoreTool | undefined;
                if (rawChunk.type === 'tool-call-input-streaming-start') {
                  ({ toolDef: toolInputStartToolDef } = injectClientToolObservability({
                    toolCallId: rawChunk.payload.toolCallId,
                    toolName: rawChunk.payload.toolName,
                    providerExecuted: rawChunk.payload.providerExecuted,
                    payload: (clientChunk as any).payload as Record<string, unknown> & { observability?: unknown },
                  }));
                  // Cache the resolved tool so subsequent delta chunks (which may
                  // carry only toolCallId, no toolName) can still find it.
                  if (toolInputStartToolDef) {
                    resolvedToolByCallId.set(rawChunk.payload.toolCallId, toolInputStartToolDef);
                  }
                  recordProviderToolCall({
                    toolCallId: rawChunk.payload.toolCallId,
                    toolName: rawChunk.payload.toolName,
                    providerExecuted: rawChunk.payload.providerExecuted,
                  });
                } else if (rawChunk.type === 'tool-call-delta') {
                  const toolCallId = rawChunk.payload.toolCallId;
                  if (toolCallId && rawChunk.payload.argsTextDelta) {
                    const deltas = clientToolArgsTextByToolCallId.get(toolCallId) ?? [];
                    deltas.push(rawChunk.payload.argsTextDelta);
                    clientToolArgsTextByToolCallId.set(toolCallId, deltas);
                  }
                } else if (rawChunk.type === 'tool-call-input-streaming-end') {
                  const parsedArgs = parseClientToolArgsFromDeltas(rawChunk.payload.toolCallId);
                  if (parsedArgs !== undefined) {
                    endClientToolObservabilitySpan(rawChunk.payload.toolCallId, parsedArgs);
                  }
                } else if (rawChunk.type === 'tool-call') {
                  injectClientToolObservability({
                    toolCallId: rawChunk.payload.toolCallId,
                    toolName: rawChunk.payload.toolName,
                    args: rawChunk.payload.args,
                    providerExecuted: rawChunk.payload.providerExecuted,
                    payload: (clientChunk as any).payload as Record<string, unknown> & { observability?: unknown },
                  });
                  recordProviderToolCall({
                    toolCallId: rawChunk.payload.toolCallId,
                    toolName: rawChunk.payload.toolName,
                    args: rawChunk.payload.args,
                    providerExecuted: rawChunk.payload.providerExecuted,
                  });
                }

                // Forward client-visible chunks ('finish' was rewritten to 'step-finish' above).
                // Skip 'response-metadata' to match the regular agent, which consumes it
                // internally without exposing it on fullStream. Skip 'error' chunks because
                // retry/fallback handles them internally; when all models are exhausted the
                // fatal error is propagated via emitError (mirrors the regular agent's
                // deferredErrorChunk pattern).
                //
                // Defer 'step-finish' until the loop predicate resolves whether the run continues.
                // Carry it through llm-mapping so tool-result chunks are emitted first, matching the
                // regular agent's ordering (tool-result → step-finish).
                // Set when output processors ran on this chunk; their emitChunk already collected
                // everything the client received for it.
                let collectedByProcessors = false;
                // A pending client tool call makes this step's text narration, not the answer.
                if (rawChunk.type === 'tool-call') objectAccumulator?.observe(rawChunk);
                if (rawChunk.type === 'step-finish') {
                  heldStepFinish = rawChunk;
                  if (effectiveOutputProcessors.length === 0 && !requestStepRunner) recordStepFinish();
                  registryEntry?.runScope?.set(LOCAL_MODEL_REQUEST_KEY, request);
                }
                if (pubsub && rawChunk.type !== 'error' && rawChunk.type !== 'response-metadata') {
                  if (rawChunk.type === 'step-finish') {
                    // The rewritten provider 'finish' chunk carries no response metadata;
                    // add it so onStepFinish/onFinish report the provider's response id
                    // and model, as the regular agent does.
                    const { id, timestamp, modelId } = responseMetadata;
                    deferredStepFinishChunk = {
                      ...clientChunk,
                      payload: {
                        ...clientChunk.payload,
                        metadata: {
                          ...(id !== undefined ? { id } : {}),
                          ...(timestamp !== undefined ? { timestamp } : {}),
                          ...clientChunk.payload?.metadata,
                          modelId: clientChunk.payload?.metadata?.modelId || modelId || model.modelId,
                        },
                      },
                    };
                  } else if (effectiveOutputProcessors.length > 0 && registryEntry?.processorStates) {
                    try {
                      collectedByProcessors = true;
                      await processAndEmitChunk(clientChunk, {
                        retryCount: processorRetryCount,
                        runner: getToolResultRunner(),
                        processorStates: registryEntry.processorStates,
                        observabilityContext: createObservabilityContext(
                          modelSpanTracker?.getTracingContext() ?? tracingContext,
                        ),
                        requestContext,
                        messageList,
                        streamWriter: outputStreamWriter,
                        abortSignal: runAbortSignal,
                        emitChunk: async emitted => {
                          // A processor may return a new part without the transform metadata computed
                          // for clientChunk. Compute it from what was emitted, as the regular loop does
                          // after its processors, or a rebuilt tool call is published and saved unredacted.
                          const chunk =
                            registryEntry?.toolPayloadTransform || transformTools
                              ? await applyToolPayloadTransformToChunk(emitted, {
                                  policy: registryEntry?.toolPayloadTransform,
                                  tools: transformTools,
                                  logger: logger as any,
                                })
                              : emitted;
                          // processAndEmitChunk publishes a tripwire chunk only when a processor blocks.
                          if (chunk.type === 'tripwire') {
                            outputStreamBlocked = true;
                            if (holdTripwireForRetry(chunk.payload)) return;
                            endTripwireSpans(chunk.payload);
                          }
                          recordProcessedChunk(chunk);
                          trackOpenReasoning(chunk, openReasoningIds);
                          // A data part here is one a processor held (from a tool or hook) and released
                          // with this chunk; it was not saved when written, so save it as released.
                          persistProcessorDataChunk(messageList, currentMessageId, chunk);
                          try {
                            // Processors may release held text here too, so build from what they emit.
                            const marks = await publishObjectFor(chunk);
                            await emitChunkEvent(pubsub, runId, chunk, true, marks);
                          } catch (error) {
                            ownership?.throwIfLost();
                            throw new DurableChunkPublishError(error);
                          }
                          // Collect what was published, not what processAndEmitChunk returns: a part a
                          // processor set aside is emitted after the returned chunk and must be stored too.
                          if (chunk.type !== 'tripwire') {
                            collectedChunks.push({
                              type: chunk.type,
                              payload: 'payload' in chunk ? chunk.payload : undefined,
                              metadata: (chunk as { metadata?: Record<string, unknown> }).metadata,
                            });
                            // The step's text is transcript, not internal state: build it from the same
                            // chunk memory stores so a redacted reply is never returned unredacted.
                            if (chunk.type === 'text-delta') {
                              textDeltas.push(chunk.payload.text);
                              registryEntry?.streamedStepText?.push(chunk.payload.text);
                            }
                          }
                        },
                        onProcessorError: error => {
                          throwIfInterrupted();
                          if (error instanceof DurableChunkPublishError) {
                            throw error.cause;
                          }
                          throw new DurableOutputProcessorError(error);
                        },
                      });
                    } catch (error) {
                      ownership?.throwIfLost();
                      throwIfInterrupted();
                      if (error instanceof DurableOutputProcessorError) {
                        const processorError = error.cause instanceof Error ? error.cause : error;
                        // Keep already-published output and the error record; only chunks published before the failure were collected.
                        terminalAttemptContext?.recordTerminalError(processorError);
                        return emitFatalErrorBail(processorError, currentModel.modelId);
                      }
                      throw error;
                    }
                    // A blocked chunk ends the stream: it is never collected, and later chunks are never published.
                    if (outputStreamBlocked) {
                      break;
                    }
                  } else {
                    // Without producer-side processors, only record content when
                    // none are configured; another worker may own those processors.
                    if (effectiveOutputProcessors.length === 0) recordProcessedChunk(clientChunk);
                    trackOpenReasoning(clientChunk, openReasoningIds);
                    const marks = await publishObjectFor(clientChunk);
                    // With no output processors the chunk is final as the model sent it.
                    await emitChunkEvent(pubsub, runId, clientChunk, publishesFinal || undefined, marks);
                  }
                }

                // Collect every chunk for post-stream message building and the
                // processLLMResponse hook. Collect every chunk an output processor
                // didn't drop — reasoning parts (including empty spans with
                // providerMetadata carrying OpenAI itemIds) are required to
                // correctly reconstruct the assistant message and preserve
                // pairing with subsequent tool-calls (#19365). When output
                // processors ran, their emitChunk already collected every chunk
                // the client streamed, set-aside parts included, so memory holds
                // exactly that (default-loop parity, #26335); otherwise the raw
                // payload. Metadata comes from the client chunk: the payload
                // transform is purely additive metadata
                // (`mastra.toolPayloadTransform`), and buildMessagesFromChunks
                // layers it into the persisted providerMetadata so transcript
                // targets apply on recall (L18b). Internal state below (tool
                // args, finish reason, usage) still reads the raw chunk.
                ownership?.throwIfLost();
                if (!collectedByProcessors) {
                  collectedChunks.push({
                    type: rawChunk.type,
                    payload: 'payload' in rawChunk ? rawChunk.payload : undefined,
                    metadata: (clientChunk as { metadata?: Record<string, unknown> }).metadata,
                  });
                  if (rawChunk.type === 'text-delta') {
                    const text = (rawChunk.payload as TextDeltaPayload).text;
                    textDeltas.push(text);
                    registryEntry?.streamedStepText?.push(text);
                  }
                }

                if (STEP_CONTENT_CHUNK_TYPES.has(rawChunk.type)) {
                  hasStepContent = true;
                }

                // Process different chunk types — always from the raw chunk so
                // internal state (tool args, finish reason, usage, metadata) is
                // never affected by display-layer transforms.
                switch (rawChunk.type) {
                  case 'tool-call-input-streaming-start': {
                    const tool = toolInputStartToolDef || resolveToolDef(rawChunk.payload.toolName);
                    if (tool && 'onInputStart' in tool) {
                      try {
                        // Pass the actual prompt sent to the model (post-processLLMRequest
                        // rewrites) instead of rebuilding from messageList, which would
                        // drop any transient prompt modifications made by input processors.
                        await (tool as any).onInputStart?.({
                          toolCallId: rawChunk.payload.toolCallId,
                          messages: inputMessages,
                          abortSignal: runAbortSignal,
                        });
                      } catch (error) {
                        ownership?.throwIfLost();
                        logger?.error?.('Error calling onInputStart', error);
                      }
                    }
                    break;
                  }

                  case 'tool-call-delta': {
                    // Prefer the cached tool resolved during the preceding start chunk.
                    // Fall back to toolName-based resolution for completeness.
                    const tool =
                      resolvedToolByCallId.get(rawChunk.payload.toolCallId) ??
                      (rawChunk.payload.toolName ? resolveToolDef(rawChunk.payload.toolName) : undefined);
                    if (tool && 'onInputDelta' in tool) {
                      try {
                        await (tool as any).onInputDelta?.({
                          inputTextDelta: rawChunk.payload.argsTextDelta,
                          toolCallId: rawChunk.payload.toolCallId,
                          messages: inputMessages,
                          abortSignal: runAbortSignal,
                        });
                      } catch (error) {
                        ownership?.throwIfLost();
                        logger?.error?.('Error calling onInputDelta', error);
                      }
                    }
                    break;
                  }

                  case 'tool-call': {
                    const payload = rawChunk.payload as ToolCallPayload;
                    // Stamp approval/suspension capability from the step's *effective* tool
                    // set. Processor-injected tools (e.g. ToolSearchProcessor) never appear
                    // in the run-start `toolsMetadata`, so without this stamp the durable
                    // foreach concurrency gate cannot see that the call can suspend for
                    // approval (issue #24377). The stamp is persisted with the call, so it
                    // stays correct across cold resumes.
                    const effectiveTool = (
                      currentTools as
                        | Record<string, { requireApproval?: unknown; hasSuspendSchema?: unknown } | undefined>
                        | undefined
                    )?.[payload.toolName];
                    toolCalls.push({
                      toolCallId: payload.toolCallId,
                      toolName: payload.toolName,
                      args: payload.args,
                      ...(payload.argsParseError ? { argsParseError: payload.argsParseError } : {}),
                      providerMetadata: payload.providerMetadata,
                      providerExecuted: payload.providerExecuted,
                      output: payload.output,
                      activeTools: currentActiveTools ?? null,
                      offered: hasTool(currentTools, payload.toolName)
                        ? true
                        : processorsSetTools || hasTool(tools, payload.toolName)
                          ? false
                          : undefined,
                      ...(effectiveTool?.requireApproval ? { requireApproval: true } : {}),
                      ...(effectiveTool?.hasSuspendSchema ? { hasSuspendSchema: true } : {}),
                    });
                    break;
                  }

                  case 'tool-result': {
                    const payload = rawChunk.payload as any;
                    if (payload.preliminary) break;
                    // The result determines which MODEL_STEP owns the provider tool call, so
                    // the PROVIDER_TOOL_CALL span is created now, backdated to the tool-call chunk.
                    const pending = pendingProviderToolCallsByToolCallId.get(payload.toolCallId);
                    if (pending) {
                      endPendingProviderToolSpan({
                        toolCallId: payload.toolCallId,
                        pending,
                        parentSpan: modelSpanTracker?.getTracingContext()?.currentSpan ?? pending.fallbackParentSpan,
                        result: { output: payload.result, isError: payload.isError },
                        logger,
                      });
                      pendingProviderToolCallsByToolCallId.delete(payload.toolCallId);
                      materializedProviderToolCallIds.add(payload.toolCallId);
                    } else if (
                      tracingContext?.currentSpan &&
                      !materializedProviderToolCallIds.has(payload.toolCallId)
                    ) {
                      // Deferred result: the call arrived in a previous step invocation.
                      // Only create a synthetic span if this is actually a provider-executed tool.
                      const resultToolDef2 = resolveToolDef(payload.toolName);
                      const isProviderExec = inferProviderExecuted(payload.providerExecuted, resultToolDef2);
                      if (!isProviderExec) break;

                      let spanInput = payload.args;
                      if (spanInput === undefined) {
                        // Fallback: find args from the tool-call already stored in messageList
                        const allMessages = messageList.get.all.db();
                        for (const msg of allMessages) {
                          if (!msg.content?.parts) continue;
                          for (const part of msg.content.parts) {
                            if (
                              part.type === 'tool-invocation' &&
                              part.toolInvocation?.toolCallId === payload.toolCallId
                            ) {
                              spanInput = part.toolInvocation.args;
                              break;
                            }
                          }
                          if (spanInput !== undefined) break;
                        }
                      }
                      // startTime is result time, not the call time: the call was observed in a
                      // previous invocation whose in-memory state (including its timestamp) does
                      // not survive the invocation boundary.
                      endPendingProviderToolSpan({
                        toolCallId: payload.toolCallId,
                        pending: {
                          toolName: payload.toolName,
                          args: spanInput,
                          startTime: new Date(),
                          toolDescription: (resultToolDef2 as { description?: string } | undefined)?.description,
                        },
                        parentSpan:
                          modelSpanTracker?.getTracingContext()?.currentSpan ??
                          resolveAgentRunFallback(tracingContext.currentSpan),
                        result: { output: payload.result, isError: payload.isError },
                        logger,
                      });
                      materializedProviderToolCallIds.add(payload.toolCallId);
                    }
                    break;
                  }

                  case 'step-finish': {
                    const payload = rawChunk.payload as any;
                    // The terminal chunk (rewritten from 'finish' above) carries finishReason
                    // in stepResult.reason and usage in output.usage.
                    finishReason = payload.stepResult?.reason || payload.finishReason || 'stop';
                    usage = payload.output?.usage || payload.usage || usage;
                    lastAttemptUsage = usage;

                    // A provider can end the stream with finishReason 'error' without ever
                    // enqueueing an error part (e.g. Google reports MALFORMED_FUNCTION_CALL
                    // this way). Throw so the shared retry / error-processor / fallback path
                    // sees it, matching the regular loop.
                    if (finishReason === 'error') {
                      const rawReason = payload.stepResult?.rawReason;
                      throw new MastraError({
                        id: 'AGENT_STREAM_ERROR',
                        text: rawReason
                          ? `Agent stream finished with finishReason "error" (provider reported "${rawReason}") but no error payload was provided`
                          : 'Agent stream finished with finishReason "error" but no error payload was provided',
                        domain: ErrorDomain.AGENT,
                        category: ErrorCategory.SYSTEM,
                        details: {
                          runId,
                          ...(rawReason && { rawFinishReason: rawReason }),
                        },
                      });
                    }

                    // A provider can close the stream cleanly with finishReason 'other'
                    // without producing any output (e.g. @ai-sdk/openai defaults to
                    // 'other' when the SSE stream ends before a response.completed
                    // event arrives). With a completion checker configured the loop
                    // would re-issue the identical request and spin until maxSteps
                    // (issue #21897, ported from the regular loop's #22273 fix).
                    // Throw so the shared retry / error-processor / fallback path
                    // treats it as a stream error and retries boundedly. A finish
                    // with reason 'other' that DID produce output continues as usual.
                    if (finishReason === 'other' && !hasStepContent) {
                      const rawReason = payload.stepResult?.rawReason;
                      throw new MastraError({
                        id: 'AGENT_STREAM_ERROR',
                        text: rawReason
                          ? `Agent stream finished with finishReason "other" (provider reported "${rawReason}") without producing any output`
                          : 'Agent stream finished with finishReason "other" without producing any output',
                        domain: ErrorDomain.AGENT,
                        category: ErrorCategory.SYSTEM,
                        details: {
                          runId,
                          ...(rawReason && { rawFinishReason: rawReason }),
                        },
                      });
                    }
                    break;
                  }

                  case 'response-metadata': {
                    const payload = rawChunk.payload as any;
                    // Providers may split metadata across several chunks, so keep
                    // earlier values for fields a chunk omits.
                    responseMetadata = {
                      id: payload.id ?? responseMetadata.id,
                      timestamp: payload.timestamp ?? responseMetadata.timestamp,
                      modelId: payload.modelId ?? responseMetadata.modelId,
                      headers: payload.headers ?? responseMetadata.headers,
                    };
                    break;
                  }

                  case 'error': {
                    const payload = rawChunk.payload as any;
                    // Pass the provider error through unchanged (keeps statusCode,
                    // isRetryable, responseBody, ...) so error processors and the
                    // caller see the same error the regular engine surfaces.
                    if (payload?.error instanceof Error) {
                      throw payload.error;
                    }
                    const errorMessage = payload?.error?.message || payload?.message || 'LLM execution error';
                    const errorObj = new Error(errorMessage, { cause: payload?.error ?? payload });
                    // Keep the producer's stack so crashes stay attributable to their real throw site.
                    if (typeof payload?.error?.stack === 'string') {
                      errorObj.stack = payload.error.stack;
                    }
                    // Retain the producer's error name so classification (e.g. AbortError) survives transport.
                    if (typeof payload?.error?.name === 'string' && payload.error.name) {
                      errorObj.name = payload.error.name;
                    }
                    // DON'T emit error event here - we might have fallback models to try
                    // Error event will be emitted after all models are exhausted
                    throw errorObj;
                  }
                }
              }
              // Release parts output processors still hold (e.g. a partial
              // BatchPartsProcessor batch) so a stream ending mid-batch keeps its tail.
              await releaseHeldParts();
              throwIfInterrupted();
              interruptible = false;
              stopListening?.();
              // Finalize only now: the held parts released above belong to the answer, and the
              // model's finish became the deferred step-finish the loop predicate publishes later,
              // so object-result reaches readers before it, as on the plain engine.
              // A processToolResult tripwire stopped the stream: the step reports that rejection
              // below, as plain does, so the text before it must not be judged as the answer.
              if (pubsub && objectAccumulator && answerIsFinal()) {
                const finalization = await validateAnswer(objectAccumulator, finishReason as MastraFinishReason);
                // Validation can be slow (async refinements). A cancellation that arrived meanwhile ends
                // the step as an abort, through the catch below, as on plain: the caller no longer waits
                // for the answer, so neither its result nor a validation failure is reported.
                if (executionAbortSignal?.aborted) {
                  const abortError = new Error('The run was cancelled while its answer was validated');
                  abortError.name = 'AbortError';
                  throw abortError;
                }
                // A validation (or truncation) failure under errorStrategy 'strict' fails the step, as on
                // the plain engine (D1). finalize() returns the error itself, so the step needs no
                // isStructuredOutputError lookup to tell it from a provider error. Like plain, it goes to
                // processAPIError and nowhere else: model retries and fallback models would only send the
                // same request again.
                if (finalization?.error) {
                  const structuredOutputError = finalization.error;
                  const errorEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
                  if (errorEntry?.errorProcessors?.length) {
                    let retry = false;
                    try {
                      const runner = new ProcessorRunner({
                        lateSignalSink,
                        inputProcessors: errorEntry.inputProcessors ?? [],
                        outputProcessors: errorEntry.outputProcessors ?? [],
                        errorProcessors: errorEntry.errorProcessors,
                        logger: logger as any,
                        agentName: typedInput.agentName ?? typedInput.agentId,
                        agent: errorEntry.agent,
                        processorStates: errorEntry.processorStates,
                      });
                      ({ retry } = await runner.runProcessAPIError({
                        error: structuredOutputError,
                        messages: messageList.get.all.db(),
                        messageList,
                        messageId: currentMessageId,
                        rotateResponseMessageId,
                        stepNumber: inputData.stepIndex ?? 0,
                        steps: expandDurableSteps(previousSteps),
                        retryCount: processorRetryCount,
                        requestContext,
                      }));
                      ownership?.throwIfLost();
                    } catch (processorError) {
                      ownership?.throwIfLost();
                      logger?.debug?.(`processAPIError handler failed: ${processorError}`, { runId });
                    }
                    // A cancellation that arrived while the error processors ran ends the step as an
                    // abort, through the catch below, instead of starting another attempt or
                    // reporting a validation error for a run the caller cancelled.
                    if (executionAbortSignal?.aborted) {
                      const abortError = new Error('The run was cancelled while error processors ran');
                      abortError.name = 'AbortError';
                      throw abortError;
                    }
                    if (retry && maxProcessorRetries !== undefined && processorRetryCount < maxProcessorRetries) {
                      // The retry starts a new attempt with its own step-start, which drops this
                      // attempt's text on the reader side. It does not consume a model retry.
                      cleanupToolObservabilitySpans(true);
                      failInference?.(structuredOutputError);
                      processorRetryCount++;
                      attempt--;
                      continue;
                    }
                  }
                  // Published before the step-finish emitFatalErrorBail publishes, so the reader fails
                  // the step before it ends, and marked so it drops the step's pending tool calls. The
                  // terminal error record keeps the streamed answer and appends the error, as plain does.
                  cleanupToolObservabilitySpans(true);
                  terminalAttemptContext?.recordTerminalError(structuredOutputError);
                  return emitFatalErrorBail(structuredOutputError, currentModel.modelId, {
                    structuredOutputError: true,
                    attemptUsage: usage,
                  });
                }
                // Held until processOutputStep has settled: an answer it rejects for good must not reach
                // the run topic as a final result, because a later tripwire cannot retract it from
                // readers that forward it at once (COR-1709 tracks plain, which still emits it).
                const finalChunks = finalization?.chunks ?? [];
                if (finalChunks.length > 0) {
                  heldObjectResult = async () => {
                    for (const chunk of finalChunks) {
                      // Marked processed: the plain step forwards object chunks past the output processors.
                      // The raw value lets a reader with the live schema validate it again (see objectResultRaw).
                      // A step schema lives only here, so readers keep this object instead of
                      // validating the raw value with the run schema, which plain never applies. So does
                      // a fallback the step's own error handling chose: the reader applies the run's.
                      await emitChunkEvent(
                        pubsub,
                        runId,
                        { ...chunk, runId } as ChunkType,
                        true,
                        stepStructuredOutput || (stepErrorHandling && chunk.metadata?.fallback)
                          ? {}
                          : { objectResultRaw: finalization?.raw ?? {} },
                      );
                    }
                  };
                }
              }
              // Clean up any unclosed observability spans after successful stream completion.
              // Pending provider tool calls are only flushed on terminal steps — when the loop
              // continues, the deferred result creates the real span in a later invocation.
              cleanupToolObservabilitySpans(
                !(toolCalls.length > 0 && finishReason !== 'stop') && !toolCallsContinueLoop(),
              );
            } catch (error) {
              ownership?.throwIfLost();
              // This attempt is over: whatever processors still hold from it must not be
              // released alongside a retry's parts or after an abort.
              if (effectiveOutputProcessors.length > 0 && registryEntry?.processorStates) {
                const kept = await getToolResultRunner().discardHeldParts(registryEntry.processorStates);
                if (pubsub) {
                  // Kept parts are control parts only (discardHeldParts drops held content), so none
                  // of them feeds the object.
                  for (const part of kept) await emitChunkEvent(pubsub, runId, part, true);
                }
              }
              throwIfInterrupted();
              cleanupToolObservabilitySpans(true);

              const errorObj = error instanceof Error ? error : new Error(String(error));

              // If this error was triggered by abortSignal cancellation, surface an
              // abort event to the client so onAbort callbacks fire and bail out
              // of the entire fallback/retry flow — a confirmed abort should not
              // trigger retries on the same model nor fall through to other
              // models. We deliberately avoid matching on arbitrary error message
              // text (e.g. /abort/i) because that can fire for retryable provider
              // errors whose message happens to mention "abort"; we only trust
              // the canonical AbortError name or an actual aborted signal.
              // A run-level budget expiry (#21724) is a failure, not a clean
              // abort: classify before logging so a total deadline, which also
              // aborts the execution signal, is never mistaken for a caller
              // cancellation.
              const innerTimeout = resolveTotalTimeoutAbort(executionAbortSignal, errorObj);
              const isAbort =
                !innerTimeout && (executionAbortSignal?.aborted === true || errorObj.name === 'AbortError');

              if (!isAbort) {
                logger?.error?.('Error processing LLM stream', { error, runId });

                if (modelSpanTracker) {
                  modelSpanTracker.reportGenerationError({ error: errorObj, endSpan: false });
                } else if (modelSpan) {
                  modelSpan.error({ error: errorObj, endSpan: false });
                }
              }

              // A total deadline routes to the fatal error path via the outer
              // catch (no retry, no fallback, error chunk emitted) — it keeps the
              // error log and telemetry reported above.
              if (innerTimeout) {
                throw innerTimeout;
              }

              if (isAbort) {
                logger?.debug?.('LLM stream aborted', { error: errorObj, runId });
                // Persist already-streamed partial output (#22593).
                materializeStreamedMessages();
                // Return a clean output instead of throwing so the workflow
                // engine doesn't crash. The dowhile predicate will see
                // isContinued: false and stop the loop. The FINISH event
                // (emitted by the finalization block) will carry reason: 'abort'.
                return {
                  ...(await storeStepTranscript()),
                  text: textDeltas.join(''),
                  toolCalls: [],
                  stepResult: {
                    reason: 'abort' as any,
                    warnings: [],
                    isContinued: false,
                  },
                  metadata: { modelId: currentModel.modelId },
                  state: typedInput.state,
                  deferredStepFinishChunk: prepareDeferredStepFinishChunk({ reason: 'abort', isContinued: false }),
                  ...recordClocks(),
                } satisfies DurableLLMStepOutput;
              }

              lastError = errorObj;
              modelRejectedBeforeStream = modelRequestRejected;

              // Try processAPIError before deciding retry/break
              const registryEntryInner = getRunRegistryEntry(runId, mastra as Mastra | undefined);
              const canRetryErrorInner = maxProcessorRetries !== undefined && processorRetryCount < maxProcessorRetries;
              // See the outer site below: the processor always runs, only the retry is gated.
              if (registryEntryInner?.errorProcessors?.length) {
                try {
                  const runner = new ProcessorRunner({
                    lateSignalSink,
                    inputProcessors: registryEntryInner.inputProcessors ?? [],
                    outputProcessors: registryEntryInner.outputProcessors ?? [],
                    errorProcessors: registryEntryInner.errorProcessors,
                    logger: logger as any,
                    agentName: typedInput.agentName ?? typedInput.agentId,
                    agent: registryEntryInner?.agent,
                    processorStates: registryEntryInner.processorStates,
                  });
                  const { retry } = await runner.runProcessAPIError({
                    error: lastError,
                    messages: messageList.get.all.db(),
                    messageList,
                    messageId: currentMessageId,
                    rotateResponseMessageId,
                    stepNumber: inputData.stepIndex ?? 0,
                    steps: expandDurableSteps(previousSteps),
                    retryCount: processorRetryCount,
                    requestContext,
                  });
                  ownership?.throwIfLost();
                  if (retry && canRetryErrorInner) {
                    processorRetryCount++;
                    // Error processor retry should NOT consume a model retry attempt.
                    // Decrement attempt so the `for` loop increment restores it.
                    attempt--;
                    continue;
                  }
                } catch (processorError) {
                  ownership?.throwIfLost();
                  logger?.debug?.(`processAPIError handler failed: ${processorError}`, { runId });
                }
              }

              if (attempt < maxRetries && isRetryableModelError(lastError)) continue; // retry same model
              break; // exhausted retries, try next model
            } finally {
              releaseStreamActivity();
              settleRequest();
            }

            ownership?.throwIfLost();
            // Check if the stream captured an error (MastraModelOutput swallows errors internally)
            const streamError = outputStream.error;
            if (streamError) {
              const streamErrorObj = streamError instanceof Error ? streamError : new Error(String(streamError));

              // Mirror the iterator catch: classify before logging so a
              // run-level budget expiry (#21724), which also aborts the
              // execution signal, is never mistaken for a caller cancellation.
              const streamErrorTimeout = resolveTotalTimeoutAbort(executionAbortSignal, streamErrorObj);
              const isStreamErrorAbort =
                !streamErrorTimeout && (executionAbortSignal?.aborted === true || streamErrorObj.name === 'AbortError');

              if (!isStreamErrorAbort) {
                logger?.error?.('Stream captured error', { error: streamErrorObj, runId });

                if (modelSpanTracker) {
                  modelSpanTracker.reportGenerationError({ error: streamErrorObj, endSpan: false });
                } else if (modelSpan) {
                  modelSpan.error({ error: streamErrorObj, endSpan: false });
                }
              }

              // Mirror the iterator catch: a run-level budget expiry (#21724)
              // routes to the fatal error path via the outer catch, keeping the
              // error log and telemetry reported above.
              if (streamErrorTimeout) {
                throw streamErrorTimeout;
              }

              // Mirror the iterator catch: a captured stream error that turns out
              // to be a confirmed abort must short-circuit retry/fallback.
              if (isStreamErrorAbort) {
                logger?.debug?.('Captured LLM stream aborted', { error: streamErrorObj, runId });
                // Persist already-streamed partial output (#22593).
                materializeStreamedMessages();
                return {
                  ...(await storeStepTranscript()),
                  text: textDeltas.join(''),
                  toolCalls: [],
                  stepResult: {
                    reason: 'abort' as any,
                    warnings: [],
                    isContinued: false,
                  },
                  metadata: { modelId: currentModel.modelId },
                  state: typedInput.state,
                  deferredStepFinishChunk: prepareDeferredStepFinishChunk({ reason: 'abort', isContinued: false }),
                  ...recordClocks(),
                } satisfies DurableLLMStepOutput;
              }

              lastError = streamErrorObj;
              modelRejectedBeforeStream = modelRequestRejected;
              if (attempt < maxRetries && isRetryableModelError(lastError)) continue; // retry same model
              break; // exhausted retries, try next model
            }

            // A processToolResult tripwire fired mid-stream (#14282 parity port):
            // the raw provider tool result was never emitted nor persisted. Join
            // the shared tripwire bail path (mirrors processLLMResponse below).
            // A blocked output-stream chunk joins the same path; its tripwire
            // chunk was already published by processAndEmitChunk.
            if (toolResultTripwire || (outputStreamBlocked && !streamRetryTripwire)) {
              if (toolResultTripwire) endTripwireSpans(toolResultTripwire);
              if (toolResultTripwire && pubsub) {
                // Marked processed: plain enqueues a processor's tripwire past the output processors.
                await emitChunkEvent(
                  pubsub,
                  runId,
                  {
                    type: 'tripwire',
                    runId,
                    from: ChunkFrom.AGENT,
                    payload: {
                      processorId: toolResultTripwire.processorId,
                      reason: toolResultTripwire.message,
                      retry: toolResultTripwire.options?.retry,
                      metadata: toolResultTripwire.options?.metadata,
                    },
                  },
                  finalMark,
                );
              }
              return {
                ...(await storeStepTranscript()),
                text: textDeltas.join(''),
                ...stepReportParts(collectedChunks, runId),
                toolCalls: [],
                stepResult: {
                  reason: 'tripwire' as const,
                  warnings,
                  isContinued: false,
                },
                metadata: {
                  modelId: currentModel.modelId,
                },
                state: typedInput.state,
                deferredStepFinishChunk: prepareDeferredStepFinishChunk({
                  reason: 'tripwire',
                  isContinued: false,
                }),
                ...recordClocks(),
                tracingTermination,
              } satisfies DurableLLMStepOutput;
            }

            // Run `processLLMResponse` for any input processors that implement
            // it. Pairs with `processLLMRequest`: lets a processor write the
            // response to a cache (or sink) using state stashed in the request
            // hook. Skipped on cache hit — that response did not come from the
            // model, so writing it back would just rewrite the same value.
            // Mirrors loop/workflows/agentic-execution/llm-execution-step.ts.
            if (!cachedResponse && requestStepRunner && !streamRetryTripwire) {
              try {
                await requestStepRunner.runProcessLLMResponse({
                  chunks: collectedChunks,
                  model: currentModel,
                  stepNumber: inputData.stepIndex ?? 0,
                  steps: expandDurableSteps(previousSteps),
                  warnings,
                  request,
                  rawResponse,
                  fromCache: false,
                  retryCount: processorRetryCount,
                  requestContext,
                  tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
                  writer: requestStepWriter,
                  abortSignal: runAbortSignal,
                });
                ownership?.throwIfLost();
              } catch (error) {
                ownership?.throwIfLost();
                if (error instanceof TripWire) {
                  endTripwireSpans(error);
                  logger?.warn?.('Streaming response processor tripwire triggered', {
                    reason: error.message,
                    processorId: error.processorId,
                    retry: error.options?.retry,
                  });
                  if (pubsub) {
                    // Marked processed: plain enqueues a processor's tripwire past the output processors.
                    await emitChunkEvent(
                      pubsub,
                      runId,
                      {
                        type: 'tripwire',
                        runId,
                        from: ChunkFrom.AGENT,
                        payload: {
                          processorId: error.processorId,
                          reason: error.message,
                          retry: error.options?.retry,
                          metadata: error.options?.metadata,
                        },
                      },
                      finalMark,
                    );
                  }
                  return {
                    ...(await storeStepTranscript()),
                    text: textDeltas.join(''),
                    ...stepReportParts(collectedChunks, runId),
                    toolCalls: [],
                    stepResult: {
                      reason: 'tripwire' as const,
                      warnings,
                      isContinued: false,
                    },
                    metadata: {
                      modelId: currentModel.modelId,
                    },
                    state: typedInput.state,
                    deferredStepFinishChunk: prepareDeferredStepFinishChunk({
                      reason: 'tripwire',
                      isContinued: false,
                    }),
                    ...recordClocks(),
                    tracingTermination,
                  } satisfies DurableLLMStepOutput;
                }
                logger?.error?.('Error in processLLMResponse processors:', error);
                throw error;
              }
            }

            // 12. Add assistant response to message list
            materializeStreamedMessages();
            if (currentModel.provider && currentModel.modelId) {
              messageList.enrichLastStepStart(`${currentModel.provider}/${currentModel.modelId}`);
            }

            // 13. Determine if we should continue (see toolCallsContinueLoop).
            const isContinued = toolCallsContinueLoop();
            const hasToolCalls = toolCalls.length > 0;

            // 13.5. Run processOutputStep for output processors (runs AFTER LLM response, BEFORE tool execution)
            // Mirrors the regular agent's llm-execution-step.ts processOutputStep call
            // A response already rejected mid-stream is not judged again.
            let processOutputStepTripwire: TripWire | undefined = streamRetryTripwire;
            if (effectiveOutputProcessors.length > 0 && !streamRetryTripwire) {
              const outputStepRunner = new ProcessorRunner({
                lateSignalSink,
                inputProcessors: [],
                outputProcessors: effectiveOutputProcessors,
                logger: logger as any,
                agentName: typedInput.agentName ?? typedInput.agentId,
                agent: registryEntry?.agent,
                processorStates: registryEntry?.processorStates,
              });

              const toolCallInfos = toolCalls.map(tc => ({
                toolName: tc.toolName,
                toolCallId: tc.toolCallId,
                args: tc.args,
              }));

              // Non-transient data-* chunks are saved into the workflow-side messageList
              // (serialized into messageListState and flushed to memory at finalize) in the
              // form the output processors accept, mirroring the main loop's outputWriter
              // (#19375 parity port).
              const outputStepWriter = pubsub
                ? {
                    custom: async (
                      data: { type: string; data?: unknown; transient?: boolean },
                      writerOptions?: { messageId?: string },
                    ) => {
                      ownership?.throwIfLost();
                      await publishAndSaveWrittenChunk(data, writerOptions?.messageId ?? currentMessageId);
                    },
                  }
                : undefined;

              try {
                await outputStepRunner.runProcessOutputStep({
                  steps: expandDurableSteps(previousSteps),
                  messages: messageList.get.all.db(),
                  messageList,
                  stepNumber: inputData.stepIndex ?? 0,
                  finishReason,
                  providerMetadata: responseMetadata,
                  toolCalls: toolCallInfos.length > 0 ? toolCallInfos : undefined,
                  text: textDeltas.join(''),
                  usage,
                  requestContext,
                  tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
                  writer: outputStepWriter,
                  retryCount: processorRetryCount,
                });
                ownership?.throwIfLost();
              } catch (error) {
                ownership?.throwIfLost();
                // No tripwire chunk here: the stream reader closes on one, which would drop
                // the retry and the finish chunk. The step result carries the tripwire instead.
                if (!(error instanceof TripWire)) throw error;
                processOutputStepTripwire = error;
              }
              // A processor may hold data the hook wrote (a processDataParts batcher). The stream's last
              // release ran before the hook, and the reader skips marked chunks, so release them here,
              // processed and marked, before the step's held object-result, as the stream path does.
              if (
                !processOutputStepTripwire &&
                pubsub &&
                !outputStreamBlocked &&
                !executionAbortSignal?.aborted &&
                effectiveOutputProcessors.length > 0 &&
                registryEntry?.processorStates
              ) {
                const released = await getToolResultRunner().flushHeldParts(
                  registryEntry.processorStates,
                  createObservabilityContext(modelSpanTracker?.getTracingContext() ?? tracingContext),
                  requestContext,
                  messageList,
                  processorRetryCount,
                  outputStreamWriter,
                );
                for (const r of released) {
                  // A cancellation that arrived while the processors released their parts publishes
                  // nothing more, neither a released part nor the tripwire of a blocked one.
                  if (executionAbortSignal?.aborted) break;
                  if (r.blocked) {
                    outputStreamBlocked = true;
                    await emitChunkEvent(
                      pubsub,
                      runId,
                      {
                        type: 'tripwire',
                        runId,
                        from: ChunkFrom.AGENT,
                        payload: {
                          reason: r.reason || 'Output processor blocked content',
                          retry: r.tripwireOptions?.retry,
                          metadata: r.tripwireOptions?.metadata,
                          processorId: r.processorId,
                        },
                      },
                      finalMark,
                    );
                    break;
                  }
                  if (r.part != null) {
                    // The hook's data was held, so it was not saved when written; save it as released.
                    persistProcessorDataChunk(messageList, currentMessageId, r.part);
                    await emitChunkEvent(pubsub, runId, r.part, true);
                  }
                }
              }
            }
            // The step saves durableState, so a value storage can't keep fails here, as a step processor's error does.
            checkDurableStates(registryEntry?.processorStates);
            // The step processors ran over the streamed text and it is in the list; a deadline no longer cuts it off.
            // Publish the accepted step first, in the same tick, so a deadline before the mapping step's snapshot
            // still saves it (and never both the snapshot and the cut-off text). A rejected response is rolled
            // back below, so the step-start snapshot stays.
            if (registryEntry?.timeoutTotalMs && !processOutputStepTripwire) {
              registryEntry.completedStepsState = JSON.parse(JSON.stringify(messageList.serialize()));
            }
            if (registryEntry) registryEntry.streamedStepText = undefined;

            const retryRequested = processOutputStepTripwire?.options?.retry === true;
            const canRetry =
              typedInput.options?.maxProcessorRetries !== undefined &&
              processorRetryCount < typedInput.options.maxProcessorRetries;
            const shouldRetry = retryRequested && canRetry;

            // The answer is settled: publish its structured result when processOutputStep accepted it,
            // or asked for a retry (plain readers get the rejected attempt's result followed by the
            // retry's step-finish, so the frames stay the same). A terminal rejection publishes none.
            // Either way it precedes the deferred step-finish, which the loop predicate publishes later.
            // The run may have been cancelled, or its claim lost, while the answer was judged; a final
            // result published now would reach readers after the cancellation.
            ownership?.throwIfLost();
            // Readers stop at a tripwire, so no final structured result follows one in this step: a
            // processor blocked data a hook wrote, or a part held until after the hook. The step's tool
            // calls still run, as on plain, whose outputWriter only enqueues the tripwire.
            if (
              heldObjectResult &&
              !executionAbortSignal?.aborted &&
              !writtenChunkBlocked &&
              !outputStreamBlocked &&
              (!processOutputStepTripwire || shouldRetry)
            ) {
              await heldObjectResult();
            }

            // Remove the rejected response so the retry doesn't send it back to the model, and
            // so a rejection that ends the run isn't persisted or returned (issue #26048).
            if (processOutputStepTripwire) {
              messageList.rollbackToStepBoundary(materializationMessageId, iterationBoundary);
            }

            const stepTripwire = processOutputStepTripwire
              ? {
                  reason: processOutputStepTripwire.message,
                  retry: processOutputStepTripwire.options?.retry,
                  metadata: processOutputStepTripwire.options?.metadata,
                  processorId: processOutputStepTripwire.processorId,
                }
              : undefined;

            // 13.9. Prepare step-finish for post-decision emission.
            //
            // The durable continuation decision runs after this step and may override
            // the model's continuation state because of maxSteps, stopWhen, feedback,
            // signals, task-completion scorers, or goals. Carry the chunk through the
            // serialized iteration state so the predicate can stamp and emit the loop's
            // actual decision. Tool-calling steps still reach this point only after their
            // tool-result chunks have been emitted by tool-call.ts.
            // Build step content directly from the current step's data rather than
            // relying on messageList, which may contain response messages from
            // previous iterations after deserialization. The stream reader reads a
            // rejected step's tripwire from the chunk payload, like the main loop's.
            if (streamRetryTripwire) {
              // Parts still held from the rejected draft must not be released with the retry's.
              if (registryEntry?.processorStates) {
                const kept = await getToolResultRunner().discardHeldParts(registryEntry.processorStates);
                if (pubsub) {
                  for (const part of kept) await emitChunkEvent(pubsub, runId, part, true);
                }
                // Stream processors judge the retry on its own parts, not the rejected draft's.
                for (const state of registryEntry.processorStates.values()) {
                  state.streamParts.splice(processorPartCounts.get(state) ?? 0);
                }
              }
              // The run goes on, so only this attempt's spans end.
              endAttempt(agentLoopTermination({ tripwire: stepTripwire }));
            }
            // The rejection cut the model stream off before its finish chunk.
            if (streamRetryTripwire && pubsub) {
              deferredStepFinishChunk ??= {
                type: 'step-finish',
                runId,
                from: ChunkFrom.AGENT,
                payload: {
                  stepResult: { reason: 'retry', warnings },
                  output: { usage },
                  metadata: {
                    ...(responseMetadata.id !== undefined ? { id: responseMetadata.id } : {}),
                    ...(responseMetadata.timestamp !== undefined ? { timestamp: responseMetadata.timestamp } : {}),
                    modelId: responseMetadata.modelId || currentModel.modelId,
                  },
                },
              };
            }
            const rejectionReason = processOutputStepTripwire ? (shouldRetry ? 'retry' : 'tripwire') : undefined;
            recordStepFinish(rejectionReason);
            prepareDeferredStepFinishChunk({
              reason: rejectionReason,
              isContinued: shouldRetry || (!processOutputStepTripwire && isContinued),
              tripwire: stepTripwire,
            });

            // 14. Export spans if there are tool calls (so tools can be children of model_step)
            // Don't end the spans yet - they will be ended after tool execution
            const stepSpanData =
              hasToolCalls && !processOutputStepTripwire ? modelSpanTracker?.exportCurrentStep() : undefined;
            if (registryEntry && stepSpanData) {
              registryEntry.openStepSpan = observability?.rebuildSpan(stepSpanData);
              registryEntry.openStepSpanData = stepSpanData;
            }
            const stepFinishPayload =
              hasToolCalls && !processOutputStepTripwire ? modelSpanTracker?.getPendingStepFinishPayload() : undefined;

            // 15. Build output
            const output: DurableLLMStepOutput = {
              ...(await storeStepTranscript()),
              // Serialized steps feed onFinish; rejected attempts must not contribute text.
              text: processOutputStepTripwire ? '' : textDeltas.join(''),
              ...stepReportParts(collectedChunks, runId),
              // A rejected response's tool calls never run.
              toolCalls: processOutputStepTripwire ? [] : toolCalls,
              ...(processOutputStepTripwire ? {} : emittedToolArgs(collectedChunks, toolCalls)),
              stepResult: {
                reason: (shouldRetry ? 'retry' : processOutputStepTripwire ? 'tripwire' : finishReason) as any,
                warnings,
                isContinued: shouldRetry || (!processOutputStepTripwire && isContinued),
                totalUsage: usage,
                headers: rawResponse?.headers,
                tripwire: stepTripwire,
                // The id may have rotated in this step (retry feedback, signals, processors);
                // the next iteration must continue and roll back that message, not the old one.
                messageId: currentMessageId,
              },
              metadata: {
                id: responseMetadata.id,
                modelId: responseMetadata.modelId || currentModel.modelId,
                timestamp: responseMetadata.timestamp || new Date().toISOString(),
                providerMetadata: responseMetadata,
                headers: rawResponse?.headers,
              },
              // Only a finished step has a step-finish chunk, so an aborted step records
              // none. Its metadata already defaults the model to the requested one, and
              // the serving model accounts for Anthropic server-side fallbacks, as the
              // main loop does.
              response: deferredStepFinishChunk
                ? {
                    id: deferredStepFinishChunk.payload?.metadata?.id,
                    modelId: resolveResponseModelId(
                      deferredStepFinishChunk.payload?.metadata?.providerMetadata,
                      deferredStepFinishChunk.payload?.metadata?.modelId,
                    ),
                    // After a fallback or a prepareStep change this is not the run's first model.
                    // A cached response replays without a model call, so no model served it.
                    ...(cachedResponse
                      ? {}
                      : { servedBy: { provider: currentModel.provider, modelId: currentModel.modelId } }),
                    reportedCost: reportedCost(deferredStepFinishChunk.payload?.metadata?.providerMetadata),
                  }
                : undefined,
              state: typedInput.state,
              // Pass span data so tool calls can be children of model_step
              modelSpanData:
                hasToolCalls && !processOutputStepTripwire
                  ? (modelSpan?.snapshot?.() ?? modelSpan?.exportSpan())
                  : undefined,
              stepSpanData,
              stepFinishPayload,
              // Carry step-finish through the iteration so the loop predicate can
              // stamp and emit the actual post-policy continuation decision.
              deferredStepFinishChunk: deferredStepFinishChunk ?? undefined,
              ...recordClocks(),
              ...(releasedToolResultIds.length ? { releasedToolResultIds } : {}),
              tracingTermination,
            };

            // 16. End step span only if there are NO tool calls
            // If there are tool calls, step span will be ended after tool execution
            // NOTE: We NEVER close the model span here - it stays open for the entire agent run
            // and is closed in map-final-output after the agentic loop completes
            // The deferred step-finish skips the processors, and the step's tool results can run on another
            // worker, so the processor spans under this step end with its model stream.
            if (effectiveOutputProcessors.length > 0 && registryEntry?.processorStates) {
              getToolResultRunner().endStreamProcessorSpans(registryEntry.processorStates, { stepScopedOnly: true });
            }
            if (!hasToolCalls || processOutputStepTripwire) {
              // Close the step span with usage/finish info
              const pendingPayload = modelSpanTracker?.getPendingStepFinishPayload() as any;
              if (pendingPayload) {
                // End step span using the pending payload
                const stepSpan = modelSpanTracker?.exportCurrentStep();
                if (stepSpan && observability) {
                  const rebuiltStepSpan = observability.rebuildSpan(stepSpan);
                  rebuiltStepSpan?.end({
                    ...agentLoopTermination({
                      stopCause: 'model_finished',
                      finishReason,
                      tripwire: stepTripwire,
                    }),
                    output: {
                      text: textDeltas.join(''),
                      toolCalls: [],
                    },
                    attributes: {
                      usage: extractUsageMetrics(
                        pendingPayload.output?.usage,
                        pendingPayload.metadata?.providerMetadata,
                      ),
                      finishReason: pendingPayload.stepResult?.reason,
                      isContinued: pendingPayload.stepResult?.isContinued,
                    },
                  });
                }
              }
            }

            // Success - return the output
            return output;
          } catch (error) {
            ownership?.throwIfLost();
            if (interruption.signal.aborted) return finishInterruptedRequest(error, modelEntry.config.modelId);
            // TripWire errors from processLLMRequest / processLLMResponse are
            // guardrail/cache processor decisions, not model failures. They
            // must not be retried or fall back to the next model.
            if (error instanceof TripWire) {
              throw error;
            }

            lastError = error instanceof Error ? error : new Error(String(error));
            modelRejectedBeforeStream = modelRequestRejected;

            // Confirmed aborts bypass all retry / fallback / processAPIError
            // handling — the user (or upstream caller) explicitly cancelled the
            // run and we must terminate immediately rather than burning more
            // attempts or paying for fallback model calls. Re-derive the signal
            // from the registry (the inner try-scoped `executionAbortSignal` is
            // out of scope here).
            const outerRegistryEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
            const selectedOuterAbortSignal = outerRegistryEntry?.abortSignal ?? abortSignal;
            const outerAbortSignal = ownership?.composeSignal(selectedOuterAbortSignal) ?? selectedOuterAbortSignal;

            // A run-level budget expiry (#21724) is a hard failure: no retry
            // on the same model, no fallback to the next one (the budget is
            // shared across the whole run, so another attempt would start
            // already-expired), and no clean-abort masking. Persist partial
            // output, then bail through the shared fatal error path.
            const totalTimeout = resolveTotalTimeoutAbort(outerAbortSignal, lastError);
            if (totalTimeout) {
              materializeStreamedMessages?.();
              return emitFatalErrorBail(totalTimeout, modelEntry.config.modelId);
            }

            const isAbort = outerAbortSignal?.aborted === true || lastError.name === 'AbortError';
            if (isAbort) {
              terminateAttemptSpans?.({ outcome: 'abort', stopReason: 'caller_cancelled' });
              // Return a clean output instead of throwing so the workflow
              // engine doesn't crash. Persist already-streamed partial output
              // first (#22593) — errors thrown after the stream loop (e.g. a
              // response processor rethrown at the processLLMResponse call)
              // land here without passing through the inner catch.
              materializeStreamedMessages?.();
              return {
                ...(await storeStepTranscript()),
                text: textDeltas.join(''),
                toolCalls: [],
                stepResult: {
                  reason: 'abort' as any,
                  warnings: [],
                  isContinued: false,
                },
                metadata: { modelId: modelEntry.config.modelId },
                state: typedInput.state,
                deferredStepFinishChunk: prepareDeferredStepFinishChunk({ reason: 'abort', isContinued: false }),
                ...recordClocks?.(),
              } satisfies DurableLLMStepOutput;
            }

            const modelId = modelEntry.config.modelId;
            failInference?.(lastError);
            logger?.error?.(`Error executing model ${modelId}, attempt ${attempt + 1}/${maxRetries + 1}`, {
              error: lastError,
              runId,
              modelIndex,
              attempt,
            });

            // Error processor retry for non-stream errors (e.g. provider
            // rejections that throw before the stream opens). Stream-level
            // errors are already handled in the inner catch above.
            const registryEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
            const canRetryError = maxProcessorRetries !== undefined && processorRetryCount < maxProcessorRetries;
            // The processor always runs so it can observe (and report) the terminal
            // failure; only the retry itself is gated by the budget. This matches the
            // non-durable loop path in loop/workflows/agentic-execution/llm-execution-step.ts.
            if (registryEntry?.errorProcessors?.length) {
              try {
                const runner = new ProcessorRunner({
                  lateSignalSink,
                  inputProcessors: registryEntry.inputProcessors ?? [],
                  outputProcessors: registryEntry.outputProcessors ?? [],
                  errorProcessors: registryEntry.errorProcessors,
                  logger: logger as any,
                  agentName: typedInput.agentName ?? typedInput.agentId,
                  agent: registryEntry?.agent,
                  processorStates: registryEntry.processorStates,
                });
                const { retry } = await runner.runProcessAPIError({
                  error: lastError,
                  messages: messageList.get.all.db(),
                  messageList,
                  messageId: currentMessageId,
                  rotateResponseMessageId,
                  stepNumber: inputData.stepIndex ?? 0,
                  steps: expandDurableSteps(previousSteps),
                  retryCount: processorRetryCount,
                  requestContext,
                  tracingContext,
                });
                ownership?.throwIfLost();
                if (retry && canRetryError) {
                  processorRetryCount++;
                  // Error processor retry should NOT consume a model retry attempt.
                  attempt--;
                  continue;
                }
              } catch (processorError) {
                ownership?.throwIfLost();
                logger?.debug?.(`processAPIError handler failed: ${processorError}`, { runId });
              }
            }

            // Nothing recovered an attachment download failure. Rather than failing the
            // turn (and every later turn that replays the same history), retry the last
            // model once with unavailable attachments replaced by a placeholder.
            if (
              attempt >= maxRetries &&
              modelIndex === modelList.length - 1 &&
              !skipUnavailableAttachments &&
              isDownloadAssetsError(lastError)
            ) {
              logger?.warn?.('Could not download an attachment; retrying without unavailable attachments', {
                runId,
                error: lastError.message,
              });
              skipUnavailableAttachments = true;
              attempt--;
              continue;
            }

            if (attempt >= maxRetries) {
              logger?.debug?.(`Exhausted retries for model ${modelId}, trying next model`, { runId });
              break;
            }

            const delayMs = Math.min(1000 * Math.pow(2, attempt), 10000);
            logger?.debug?.(`Retrying model ${modelId} after ${delayMs}ms`, { runId, attempt });
            await new Promise(resolve => setTimeout(resolve, delayMs));
          } finally {
            removeAttemptAbortListener?.();
          }
        } // end retry loop
      } // end model loop

      // All models exhausted (or the run-level budget expired) - emit error +
      // step-finish chunks and return a bail response.
      const fatalError =
        lastError ?? new Error('Exhausted all fallback models and reached the maximum number of retries.');

      // Materialize only the final attempt before serializing MessageList. Its
      // callback preserves partial parts and model metadata, then appends the
      // Mastra-only error part; recovered attempts never reach this branch.
      // Must run before emitFatalErrorBail, which serializes the list.
      terminalAttemptContext?.recordTerminalError(fatalError);

      return emitFatalErrorBail(fatalError, modelList.at(-1)?.config.modelId ?? 'unknown', {
        modelRejectedBeforeStream,
        failedAttemptUsage: lastAttemptUsage,
      });
    }),
  });
}
