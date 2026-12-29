import { z } from 'zod';
import { MastraFGAPermissions } from '../../../../auth/ee';
import { executeAdoptedBackgroundOperation } from '../../../../background-tasks/adoption';
import { sanitizeToolArguments } from '../../../../background-tasks/resolve-config';
import type { ToolBackgroundConfig } from '../../../../background-tasks/types';
import type { PubSub } from '../../../../events/pubsub';
import { STEP_MODEL_MESSAGES_KEY } from '../../../../loop/run-scope-keys';
import { approvalResumeSchema, toResumeJsonSchema } from '../../../../loop/shared/approval-schema';
import { takeDelegationFailure } from '../../../../loop/shared/delegation-outcome';
import { normalizeModelOutput } from '../../../../loop/shared/normalize-model-output';
import { readToolResultFromMessageList } from '../../../../loop/shared/read-tool-result';
import { dispatchBackgroundTool } from '../../../../loop/shared/steps/background-dispatch-core';
import {
  applyBackgroundToolExecution,
  applyBackgroundToolResult,
} from '../../../../loop/shared/steps/background-task-result-core';
import { executeToolCall } from '../../../../loop/shared/steps/execute-tool-core';
import { processAndEmitChunk } from '../../../../loop/shared/steps/process-chunk-core';
import {
  computeModelOutputProviderMetadata,
  readModelOutput,
  resolveModelOutputAfterToolResultProcessors,
  snapshotToolResult,
  hasToolResultProcessor,
  withAgentWorkflowToolMarker,
} from '../../../../loop/shared/steps/tool-result-commit-core';
import type { ToolResultCommitOutcome } from '../../../../loop/shared/steps/tool-result-commit-core';
import {
  ownToolCallSuspendData,
  resolveFrameworkSuspendedToolIdentity,
} from '../../../../loop/shared/suspended-tool-run-id';
import type { ResolvedSuspendedToolIdentity } from '../../../../loop/shared/suspended-tool-run-id';
import { TOOL_ABORT_NOTICE } from '../../../../loop/shared/tool-abort-grace';
import { takeEndRunAfterStep } from '../../../../loop/shared/tool-ended-run';
import { applyToolPayloadTransformToChunk } from '../../../../loop/shared/tool-payload-transform';
import { isMastraTimeoutError } from '../../../../loop/timeout';
import {
  INTERNAL_APPROVAL_KEYS,
  runBeforeApprovalChecks,
} from '../../../../loop/workflows/agentic-execution/tool-approval-verdict';
import { formatToolNotFoundMessage } from '../../../../loop/workflows/errors';
import type { Mastra } from '../../../../mastra';
import type { MastraMemory } from '../../../../memory/memory';
import type { MemoryConfig } from '../../../../memory/types';
import { EntityType, SpanType, createObservabilityContext } from '../../../../observability';
import type {
  AIModelGenerationSpan,
  ExportedSpan,
  ObservabilityContext,
  SpanTermination,
} from '../../../../observability';
import { compactStopReasonContext } from '../../../../observability/outcome-schema';
import { extractUsageMetrics, isUsageIncomplete, subtractReportedUsage } from '../../../../observability/usage';
import type { ProcessorState } from '../../../../processors';
import { BACKGROUND_WORK_CONTEXT } from '../../../../processors/background-work-signals';
import { isProcessorWorkflow } from '../../../../processors/is-processor-workflow';
import { ProcessorRunner } from '../../../../processors/runner';
import { RequestContext } from '../../../../request-context';
import { persistProcessorDataChunk } from '../../../../stream/base/output';
import { formatInvalidToolArgsMessage } from '../../../../stream/tool-call-args';
import type { ChunkType } from '../../../../stream/types';
import { ChunkFrom } from '../../../../stream/types';
import {
  getTransformedToolPayload,
  hasTransformedToolPayload,
  withToolPayloadTransformProviderMetadata,
} from '../../../../tools/payload-transform';
import { findProviderToolByName } from '../../../../tools/provider-tool-utils';
import { ToolStream } from '../../../../tools/stream';
import { hasToolInputIssue, TOOL_CALL_PROVIDER_METADATA } from '../../../../tools/tool-input-issue';
import { getToolTitle } from '../../../../tools/tool-title';
import {
  getModelFacingValidationError,
  resolveToolOutputValidationSchema,
  validateToolOutput,
} from '../../../../tools/validation';
import type { ModelFacingValidationError } from '../../../../tools/validation';
import { PUBSUB_SYMBOL } from '../../../../workflows/constants';
import type { SuspendOptions } from '../../../../workflows/step';
import { defineLazyWriter } from '../../../../workflows/utils';
import { createStep } from '../../../../workflows/workflow';
import { stopGoalActivity } from '../../../goal';
import type { MessageList } from '../../../message-list';
import type { MastraDBMessage } from '../../../message-list/state/types';
import { runHookEventId, runHookUsage } from '../../../run-hooks';
import { startRunStep } from '../../../run-lease-fence';
import type { SaveQueueManager } from '../../../save-queue';
import {
  CAPTURE_DURABLE_TOOL_REQUEST_CONTEXT,
  intersectDurableRunScopeGrants,
  narrowDurableRunScopeGrant,
  restoreRunAgentScopes,
} from '../../../scopes';
import { resolveDeclineReason } from '../../../tool-approval';
import { TripWire } from '../../../trip-wire';
import { ensureRemoteAbortListener, readRunDeadline } from '../../abort-transport';
import { DurableStepIds } from '../../constants';
import {
  assertExecutionNotSuperseded,
  assertExecutionNotSupersededInStorage,
  assertExecutionOwned,
  getExecutionClaim,
  getExecutionOwnershipGuard,
  isExecutionFenceError,
  runFencedToClaim,
} from '../../execution-fence';
import type { ExecutionOwnershipGuard } from '../../execution-ownership-guard';
import { authorizeDurableMemory, getDurableMemoryAuthorizationChecks } from '../../memory-fga';
import {
  clearResumeInFlight,
  DURABLE_CONTEXT_SEGMENT_KEY,
  getLiveRunRequestContext,
  getRunRegistryEntry,
  getStepSegment,
  globalRunRegistry,
  markRunActive,
} from '../../run-registry';
import {
  claimSegmentEnd,
  liveSegmentSpan,
  segmentAutoResume,
  segmentOwnsStep,
  segmentSpanData,
} from '../../segment-spans';
import { emitSuspendedEvent, emitChunkEvent } from '../../stream-adapter';
import {
  ON_SUSPEND_HOOKS_TOPIC,
  PUBLISH_AFTER_SAVE_KEY,
  capturedPublishes,
  capturingPubSub,
} from '../../suspension-publishes';
import type { CapturedPublish } from '../../suspension-publishes';
import type {
  DurableToolCallInput,
  DurableToolCallOutput,
  DurableLLMStepOutput,
  SerializableDurableOptions,
  AgentSuspendedEventData,
  DurableAgenticWorkflowInput,
  RunRegistryEntry,
} from '../../types';
import { leavesOutputProcessorsToCaller } from '../../utils/call-output-processors';
import { applyCarriedProcessorState } from '../../utils/carried-processor-state';
import { fireCapturedSuspendHooks, fireDurableRunHooks, withRunUsage } from '../../utils/fire-run-hooks';
import type { CapturedSuspendHooks } from '../../utils/fire-run-hooks';
import {
  hasRunEndedInStorage,
  isRunParkedInStorage,
  pipelineRequestContext,
  resolveOutputPipeline,
} from '../../utils/output-pipeline';
import type { DurableOutputPipeline } from '../../utils/output-pipeline';
import {
  rebuildRunToolsFromMastra,
  rebuildToolsForSegment,
  resolveTool,
  restoreRequestContext,
  restoreWorkerApprovalPolicy,
  toolRequiresApproval,
} from '../../utils/resolve-runtime';
import { createRunMessageList } from '../../utils/run-message-list';
import { serializeError } from '../../utils/serialize-state';
import {
  CompletionOutcome,
  hasRunEnded,
  recordBackgroundResult,
  trackCompletionPublish,
} from '../shared/background-results';
import { calculateAccumulatedUsage, carriedSpanClocks } from '../shared/iteration-state';
import { readMessageListState } from '../shared/message-list-state';
import { loadRunConstants } from '../shared/run-constants';
import { responseRecordSchema } from '../shared/schemas';
import type { AccumulatedUsage, BaseIterationState } from '../shared/schemas';

/**
 * Input schema for the durable tool call step.
 * Each tool call flows through this schema when using .foreach()
 */
const durableToolCallInputSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  scopeGrant: z.object({ version: z.literal(1), scopes: z.array(z.string()) }).optional(),
  args: z.record(z.string(), z.any()).optional(),
  argsParseError: z.string().optional(),
  providerMetadata: z.record(z.string(), z.any()).optional(),
  providerExecuted: z.boolean().optional(),
  output: z.any().optional(),
  activeTools: z.array(z.string()).nullable().optional(),
  offered: z.boolean().optional(),
  // Stamps from the step's *effective* tool set so the durable foreach
  // concurrency gate can see approval/suspension capability that the run-start
  // `toolsMetadata` lacks (e.g. tools added by input processors, issue #24377).
  requireApproval: z.boolean().optional(),
  hasSuspendSchema: z.boolean().optional(),
  // Exported MODEL_STEP span so the TOOL_CALL nests under the LLM call
  stepSpanData: z.any().optional(),
  // First-chunk clock of the step that produced this call, for ending spans on suspend
  completionStartTime: z.coerce.date().optional(),
  // Time to first token of the same step, used the same way
  timeToFirstTokenMs: z.number().optional(),
  // Model usage of the step that produced this call, reported on its suspension chunk
  stepUsage: z.any().optional(),
  // Other tool calls of the step run at the same time, so a suspension reports no model usage
  sideBySide: z.boolean().optional(),
  // The model that answered the step that produced this call, and the cost its provider reported
  response: responseRecordSchema.optional(),
});

/**
 * Output schema for the durable tool call step.
 *
 * NOTE on field declarations: nothing strips undeclared fields today — both
 * loop builders run with `validateInputs: false` and the workflows engine has
 * no output-side validation — so undeclared fields still cross step
 * boundaries at runtime. Every field the step emits is declared anyway for
 * type/schema honesty and so the contract survives if validation is ever
 * (re-)enabled (e.g. by the Phase 2 evented port, which may use different
 * validation defaults). If validation is enabled, an undeclared field would
 * be silently stripped at the boundary — declare new output fields here.
 */
const serializedErrorSchema = z.object({
  name: z.string(),
  message: z.string(),
  stack: z.string().optional(),
  __mastraSpanErrorOrigin: z
    .object({
      traceId: z.string(),
      spanId: z.string(),
      occurrenceId: z.string(),
      attemptId: z.string().optional(),
    })
    .optional(),
});

const durableToolCallOutputSchema = durableToolCallInputSchema.extend({
  result: z.any().optional(),
  // This call wrote a tripwire part to the run's produced thread stream (set by withExecutionFence)
  threadTripwire: z.boolean().optional(),
  modelOutputComputed: z.boolean().optional(),
  mappingError: serializedErrorSchema.optional(),
  // Set when execution was interrupted by request abort (not a tool error); no result/error
  // so the mapping step leaves the call incomplete.
  // Mirrors the non-durable tool-call output schema.
  aborted: z.boolean().optional(),
  // Set when a processToolResult processor blocked the result via tripwire; no result
  // crosses the boundary and the mapping step leaves the call incomplete.
  resultBlocked: z.boolean().optional(),
  // Set when an output processor dropped the tool-result chunk. The model still
  // gets the result; callbacks must not report a result the stream never emitted.
  resultHidden: z.boolean().optional(),
  // The result as the stream emitted it, when an output processor changed it.
  emittedResult: z.object({ value: z.unknown() }).optional(),
  // Set when the stream may not show the result as recorded: an output processor dropped the result of a call
  // beforeApproval rejected, or may rewrite an awaited background task's result. Callbacks still report the
  // recorded result, as they do on main; run hooks leave it out.
  hiddenFromRunHooks: z.boolean().optional(),
  tripwire: z
    .object({
      reason: z.string(),
      retry: z.boolean().optional(),
      metadata: z.unknown().optional(),
      processorId: z.string().optional(),
    })
    .optional(),
  error: serializedErrorSchema.optional(),
  // Approval decision for a `requireApproval` tool; a declined call carries its
  // `output-denied` marker across the boundary in this field.
  approval: z
    .object({
      id: z.string(),
      approved: z.boolean(),
      reason: z.string().optional(),
    })
    .optional(),
  // Non-transient data-* chunks emitted by output processors via writer.custom()
  // during this tool call. The tool-call step's messageList is a local copy whose
  // mutations don't cross the step boundary, so these are carried on the output
  // record and persisted into the authoritative messageList by the mapping step
  // (#19375 parity port).
  processorDataParts: z
    .array(
      z.object({
        type: z.string(),
        data: z.any().optional(),
        id: z.string().optional(),
        messageId: z.string().optional(),
      }),
    )
    .optional(),
  // Payload-transform metadata captured from the emitted tool-result/tool-error
  // chunk (L18b): merged into providerMetadata by the mapping step before
  // commitToolResult so transcript/display targets apply on recall.
  transformMetadata: z.record(z.string(), z.any()).optional(),
  // Set when a delegation onDelegationComplete hook called ctx.bail() during
  // this tool call. Carried on the step output (not requestContext) because
  // the evented engine rehydrates a fresh RequestContext per step, so the
  // wrapper's by-reference flag write never reaches the mapping step there.
  delegationBailed: z.boolean().optional(),
  // Why that delegation failed, carried the same way for the root spans' outcome.
  tracingDelegationFailure: z.custom<SpanTermination>().optional(),
  // Set when the total deadline aborted this tool call. Carried on the step
  // output so a later step on another worker, which may never have received
  // the abort request, still ends the run as the deadline.
  deadlineTimeout: z.object({ timeoutType: z.literal('total'), timeoutMs: z.number() }).optional(),
  // Set when abort() stopped this tool call; carried for the same reason.
  runAborted: z.boolean().optional(),
  // Set when a tool ended the run after this step (a channel reply marked final); carried for the
  // same reason as `delegationBailed`.
  endsRun: z.boolean().optional(),
});

/**
 * Marks a tool call the run was stopped during, however the tool settled: the total deadline or
 * abort(). The next step may run on a worker that never received the abort request, so the mark
 * travels on the step output. An abort only this execution saw (lost ownership) is not the run's.
 */
function runStopOf(
  signal: AbortSignal | undefined,
  runSignal: AbortSignal | undefined,
): { deadlineTimeout?: DurableToolDeadlineTimeout; runAborted?: true } {
  if (!signal?.aborted || !runSignal?.aborted) return {};
  const reason: unknown = runSignal.reason;
  if (isMastraTimeoutError(reason)) {
    return reason.timeoutType === 'total'
      ? { deadlineTimeout: { timeoutType: 'total', timeoutMs: reason.timeoutMs } }
      : {};
  }
  return { runAborted: true };
}

type DurableToolDeadlineTimeout = { timeoutType: 'total'; timeoutMs: number };

/**
 * What stops a tool step waiting for a rebuild another step started: its workflow run or its agent run
 * stopping, or the loss of its claim. The rebuild itself goes on for the steps still waiting.
 */
function rebuildStopSignal(
  workflowSignal: AbortSignal | undefined,
  runSignal: AbortSignal | undefined,
  ownership: ExecutionOwnershipGuard | undefined,
): AbortSignal | undefined {
  const signals = [workflowSignal, runSignal].filter((signal): signal is AbortSignal => signal !== undefined);
  const stopped = signals.length > 0 ? AbortSignal.any(signals) : undefined;
  return ownership ? ownership.composeSignal(stopped) : stopped;
}

/** Resolves once `work` settles or `signal` aborts, whichever is first. `work` must not reject. */
async function untilSettledOrAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return work;
  if (signal.aborted) return;
  let onAbort!: () => void;
  const aborted = new Promise<void>(resolve => {
    onAbort = resolve;
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Make this process hear the run's abort requests, as every step does before it runs the tool. A failed
 * subscription is retried by the next step, as there. Unlike that call, this one also arms a placeholder
 * or a missing entry: on a server new to the run that is all the entry is while the step waits.
 */
async function listenForRunAbort(
  pubsub: PubSub,
  runId: string,
  mastra: Mastra | undefined,
  requestContext: RequestContext,
  logger: { warn?: (...args: any[]) => void } | undefined,
): Promise<void> {
  const entry = getRunRegistryEntry(runId, mastra);
  // A signal with no controller behind it is wired to its owner; arming would replace it.
  if (entry?.abortSignal && !entry.abortController) return;
  try {
    await ensureRemoteAbortListener(pubsub, runId, mastra, readRunDeadline(requestContext));
  } catch (error) {
    logger?.warn?.('Failed to subscribe to cross-process abort requests', {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Flush messages to memory before suspending.
 * Mirrors the base Agent's flushMessagesBeforeSuspension() to ensure
 * the thread exists and all pending messages are persisted.
 *
 * Skips entirely when memoryConfig.readOnly is set, mirroring the readOnly
 * guard on the durable finish path — a readOnly run shouldn't get a thread
 * created or messages written just because it happened to suspend mid-run.
 */
async function flushMessagesBeforeSuspension({
  saveQueueManager,
  messageList,
  memory,
  threadId,
  resourceId,
  memoryConfig,
  threadExists,
  onThreadCreated,
  beforePersist,
}: {
  saveQueueManager?: SaveQueueManager;
  messageList?: MessageList;
  memory?: MastraMemory;
  threadId?: string;
  resourceId?: string;
  memoryConfig?: MemoryConfig;
  threadExists?: boolean;
  onThreadCreated?: () => void;
  beforePersist?: () => Promise<void>;
}): Promise<boolean> {
  if (!saveQueueManager || !messageList || !threadId || memoryConfig?.readOnly) {
    return true;
  }

  try {
    // Ensure thread exists before flushing messages
    if (memory && !threadExists && resourceId) {
      const thread = await memory.getThreadById?.({ threadId });
      if (!thread) {
        await memory.createThread?.({
          threadId,
          resourceId,
          memoryConfig,
        });
      }
      onThreadCreated?.();
    }

    // Flush all pending messages immediately
    await saveQueueManager.flushMessages(messageList, threadId, memoryConfig, { beforePersist, throwOnError: true });
    return true;
  } catch (error) {
    // A superseded execution must not suspend the run it no longer owns.
    if (isExecutionFenceError(error)) throw error;
    // Otherwise don't throw — suspension should proceed even if flush fails
    return false;
  }
}

/** Thrown from a save's `beforePersist` to skip saving a tool call message that could not be checked. */
class UnverifiedToolCallMessageError extends Error {
  constructor() {
    super('Skipped saving a tool call message that could not be checked against storage');
    this.name = 'UnverifiedToolCallMessageError';
  }
}

/**
 * Context for output processors on a tool result. A live context is reused only for the execution that
 * owns it. A context rebuilt from the run snapshot is returned as before; whether a rebuilt entry can
 * outlive a resume by another caller is tracked in COR-1660.
 */
function toolResultRequestContext(
  registryEntry: RunRegistryEntry | undefined,
  runId: string,
  stepRequestContext: RequestContext | undefined,
) {
  if (registryEntry?.requestContextRebuilt) return registryEntry.requestContext;
  return getLiveRunRequestContext(registryEntry, runId, stepRequestContext) ?? stepRequestContext;
}

/** What the stream reports for a background task result its output processors failed on. */
export const BACKGROUND_RESULT_PROCESSOR_FAILURE = 'An output processor failed on this background task result';

/** What the stream reports for a background task result still being processed when the run finished. */
export const BACKGROUND_RESULT_STILL_PROCESSING =
  'This background task result was still being processed when the run finished; it is saved';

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
 * Run a chunk plain passes through the output processors (tool results and
 * errors, tool output, data a processToolResult hook writes) through the run's output processor
 * pipeline and emit it (or a tripwire when blocked) via pubsub. Returns the
 * processed chunk, or `null` if a processor blocked it. `onEmit` sees every
 * chunk emitted, including parts a processor stashed for reprocessing.
 *
 * Thin glue over the shared per-chunk pipeline core; mirrors the regular
 * agent's `processAndEnqueueChunk` in llm-mapping-step.ts.
 */
async function processChunkThroughOutputProcessors(
  chunk: ChunkType,
  registryEntry: RunRegistryEntry | undefined,
  stepRequestContext: RequestContext | undefined,
  pubsub: PubSub | undefined,
  runId: string,
  agentName: string,
  logger: any,
  messageList?: MessageList,
  observabilityContext?: ObservabilityContext,
  collectDataPart?: (part: { type: string; data?: unknown; messageId?: string }) => void,
  onEmit?: (chunk: ChunkType, savable: boolean) => void,
): Promise<ChunkType | null> {
  const runner =
    registryEntry?.outputProcessors?.length && registryEntry.processorStates
      ? new ProcessorRunner({
          inputProcessors: [],
          outputProcessors: registryEntry.outputProcessors,
          logger,
          agentName,
          agent: registryEntry.agent,
          processorStates: registryEntry.processorStates,
          readOnlyDurableState: true,
        })
      : undefined;
  // Processors known to apply but without their states (entry evicted) run only on the reader's
  // copy, so the emitted chunk is unprocessed and must not be saved: a processor may redact it.
  const savable = !!runner || !registryEntry?.outputProcessors?.length;

  return processAndEmitChunk(chunk, {
    runner,
    processorStates: registryEntry?.processorStates as Map<string, ProcessorState> | undefined,
    observabilityContext,
    requestContext: toolResultRequestContext(registryEntry, runId, stepRequestContext),
    messageList,
    streamWriter: pubsub
      ? {
          custom: async (
            data: { type: string; data?: unknown; transient?: boolean },
            writerOptions?: { messageId?: string },
          ) => {
            // Collect non-transient data-* chunks for persistence by the
            // mapping step (#19375 parity port); transient chunks stay
            // stream-only.
            if (data.type.startsWith('data-') && !data.transient) {
              collectDataPart?.({ type: data.type, data: data.data, messageId: writerOptions?.messageId });
            }
            try {
              // Marked processed: plain enqueues what processOutputStream writes past the output processors.
              await emitChunkEvent(pubsub, runId, data as ChunkType, true);
            } catch (error) {
              throw new DurableChunkPublishError(error);
            }
          },
        }
      : undefined,
    emitChunk: async c => {
      if (pubsub) {
        // Mark chunks the processors ran on so the stream consumer doesn't run
        // them again, and chunks of a run whose processor list is empty here, which
        // are final as they are. Only when this process could not learn the list does
        // the chunk go out unmarked for the consumer to process.
        const final = !!runner || registryEntry?.outputProcessors?.length === 0;
        try {
          await emitChunkEvent(pubsub, runId, c, final || undefined);
        } catch (error) {
          throw new DurableChunkPublishError(error);
        }
      }
      onEmit?.(c, savable);
    },
    onProcessorError: error => {
      // Publication failures keep the callers' non-fatal emission path.
      if (error instanceof DurableChunkPublishError) {
        throw error.cause;
      }
      throw new DurableOutputProcessorError(error);
    },
    // The finish chunk that normally ends stream-processor spans never reaches
    // this pipeline, so end the spans opened for this chunk here.
    endSpansAfterProcessing: true,
  });
}

/**
 * The run's `autoResumeSuspendedTools` for its current segment, persisted with each suspension: a resume can override
 * the value the run started with, and a later resume in another process that leaves the option out reads the latest
 * one back from the snapshot. The resume carries its value on the segment's request context, which reaches a step on
 * any worker; this process's registry entry stands in when user code cleared it. (#30190)
 */
function runAutoResumeSuspendPayload(
  carried: boolean | undefined,
  registryEntry: Pick<RunRegistryEntry, 'autoResumeSuspendedTools'> | undefined,
  startOptions: Pick<SerializableDurableOptions, 'autoResumeSuspendedTools'> | undefined,
): { __autoResumeSuspendedTools?: boolean } {
  const value = carried ?? registryEntry?.autoResumeSuspendedTools ?? startOptions?.autoResumeSuspendedTools;
  return value === undefined ? {} : { __autoResumeSuspendedTools: value };
}

/**
 * Create a durable tool call step.
 *
 * This step mirrors the base Agent's createToolCallStep pattern:
 * 1. Resolves the tool from the run registry or Mastra
 * 2. Checks if approval is required (global or per-tool)
 * 3. If approval required, emits suspended event, persists messages, and suspends
 * 4. Executes the tool with a suspend callback for in-execution suspension
 * 5. Emits tool-result or tool-error chunks via PubSub
 * 6. Returns the result or error
 *
 * Tool suspension is handled via workflow suspend/resume mechanism:
 * - Tool approval: step suspends with approval payload
 * - In-execution suspension: tool calls suspend() callback, step suspends with suspension payload
 * - Message persistence: messages are flushed before any suspension
 *
 * Deliberate divergence from the main loop: main cannot pause its
 * request-scoped loop, so pending client tools ride the finish payload for
 * browser-side handling and results come back on a follow-up request (#21688
 * family). Durable has first-class suspension — the whole workflow parks at
 * this step and resumes with the decision/result — so none of main's
 * pending-tool plumbing applies here.
 */
/**
 * @param options.publishSuspensionAfterSave - The step runs on the native evented engine, which saves a
 * suspension after this step returns and possibly in another process. Suspension events are then captured in the
 * suspend payload for the worker that saves it to publish, instead of waiting on this process's run registry.
 */
export function createDurableToolCallStep(options?: { publishSuspensionAfterSave?: boolean }) {
  return createStep({
    id: DurableStepIds.TOOL_CALL,
    inputSchema: durableToolCallInputSchema,
    outputSchema: durableToolCallOutputSchema,
    execute: async params => {
      const {
        inputData,
        mastra,
        suspend,
        resumeData: workflowResumeData,
        requestContext: stepRequestContext,
        actor,
        getInitData,
        getStepResultAsync,
      } = params;

      const ownership = getExecutionOwnershipGuard(params);

      // Access pubsub via symbol
      const pubsub = (params as any)[PUBSUB_SYMBOL] as PubSub | undefined;

      // Calls of runs started by earlier versions, and Inngest's, carry the model step's span. The results
      // don't pass it or its id on: nothing after this step reads them.
      const { stepSpanData: carriedStepSpanData, stepSpanId, ...typedInput } = inputData as DurableToolCallInput;
      const { toolCallId, toolName, args: rawArgs, providerExecuted, output, activeTools, offered } = typedInput;
      let llmOutputRead: Promise<DurableLLMStepOutput | null | undefined> | undefined;
      const readLLMOutput = () =>
        (llmOutputRead ??= Promise.resolve(getStepResultAsync?.<DurableLLMStepOutput>(DurableStepIds.LLM_EXECUTION)));
      /**
       * The exported MODEL_STEP span of the step that made this call. The process that ran that step
       * kept it; any other process reads it from the step's stored result.
       */
      const readStepSpanData = async (): Promise<ExportedSpan<SpanType.MODEL_STEP> | undefined> => {
        if (carriedStepSpanData) return carriedStepSpanData as ExportedSpan<SpanType.MODEL_STEP>;
        const kept = getRunRegistryEntry(runId, mastra as Mastra | undefined)?.openStepSpanData;
        if (kept && kept.id === stepSpanId) return kept;
        const llmOutput = await readLLMOutput().catch(() => undefined);
        return llmOutput?.stepSpanData as ExportedSpan<SpanType.MODEL_STEP> | undefined;
      };
      const suspendData = ownToolCallSuspendData(params.suspendData, toolCallId);
      // A replay receives the original foreach input, not the tool's effective grant when it parked.
      const checkpointScopeGrant = suspendData
        ? intersectDurableRunScopeGrants(typedInput.scopeGrant, (suspendData as { scopeGrant?: unknown }).scopeGrant)
        : typedInput.scopeGrant;
      // Get context from init data (the parent workflow input)
      const initData = getInitData<{
        runId: string;
        agentId: string;
        agentVersionId?: string;
        options: SerializableDurableOptions;
        state: {
          threadId?: string;
          resourceId?: string;
          memoryConfig?: MemoryConfig;
          threadExists?: boolean;
        };
        requestContextEntries?: Record<string, unknown>;
        agentSpanData?: unknown;
        modelSpanData?: unknown;
        completionStartTime?: Date | string;
        timeToFirstTokenMs?: number;
        accumulatedUsage: AccumulatedUsage;
        generationReportedUsage?: AccumulatedUsage;
        generationReportedSteps?: number;
        reportedCosts?: BaseIterationState['reportedCosts'];
        iterationCount?: number;
      }>();

      const { runId, options: agentOptions, state } = initData;
      // A failure that ends the run takes the run's usage, this step's model call included, to `onError`. No
      // onStepFinish reported the call.
      const endingRun = (error: Error) =>
        withRunUsage(error, {
          totalUsage:
            initData.accumulatedUsage &&
            runHookUsage(calculateAccumulatedUsage(initData.accumulatedUsage, typedInput.stepUsage)),
          usage: typedInput.stepUsage && runHookUsage(typedInput.stepUsage),
        });
      const runSpans = { ...initData, agentSpanData: (await loadRunConstants(params, initData)).agentSpanData };
      const liveContext = getLiveRunRequestContext(
        getRunRegistryEntry(params.runId, mastra as Mastra | undefined),
        params.runId,
        stepRequestContext,
      );
      const requestContext = liveContext ?? stepRequestContext ?? new RequestContext();
      // A nested evented step keeps its own context. Only its verified grant is shared with the owning run.
      const liveScopeContext = getLiveRunRequestContext(
        getRunRegistryEntry(runId, mastra as Mastra | undefined),
        runId,
        stepRequestContext,
      );
      const scopeGrant = liveScopeContext
        ? narrowDurableRunScopeGrant(checkpointScopeGrant, liveScopeContext)
        : checkpointScopeGrant;
      restoreRunAgentScopes(requestContext, scopeGrant, Boolean(liveContext));
      let toolRequestContext = requestContext;
      const effectiveScopeGrant = () => narrowDurableRunScopeGrant(scopeGrant, toolRequestContext);

      // Extract resumeData from tool call arguments (autoResumeSuspendedTools path)
      // When the LLM auto-resumes a suspended tool, it injects `resumeData` into the
      // tool call arguments. We extract it here to skip re-suspending for approval.
      // Mirrors the regular agent's tool-call-step.ts logic.
      let resumeDataFromArgs: any = undefined;
      let args: any = rawArgs;
      if (typeof rawArgs === 'object' && rawArgs !== null) {
        const { resumeData: resumeDataFromInput, ...argsFromInput } = rawArgs as Record<string, any>;
        args = argsFromInput;
        resumeDataFromArgs = resumeDataFromInput;
      }
      // Non-transient data-* chunks emitted by output processors or tools via
      // writer.custom() during this tool call. This step's messageList is a
      // local copy whose mutations don't cross the step boundary, so parts are
      // collected here and carried on the output record for the mapping step
      // to persist into the authoritative messageList (#19375 parity port).
      const processorDataParts: Array<{ type: string; data?: unknown; id?: string; messageId?: string }> = [];
      const collectProcessorDataPart = (part: { type: string; data?: unknown; id?: string; messageId?: string }) => {
        ownership?.throwIfLost();
        processorDataParts.push(part);
      };

      const resumeData = resumeDataFromArgs ?? workflowResumeData;
      // Approval decisions are read from the serialized resume payload — never
      // from live in-memory policy objects. Main's #20487 bug (a live
      // `requireToolApproval` policy that didn't survive serialization let
      // declined tools execute) cannot occur here by construction.
      const approvalDecision =
        workflowResumeData != null &&
        typeof workflowResumeData === 'object' &&
        typeof (workflowResumeData as Record<string, unknown>).approved === 'boolean'
          ? (workflowResumeData as { approved: boolean; reason?: string })
          : undefined;

      const logger = (mastra as any)?.getLogger?.();

      // End the open MODEL_STEP + MODEL_GENERATION + AGENT_RUN as `suspended` before
      // pausing — stores persist only span-end events, so an un-ended root is dropped if
      // the run is never resumed. On resume a fresh root is opened (see DurableAgent.resume).
      const endSpansAsSuspended = async (info: { toolCallId?: string; toolName?: string; reason?: string }) => {
        try {
          const obs = (mastra as Mastra | undefined)?.observability?.getSelectedInstance({ requestContext });
          if (!obs) return;
          const output = {
            status: 'suspended' as const,
            reason: info.reason,
            toolName: info.toolName,
            toolCallId: info.toolCallId,
          };
          // The pair this execution reports under: the run's first, or the one a resume or
          // recovery carried on the request context.
          const reg = getRunRegistryEntry(runId, mastra as Mastra | undefined);
          const segment = segmentSpanData(requestContext, runId, runSpans, reg);
          if (typedInput.sideBySide && !segment.carried) {
            const claimed = await claimSegmentEnd({
              mastra: mastra as Mastra,
              requestContext,
              runId,
              iterationCount: initData.iterationCount,
              outcome: 'suspend',
            });
            // Without a claim, a run this execution no longer owns has failed, which ended its spans.
            const owned =
              claimed ??
              (await assertOwned().then(
                () => true,
                error => !isExecutionFenceError(error),
              ));
            if (!owned) return;
          }
          const { agentSpanData, modelSpanData } = segment;
          // Rebuilt spans come from the run-start snapshot, so end them with the clocks
          // their segment captured: the loop state's (or this step's, on the first
          // iteration) for the originals.
          const attributes = carriedSpanClocks(
            reg,
            initData.completionStartTime
              ? { completionStartTime: initData.completionStartTime, timeToFirstTokenMs: initData.timeToFirstTokenMs }
              : {
                  completionStartTime: typedInput.completionStartTime,
                  timeToFirstTokenMs: typedInput.timeToFirstTokenMs,
                },
            segment.carried,
          );
          // This segment made the suspended step's model call only when it owns the step; a later
          // suspension of the same step, after a resume, made none. The generation records the
          // run total so far less what earlier suspensions recorded, like the regular agent.
          // Tool calls that run side by side can each suspend here, so none of them records it.
          // A total the provider left partly unknown is not recorded either: its known detail
          // counts would be reported without the total they are part of.
          const stepSpanData = await readStepSpanData();
          const ownsStep = !!stepSpanData && segmentOwnsStep(segment, stepSpanData);
          const reported = initData.generationReportedUsage;
          const total = calculateAccumulatedUsage(initData.accumulatedUsage, typedInput.stepUsage);
          const usage =
            reported && ownsStep && !typedInput.sideBySide && !isUsageIncomplete(total)
              ? subtractReportedUsage(total, reported)
              : undefined;
          if (stepSpanData && ownsStep) {
            (liveSegmentSpan(stepSpanData, reg?.openStepSpan) ?? obs.rebuildSpan(stepSpanData))?.end({
              output,
              ...(reported ? { attributes: { usage: extractUsageMetrics(typedInput.stepUsage) } } : {}),
              outcome: 'suspend',
              stopReason: info.reason === 'approval' ? 'approval_required' : null,
              stopReasonContext:
                info.reason === 'approval'
                  ? compactStopReasonContext('approval_required', {
                      toolCallId: info.toolCallId,
                      toolName: info.toolName,
                    })
                  : null,
            });
          }
          const agentSpan = agentSpanData && obs.rebuildSpan(agentSpanData);
          if (modelSpanData) {
            const end = {
              output,
              attributes,
              outcome: 'suspend' as const,
              stopReason: info.reason === 'approval' ? ('approval_required' as const) : null,
              stopReasonContext:
                info.reason === 'approval'
                  ? compactStopReasonContext('approval_required', {
                      toolCallId: info.toolCallId,
                      toolName: info.toolName,
                    })
                  : null,
            };
            const modelSpan = obs.rebuildSpan(modelSpanData) as AIModelGenerationSpan | undefined;
            // A hidden generation reports its usage on its parent; a rebuilt one has no live parent.
            if (modelSpan?.isInternal) modelSpan.parent ??= agentSpan;
            if (usage) {
              // As at the end of the run: the model that answered, and the cost its provider reported.
              const servedBy = typedInput.response?.servedBy;
              const servedName = servedBy && `llm: '${servedBy.modelId}'`;
              if (servedName && modelSpan && modelSpan.name !== servedName) modelSpan.update({ name: servedName });
              const costs = initData.reportedCosts?.slice(initData.generationReportedSteps ?? 0) ?? [];
              modelSpan?.createTracker()?.endGeneration({
                ...end,
                attributes: {
                  ...attributes,
                  ...(servedBy ? { model: servedBy.modelId, provider: servedBy.provider } : {}),
                },
                usage,
                stepProviderMetadata: [...costs, typedInput.response?.reportedCost].map(cost => cost ?? undefined),
              });
            } else modelSpan?.end(end);
          }
          agentSpan?.end({
            output,
            attributes,
            outcome: 'suspend',
            stopReason: info.reason === 'approval' ? 'approval_required' : null,
            stopReasonContext:
              info.reason === 'approval'
                ? compactStopReasonContext('approval_required', {
                    toolCallId: info.toolCallId,
                    toolName: info.toolName,
                  })
                : null,
          });
        } catch (error) {
          // Span bookkeeping must never break suspension.
          logger?.warn?.(`[DurableAgent] Failed to end spans on suspend: ${error}`);
        }
      };

      // Provider-executed tools are handled entirely by the stream path
      // (tool-call and tool-result chunks in llm-execution.ts), so skip client
      // execution — mirrors the non-durable tool-call step. When the provider
      // already delivered the output in the same stream, thread it through as
      // the result; a deferred result (e.g. Anthropic web_search resolving in
      // a later stream) must not fall through to client execution, which would
      // try to run the provider tool client-side and fail with
      // ToolNotFoundError. The deferred result is patched into the messageList
      // by llm-execution's tool-result handling when it arrives in a later
      // stream (#14282 parity port).
      if (providerExecuted) {
        return {
          ...typedInput,
          ...(output !== undefined ? { result: output } : {}),
        };
      }

      // 1. Resolve the tool from global registry first, then by provider-tool
      // model-facing name (e.g. `web_search` resolves to `webSearch` when the
      // provider tool advertises the snake-case name), then by id, then fall
      // back to the Mastra-wide tool registry (exact name, provider-tool
      // name, then by id). Mirrors the non-durable tool-call step.
      let registryEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
      // A call that passed its own outputProcessors holds them only in the process that prepared the run.
      // Anywhere else this step runs no output processors, not even the agent's own, which the call
      // replaced, and publishes every chunk unmarked, so the starting process's reader applies them.
      const leavesOutputToCaller = leavesOutputProcessorsToCaller(agentOptions, registryEntry, requestContext, runId);
      /** The mark for chunks that are final where they are produced, unless the reader still processes them. */
      const finalMark = leavesOutputToCaller ? undefined : true;
      /** The entry whose output processors this step runs; none when they are left to the caller's reader. */
      const outputEntry = () => (leavesOutputToCaller ? undefined : registryEntry);
      const registryModel = registryEntry?.model as { __metadataOnly?: boolean } | undefined;
      const hasAuthoritativeToolSnapshot =
        !!registryEntry &&
        registryEntry.isPlaceholder !== true &&
        !!registryModel &&
        registryModel.__metadataOnly !== true &&
        (registryEntry.baseTools !== undefined || registryEntry.tools !== undefined);
      const observability = (mastra as Mastra | undefined)?.observability?.getSelectedInstance({ requestContext });

      // Tracing context for per-chunk PROCESSOR_RUN spans: the run's AGENT_RUN span (live
      // in-process, rebuilt cross-process). Without it they export as orphan trace roots.
      const processorAgentSpanData = segmentSpanData(requestContext, runId, runSpans, registryEntry).agentSpanData;
      const processorAgentSpan =
        liveSegmentSpan(processorAgentSpanData, registryEntry?.resumeAgentSpan, registryEntry?.agentSpan) ??
        (processorAgentSpanData && observability ? observability.rebuildSpan(processorAgentSpanData) : undefined);
      const processorObservabilityContext = processorAgentSpan
        ? createObservabilityContext({ currentSpan: processorAgentSpan })
        : undefined;

      // The cached tools were built for an earlier segment's caller, for example when another host
      // resumed the run. Rebuild them for this segment's caller before resolving the approved call,
      // so nothing built for the earlier caller runs (COR-1660). A failed rebuild fails the step.
      const stepSegment = getStepSegment(runId, requestContext);
      /**
       * What stops this step while it waits for a rebuild, possibly one another step started: its workflow
       * run or agent run stopping, or the loss of its claim. On a server new to the run the agent run's abort
       * listener would only be armed after the rebuild, so it is armed here first.
       */
      const rebuildStopSignalForStep = async () => {
        // Subscribing arms the run's abort signal at once, but the subscription can take seconds to be
        // confirmed (a missing membership acknowledgement), so the step waits for it only until it stops.
        const listening = pubsub
          ? listenForRunAbort(pubsub, runId, mastra as Mastra | undefined, requestContext, logger)
          : undefined;
        const runSignal = getRunRegistryEntry(runId, mastra as Mastra | undefined)?.abortSignal;
        const stopSignal = rebuildStopSignal(params.abortSignal, runSignal, ownership);
        if (listening) await untilSettledOrAborted(listening, stopSignal);
        return stopSignal;
      };
      /** The result of a step whose run stopped, or whose claim was lost, while it waited for a rebuild. */
      const stoppedWhileRebuilding = (stopSignal: AbortSignal | undefined) => ({
        ...typedInput,
        result: TOOL_ABORT_NOTICE,
        aborted: true as const,
        ...runStopOf(stopSignal, getRunRegistryEntry(runId, mastra as Mastra | undefined)?.abortSignal),
      });
      if (
        registryEntry &&
        mastra &&
        stepSegment !== undefined &&
        registryEntry.toolsSegment !== undefined &&
        registryEntry.toolsSegment !== stepSegment
      ) {
        const stopSignal = await rebuildStopSignalForStep();
        if (stopSignal?.aborted) return stoppedWhileRebuilding(stopSignal);
        try {
          // Labels the entry with this segment when it installs the tools.
          await rebuildToolsForSegment(mastra as Mastra, registryEntry, {
            runId,
            agentId: initData.agentId,
            agentVersionId: initData.agentVersionId,
            state: state as any,
            options: agentOptions,
            requestContext: restoreRequestContext(
              initData.requestContextEntries,
              requestContext,
              undefined,
              scopeGrant,
            ),
            restoreTrace: { caller: 'tool-step', toolCallId, parent: () => processorAgentSpan },
            stepSegment,
            scopeGrant,
            abortSignal: stopSignal,
          });
        } catch (error) {
          if (stopSignal?.aborted) return stoppedWhileRebuilding(stopSignal);
          throw error;
        }
      }

      // A rebuild here leaves the agent's full toolset in the registry, so a tool the model step removed can
      // still be in it.
      const registryTools = offered === false ? undefined : registryEntry?.tools;
      let tool = registryTools?.[toolName];
      let mastraTools: Record<string, any> | undefined;
      // Tools rebuilt from the Mastra instance when the per-process registry is
      // empty (cross-process worker). Populated lazily below; reused for
      // workspace/memory resolution further down.
      let rebuiltTools: Record<string, any> | undefined;
      let rebuiltWorkspace: any;
      let rebuiltMemory: any;
      let rebuiltSaveQueueManager: any;
      // RequestContext the rebuilt tools were built with (their closures
      // capture it) — checked for the delegation bail flag after execution.
      let rebuiltRequestContext: RequestContext | undefined;

      if (!tool) {
        tool = findProviderToolByName(registryTools as any, toolName) as typeof tool;
      }

      if (!tool) {
        tool = Object.values(registryTools ?? {}).find(
          (t: any) => t && typeof t === 'object' && 'id' in t && t.id === toolName,
        ) as typeof tool;
      }

      // Cross-process fallback: workspace/skill tools are per-request closures
      // never registered at the Mastra-instance level, so the registry lookups miss
      // them when the durable steps run on a separate process (e.g. the
      // @mastra/inngest connect() worker) whose registry is empty. Rebuild the
      // full toolset from the agent — the same rebuild the LLM step already does
      // via resolveRuntimeDependencies — and retry. This is the root-cause fix
      // for `ToolNotFoundError` on skill/mastra_workspace_* tools cross-process.
      //
      // The same rebuild is ALSO the only source of a SaveQueueManager. `createInngestAgent`
      // registers one on the run-registry entry, but only in the process that called `stream()`;
      // the connect() worker that actually runs the loop has an empty registry, so
      // `registryEntry?.saveQueueManager` is undefined there. Without it
      // `flushMessagesBeforeSuspension()` early-returns and the suspend metadata written by
      // `addToolMetadata()` is never persisted — a reloading client then sees no pending approval
      // even though the run is parked. So rebuild when the save queue is missing too, not just
      // when the tool is.
      //
      // Gated on `state?.threadId`: an agent without memory legitimately has no SaveQueueManager
      // (see preparation.ts — it is only built when `memory` is set), and the flush requires a
      // threadId regardless. Without this guard every tool call on a memoryless durable run would
      // pay for a full rebuild to obtain something that can neither exist nor be used.
      const needsSaveQueueForFlush = !registryEntry?.saveQueueManager && !!state?.threadId;
      // A persistence-only rebuild restores tools and the save queue, but not processors. A run whose call
      // replaced the output processors runs none here, so it needs none rebuilt and must not fail on them.
      const needsProcessorPipeline =
        !leavesOutputToCaller && (!registryEntry?.outputProcessors || !registryEntry.processorStates);
      // The model step had the tool but this process's snapshot lacks it: the step ran in another process, and
      // the snapshot is of an earlier one. A tool that step removed stays unavailable.
      const snapshotPredatesCall = hasAuthoritativeToolSnapshot && !tool && offered === true;
      const canUseRebuiltTool = hasAuthoritativeToolSnapshot ? snapshotPredatesCall : offered !== false;
      const getRunMessages = async () => {
        const messageListState = await readMessageListState(params, (await readLLMOutput()) ?? {});
        if (!messageListState) return undefined;
        return createRunMessageList({ mastra, threadId: state?.threadId, resourceId: state?.resourceId })
          .deserialize(messageListState)
          .get.all.db();
      };
      if (((!tool && canUseRebuiltTool) || needsSaveQueueForFlush || needsProcessorPipeline) && mastra) {
        const stopSignal = await rebuildStopSignalForStep();
        if (stopSignal?.aborted) return stoppedWhileRebuilding(stopSignal);
        let rebuilt: Awaited<ReturnType<typeof rebuildRunToolsFromMastra>>;
        try {
          // Labels the entry with this segment when it installs the tools, so a later segment's step
          // rebuilds them for its own caller.
          rebuilt = await rebuildRunToolsFromMastra({
            mastra: mastra as Mastra,
            runId,
            agentId: initData.agentId,
            agentVersionId: initData.agentVersionId,
            state: { ...state, scopeGrant } as any,
            options: agentOptions,
            requestContextEntries: initData.requestContextEntries,
            requestContext,
            // The saved context is the starting caller's. When this process holds the current caller's, build
            // with that, so whoever approved a call never gets a tool only the starting caller has.
            liveRequestContext: snapshotPredatesCall
              ? getLiveRunRequestContext(registryEntry, runId, requestContext)
              : undefined,
            rehydrateProcessors: !leavesOutputToCaller,
            getRunMessages,
            getProcessorState: async () => (await readLLMOutput())?.state?.processorState,
            logger,
            restoreTrace: {
              caller: 'tool-step',
              toolCallId,
              reason:
                !tool && canUseRebuiltTool
                  ? 'tool-missing'
                  : needsSaveQueueForFlush
                    ? 'save-queue-missing'
                    : 'processors-missing',
              parent: () => processorAgentSpan,
            },
            abortSignal: stopSignal,
          });
        } catch (error) {
          if (stopSignal?.aborted) return stoppedWhileRebuilding(stopSignal);
          throw error;
        }
        if (rebuilt) {
          registryEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
          rebuiltTools = rebuilt.tools;
          rebuiltWorkspace = rebuilt.workspace;
          rebuiltMemory = rebuilt.memory;
          rebuiltSaveQueueManager = rebuilt.saveQueueManager;
          rebuiltRequestContext = rebuilt.requestContext;
          // Keep an already-resolved tool: we may have rebuilt purely to obtain the
          // SaveQueueManager, and the registry's instance is the live per-request closure.
          // A hydrated registry's per-step snapshot is authoritative, so a tool omitted
          // from it must not be restored from the agent's full toolset, unless the snapshot
          // predates the call.
          if (!tool && canUseRebuiltTool) {
            tool = rebuiltTools[toolName] as typeof tool;
          }
          if (!tool && canUseRebuiltTool) {
            tool = findProviderToolByName(rebuiltTools as any, toolName) as typeof tool;
          }
          if (!tool && canUseRebuiltTool) {
            tool = Object.values(rebuiltTools).find(
              (t: any) => t && typeof t === 'object' && 'id' in t && t.id === toolName,
            ) as typeof tool;
          }
        }
      }

      // The tool's processors read the durableState the model step left. A process that didn't run that step
      // may hold older values.
      const ranModelStep = !!stepSpanId && registryEntry?.openStepSpanData?.id === stepSpanId;
      if (registryEntry?.processorStates && !ranModelStep) {
        const llmOutput = await readLLMOutput().catch(() => undefined);
        applyCarriedProcessorState(registryEntry, llmOutput?.state?.processorState);
      }

      // Mastra-wide lookup runs only after a cold worker's rebuilt agent tools
      // miss: tool ids are not unique across agents, so a global lookup first
      // could execute another agent's same-id tool. A hydrated registry's
      // per-step snapshot is authoritative and must not fall back to this full
      // catalog when prepareStep or an input processor omitted a tool. If a
      // pinned agent could not be rebuilt, only an already-resolved tool is safe.
      const canUseGlobalTools =
        !hasAuthoritativeToolSnapshot && offered !== false && (!initData.agentVersionId || rebuiltTools !== undefined);
      if (!tool && canUseGlobalTools) {
        tool = resolveTool(toolName, mastra as Mastra);
      }

      if (!tool && canUseGlobalTools && mastra) {
        mastraTools = (mastra as Mastra).listTools?.() as Record<string, any> | undefined;
        if (mastraTools) {
          tool = findProviderToolByName(mastraTools as any, toolName) as typeof tool;
          if (!tool) {
            tool = Object.values(mastraTools).find(
              (t: any) => t && typeof t === 'object' && 'id' in t && t.id === toolName,
            ) as typeof tool;
          }
        }
      }

      // Resolve the key the tool is registered under for activeTools filtering.
      // Prefer the per-run registryEntry key (exact name then identity match),
      // and fall back to the Mastra-wide registry when the tool was resolved
      // there. Without this fallback, a globally-registered tool like
      // `webSearch` invoked by its model-facing name `web_search` would be
      // hidden whenever `activeTools` was set, because the key from
      // registryEntry.tools would be `undefined`.
      const toolKey =
        registryEntry?.tools?.[toolName] || rebuiltTools?.[toolName]
          ? toolName
          : (Object.entries(registryEntry?.tools ?? {}).find(([, registeredTool]) => registeredTool === tool)?.[0] ??
            Object.entries(rebuiltTools ?? {}).find(([, registeredTool]) => registeredTool === tool)?.[0] ??
            Object.entries(mastraTools ?? {}).find(([, registeredTool]) => registeredTool === tool)?.[0]);
      const effectiveActiveTools = activeTools === null ? undefined : (activeTools ?? agentOptions.activeTools);
      const activeToolKey = toolKey ?? toolName;
      const isHiddenByActiveTools = effectiveActiveTools !== undefined && !effectiveActiveTools.includes(activeToolKey);

      /**
       * Publishes the error of a call that never ran (unknown tool, unparsable args). Plain commits it
       * in its mapping step through the output processors, so it is processed here, where it is produced.
       */
      const publishUnrunToolError = async (error: unknown) => {
        if (!pubsub) return;
        await processChunkThroughOutputProcessors(
          {
            type: 'tool-error',
            runId,
            from: ChunkFrom.AGENT,
            payload: { toolCallId, toolName, args, error, providerMetadata: typedInput.providerMetadata },
          },
          outputEntry(),
          requestContext,
          pubsub,
          runId,
          initData.agentId,
          logger,
          undefined,
          processorObservabilityContext,
          collectProcessorDataPart,
        );
      };

      if (!tool || isHiddenByActiveTools) {
        // Only name tools this step actually offers: an activeTools allowlist can
        // list tools (such as load_tool in auto-load mode) that are not in the tool map.
        // Without a tool map (no run registry, tool resolved through mastra), keep the allowlist.
        const stepToolMap = hasAuthoritativeToolSnapshot
          ? registryEntry?.tools
          : (rebuiltTools ?? registryEntry?.tools);
        // Rebuilt tools can include one the step removed.
        const offeredToolNames = Object.keys(stepToolMap ?? {}).filter(name => offered !== false || name !== toolName);
        const availableToolNames = effectiveActiveTools
          ? stepToolMap
            ? effectiveActiveTools.filter(name => offeredToolNames.includes(name))
            : effectiveActiveTools
          : offeredToolNames;
        const error = {
          name: 'ToolNotFoundError',
          message: formatToolNotFoundMessage(toolName, availableToolNames),
        };
        await publishUnrunToolError(error);
        return {
          ...typedInput,
          error,
          ...(processorDataParts.length ? { processorDataParts } : {}),
        };
      }

      // Preserve parse failure as a tool error, before approval hooks or argument spreading.
      if (args === null || args === undefined) {
        const error = serializeError(new Error(formatInvalidToolArgsMessage(toolName, typedInput.argsParseError)));
        await publishUnrunToolError(error);
        return { ...typedInput, error, ...(processorDataParts.length ? { processorDataParts } : {}) };
      }

      // Drop a `_background` override the resolved policy disallows (#31614, #31612) before the
      // args reach schema validation, the approval checks, `beforeApproval`, and execute, so a
      // stray model field cannot fail a strict schema or leak into the tool. An allowed override
      // is left in place for the background dispatch extraction below.
      if (typeof args === 'object' && args !== null) {
        args = sanitizeToolArguments({
          args,
          toolName,
          toolConfig: (tool as { backgroundConfig?: ToolBackgroundConfig } | undefined)?.backgroundConfig,
          agentConfig: registryEntry?.backgroundTasksConfig,
        });
      }

      // Get memory-related state for message persistence. Fall back to the
      // values rebuilt from Mastra above (cross-process worker), so workspace
      // tools receive their `workspace` and message flushing still works.
      const saveQueueManager = registryEntry?.saveQueueManager ?? rebuiltSaveQueueManager;
      const memory = registryEntry?.memory ?? rebuiltMemory;
      const workspace = registryEntry?.workspace ?? rebuiltWorkspace;
      const toolPayloadTransform =
        getRunRegistryEntry(runId, mastra as Mastra | undefined)?.toolPayloadTransform ??
        Object.values(mastra?.listAgents?.() ?? {})
          .find(agent => agent.id === initData.agentId)
          ?.getToolPayloadTransform?.() ??
        mastra?.getToolPayloadTransform?.();
      let threadExists = state?.threadExists ?? false;

      const toolsForTransform = getRunRegistryEntry(runId, mastra as Mastra | undefined)?.tools ?? rebuiltTools;
      const messageList: MessageList | undefined = getRunRegistryEntry(
        runId,
        mastra as Mastra | undefined,
      )?.messageList;
      /**
       * Publishes an approval prompt through the output processors, as plain's outputWriter does:
       * a processor that drops it drops it, and one that blocks it publishes a tripwire while the run
       * still parks. A processor that throws must not leave the caller without the prompt of a parked
       * call, so the prompt then goes out as it is, which is plain's fallback too.
       */
      const publishApprovalPrompt = async (approvalChunk: ChunkType, target = pubsub) => {
        if (!target) return;
        try {
          await processChunkThroughOutputProcessors(
            approvalChunk,
            outputEntry(),
            requestContext,
            target,
            runId,
            initData.agentId,
            logger,
            messageList,
            undefined,
            collectProcessorDataPart,
          );
        } catch (error) {
          if (isExecutionFenceError(error)) throw error;
          logger?.error?.('[DurableAgent] Error publishing approval chunk; delivering it directly instead', {
            runId,
            error,
          });
          await emitChunkEvent(target, runId, approvalChunk, finalMark);
        }
      };
      // Hold suspension chunks/events until the engine has saved the suspended
      // snapshot, when the running engine supports that (#26435).
      const publishAfterSave: CapturedPublish[] = [];
      /** The suspend payload's share of the publishes captured for after the save. */
      const capturedForAfterSave = () =>
        publishAfterSave.length > 0
          ? {
              [PUBLISH_AFTER_SAVE_KEY]: capturedPublishes(publishAfterSave, {
                executionId: getExecutionClaim(stepRequestContext ?? requestContext, runId)?.executionId,
                agentId: initData.agentId,
              }),
            }
          : {};
      // A background task's tool suspends after this step has returned. Its prompt waits for
      // the task to be stored as suspended, then goes out from the task's suspend hook. Each
      // suspension's prompt is a batch tagged with the manager's id for that `suspend()` call: the hook
      // publishes the batch of the call the task was stored with. A resumed tool can suspend again
      // while that hook runs, and its batch waits for its own save.
      let capturingBackgroundSuspension: CapturedPublish[] | undefined;
      const backgroundSuspensionBatches: { request: number; publishes: CapturedPublish[] }[] = [];
      const publishBackgroundSuspension = async (request: number | undefined, suspendedAt: Date) => {
        const index = backgroundSuspensionBatches.findIndex(batch => batch.request === request);
        if (index === -1) return;
        // Earlier batches belong to suspensions answered before their hooks ran.
        const [batch] = backgroundSuspensionBatches.splice(0, index + 1).slice(-1);
        if (!pubsub) return;
        for (const { topic, event } of batch!.publishes) {
          if (topic === ON_SUSPEND_HOOKS_TOPIC) {
            // A resumed task keeps its execution, so the time the task was stored as suspended tells its suspensions apart.
            const hooks = event as CapturedSuspendHooks;
            await fireCapturedSuspendHooks(
              { ...hooks, eventId: `${hooks.eventId}:${suspendedAt.getTime()}` },
              {
                mastra: mastra as Mastra | undefined,
                requestContext,
                logger,
              },
            );
          } else {
            await pubsub.publish(topic, event as any);
          }
        }
      };
      /** Where the publishes of a suspension that is saved after this step returns are captured, if it is. */
      const suspensionCapture = () =>
        pubsub
          ? (capturingBackgroundSuspension ?? (options?.publishSuspensionAfterSave ? publishAfterSave : undefined))
          : undefined;
      const publishAfterPersist = async (publish: (target: PubSub) => Promise<void>) => {
        const entry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
        // Once the new suspension is saved, a later resume of the tool call is a decision on
        // that suspension, not a duplicate. Clearing earlier would let a duplicate approval
        // of the previous gate approve the new one (#27365).
        const resumedToolCallId = entry?.resumeToolCallId;
        const clearAndPublish = async (target = pubsub) => {
          if (resumedToolCallId !== undefined) clearResumeInFlight(runId, resumedToolCallId);
          if (target) await publish(target);
        };
        // The native evented engine saves the suspension after this step returns, maybe in another
        // process, which then publishes what is captured here (see onSuspendPersisted).
        const capture = suspensionCapture();
        if (capture && pubsub) {
          await clearAndPublish(capturingPubSub(pubsub, capture));
          return;
        }
        const pending = entry?.pendingSuspensionEvents;
        if (pending) pending.push(() => clearAndPublish());
        else await clearAndPublish();
      };
      let resumeMessageList = messageList;
      // Observational memory loads history in the LLM step, which a cold resume skips.
      // Recover the persisted invocation before clearing or replacing its metadata.
      const hasInvocation = (msg: MastraDBMessage) =>
        msg.role === 'assistant' &&
        (msg.content?.parts ?? []).some(
          part => part?.type === 'tool-invocation' && part.toolInvocation?.toolCallId === toolCallId,
        );
      // This process's copy of the conversation is current only if it holds this call. The model step that made
      // the call may have run on another worker, leaving here the copy of an earlier step or none.
      const holdsCall = !!messageList?.get.all.db().some(hasInvocation);
      if (workflowResumeData !== undefined && memory && state?.threadId && !holdsCall) {
        const { messages } = await memory.recall({
          threadId: state.threadId,
          resourceId: state.resourceId,
          perPage: false,
        });
        if (messageList) {
          const invocation = [...messages].reverse().find(hasInvocation);
          if (invocation) messageList.add(invocation, 'memory');
        } else if (messages.length) {
          resumeMessageList = createRunMessageList({
            mastra,
            threadId: state.threadId,
            resourceId: state.resourceId,
          }).add(messages, 'memory');
        }
      }
      const readTranscript = async () => {
        const llmOutput = await readLLMOutput();
        const messageListState = await readMessageListState(params, llmOutput ?? {});
        // A copy: the state's messages are the run's own transcript objects, saved back with the
        // run's state, so metadata this step writes on them would outlive a later resume's clear.
        // JSON, as workflow storage keeps it; structuredClone would throw on a callback in metadata.
        return messageListState
          ? createRunMessageList({
              mastra,
              threadId: state?.threadId,
              resourceId: state?.resourceId,
            }).deserialize(JSON.parse(JSON.stringify(messageListState)))
          : undefined;
      };
      // Replayed step transcripts supply context only; persisting goes through persistMessageList.
      // Read before the tool runs (unguarded: a tool never runs without its context), not at step
      // start, so a step that only waits for approval can still suspend when the read fails.
      let transcript: MessageList | undefined;
      let contextMessageList = holdsCall ? messageList : undefined;
      let persistMessageList = messageList ?? resumeMessageList;
      // An unsaved response is this turn's message. Recorded now: a later save drains the response
      // view, and a background task can suspend after the run's stored transcript is gone.
      const responseInvocationId = [...(persistMessageList?.get.response.db() ?? [])].reverse().find(hasInvocation)?.id;

      const authorizeMemory = (permission: Parameters<typeof authorizeDurableMemory>[1]['permission']) => {
        const authorizationRequestContext = restoreRequestContext(
          initData.requestContextEntries,
          requestContext,
          getLiveRunRequestContext(registryEntry, runId, requestContext),
          effectiveScopeGrant(),
        );
        return authorizeDurableMemory(getDurableMemoryAuthorizationChecks(registryEntry), {
          mastra: mastra as Mastra | undefined,
          user: authorizationRequestContext.get('user'),
          threadId: state!.threadId!,
          resourceId: state!.resourceId!,
          agentId: initData.agentId,
          requestContext: authorizationRequestContext,
          permission,
          actor: agentOptions.actor,
        });
      };

      // An evented step can run in another process than the LLM step that produced this
      // tool call; that process's list then lacks the assistant message (#30123). Called
      // before recording suspension or approval metadata, the only writes that need it.
      let recoveryAttempted = false;
      // Recovery could not read storage, so the copy of the tool call message at hand may still carry a
      // sibling's answered suspension. Nothing in this step changes that copy, and every memory write
      // from the step passes its save through skipUnverified; the suspension lives in workflow state.
      // Cleared only when a background suspension's refresh replaces the copy with the saved one.
      let invocationUnverified = false;
      // Runs inside the save queue, just before the drain, so a recovery that fails while the save waits still counts.
      const skipUnverified = (list: MessageList, guard: () => Promise<void>) => async () => {
        await guard();
        if (invocationUnverified && list.get.response.db().some(hasInvocation)) {
          logger?.warn?.('Skipped saving a tool call message that could not be checked against storage', {
            runId,
            toolCallId,
          });
          throw new UnverifiedToolCallMessageError();
        }
      };
      // Like flushMessagesBeforeSuspension: a storage failure must not stop the suspension, a fence error must.
      const readForRecovery = async <T>(read: () => Promise<T>): Promise<{ value: T } | undefined> => {
        try {
          return { value: await read() };
        } catch (error) {
          if (isExecutionFenceError(error)) throw error;
          invocationUnverified = true;
          logger?.warn?.('Failed to read the saved tool call message before writing its metadata', {
            runId,
            toolCallId,
            error,
          });
          return undefined;
        }
      };
      // The saved copy of a message wins: a sibling's resume in another process may have resolved
      // its tool parts and cleared their metadata since this step's list last saw it. Undefined when
      // storage could not be read; see readForRecovery.
      const recallSaved = async (
        threadMemory: NonNullable<typeof memory>,
        threadId: string,
        resourceId: string,
        messageId: string,
      ) => {
        // Recovery exists only to write, so check that first; the read check gates the read.
        await authorizeMemory(MastraFGAPermissions.MEMORY_WRITE);
        await authorizeMemory(MastraFGAPermissions.MEMORY_READ);
        // By id: the recall of a whole thread grows with its length, and this runs on every recovery.
        const recalled = await readForRecovery<{ messages: MastraDBMessage[] }>(async () => {
          const store = await threadMemory.storage.getStore('memory');
          if (!store) throw new Error('Memory storage has no message store');
          return store.listMessagesById({ messageIds: [messageId] });
        });
        return (
          recalled && {
            // A message by that id outside the authorized thread is not this call's message.
            saved: recalled.value.messages.find(
              message => message.id === messageId && message.threadId === threadId && message.resourceId === resourceId,
            ),
          }
        );
      };
      // The saved copy wins, except for a sibling's background result applied to the retained copy but not
      // saved yet: its save can queue behind this one, which would otherwise write the placeholder over it.
      const keepAppliedResults = (retained: MastraDBMessage, saved: MastraDBMessage['content']) => {
        const finished = (part: MastraDBMessage['content']['parts'][number]) => {
          const status = (part.providerMetadata as any)?.mastra?.backgroundTask?.status;
          return part.type === 'tool-invocation' && (status === 'completed' || status === 'failed');
        };
        const applied = retained.content.parts.filter(finished);
        if (!applied.length) return saved;
        const keptIds = new Set<string>();
        const parts = saved.parts.map(part => {
          if (part.type !== 'tool-invocation' || finished(part)) return part;
          const taskId = (part.providerMetadata as any)?.mastra?.backgroundTask?.taskId;
          const kept = applied.find(
            result =>
              result.type === 'tool-invocation' &&
              result.toolInvocation.toolCallId === part.toolInvocation.toolCallId &&
              (result.providerMetadata as any)?.mastra?.backgroundTask?.taskId === taskId,
          );
          if (!kept) return part;
          keptIds.add(part.toolInvocation.toolCallId);
          return kept;
        });
        if (!keptIds.size) return saved;
        const retainedTasks = (retained.content.metadata as any)?.backgroundTasks ?? {};
        const backgroundTasks = { ...(saved.metadata as any)?.backgroundTasks };
        for (const id of keptIds) if (retainedTasks[id]) backgroundTasks[id] = retainedTasks[id];
        return { ...saved, parts, metadata: { ...saved.metadata, backgroundTasks } };
      };
      // A background task records its start and suspension on the retained tool call message long
      // after this step read it, so each of those writes starts from the saved copy (see onExecution).
      // An unsaved response holds writes storage has not seen yet; any other copy can be stale.
      const mayBeStale = (list: MessageList) => !list.get.response.db().some(hasInvocation);
      // Returns whether the retained copy was replaced.
      const refreshRetainedInvocation = async (list: MessageList) => {
        if (!memory || !state?.threadId || !state.resourceId) return false;
        const retained = [...list.get.all.db()].reverse().find(hasInvocation);
        if (!retained) return false;
        const recalled = await recallSaved(memory, state.threadId, state.resourceId, retained.id);
        if (!recalled?.saved) return false;
        retained.content = keepAppliedResults(retained, recalled.saved.content);
        return true;
      };
      const recoverInvocation = async () => {
        if (recoveryAttempted) return;
        recoveryAttempted = true;
        if (
          workflowResumeData !== undefined ||
          !saveQueueManager ||
          !memory ||
          !state?.threadId ||
          !state.resourceId ||
          state.memoryConfig?.readOnly ||
          persistMessageList?.get.response.db().some(hasInvocation)
        ) {
          return;
        }
        // This turn's message: the response recorded at step start, else the one in the LLM step's
        // transcript. A tool call id alone may recur in older turns.
        let current = responseInvocationId
          ? persistMessageList?.get.all.db().find(message => message.id === responseInvocationId)
          : undefined;
        if (!current) {
          if (!transcript) {
            const read = await readForRecovery(readTranscript);
            if (!read) return;
            transcript = read.value;
          }
          current = [...(transcript?.get.all.db() ?? [])].reverse().find(hasInvocation);
        }
        if (!current) return;
        const recalled = await recallSaved(memory, state.threadId, state.resourceId, current.id);
        if (!recalled) return;
        const retained = persistMessageList?.get.all.db().find(message => message.id === current.id);
        if (retained) {
          // Not an unsaved response (checked above), so this copy holds no local writes and
          // can only be stale. Suspending tools run one at a time, so no sibling writes it meanwhile.
          if (recalled.saved) retained.content = keepAppliedResults(retained, recalled.saved.content);
          return;
        }
        const invocation = recalled.saved ?? current;
        // A throwaway list keeps the long-lived registry list from holding a copy that drifts from storage.
        persistMessageList = createRunMessageList({
          mastra,
          threadId: state.threadId,
          resourceId: state.resourceId,
        }).add(invocation, 'response');
      };

      // Every flush from this step re-checks run ownership inside the save
      // queue, so a superseded execution cannot write memory (#23734).
      const assertOwned = () =>
        assertExecutionOwned({ runId, agentId: initData.agentId, requestContext, mastra: mastra as Mastra });
      // Background-task hooks can fire after the execution settled and
      // released its claim; their writes only stop once another execution
      // claimed the run.
      const assertNotSuperseded = () =>
        assertExecutionNotSuperseded({ runId, agentId: initData.agentId, requestContext, mastra: mastra as Mastra });
      // A late suspension gets that rule only with ownership in storage: a released lease can't show
      // whether another execution claimed and finished the run since, so a lease keeps the strict check.
      const assertSuspensionNotSuperseded = () =>
        assertExecutionNotSupersededInStorage({
          runId,
          agentId: initData.agentId,
          requestContext,
          mastra: mastra as Mastra,
        });
      // Those writes carry the run's claim, so storage rejects one that lands after a successor
      // raised the memory fence, even though it passed the check above (#30182).
      const claimFenceArgs = {
        requestContext,
        runId,
        memoryStore: async () => memory?.storage.getStore('memory'),
      };

      // Remote workers have no registry message list; persist updates through the recovered resume list.
      const doFlush = async (messagesToFlush = persistMessageList, beforePersist = assertOwned) => {
        if (!messagesToFlush && processorDataParts.length) {
          const invocation = [...((contextMessageList ?? transcript)?.get.all.db() ?? [])]
            .reverse()
            .find(hasInvocation);
          if (invocation) {
            // Replayed context is not new output. Seed only the invocation that owns the
            // questions, so adding data parts marks that one message for persistence.
            messagesToFlush = createRunMessageList({
              mastra,
              threadId: state?.threadId,
              resourceId: state?.resourceId,
            }).add(invocation, 'memory');
          }
        }
        if (
          saveQueueManager &&
          messagesToFlush &&
          memory &&
          state?.threadId &&
          state.resourceId &&
          !state.memoryConfig?.readOnly
        ) {
          await authorizeMemory(MastraFGAPermissions.MEMORY_WRITE);
          if (!threadExists) await authorizeMemory(MastraFGAPermissions.MEMORY_READ);
        }
        let flushedDataParts: typeof processorDataParts = [];
        // Attaching data parts would mark that unverified copy for saving, so they are held (and dropped
        // if this step suspends): the trade-off for never saving a copy that may undo a sibling's resume.
        if (invocationUnverified && processorDataParts.length) {
          logger?.warn?.('Not saving data parts on a tool call message that could not be checked against storage', {
            runId,
            toolCallId,
          });
        }
        if (messagesToFlush && processorDataParts.length && !invocationUnverified) {
          const invocation = [...messagesToFlush.get.all.db()].reverse().find(hasInvocation);
          if (invocation) {
            flushedDataParts = processorDataParts.splice(0);
            for (const part of flushedDataParts) {
              persistProcessorDataChunk(messagesToFlush, part.messageId ?? invocation.id, part);
            }
          }
        }
        const flushed = await flushMessagesBeforeSuspension({
          saveQueueManager,
          messageList: messagesToFlush,
          memory,
          threadId: state?.threadId,
          resourceId: state?.resourceId,
          memoryConfig: state?.memoryConfig,
          threadExists,
          onThreadCreated: () => {
            threadExists = true;
          },
          beforePersist: messagesToFlush && skipUnverified(messagesToFlush, beforePersist),
        });
        if (!flushed) {
          logger?.warn?.('Failed to persist messages before durable tool suspension', {
            runId,
            toolCallId,
          });
          // Keep the parts for the mapping step to persist if this save did not land.
          processorDataParts.unshift(...flushedDataParts);
        }
      };

      // 2. Check if tool requires approval. Prefer the live policy on the
      //    in-process registry (which preserves the function form with real
      //    toolName/args). On a worker that rebuilt a controller session, the
      //    controller rebuilds its policy from the session's saved settings.
      //    Otherwise fall back to the JSON-safe boolean shadow on the
      //    serialized workflow input.
      const registryRequireToolApproval = registryEntry?.requireToolApproval;
      // Prefer the live in-process request context. On a cross-process worker
      // (or a resume after restart) the registry is empty, so fall back to the
      // persisted `requestContextEntries` snapshot — the same source the tool
      // rebuild uses — so context-aware approval predicates still see the
      // request scope captured when the run started.
      const approvalRequestContext = restoreRequestContext(
        initData.requestContextEntries,
        requestContext,
        getLiveRunRequestContext(registryEntry, runId, requestContext),
        effectiveScopeGrant(),
      );
      // A serialized `false` is the starting host's decision for this turn (Auto-approve, or a channel
      // that can't show approval buttons, which only that host knows about), so it is kept as is.
      const effectiveRequireToolApproval =
        registryRequireToolApproval ??
        (agentOptions.requireToolApproval === false
          ? false
          : ((await restoreWorkerApprovalPolicy(mastra as Mastra | undefined, approvalRequestContext, logger)) ??
            agentOptions.requireToolApproval));
      // After the suspension is saved, like the SUSPENDED event, so a resume the hook starts finds it. The step's
      // segment, its execution or on Inngest the event that started or resumed it, tells a later suspension of the
      // same tool call, in the next resume, from this one.
      const fireSuspendHooks = async (suspendedToolName: string, kind: 'approval' | 'suspend') => {
        const event = {
          eventId: runHookEventId(runId, 'suspend', toolCallId, getStepSegment(runId, stepRequestContext) ?? 0),
          agentId: initData.agentId,
          runId,
          threadId: state?.threadId,
          resourceId: state?.resourceId,
          toolCallId,
          toolName: suspendedToolName,
          kind,
        };
        // A suspension saved after this step returns has its hooks called by the process that publishes its prompts.
        const capture = suspensionCapture();
        if (capture && pubsub) {
          const captured: CapturedSuspendHooks = {
            ...event,
            agentVersionId: initData.agentVersionId,
            requestContextEntries: initData.requestContextEntries,
            scopeGrant: effectiveScopeGrant(),
          };
          await capturingPubSub(pubsub, capture).publish(ON_SUSPEND_HOOKS_TOPIC, captured as any);
          return;
        }
        await publishAfterPersist(() =>
          fireDurableRunHooks(
            'onSuspend',
            { ...event, mastra: mastra as Mastra | undefined, requestContext: approvalRequestContext },
            { agentVersionId: initData.agentVersionId, logger },
          ),
        );
      };
      const requiresApproval = await toolRequiresApproval(tool, effectiveRequireToolApproval, args, {
        toolName,
        requestContext: Object.fromEntries(
          [...approvalRequestContext.entries()].filter(
            ([key]) => key !== DURABLE_CONTEXT_SEGMENT_KEY && !INTERNAL_APPROVAL_KEYS.has(key),
          ),
        ),
        // Use the same rebuilt-workspace fallback as execution (above), so
        // workspace-aware approval policies see their workspace cross-process.
        workspace,
      });

      // Add suspended-tool / pending-approval metadata to the last assistant
      // message so `extractSuspendedToolsFromMessages` can detect it on the
      // next turn (autoResumeSuspendedTools) or on page-refresh resume.
      // Mirrors the regular agent's `addToolMetadata()`.
      const addToolMetadata = (opts: {
        type: 'approval' | 'suspension';
        resumeSchema?: string;
        suspendPayload?: unknown;
        delegatedRunId?: string;
        delegatedToolCallId?: string;
        delegatedToolName?: string;
        approvalToolName?: string;
        approvalArgs?: unknown;
        /** The schema is the tool's own, not one passed to `suspend()`; resume validates it differently. */
        toolResumeSchema?: boolean;
      }) => {
        const metadataMessageList = persistMessageList;
        // Annotating the unverified copy would mark it for saving; see skipUnverified.
        if (!metadataMessageList || invocationUnverified) return;
        const metadataKey = opts.type === 'suspension' ? 'suspendedTools' : 'pendingToolApprovals';
        const entry = {
          toolCallId,
          toolName: opts.approvalToolName ?? toolName,
          args: opts.approvalArgs ?? args,
          ...(opts.approvalToolName ? { parentToolName: toolName, parentArgs: args } : {}),
          type: opts.type,
          // `runId` is the outer resumable durable run. When a delegated
          // sub-agent/workflow suspends, its inner suspended run is preserved
          // separately as `delegatedRunId` so the resume leg can recover it
          // (mirrors the regular engine's tool-call-step metadata shape).
          runId,
          ...(opts.delegatedRunId && opts.delegatedRunId !== runId ? { delegatedRunId: opts.delegatedRunId } : {}),
          // The delegate's own tool call that paused. Resume stays keyed on `toolCallId`.
          ...(opts.delegatedToolCallId ? { delegatedToolCallId: opts.delegatedToolCallId } : {}),
          ...(opts.delegatedToolName ? { delegatedToolName: opts.delegatedToolName } : {}),
          ...(opts.type === 'suspension' || opts.suspendPayload !== undefined
            ? { suspendPayload: opts.suspendPayload }
            : {}),
          ...(opts.resumeSchema ? { resumeSchema: opts.resumeSchema } : {}),
          ...(opts.toolResumeSchema ? { __toolResumeSchema: true } : {}),
        };

        const carriesToolCall = (msg: any) =>
          msg.role === 'assistant' &&
          (msg.content?.parts ?? []).some(
            (part: any) => part?.type === 'tool-invocation' && part.toolInvocation?.toolCallId === toolCallId,
          );

        const responseMessages = metadataMessageList.get.response.db();
        const lastAssistantMessage = [...responseMessages].reverse().find(carriesToolCall);
        if (lastAssistantMessage?.content) {
          let metadata: Record<string, any>;
          if (
            typeof lastAssistantMessage.content.metadata === 'object' &&
            lastAssistantMessage.content.metadata !== null
          ) {
            metadata = lastAssistantMessage.content.metadata as Record<string, any>;
          } else {
            metadata = {};
            lastAssistantMessage.content.metadata = metadata;
          }
          metadata[metadataKey] = metadata[metadataKey] || {};
          metadata[metadataKey][toolCallId] = entry;
          return;
        }

        // The response view is empty: a sibling parallel tool call already
        // suspended and its pre-suspension flush drained the unsaved response
        // messages. Without a fallback this sibling's entry is silently lost
        // and only the first suspension survives in persisted metadata. Merge
        // the entry into the assistant message that carries this tool call via
        // updateMessageMetadataByToolCallId, which also re-marks the message
        // unsaved so the following flush persists this write too.
        const allMessages = metadataMessageList.get.all.db();
        const target = [...allMessages].reverse().find(carriesToolCall);
        if (!target?.content) {
          logger?.warn?.(
            `[DurableAgent] addToolMetadata could not find an assistant message for tool call ${toolCallId} (${toolName}); ${metadataKey} entry was not persisted.`,
          );
          return;
        }
        const existingMeta =
          typeof target.content.metadata === 'object' && target.content.metadata !== null
            ? (target.content.metadata as Record<string, any>)
            : {};
        const existingEntries = (existingMeta[metadataKey] ?? {}) as Record<string, any>;
        metadataMessageList.updateMessageMetadataByToolCallId(toolCallId, {
          [metadataKey]: { ...existingEntries, [toolCallId]: entry },
        });
      };

      const removeToolMetadata = async (
        target: { toolCallId?: string; toolName: string; runId?: string },
        type: 'suspension' | 'approval',
      ) => {
        if (!resumeMessageList) return;

        const metadataKey = type === 'suspension' ? 'suspendedTools' : 'pendingToolApprovals';
        const expectedPartType = type === 'suspension' ? 'data-tool-call-suspended' : 'data-tool-call-approval';
        const entryMatches = (entry: any, fallbackToolCallId?: string): boolean => {
          const entryToolCallId = typeof entry?.toolCallId === 'string' ? entry.toolCallId : fallbackToolCallId;
          const entryToolName = entry?.parentToolName ?? entry?.toolName;
          const entryRunId = type === 'approval' ? entry?.delegatedRunId : (entry?.delegatedRunId ?? entry?.runId);
          if (target.toolCallId) return entryToolCallId === target.toolCallId;
          return entryToolName === target.toolName && !!target.runId && entryRunId === target.runId;
        };

        const changedMessages = [];
        let matchedEntry: Record<string, any> | undefined;
        for (const message of resumeMessageList.get.all.db()) {
          if (message.role !== 'assistant') continue;

          let messageChanged = false;
          const metadata =
            typeof message.content.metadata === 'object' && message.content.metadata !== null
              ? (message.content.metadata as Record<string, any>)
              : undefined;
          const entries = metadata?.[metadataKey] as Record<string, any> | undefined;
          if (entries) {
            for (const [key, entry] of Object.entries(entries)) {
              if (entryMatches(entry, key)) {
                matchedEntry ??= { ...entry, toolCallId: entry?.toolCallId ?? key };
                delete entries[key];
                messageChanged = true;
              }
            }
            if (Object.keys(entries).length === 0) delete metadata![metadataKey];
          }

          message.content.parts = message.content.parts?.map(part => {
            if (part.type !== expectedPartType || !entryMatches(part.data)) return part;
            matchedEntry ??= { ...(part.data as Record<string, any>) };
            if ((part.data as { resumed?: boolean }).resumed) return part;
            messageChanged = true;
            return { ...part, data: { ...(part.data as any), resumed: true } };
          });

          if (messageChanged) changedMessages.push(message);
        }

        if (changedMessages.length > 0) {
          resumeMessageList.add(changedMessages, 'response');
          await doFlush(resumeMessageList);
        }
        // Live counterpart of the persisted `resumed: true` marker (mirrors the base tool-call step).
        if (matchedEntry && pubsub) {
          // Re-run the original approval/suspension display transform so the ack never re-exposes redacted payloads.
          const displayed = await applyToolPayloadTransformToChunk(
            {
              type: type === 'approval' ? ('tool-call-approval' as const) : ('tool-call-suspended' as const),
              runId,
              from: ChunkFrom.AGENT,
              payload: {
                toolCallId: matchedEntry.toolCallId ?? toolCallId,
                // Delegated approvals store the inner tool's name; policies select redaction by it.
                toolName: matchedEntry.toolName ?? toolName,
                args: matchedEntry.args,
                ...(type === 'suspension' ? { suspendPayload: matchedEntry.suspendPayload } : {}),
                resumeSchema: matchedEntry.resumeSchema,
              },
              metadata: undefined as Record<string, any> | undefined,
            },
            {
              policy: toolPayloadTransform,
              tools: toolsForTransform,
              logger: logger as any,
            },
          );
          // Marked processed: plain enqueues the resume ack past the output processors.
          await emitChunkEvent(
            pubsub,
            runId,
            {
              type: 'tool-call-resumed',
              runId,
              from: ChunkFrom.AGENT,
              payload: {
                toolCallId: matchedEntry.toolCallId ?? toolCallId,
                toolName: matchedEntry.toolName ?? toolName,
                kind: type,
                args: displayed.payload.args,
                ...(typeof matchedEntry.delegatedToolCallId === 'string'
                  ? { delegatedToolCallId: matchedEntry.delegatedToolCallId }
                  : {}),
                ...(typeof matchedEntry.delegatedToolName === 'string'
                  ? { delegatedToolName: matchedEntry.delegatedToolName }
                  : {}),
                ...(type === 'suspension' ? { suspendPayload: (displayed.payload as any).suspendPayload } : {}),
                resumeSchema: displayed.payload.resumeSchema,
              },
              ...(displayed.metadata ? { metadata: displayed.metadata } : {}),
            },
            finalMark,
          );
        }
      };

      const suspendedForApproval =
        suspendData != null &&
        typeof suspendData === 'object' &&
        (suspendData as { type?: unknown }).type === 'approval';
      const isFreshCall = suspendData === undefined;
      const approvalGated = suspendedForApproval || (requiresApproval && isFreshCall);

      // A call the model wrapper marked as invalid is checked here too, so it is rejected before it can be
      // scheduled as a background task.
      if ((approvalGated || hasToolInputIssue(typedInput.providerMetadata)) && !approvalDecision && isFreshCall) {
        const rejection = await runBeforeApprovalChecks({
          tool,
          input: args,
          context: {
            toolCallId,
            toolName,
            providerMetadata: typedInput.providerMetadata,
            requestContext: approvalRequestContext,
            workspace,
            actor,
          },
          logger: logger as any,
        });
        if (rejection) {
          const result = rejection.output;
          // A failed input check here is Mastra's own validation error. Map it now, in this
          // process: llm-mapping only sees the serialized copy, which lost the marker.
          const validationError = getModelFacingValidationError(result);
          const mappingTool = getRunRegistryEntry(runId, mastra as Mastra | undefined)?.tools?.[toolName] ?? tool;
          const validationErrorOutput =
            validationError && mappingTool.toModelOutput
              ? {
                  providerMetadata: (await computeModelOutputProviderMetadata({
                    tool: mappingTool,
                    toolName,
                    toolCallId,
                    result,
                    validationError,
                    existingProviderMetadata: typedInput.providerMetadata as Record<string, unknown> | undefined,
                  })) as typeof typedInput.providerMetadata,
                  modelOutputComputed: true,
                }
              : undefined;
          let emittedResult: { value: unknown } | undefined;
          let hiddenFromRunHooks = false;
          if (pubsub) {
            let resultEmitted = false;
            try {
              const resultChunk = await applyToolPayloadTransformToChunk(
                {
                  type: 'tool-result' as const,
                  runId,
                  from: ChunkFrom.AGENT,
                  payload: {
                    toolCallId,
                    toolName,
                    args,
                    result,
                    ...(validationErrorOutput ? { providerMetadata: validationErrorOutput.providerMetadata } : {}),
                    providerExecuted,
                  },
                },
                {
                  policy: toolPayloadTransform,
                  toolTransform: (tool as { transform?: any })?.transform,
                  tools: toolsForTransform,
                  logger: logger as any,
                },
              );
              await processChunkThroughOutputProcessors(
                resultChunk,
                outputEntry(),
                requestContext,
                pubsub,
                runId,
                initData.agentId,
                logger,
                messageList,
                processorObservabilityContext,
                collectProcessorDataPart,
                chunk => {
                  if (chunk.type !== 'tool-result' || chunk.payload.toolCallId !== toolCallId) return;
                  resultEmitted = true;
                  emittedResult = chunk.payload.result === result ? undefined : { value: chunk.payload.result };
                },
              );
            } catch (emitError) {
              if (emitError instanceof DurableOutputProcessorError) {
                throw endingRun(emitError);
              }
              logger?.warn?.(`[DurableAgent] Failed to emit tool-result chunk for ${toolName}: ${emitError}`);
            }
            hiddenFromRunHooks = !resultEmitted;
          }
          return {
            ...typedInput,
            result,
            ...(emittedResult ? { emittedResult } : {}),
            ...(hiddenFromRunHooks ? { hiddenFromRunHooks: true } : {}),
            ...(validationErrorOutput ?? {}),
            ...(processorDataParts.length ? { processorDataParts } : {}),
          };
        }
      }

      if (approvalGated && !approvalDecision) {
        // Persist active goal time before exposing the approval wait.
        await stopGoalActivity({ agentId: initData.agentId, runId });

        // Add approval metadata to message before persisting
        await recoverInvocation();
        addToolMetadata({ type: 'approval', resumeSchema: approvalResumeSchema });

        // Flush messages before suspension
        await doFlush();

        // Emit approval chunk via PubSub (mirrors base agent's controller.enqueue).
        // Apply the tool payload transform first so display targets never see raw
        // args on the approval prompt (parity with the main loop's approval chunk).
        if (pubsub) {
          const approvalChunk = await applyToolPayloadTransformToChunk(
            {
              type: 'tool-call-approval' as const,
              runId,
              from: ChunkFrom.AGENT,
              payload: {
                toolCallId,
                toolName,
                args,
                resumeSchema: approvalResumeSchema,
                updatedAt: Date.now(),
                usage: typedInput.stepUsage,
              },
            },
            {
              policy: toolPayloadTransform,
              tools: toolsForTransform,
              logger: logger as any,
            },
          );
          await publishAfterPersist(target => publishApprovalPrompt(approvalChunk, target));
        }

        // Emit suspended event for the stream adapter
        if (pubsub) {
          await publishAfterPersist(target =>
            emitSuspendedEvent(target, runId, {
              toolCallId,
              toolName,
              args,
              type: 'approval',
              resumeSchema: approvalResumeSchema,
            }),
          );
        }
        await fireSuspendHooks(toolName, 'approval');

        // End the trace's open spans as suspended before pausing.
        await endSpansAsSuspended({ toolCallId, toolName, reason: 'approval' });

        // Suspend and wait for approval
        return suspend(
          {
            type: 'approval',
            toolCallId,
            toolName,
            args,
            scopeGrant: effectiveScopeGrant(),
            ...capturedForAfterSave(),
            ...runAutoResumeSuspendPayload(
              segmentAutoResume(requestContext, runId),
              getRunRegistryEntry(runId, mastra as Mastra | undefined),
              agentOptions,
            ),
          },
          {
            resumeLabel: toolCallId,
          },
        );
      }

      // Delegated identity is trusted only after it is tied to framework-persisted
      // suspension state. The suspend payload remains the primary per-tool-call source.
      // Resolved before the decline short-circuit so a declined delegated approval
      // reaches the suspended sub-agent instead of being denied here (#26994).
      const isResumableTool = toolName?.startsWith('agent-') || toolName?.startsWith('workflow-');
      const needsRunIdLookup = isResumableTool && resumeData !== undefined;
      // Nullish model data follows the framework resume path; false, 0, and empty strings remain
      // valid model payloads. A workflow approval decision always wins over model-supplied data.
      const hasModelResumeData = resumeDataFromArgs != null && !(approvalGated && approvalDecision);
      const resolvedSuspensionIdentity: ResolvedSuspendedToolIdentity | undefined = needsRunIdLookup
        ? resolveFrameworkSuspendedToolIdentity({
            toolCallId,
            toolName,
            resumeSource: hasModelResumeData ? 'model' : 'framework',
            modelSuppliedSuspendedToolCallId: hasModelResumeData ? args?.suspendedToolCallId : undefined,
            modelSuppliedSuspendedToolRunId: hasModelResumeData ? args?.suspendedToolRunId : undefined,
            suspendData,
            messages: messageList?.get.all.db() ?? [],
          })
        : undefined;
      const suspendedToolRunId = resolvedSuspensionIdentity?.runId;
      // When the delegation tool is itself approval-gated, an approval decision is
      // ambiguous: it can answer this step's pre-execution gate or a delegated approval
      // raised mid-execution by the sub-agent. Only the delegated suspend payload carries
      // `requireToolApproval`, so require it plus a framework-resolved inner run id —
      // never a historical delegation found for a local gate.
      const isDelegatedApprovalResume =
        approvalGated &&
        !!approvalDecision &&
        !!(suspendData as { requireToolApproval?: unknown } | undefined)?.requireToolApproval &&
        resolvedSuspensionIdentity?.type === 'approval' &&
        !!suspendedToolRunId;

      // Check if resuming from approval. Without the `approvalGated` guard,
      // generic resume data that happens to contain an `approved` field (e.g. from
      // context.agent.suspend()) would be misinterpreted as an approval response.
      if (approvalGated && approvalDecision) {
        // Remove approval metadata since we're resuming (either approved or declined)
        await removeToolMetadata({ toolCallId, toolName }, 'approval');

        // A delegated decline is the sub-agent's decision to act on; only a decline of
        // this step's own gate is denied locally.
        if (!approvalDecision.approved && !isDelegatedApprovalResume) {
          // Return the approval decision (not a `result` string) so it persists as
          // `state: 'output-denied'` with `approval`. The denial reason carries the
          // existing string so downstream consumers/UI keep the same message.
          // Also emit a terminal `tool-output-denied` chunk so live stream subscribers
          // resolve the pending tool call (issue #20880) — persistence alone is not enough.
          const approval = {
            id: toolCallId,
            approved: false as const,
            reason: resolveDeclineReason(approvalDecision),
          };
          if (pubsub) {
            try {
              const deniedChunk = await applyToolPayloadTransformToChunk(
                {
                  type: 'tool-output-denied' as const,
                  runId,
                  from: ChunkFrom.AGENT,
                  payload: { toolCallId, toolName, args, approval },
                },
                {
                  policy: toolPayloadTransform,
                  tools: toolsForTransform,
                  logger: logger as any,
                },
              );
              // Processes through output processors and emits (or emits a tripwire when blocked).
              await processChunkThroughOutputProcessors(
                deniedChunk as ChunkType,
                outputEntry(),
                requestContext,
                pubsub,
                runId,
                initData.agentId,
                logger,
                messageList,
                processorObservabilityContext,
                collectProcessorDataPart,
              );
            } catch (emitError) {
              if (emitError instanceof DurableOutputProcessorError) {
                throw endingRun(emitError);
              }
              logger?.warn?.(`[DurableAgent] Failed to emit tool-output-denied chunk for ${toolName}: ${emitError}`);
            }
          }
          return {
            ...typedInput,
            approval,
            ...(processorDataParts.length ? { processorDataParts } : {}),
          };
        }
      }

      // When an approval-gated tool is approved on resume, tag the resolved output with the
      // approval decision so it round-trips through persistence as `approval: { approved: true }`.
      const approvalGrant =
        approvalGated && approvalDecision?.approved === true
          ? ({ approval: { id: toolCallId, approved: true as const } } as const)
          : undefined;

      // Check if resuming from in-execution suspension. Once the approval gate has
      // resolved, all later resume data belongs to the tool's own suspension schema.
      const isResumingFromSuspension = resumeData !== undefined && !approvalGated;

      // 3. Check for background task execution
      const bgManager = registryEntry?.backgroundTaskManager;
      const bgConfig = registryEntry?.backgroundTasksConfig;
      const toolBgConfig = (tool as any).backgroundConfig as ToolBackgroundConfig | undefined;
      const llmBgOverrides =
        typeof args === 'object' && args !== null && '_background' in args ? (args as any)._background : undefined;

      // Strip _background from args before execution (same as non-durable path)
      const cleanedArgs = { ...args };
      const isAgentTool = toolName?.startsWith('agent-');
      if ('_background' in cleanedArgs) {
        delete (cleanedArgs as any)._background;
      }

      // Parity with the regular loop (tool-call-step.ts): stamp the caller's
      // thread/resource identity onto agent-tool args so the sub-agent wrapper
      // derives `${resourceId}-${agentName}` instead of falling back to the
      // parent agent's id (issue #23903). Always overwrite — LLM-hallucinated
      // ids must not leak into sub-agents. In the durable world the scope
      // context doesn't exist; serialized workflow state is its equivalent.
      if (toolName?.startsWith('agent-') && 'prompt' in cleanedArgs) {
        cleanedArgs.threadId = state?.threadId;
        cleanedArgs.resourceId = state?.resourceId;
      }

      delete cleanedArgs.suspendedToolRunId;
      delete cleanedArgs.suspendedToolCallId;

      // Mirror the non-durable step: a bare `{ approved }` belongs to the gate and is
      // dropped, but an approval carrying extra keys is caller data for the tool.
      const hasCustomApprovalResumeData =
        approvalGated &&
        typeof resumeData === 'object' &&
        resumeData !== null &&
        'approved' in resumeData &&
        Object.keys(resumeData).length > 1;
      if ((isResumingFromSuspension || isDelegatedApprovalResume) && suspendedToolRunId) {
        cleanedArgs.suspendedToolRunId = suspendedToolRunId;
      }

      if (isResumingFromSuspension) {
        // Auto-resume re-calls a plain tool under a new toolCallId and names the original via
        // `suspendedToolCallId`; resolve it so the original entry is cleared (mirrors tool-call-step.ts).
        const plainResumeIdentity =
          !isResumableTool && hasModelResumeData
            ? resolveFrameworkSuspendedToolIdentity({
                toolCallId,
                toolName,
                resumeSource: 'model',
                modelSuppliedSuspendedToolCallId: args?.suspendedToolCallId,
                modelSuppliedSuspendedToolRunId: args?.suspendedToolRunId,
                suspendData,
                messages: messageList?.get.all.db() ?? [],
              })
            : undefined;
        const cleanupTarget = isResumableTool
          ? resolvedSuspensionIdentity
          : (plainResumeIdentity ?? { toolCallId, toolName });
        if (cleanupTarget) {
          await removeToolMetadata(cleanupTarget, resolvedSuspensionIdentity?.type ?? 'suspension');
        }
      }

      if (!holdsCall) contextMessageList = transcript ??= await readTranscript();

      // Fire onInputAvailable lifecycle hook before execution (matches non-durable path).
      if (tool && 'onInputAvailable' in tool && typeof (tool as any).onInputAvailable === 'function') {
        try {
          await (tool as any).onInputAvailable({
            toolCallId,
            input: cleanedArgs,
            messages: contextMessageList?.get.input.aiV5.model() ?? [],
          });
        } catch (hookError) {
          logger?.error?.('Error calling onInputAvailable', hookError);
        }
      }

      // Execute the tool
      if (!tool.execute) {
        return {
          ...typedInput,
          result: undefined,
          ...(approvalGrant ?? {}),
        };
      }

      // The TOOL_CALL span nests under the forwarded model_step (matches the non-durable path). A
      // resumed execution did not open the step that suspended, so its tool call nests under its
      // own generation instead, as the non-durable resume does.
      const toolSegment = segmentSpanData(requestContext, runId, runSpans, registryEntry);
      const stepSpanData = observability ? await readStepSpanData() : undefined;
      const toolParentData =
        stepSpanData && segmentOwnsStep(toolSegment, stepSpanData) ? stepSpanData : toolSegment.modelSpanData;
      const stepSpan =
        liveSegmentSpan(toolParentData, registryEntry?.resumeModelSpan) ??
        (toolParentData && observability ? observability.rebuildSpan(toolParentData) : undefined);
      const toolTracingContext = stepSpan ? { currentSpan: stepSpan } : undefined;

      // Track whether the tool's suspend callback was invoked so we can skip
      // emitting a spurious tool-result after tool.execute() returns (the
      // workflow engine's suspend() sets an internal flag but does not throw,
      // so execution continues past the suspend call).
      let wasSuspended = false;
      // The step lost its run while the tool suspended. The tool sees an ordinary rejection and may
      // rethrow or wrap it, so the step stops on this error rather than whatever the tool threw.
      let suspensionFailure: unknown;

      // A tool step can run on a worker whose LLM step ran elsewhere, so it subscribes to abort
      // requests too. Otherwise a deadline or abort() published while the tool runs never reaches it.
      // Only a real entry: a cold worker without one keeps no registry state. Called on every tool
      // step rather than keyed on the signal: a step whose subscribe failed earlier retries it, and a
      // warm worker re-arms the deadline this segment carries. The listener reuses the entry's
      // controller; a signal with no controller behind it would be replaced, so leave it alone.
      if (
        pubsub &&
        registryEntry &&
        !registryEntry.isPlaceholder &&
        (!registryEntry.abortSignal || registryEntry.abortController)
      ) {
        try {
          await ensureRemoteAbortListener(pubsub, runId, mastra as Mastra | undefined, readRunDeadline(requestContext));
          registryEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined) ?? registryEntry;
        } catch (error) {
          logger?.warn?.('Failed to subscribe to cross-process abort requests', {
            runId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // Forward abort signal from the run registry so tools can observe
      // cancellation (mirrors the non-durable tool-call-step).
      const toolAbortSignal = ownership?.composeSignal(registryEntry?.abortSignal) ?? registryEntry?.abortSignal;

      // A queued step must not start tool side effects after its run has stopped.
      if (toolAbortSignal?.aborted) {
        return {
          ...typedInput,
          result: TOOL_ABORT_NOTICE,
          aborted: true,
          ...runStopOf(toolAbortSignal, registryEntry?.abortSignal),
        };
      }

      // Provide outputWriter so context.writer.write() / context.writer.custom()
      // emit chunks through pubsub (matching the regular agent's tool streaming).
      // Non-transient data-* chunks are also collected for persistence, as the
      // regular agent does for tool-written data parts (#25122), in the form the
      // output processors emitted, so a redacted or dropped part is saved that way.
      const outputWriter = pubsub
        ? async (chunk: any) => {
            // Plain sends what a tool writes through outputWriter, which runs the output processors.
            await processChunkThroughOutputProcessors(
              chunk as ChunkType,
              outputEntry(),
              requestContext,
              pubsub,
              runId,
              initData.agentId,
              logger,
              messageList,
              processorObservabilityContext,
              collectProcessorDataPart,
              (emitted: any, savable: boolean) => {
                const dataPart = emitted?.type === 'tool-output' ? emitted.payload?.output : emitted;
                if (
                  savable &&
                  typeof dataPart?.type === 'string' &&
                  dataPart.type.startsWith('data-') &&
                  !dataPart.transient
                ) {
                  collectProcessorDataPart({
                    type: dataPart.type,
                    data: dataPart.data,
                    id: dataPart.id,
                    messageId: dataPart.messageId,
                  });
                }
              },
            );
          }
        : undefined;

      // The prompt is this process's only if it ran the model step that made the call.
      let delegationMessages = holdsCall ? registryEntry?.runScope?.get(STEP_MODEL_MESSAGES_KEY) : undefined;
      if (isAgentTool && !delegationMessages && contextMessageList) {
        // Cold workers must exclude synthetic context by ID before model conversion drops IDs.
        const delegationList = createRunMessageList({ mastra });
        delegationList.add(
          contextMessageList.get.all.db().filter(message => message.id !== 'om-continuation'),
          'input',
        );
        delegationMessages = delegationList.get.all.aiV5.prompt();
      }

      const toolOptionsWithoutWriter = {
        toolCallId,
        [TOOL_CALL_PROVIDER_METADATA]: typedInput.providerMetadata,
        // A tool resolved from the Mastra-wide registry skips the tool builder, so it reads its run here.
        runId,
        messages: isAgentTool ? (delegationMessages ?? []) : (contextMessageList?.get.input.aiV5.model() ?? []),
        getMessages: contextMessageList ? () => contextMessageList.get.all.db() : undefined,
        workspace,
        requestContext,
        [CAPTURE_DURABLE_TOOL_REQUEST_CONTEXT]: (context: RequestContext) => {
          if (context !== requestContext) {
            restoreRunAgentScopes(context, narrowDurableRunScopeGrant(scopeGrant, requestContext));
          }
          toolRequestContext = context;
        },
        mcp: registryEntry?.mcp,
        tracingContext: toolTracingContext,
        // Use the actor supplied for this workflow segment. A resumed segment
        // must never recover the initial actor from serialized agent options.
        actor,
        // Delegated approval decisions (approve or decline) must also flow to the wrapper
        // tool: it only resumes the inner suspended run when resumeData is present.
        resumeData: isDelegatedApprovalResume
          ? workflowResumeData
          : isResumingFromSuspension || hasCustomApprovalResumeData
            ? resumeData
            : undefined,
        suspendedToolRunId,
        // The payload this tool call suspended with (see `toolCallSuspended` below), so a
        // resumed tool can continue from its own state — mirrors the non-durable step.
        ...(isResumingFromSuspension &&
        suspendData != null &&
        typeof suspendData === 'object' &&
        'toolCallSuspended' in suspendData
          ? { suspendPayload: (suspendData as { toolCallSuspended?: unknown }).toolCallSuspended }
          : {}),
        ...(toolAbortSignal ? { abortSignal: toolAbortSignal } : {}),
        outputWriter,
        // In-execution suspend callback — allows tools to suspend mid-execution
        suspend: (suspendPayload: any, suspendOptions?: SuspendOptions) =>
          suspendToolCall(suspendPayload, suspendOptions, assertOwned).catch(error => {
            // A fence or authorization failure must fail the step even when the tool catches it.
            if (isExecutionFenceError(error) || (error instanceof Error && error.name === 'FGADeniedError')) {
              suspensionFailure = error;
            }
            throw error;
          }),
      };
      // `beforePersist` guards the suspension's memory writes. A background
      // task can suspend after the run settled and released its claim, so with
      // ownership in storage it passes the post-settlement check instead of the
      // strict one (#30182).
      /**
       * A suspend payload that travels with an approval, as clients see it (`display`) and as the
       * transcript stores it: each through the run's or this tool's `suspend` transform, when one
       * is set. The approval chunk's own transform only covers the args.
       */
      const approvalSuspendPayload = async (
        suspendPayload: unknown,
      ): Promise<{ display?: unknown; transcript?: unknown }> => {
        if (suspendPayload === undefined) return {};
        const { metadata } = await applyToolPayloadTransformToChunk(
          {
            type: 'tool-call-suspended' as const,
            payload: { toolCallId, toolName, args, suspendPayload },
            metadata: undefined as Record<string, any> | undefined,
          },
          {
            policy: toolPayloadTransform,
            // A recovered call can run a tool found in the Mastra-wide registry, which `toolsForTransform` lacks.
            toolTransform: (tool as { transform?: any })?.transform,
            tools: toolsForTransform,
            logger: logger as any,
          },
        );
        const display = getTransformedToolPayload(metadata, 'display', 'suspend');
        const transcript = getTransformedToolPayload(metadata, 'transcript', 'suspend');
        return {
          display: hasTransformedToolPayload(display) ? display.transformed : suspendPayload,
          transcript: hasTransformedToolPayload(transcript) ? transcript.transformed : suspendPayload,
        };
      };

      // The options a background task's suspension was raised with, from the entry `suspendToolCall`
      // stored and flushed before the task was stored as suspended. The task keeps only the payload.
      const storedSuspendOptions = async (): Promise<SuspendOptions | undefined> => {
        const findEntry = (messages: MastraDBMessage[]) => {
          for (const message of [...messages].reverse()) {
            if (message.role !== 'assistant') continue;
            const metadata = message.content.metadata as Record<string, any> | undefined;
            const approval = metadata?.pendingToolApprovals?.[toolCallId];
            const suspension = metadata?.suspendedTools?.[toolCallId];
            if (approval || suspension) return { approval, entry: approval ?? suspension };
          }
          return undefined;
        };
        let found = findEntry((messageList ?? resumeMessageList)?.get.all.db() ?? []);
        // A cold replay has no in-memory history; the entry was persisted with the conversation.
        if (!found && memory && state?.threadId) {
          const { messages } = await memory.recall({
            threadId: state.threadId,
            resourceId: state.resourceId,
            perPage: false,
          });
          found = findEntry(messages);
        }
        if (!found) return undefined;
        const { approval, entry } = found;
        return {
          ...(entry.delegatedRunId ? { runId: entry.delegatedRunId } : {}),
          ...(entry.delegatedToolCallId || entry.delegatedToolName
            ? {
                isAgentSuspend: true,
                delegatedToolCallId: entry.delegatedToolCallId,
                delegatedToolName: entry.delegatedToolName,
              }
            : {}),
          ...(approval
            ? { requireToolApproval: entry.parentToolName ? { toolName: entry.toolName, args: entry.args } : true }
            : {
                resumeSchema: toResumeJsonSchema(entry.resumeSchema),
                ...(entry.__toolResumeSchema ? { __toolResumeSchema: true } : {}),
              }),
        };
      };

      const suspendToolCall = async (
        suspendPayload: any,
        suspendOptions: SuspendOptions | undefined,
        beforePersist: typeof assertOwned,
      ) => {
        wasSuspended = true;
        // When a delegated sub-agent requests approval, the delegation tool
        // wrapper passes its inner suspended run id via `suspendOptions.runId`
        // (see the agent-tool wrapper's `suspend(..., { runId, isAgentSuspend })`).
        // Persist it with the approval so the resume leg targets that inner
        // run instead of restarting the sub-agent from scratch.
        const delegatedRunId =
          typeof suspendOptions?.runId === 'string' && suspendOptions.runId !== runId
            ? suspendOptions.runId
            : undefined;
        // Set by the agent-tool wrapper when a delegated sub-agent paused: the sub-agent's own
        // tool call. Carried alongside the delegation call, which stays the resume key. Ignored
        // unless the wrapper raised the pause, so a plain tool's suspend options can't set it.
        const fromDelegate = suspendOptions?.isAgentSuspend === true;
        const delegatedToolCallId =
          fromDelegate && typeof suspendOptions?.delegatedToolCallId === 'string'
            ? suspendOptions.delegatedToolCallId
            : undefined;
        const delegatedToolName =
          fromDelegate && typeof suspendOptions?.delegatedToolName === 'string'
            ? suspendOptions.delegatedToolName
            : undefined;
        if (suspendOptions?.requireToolApproval) {
          const innerApproval =
            typeof suspendOptions.requireToolApproval === 'object' && suspendOptions.requireToolApproval
              ? suspendOptions.requireToolApproval
              : typeof suspendPayload?.requireToolApproval === 'object' && suspendPayload?.requireToolApproval
                ? suspendPayload.requireToolApproval
                : null;

          const approvalToolName = innerApproval?.toolName ?? toolName;
          const approvalArgs = innerApproval?.args !== undefined ? innerApproval.args : args;

          // Tool is requesting approval during execution
          await stopGoalActivity({ agentId: initData.agentId, runId });

          // What the tool passed along with its approval request, as a suspension carries its payload.
          // Not for a delegated pause: there the payload is the wrapper's copy of the sub-agent's
          // approval, whose args would be stored without their transcript transform.
          const approvalPayload = fromDelegate ? {} : await approvalSuspendPayload(suspendPayload);

          // Add approval metadata to message before persisting
          await recoverInvocation();
          addToolMetadata({
            type: 'approval',
            // Stored too, so a client can read it after a reload.
            suspendPayload: approvalPayload.transcript,
            resumeSchema: approvalResumeSchema,
            delegatedRunId,
            delegatedToolCallId,
            delegatedToolName,
            ...(innerApproval ? { approvalToolName, approvalArgs } : {}),
          });

          await doFlush(undefined, beforePersist);

          if (pubsub) {
            const approvalChunk = await applyToolPayloadTransformToChunk(
              {
                type: 'tool-call-approval' as const,
                runId,
                from: ChunkFrom.AGENT,
                payload: {
                  toolCallId,
                  toolName: approvalToolName,
                  args: approvalArgs,
                  ...(approvalPayload.display !== undefined ? { suspendPayload: approvalPayload.display } : {}),
                  ...(delegatedToolCallId ? { delegatedToolCallId } : {}),
                  ...(delegatedToolName ? { delegatedToolName } : {}),
                  resumeSchema: approvalResumeSchema,
                  updatedAt: Date.now(),
                  usage: typedInput.stepUsage,
                },
              },
              {
                policy: toolPayloadTransform,
                tools: toolsForTransform,
                logger: logger as any,
              },
            );
            await publishAfterPersist(target => publishApprovalPrompt(approvalChunk, target));
          }

          if (pubsub) {
            await publishAfterPersist(target =>
              emitSuspendedEvent(target, runId, {
                toolCallId,
                toolName: approvalToolName,
                args: approvalArgs,
                ...(approvalPayload.display !== undefined ? { suspendPayload: approvalPayload.display } : {}),
                type: 'approval',
                resumeSchema: approvalResumeSchema,
              }),
            );
          }
          await fireSuspendHooks(approvalToolName, 'approval');

          await endSpansAsSuspended({ toolCallId, toolName: approvalToolName, reason: 'approval' });

          return suspend(
            {
              type: 'approval',
              requireToolApproval: { toolCallId, toolName: approvalToolName, args: approvalArgs },
              // Persist the inner suspended run id in the workflow snapshot,
              // partitioned per tool call (resumeLabel = toolCallId), so the
              // resume leg can recover it even if message metadata is stale.
              ...(delegatedRunId ? { suspendedToolRunId: delegatedRunId } : {}),
              scopeGrant: effectiveScopeGrant(),
              ...capturedForAfterSave(),
              ...runAutoResumeSuspendPayload(
                segmentAutoResume(requestContext, runId),
                getRunRegistryEntry(runId, mastra as Mastra | undefined),
                agentOptions,
              ),
            },
            { resumeLabel: toolCallId },
          );
        }
        // General tool suspension (e.g., tool calls context.agent.suspend())
        const suspendedEventData: AgentSuspendedEventData = {
          toolCallId,
          toolName,
          args,
          suspendPayload,
          type: 'suspension',
          resumeSchema: suspendOptions?.resumeSchema,
        };

        // Add suspension metadata to message before persisting
        await recoverInvocation();
        // Stored as a JSON string: a schema object passed to `suspend()` doesn't survive persistence,
        // and a replayed step rebuilds this suspension from the stored entry.
        const storedResumeSchema = toResumeJsonSchema(suspendOptions?.resumeSchema);
        addToolMetadata({
          type: 'suspension',
          suspendPayload,
          resumeSchema: storedResumeSchema ? JSON.stringify(storedResumeSchema) : undefined,
          toolResumeSchema: (suspendOptions as { __toolResumeSchema?: boolean } | undefined)?.__toolResumeSchema,
          delegatedRunId,
          delegatedToolCallId,
          delegatedToolName,
        });

        await doFlush(undefined, beforePersist);

        if (pubsub) {
          const suspensionChunk = await applyToolPayloadTransformToChunk(
            {
              type: 'tool-call-suspended' as const,
              runId,
              from: ChunkFrom.AGENT,
              payload: {
                toolCallId,
                toolName,
                ...(delegatedToolCallId ? { delegatedToolCallId } : {}),
                ...(delegatedToolName ? { delegatedToolName } : {}),
                suspendPayload,
                args,
                resumeSchema: suspendOptions?.resumeSchema,
                usage: typedInput.stepUsage,
              },
            },
            {
              policy: toolPayloadTransform,
              tools: toolsForTransform,
              logger: logger as any,
            },
          );
          // Marked processed: plain enqueues the suspension prompt past the output processors.
          await publishAfterPersist(target => emitChunkEvent(target, runId, suspensionChunk, finalMark));
          await publishAfterPersist(target => emitSuspendedEvent(target, runId, suspendedEventData));
        }
        await fireSuspendHooks(toolName, 'suspend');

        await endSpansAsSuspended({ toolCallId, toolName, reason: 'suspension' });

        return suspend(
          {
            type: 'suspension',
            toolCallSuspended: suspendPayload,
            toolCallId,
            toolName,
            resumeLabel: suspendOptions?.resumeLabel,
            // The schema this suspension advertised, so resume validates against it. (#33166)
            ...(suspendOptions?.resumeSchema !== undefined &&
            !(suspendOptions as { __toolResumeSchema?: boolean }).__toolResumeSchema
              ? { __resumeSchema: toResumeJsonSchema(suspendOptions.resumeSchema) }
              : {}),
            // Persist the inner suspended run id in the workflow snapshot,
            // partitioned per tool call (resumeLabel = toolCallId), so the
            // resume leg continues the delegate's suspended run instead of
            // restarting it (#20496; mirrors the approval branch above).
            ...(delegatedRunId ? { suspendedToolRunId: delegatedRunId } : {}),
            scopeGrant: effectiveScopeGrant(),
            ...capturedForAfterSave(),
            ...runAutoResumeSuspendPayload(
              segmentAutoResume(requestContext, runId),
              getRunRegistryEntry(runId, mastra as Mastra | undefined),
              agentOptions,
            ),
          },
          { resumeLabel: toolCallId },
        );
      };
      // Raw `Tool` instances resolved from the Mastra registry (the cross-process
      // fallback path) are not wrapped by CoreToolBuilder, so they only get a
      // `writer` from here — mirrors the non-durable tool-call-step. Registry tools
      // go through CoreToolBuilder, which builds its own ToolStream, so this one is
      // created only if the tool actually reads it.
      const toolOptions = defineLazyWriter(
        toolOptionsWithoutWriter,
        () => new ToolStream({ prefix: 'tool', callId: toolCallId, name: toolName, runId }, outputWriter),
      );

      // Live-attempt barrier only. Durable recovery must use persisted task and
      // transcript state because this Promise does not survive workflow replay.
      // `validationError` is read from the result in `onResult`, in the process that ran the
      // task, so an awaited call can map its result after the stored copy dropped the marker.
      let resolveReconciliation!: (outcome: { error?: unknown; validationError?: ModelFacingValidationError }) => void;
      const reconciliationComplete = new Promise<{ error?: unknown; validationError?: ModelFacingValidationError }>(
        resolve => {
          resolveReconciliation = resolve;
        },
      );
      // Marked here so a later step needn't resolve the tool to know it ran a workflow (#30219).
      const backgroundResultMetadata = (taskId: string, status: 'running' | 'completed' | 'failed') =>
        withAgentWorkflowToolMarker(
          {
            ...typedInput.providerMetadata,
            mastra: {
              ...(typeof typedInput.providerMetadata?.mastra === 'object' ? typedInput.providerMetadata.mastra : {}),
              backgroundTask: { taskId, status },
            },
          },
          tool,
        );
      /**
       * Publishes a marked tool-error for the call with a fixed message and nothing from the tool, so
       * readers learn the call ended without seeing a result its processors did not clear.
       * @param marks - `notForThread` when the run already parked or ended, as for the completion it replaces
       */
      const publishFixedToolError = async (
        bgRunId: string,
        task: { taskId: string; status: 'completed' | 'failed' },
        message: string,
        marks?: { notForThread: true },
      ) => {
        if (!pubsub) return;
        try {
          await emitChunkEvent(
            pubsub,
            bgRunId,
            {
              type: 'tool-error',
              runId: bgRunId,
              from: ChunkFrom.AGENT,
              payload: {
                toolCallId,
                toolName,
                error: { name: 'DurableOutputProcessorError', message },
                providerMetadata: backgroundResultMetadata(task.taskId, task.status),
              },
            } as ChunkType,
            true,
            marks,
          );
        } catch (emitError) {
          logger?.error?.('[DurableAgent] Failed to publish a background task result', {
            runId,
            toolCallId,
            error: emitError,
          });
        }
      };
      /**
       * Publishes what a finished background task reports on its run's stream: the result or error, and
       * the call it belongs to when that call is replayed. Plain enqueues these on the run's stream, so
       * the output processors run over them, and drops them once the run's stream has closed. Here they
       * go through the run's output processors while the run executes, as the step's own results do: a
       * processor may drop one, a block publishes a tripwire. They are processed unless the run is known
       * to have ended: this process finished it, or its stored status is terminal; an evicted entry is not.
       * A parked run, and one whose status is not stored, count as live. A run known to have ended, a run
       * whose call replaced the processors, and a process that cannot learn them publish unmarked for
       * readers. A run another process finished may not show as ended yet, so a completion just after
       * its end can still run the processors, whose output then goes out after FINISH, unread.
       *
       * When the processors fail, or cannot be listed, before anything for the call went out, the raw
       * chunk could leak what a redaction processor exists to hide, so a fixed tool-error for the call
       * goes out instead, marked, carrying nothing from the tool; plain's stream errors there. A failure
       * after something went out (a held part that fails as it is released) and a failed publish are
       * logged and end the call's chunks there. The result is still saved through onResult.
       *
       * The task's hooks (saving the result, announcing the task's completion) do not wait for this, so
       * a processor may wait for that completion. The run waits instead: a background check before its
       * step goes on and the finish before FINISH await what this process is still publishing, at most
       * 30 s each, after which the chunks follow whenever the processors finish. A check or finish
       * executed by another process does not see these and does not wait.
       * @param bgRunId - The run that dispatched the task
       * @param chunks - The chunks to publish, in order
       * @param task - The task's id and how it ended, for the tool-error that replaces them on a failure
       */
      const publishBackgroundCompletion = async (
        bgRunId: string,
        chunks: ChunkType[],
        task: { taskId: string; status: 'completed' | 'failed' },
        completion: CompletionOutcome,
      ) => {
        if (!pubsub || chunks.length === 0) return;
        const publishProcessorFailure = async (error: unknown) => {
          logger?.error?.('[DurableAgent] Output processors failed on a background task result', {
            runId,
            toolCallId,
            error,
          });
          // It replaces the completion, so it reaches a produced thread only when the completion would have.
          const marks = (await isAfterRun()) ? ({ notForThread: true } as const) : undefined;
          await completion.publish({ type: 'tool-error' }, () =>
            publishFixedToolError(bgRunId, task, BACKGROUND_RESULT_PROCESSOR_FAILURE, marks),
          );
        };
        let pipeline: DurableOutputPipeline = { final: false };
        // A completion that arrives once the run parked or ended is one plain drops, since its stream is closed. It
        // still reaches run-stream readers, but never a produced thread stream, which no reader closes for it. Whether
        // it is processed is decided apart, below.
        let afterRun = true;
        /**
         * Whether the run parked or ended, read again until it did: output processors can run while the run parks, so
         * a chunk they release is checked when it goes out. Only a positive signal counts, as for the processing
         * below: a missing status says nothing.
         */
        const isAfterRun = async () => {
          if (!afterRun) {
            afterRun =
              hasRunEnded(runId, mastra as Mastra | undefined) ||
              (await hasRunEndedInStorage(mastra as Mastra | undefined, runId)) ||
              (await isRunParkedInStorage(mastra as Mastra | undefined, runId));
          }
          return afterRun;
        };
        if (bgRunId === runId && !leavesOutputToCaller) {
          const entry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
          afterRun = false;
          await isAfterRun();
          if (entry?.outputProcessors?.length === 0) {
            // No output processors here: the chunks are final as they are, whatever the run's status.
            pipeline = { final: true };
          } else if (
            // Processed unless the run is known to have ended. Whether a live run's status is persisted
            // depends on the snapshot policy and the engine, and a registry entry can be evicted while the
            // run goes on, so only a positive signal counts as the end: this process finished the run, or
            // its stored status is terminal. A run in any other state gets its processors, rebuilt when
            // the entry is gone, rather than a raw result.
            !hasRunEnded(runId, mastra as Mastra | undefined) &&
            !(await hasRunEndedInStorage(mastra as Mastra | undefined, runId))
          ) {
            try {
              pipeline = await resolveOutputPipeline({
                mastra: mastra as Mastra | undefined,
                runId,
                input: initData as unknown as DurableAgenticWorkflowInput,
                requestContext,
                logger,
              });
            } catch (error) {
              return publishProcessorFailure(error);
            }
          }
        }
        // CompletionOutcome records when the call's outcome (its result, an error or a tripwire) reached the
        // run stream: a failure after that cannot be reported as the outcome, since readers already have one.
        // The re-sent tool call and data a processor writes are not an outcome, so a failure after them still
        // reports one. Once the run gave the call up, nothing more goes out for it.
        const publish = (chunk: ChunkType, final?: true) =>
          completion.publish(chunk, async () => {
            try {
              // An unfinished completion reaches run-stream readers as today, whose reader may still process it, but
              // never a produced thread stream, which no reader processes; nor does one that arrived after the run.
              const forThread = final && !(await isAfterRun());
              await emitChunkEvent(pubsub, bgRunId, chunk, final, forThread ? undefined : { notForThread: true });
            } catch (error) {
              throw new DurableChunkPublishError(error);
            }
          });
        for (const chunk of chunks) {
          try {
            if (!pipeline.final) {
              await publish(chunk);
              continue;
            }
            await processAndEmitChunk(chunk, {
              runner: pipeline.runner,
              processorStates: pipeline.processorStates,
              requestContext: pipelineRequestContext(
                getRunRegistryEntry(runId, mastra as Mastra | undefined),
                runId,
                requestContext,
              ),
              messageList,
              endSpansAfterProcessing: true,
              // Plain enqueues what processOutputStream writes past the output processors.
              streamWriter: { custom: async data => publish(data as ChunkType, true) },
              emitChunk: processed => publish(processed, true),
            });
          } catch (error) {
            // Nothing more goes out for this call after a failure.
            if (error instanceof DurableChunkPublishError) {
              logger?.error?.('[DurableAgent] Failed to publish a background task result', {
                runId,
                toolCallId,
                error: error.cause,
              });
              return;
            }
            if (completion.published) {
              logger?.error?.('[DurableAgent] Output processors failed on a background task result already published', {
                runId,
                toolCallId,
                error,
              });
              return;
            }
            return publishProcessorFailure(error);
          }
        }
      };
      let backgroundCompletionPublished: Promise<void> = Promise.resolve();

      // Background task dispatch via the shared dispatch ladder with the
      // durable policy: steps replay under at-least-once redelivery, so an
      // already-running task is restarted to reattach hooks and
      // ladder failures degrade to sync execution to preserve forward
      // progress across transport/store boundaries.
      const bgOutcome = await dispatchBackgroundTool({
        existingRunningTask: 'restart',
        dispatchFailure: 'fallback-to-sync',
        backgroundTaskManager: bgManager,
        agentBackgroundConfig: bgConfig,
        managerConfig: bgManager?.config,
        toolBackgroundConfig: toolBgConfig,
        llmBgOverrides,
        args: cleanedArgs,
        toolName,
        toolCallId,
        agentId: initData.agentId,
        threadId: state?.threadId,
        resourceId: state?.resourceId,
        runId,
        // Only a resume of a previously-suspended call may reattach to a
        // suspended background task; a fresh call must dispatch its own.
        resumeData: isResumingFromSuspension ? resumeData : undefined,
        logger: logger as any,
        adoptPersistedTask: true,
        emitTaskStarted: async task => {
          // Emit background-task-started chunk via PubSub
          if (pubsub) {
            // Marked processed: plain enqueues it past the output processors.
            await emitChunkEvent(
              pubsub,
              runId,
              {
                type: 'background-task-started' as any,
                runId,
                from: ChunkFrom.AGENT,
                payload: {
                  taskId: task.id,
                  toolName,
                  toolCallId,
                },
              },
              finalMark,
            );
          }
        },
        taskContext: info => ({
          executor: {
            execute: async (taskArgs: any, taskContext: any) => {
              const taskId = info.getTaskId()!;
              const execution = await executeAdoptedBackgroundOperation({
                taskId,
                disposition: info.disposition === 'awaited' ? 'awaited' : 'deferred',
                abortSignal: taskContext?.abortSignal ?? toolAbortSignal,
                execute: background =>
                  tool.execute!(taskArgs, {
                    ...toolOptions,
                    isBackgroundTask: true,
                    abortSignal: taskContext?.abortSignal ?? toolAbortSignal,
                    background,
                    [BACKGROUND_WORK_CONTEXT]: {
                      originRunId: runId,
                      originToolCallId: toolCallId,
                      taskId,
                      invocationKind: isAgentTool ? 'agent' : 'tool',
                      disposition: info.disposition === 'awaited' ? 'awaited' : 'deferred',
                    },
                    ...(taskContext?.resumeData !== undefined
                      ? { resumeData: taskContext.resumeData, suspendPayload: taskContext.suspendPayload }
                      : {}),
                    // Framework-resolved delegated run id recovered from persisted
                    // suspension state (#23739) — never the model-authored one.
                    suspendedToolRunId: taskContext?.suspendedToolRunId,
                    suspend: async (data?: unknown, options?: SuspendOptions) => {
                      // The run may have settled and stopped fencing its writes. The suspension's
                      // memory save carries the run's claim, so storage rejects it once a successor
                      // raised the memory fence, even when it lands after the ownership check (#30182).
                      const publishes: CapturedPublish[] = [];
                      capturingBackgroundSuspension = publishes;
                      try {
                        await runFencedToClaim(claimFenceArgs, () =>
                          suspendToolCall(data, options, assertSuspensionNotSuperseded),
                        );
                      } finally {
                        capturingBackgroundSuspension = undefined;
                      }
                      // Captured before the task is stored as suspended, which happens once the tool returns.
                      const request = await taskContext?.suspend?.(data, options);
                      if (request !== undefined) backgroundSuspensionBatches.push({ request, publishes });
                    },
                    outputWriter: async (chunk: any) => {
                      await taskContext?.onProgress?.(chunk);
                      return toolOptions.outputWriter?.(chunk);
                    },
                  } as any),
                onCancelError: error => logger?.warn('Failed to cancel adopted background operation', error),
              });

              if (!execution.adopted) {
                return execution.result;
              }

              const outputValidation = validateToolOutput(
                resolveToolOutputValidationSchema(tool),
                execution.result,
                toolName,
                false,
              );
              return outputValidation.error ?? outputValidation.data;
            },
          },
          onChunk: (chunk: any) => {
            if (!pubsub) return;
            try {
              const bgRunId = chunk.payload.runId;
              const completionChunks: ChunkType[] = [];
              // Emit tool-call chunk so UIs can render the invocation inline
              if (bgRunId !== runId || (bgRunId === runId && resumeData != null)) {
                completionChunks.push({
                  type: 'tool-call',
                  runId: bgRunId,
                  from: ChunkFrom.AGENT,
                  payload: {
                    toolCallId: chunk.payload.toolCallId,
                    toolName: chunk.payload.toolName,
                    args: cleanedArgs,
                    title: getToolTitle(tool),
                  },
                } as ChunkType);
              }

              if (chunk.type === 'background-task-completed') {
                completionChunks.push({
                  type: 'tool-result',
                  runId: bgRunId,
                  from: ChunkFrom.AGENT,
                  payload: {
                    toolCallId: chunk.payload.toolCallId,
                    toolName: chunk.payload.toolName,
                    args: cleanedArgs,
                    // Match the awaited step result below: a void result is reported as null.
                    result:
                      info.disposition === 'awaited' && chunk.payload.result === undefined
                        ? null
                        : chunk.payload.result,
                    providerMetadata: backgroundResultMetadata(chunk.payload.taskId, 'completed'),
                    providerExecuted,
                  },
                } as ChunkType);
              } else if (chunk.type === 'background-task-failed') {
                completionChunks.push({
                  type: 'tool-error',
                  runId: bgRunId,
                  from: ChunkFrom.AGENT,
                  payload: {
                    toolCallId: chunk.payload.toolCallId,
                    toolName: chunk.payload.toolName,
                    error: chunk.payload.error,
                    args: cleanedArgs,
                    providerMetadata: backgroundResultMetadata(chunk.payload.taskId, 'failed'),
                  },
                } as ChunkType);
              }
              const task = {
                taskId: chunk.payload.taskId,
                status: chunk.type === 'background-task-failed' ? ('failed' as const) : ('completed' as const),
              };
              // The task's hooks do not wait for these: saving the result and announcing the task's
              // completion must not depend on output processors, which may themselves wait for that
              // completion. The run waits for them instead, before the step after a background check
              // and before FINISH, in this process.
              const completion = new CompletionOutcome();
              backgroundCompletionPublished = backgroundCompletionPublished.then(() =>
                publishBackgroundCompletion(bgRunId, completionChunks, task, completion),
              );
              const runEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined) ?? registryEntry;
              if (runEntry) {
                trackCompletionPublish(runEntry, backgroundCompletionPublished, async () => {
                  // The run finishes without the processed result: the stream gets a terminal outcome for
                  // the call instead, and the result, published whenever the processors finish, is dropped.
                  // A result already in flight settles first, so readers get one outcome either way.
                  await completion.abandon(() =>
                    publishFixedToolError(bgRunId, task, BACKGROUND_RESULT_STILL_PROCESSING),
                  );
                });
              }
            } catch {
              // PubSub may be closed — ignore
            }
          },

          onResult: async (params: any) => {
            if (!messageList) {
              if (info.disposition === 'awaited') {
                const error = new Error('Cannot reconcile an awaited background task without a message list');
                resolveReconciliation({ error });
                throw error;
              }
              resolveReconciliation({});
              return;
            }

            try {
              // Resolve the mapping tool at completion time: the registry entry
              // may have been rebuilt (or expired) if the task finished after a
              // process restart.
              const liveEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
              const mappingTool = liveEntry?.tools?.[toolName] ?? tool;
              const baseProviderMetadata = withAgentWorkflowToolMarker(typedInput.providerMetadata, mappingTool);
              // Resolve the tool-level transform from the live registry at
              // completion, since the entry may have been rebuilt after dispatch.
              // Use the same resolved run/agent/Mastra policy as the other chunks.
              const transformForTranscript = async (result: unknown) => {
                const failed = params.status === 'failed';
                const transformCarrier = await applyToolPayloadTransformToChunk(
                  {
                    type: failed ? 'tool-error' : 'tool-result',
                    payload: {
                      toolCallId: params.toolCallId,
                      toolName: params.toolName,
                      args: cleanedArgs,
                      ...(failed ? { error: params.error } : { result: params.result }),
                    },
                    metadata: {} as Record<string, any>,
                  },
                  {
                    policy: toolPayloadTransform,
                    toolTransform: (mappingTool as { transform?: any })?.transform,
                    tools: toolsForTransform,
                    logger: logger as any,
                    transformInput: {
                      providerMetadata: typedInput.providerMetadata as Record<string, unknown> | undefined,
                    },
                  },
                );
                const transcriptArgsTransform = getTransformedToolPayload(
                  transformCarrier.metadata,
                  'transcript',
                  'input-available',
                );
                const transcriptResultTransform = getTransformedToolPayload(
                  transformCarrier.metadata,
                  'transcript',
                  failed ? 'error' : 'output-available',
                );
                return {
                  transcriptArgs: hasTransformedToolPayload(transcriptArgsTransform)
                    ? transcriptArgsTransform.transformed
                    : cleanedArgs,
                  transcriptResult: hasTransformedToolPayload(transcriptResultTransform)
                    ? transcriptResultTransform.transformed
                    : result,
                  providerMetadata: withToolPayloadTransformProviderMetadata(
                    baseProviderMetadata as any,
                    transformCarrier.metadata,
                  ) as any,
                };
              };
              const toModelOutput = mappingTool.toModelOutput;
              // Later steps apply this result again (see below); they reuse these instead of calling the tool's hooks twice.
              let transcript: ReturnType<typeof transformForTranscript> | undefined;
              let modelOutput: Promise<unknown> | undefined;
              const applyTo = (list: MessageList, flush: () => Promise<void>) =>
                applyBackgroundToolResult({
                  params,
                  currentRunId: runId,
                  hasResumeData: resumeData != null,
                  args: cleanedArgs,
                  messageList: list,
                  approvalGrant: approvalGrant as Record<string, unknown> | undefined,
                  baseProviderMetadata: baseProviderMetadata as any,
                  transformForTranscript: result => (transcript ??= transformForTranscript(result)),
                  toModelOutput:
                    toModelOutput && (output => (modelOutput ??= Promise.resolve().then(() => toModelOutput(output)))),
                  // Respect a custom idGenerator for the fallback appended message —
                  // parity with main, which reads generateId from its run scope.
                  generateId: mastra ? () => (mastra as Mastra).generateId() : undefined,
                  logger: logger as any,
                  flush,
                });
              // Changing an unverified copy would leave it marked for any later flush to save.
              if (!invocationUnverified) {
                await applyTo(messageList, async () => {
                  const threadId = state?.threadId;
                  if (saveQueueManager && threadId && !state?.memoryConfig?.readOnly) {
                    // Like a late suspend, the result can land after the run settled: the write carries its claim.
                    try {
                      await runFencedToClaim(claimFenceArgs, () =>
                        saveQueueManager.flushMessages(messageList, threadId, state.memoryConfig, {
                          // A suspension may have failed recovery while the result was being applied.
                          beforePersist: skipUnverified(messageList, assertNotSuperseded),
                        }),
                      );
                    } catch (error) {
                      if (!(error instanceof UnverifiedToolCallMessageError)) throw error;
                    }
                  }
                });
              }
              if (info.disposition !== 'awaited' && liveEntry) {
                // Later steps rebuild the transcript from workflow state; they apply this result too.
                recordBackgroundResult(liveEntry, params.taskId, params.toolCallId, reconciliationComplete).apply =
                  list => applyTo(list, async () => {});
              }
              resolveReconciliation({
                validationError:
                  params.status === 'completed' ? getModelFacingValidationError(params.result) : undefined,
              });
              if (info.disposition !== 'awaited' && state?.threadId && state?.resourceId) {
                const owner = Object.values(mastra?.listAgents?.() ?? {}).find(agent => agent.id === initData.agentId);
                void owner?.__notifyBackgroundTaskFinished({
                  threadId: state.threadId,
                  resourceId: state.resourceId,
                  taskId: params.taskId,
                  toolCallId: params.toolCallId,
                  toolName: params.toolName,
                  status: params.status === 'failed' ? 'failed' : 'completed',
                  requestContext: restoreRequestContext(
                    initData.requestContextEntries,
                    requestContext,
                    getLiveRunRequestContext(registryEntry, runId, requestContext),
                    scopeGrant,
                  ),
                });
              }
            } catch (error) {
              resolveReconciliation({ error });
              throw error;
            }
          },

          onExecution: async (params: any) => {
            // Like onResult: an unverified copy of the tool call message is not changed or saved. A
            // suspension checks the saved copy again instead, and is recorded once that check succeeds.
            // Called with `suspendedAt` once the task is stored as suspended.
            const verifying = invocationUnverified && !!params.suspendedAt;
            const threadId = state?.threadId;
            const saves = !!saveQueueManager && !!threadId && !state?.memoryConfig?.readOnly;
            if (!messageList || (invocationUnverified && !(verifying && saves))) {
              if (params.suspendedAt) await publishBackgroundSuspension(params.suspendRequest, params.suspendedAt);
              return;
            }
            const list = messageList;
            const apply = () =>
              applyBackgroundToolExecution({
                params,
                args: cleanedArgs,
                messageList: list,
                transformChunk: chunk =>
                  applyToolPayloadTransformToChunk(chunk, {
                    policy: toolPayloadTransform,
                    tools: toolsForTransform,
                    logger: logger as any,
                  }),
              });

            // Flush to storage so the metadata update (especially an open suspension)
            // is persisted. Unlike the regular agent which has a single long-lived
            // messageList, the durable agent's workflow state is serialized before
            // this async callback fires, so we must flush directly.
            // A superseded execution skips the write. The hook runs outside this
            // step (the background-task manager calls it), so the error is not
            // rethrown: that would fail the task instead of stopping the step.
            // Applied now as well as before the save: copies of this list taken before the save
            // runs (the run's finish save included) must already hold the update. Applying makes
            // the message a response, so staleness is judged first. A suspension being verified
            // changes the copy only once the saved copy has replaced it.
            const stale = saves && (verifying || mayBeStale(list));
            if (!verifying) await apply();
            if (!saves) {
              if (params.suspendedAt) await publishBackgroundSuspension(params.suspendRequest, params.suspendedAt);
              return;
            }
            try {
              await runFencedToClaim(claimFenceArgs, () =>
                saveQueueManager.flushMessages(list, threadId, state.memoryConfig, {
                  // The saved update starts from the saved copy, read inside the save queue so this
                  // thread's earlier saves (another background task's included) have landed first.
                  beforePersist: skipUnverified(list, async () => {
                    await assertNotSuperseded();
                    const refreshed = stale && (await refreshRetainedInvocation(list));
                    // The saved copy replaced the one at hand, so this step's copy is checked again. Not
                    // when this step saves through another list, whose copy the refresh left as it was.
                    if (verifying && refreshed && persistMessageList === list) invocationUnverified = false;
                    if (invocationUnverified) throw new UnverifiedToolCallMessageError();
                    // Applied again whether or not this task refreshed: another task's refresh, run since this
                    // update was first applied, may have replaced the copy. The update is idempotent.
                    await apply();
                  }),
                }),
              );
            } catch (error) {
              if (error instanceof UnverifiedToolCallMessageError) {
                if (params.suspendedAt) await publishBackgroundSuspension(params.suspendRequest, params.suspendedAt);
                return;
              }
              if (!isExecutionFenceError(error)) throw error;
              logger?.debug?.('[DurableAgent] Skipped background-task metadata flush: execution superseded', {
                runId,
                toolCallId: params.toolCallId,
              });
            }
            if (params.suspendedAt) await publishBackgroundSuspension(params.suspendRequest, params.suspendedAt);
          },

          onComplete: toolBgConfig?.onComplete ?? bgConfig?.onTaskComplete,
          onFailed: toolBgConfig?.onFailed ?? bgConfig?.onTaskFailed,
        }),
      });

      if (bgOutcome.status !== 'sync') {
        if (bgOutcome.disposition === 'awaited') {
          let completedTask: Awaited<ReturnType<typeof bgOutcome.waitForCompletion>>;
          try {
            completedTask = await bgOutcome.waitForCompletion({ abortSignal: toolAbortSignal, settleOnSuspend: true });
          } catch (error) {
            if (!toolAbortSignal?.aborted || error !== toolAbortSignal.reason) throw error;
            return {
              ...typedInput,
              args: cleanedArgs,
              result: TOOL_ABORT_NOTICE,
              aborted: true,
              ...runStopOf(toolAbortSignal, registryEntry?.abortSignal),
            };
          }
          // The tool asked for input: its `suspend()` already suspended this step the way an inline
          // tool's does, so the run pauses here. Resuming the tool call resumes the parked task.
          if (completedTask.status === 'suspended') {
            // A replayed step adopts a task that suspended earlier without running the tool, so it
            // raises the stored suspension itself to pause the run again.
            if (!wasSuspended) {
              await suspendToolCall(completedTask.suspendPayload, await storedSuspendOptions(), assertOwned);
            }
            return { ...typedInput, args: cleanedArgs };
          }
          // Cancellation deregisters the task context without calling onResult, so there is no reconciliation to await.
          let reconciledValidationError: ModelFacingValidationError | undefined;
          if (completedTask.status !== 'cancelled') {
            const reconciliation = await reconciliationComplete;
            if (reconciliation.error) {
              throw reconciliation.error;
            }
            reconciledValidationError = reconciliation.validationError;
          }

          if (completedTask.status !== 'completed') {
            throw new Error(
              completedTask.error?.message ??
                `Background task ${completedTask.status.replace('_', ' ')}: ${completedTask.id}`,
            );
          }

          // The task's chunk goes through the output processors on its own, often after this step returns, so
          // the stream may show a rewritten result. Run hooks report the stored one only when no processor here
          // rewrites streamed chunks.
          const streamProcessors = outputEntry()?.outputProcessors;
          const hiddenFromRunHooks =
            !streamProcessors ||
            streamProcessors.some(processor =>
              isProcessorWorkflow(processor)
                ? processor.__processOutputStream !== false
                : typeof processor.processOutputStream === 'function',
            );
          return {
            ...typedInput,
            args: cleanedArgs,
            // Normalize a void result to null like executeToolCall does, so the loop continues.
            result: completedTask.result === undefined ? null : completedTask.result,
            ...(hiddenFromRunHooks ? { hiddenFromRunHooks: true } : {}),
            providerMetadata: backgroundResultMetadata(bgOutcome.taskId, 'completed'),
            // Map a validation error here: llm-mapping only sees the stored copy, which lost the marker.
            ...(reconciledValidationError
              ? {
                  providerMetadata: await computeModelOutputProviderMetadata({
                    tool: getRunRegistryEntry(runId, mastra as Mastra | undefined)?.tools?.[toolName] ?? tool,
                    toolName,
                    toolCallId,
                    result: completedTask.result,
                    validationError: reconciledValidationError,
                    existingProviderMetadata: backgroundResultMetadata(bgOutcome.taskId, 'completed'),
                  }),
                  modelOutputComputed: true,
                }
              : {}),
            ...(bgOutcome.status === 'started' ? (approvalGrant ?? {}) : {}),
            ...(processorDataParts.length ? { processorDataParts } : {}),
          };
        }

        // Lets the background check wait for this task's result to be applied once it finishes.
        const dispatchEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
        if (dispatchEntry) recordBackgroundResult(dispatchEntry, bgOutcome.taskId, toolCallId, reconciliationComplete);

        if (bgOutcome.status === 'started') {
          // Return placeholder result so the LLM can continue
          return {
            ...typedInput,
            args: cleanedArgs,
            result: bgOutcome.placeholder,
            providerMetadata: backgroundResultMetadata(bgOutcome.taskId, 'running'),
            ...(approvalGrant ?? {}),
          };
        }
        return {
          ...typedInput,
          args: cleanedArgs,
          result: bgOutcome.placeholder,
          providerMetadata: backgroundResultMetadata(bgOutcome.taskId, 'running'),
        };
      }

      // Read-and-clear the delegation bail signal (`ctx.bail()` from an
      // onDelegationComplete hook). The sub-agent tool wrapper writes the
      // flag by-reference to the RequestContext instance captured when the
      // tool was BUILT — the registry's live instance in-process, or the
      // context restored by rebuildRunToolsFromMastra cross-process. On the
      // evented engine every step rehydrates its own RequestContext copy from
      // its event payload, so that write never reaches the llm-mapping step's
      // instance and bail used to cost one extra LLM turn (G3). Consuming the
      // flag here — same process and same instances as tool execution — and
      // carrying it on the serializable step output stops the loop in the
      // same iteration on every engine.
      const consumeDelegationBailSignal = ():
        | { delegationBailed: true; tracingDelegationFailure?: SpanTermination }
        | undefined => {
        let bailed = false;
        let failure: SpanTermination | undefined;
        for (const rc of [
          registryEntry?.requestContext,
          registryEntry?.toolsRequestContext,
          rebuiltRequestContext,
          requestContext,
        ]) {
          if (rc?.get('__mastra_delegationBailed')) {
            bailed = true;
            rc.set('__mastra_delegationBailed', false);
            failure = takeDelegationFailure(rc) ?? failure;
          }
        }
        if (!bailed) return undefined;
        // The run-registry copy keeps older @mastra/inngest finalizers working in-process.
        if (registryEntry) registryEntry.tracingDelegationFailure = failure;
        return { delegationBailed: true, ...(failure ? { tracingDelegationFailure: failure } : {}) };
      };
      // A tool that finished the run's work marks the context it was built with, like a bail.
      const consumeEndRunSignal = (): { endsRun: true } | undefined => {
        let ended = false;
        for (const rc of [
          toolRequestContext,
          registryEntry?.requestContext,
          registryEntry?.toolsRequestContext,
          rebuiltRequestContext,
          requestContext,
        ]) {
          if (takeEndRunAfterStep(rc)) ended = true;
        }
        return ended ? { endsRun: true } : undefined;
      };
      let mappingFailure: { error: unknown } | undefined;

      // A run that loses its thread lease while this call runs lets it finish before it stops. The step stays
      // running until the tool body settles, even after the abort grace hands control back to the loop.
      const settleRunTool = startRunStep(registryEntry);
      let outcomeRecorded!: () => void;
      const outcomeRecordedPromise = new Promise<void>(resolve => (outcomeRecorded = resolve));
      // An outcome that settles in time is recorded for the deadline save only after mapping and the output
      // processors, below. The run step stays open until then, so a deadline in between waits for it.
      let recordedAtStepEnd = false;
      let stepEnded = false;
      try {
        try {
          ownership?.throwIfLost();
        } catch (error) {
          settleRunTool();
          throw error;
        }
        const outcome = await executeToolCall({
          tool: tool as any,
          args: cleanedArgs,
          toolOptions,
          toolCallId,
          toolName,
          abortSignal: toolAbortSignal,
          // Past a total deadline the outcome is still needed (recorded below); the step stops right after.
          assertNotBailedOut: () => {
            if (!registryEntry?.executionFence?.deadlineError) ownership?.throwIfLost();
          },
          // Run-activity tracking brackets live execution (durable-only bookkeeping).
          acquireExecution: () => markRunActive(runId),
          // Settles once the tool body has settled and its outcome below is recorded where needed, which the deadline save waits for.
          onToolSettled: () =>
            void outcomeRecordedPromise.then(() => {
              if (!recordedAtStepEnd || stepEnded) settleRunTool();
            }),
          logger: logger as any,
        })
          .then(async settled => {
            // The total deadline ended the run while this call ran, so the call's own commit is rejected
            // below. Leave the result where the deadline save looks for it, before the call reads as settled.
            // A call that failed in time is left there too: its step merges only once every sibling settles.
            if (
              registryEntry?.executionFence?.deadlineError ||
              (registryEntry?.timeoutTotalMs && settled.status === 'error')
            ) {
              // processToolResult hooks can redact or block a result, and they do not run past the deadline.
              // When one could apply, save only the abort notice so the raw value never reaches memory.
              const resultProcessed = registryEntry.outputProcessors?.some(processor =>
                isProcessorWorkflow(processor)
                  ? processor.__processToolResult !== false
                  : typeof processor.processToolResult === 'function',
              );
              let lateOutcome: ToolResultCommitOutcome =
                settled.status === 'error'
                  ? {
                      kind: 'error',
                      errorText: settled.error instanceof Error ? settled.error.message : String(settled.error),
                    }
                  : {
                      kind: 'result',
                      result: settled.status === 'aborted' || resultProcessed ? TOOL_ABORT_NOTICE : settled.result,
                    };
              // The transform metadata makes transcript transforms apply to the saved result on recall.
              // When it cannot be computed, save only the abort notice so the raw value never reaches memory.
              let lateTransformMetadata: DurableToolCallOutput['transformMetadata'];
              try {
                const chunk = await applyToolPayloadTransformToChunk(
                  settled.status === 'error'
                    ? {
                        type: 'tool-error' as const,
                        runId,
                        from: ChunkFrom.AGENT,
                        payload: { toolCallId, toolName, args, error: serializeError(settled.error) },
                      }
                    : {
                        type: 'tool-result' as const,
                        runId,
                        from: ChunkFrom.AGENT,
                        payload: {
                          toolCallId,
                          toolName,
                          args,
                          result: lateOutcome.result,
                          providerMetadata: typedInput.providerMetadata,
                          providerExecuted,
                        },
                      },
                  {
                    transformInput: { args, providerMetadata: typedInput.providerMetadata },
                    policy: toolPayloadTransform,
                    toolTransform: (tool as { transform?: any })?.transform,
                    tools: toolsForTransform,
                    logger: logger as any,
                  },
                );
                lateTransformMetadata = (chunk as { metadata?: Record<string, any> })
                  .metadata as DurableToolCallOutput['transformMetadata'];
              } catch (transformError) {
                logger?.warn?.(`[DurableAgent] Failed to transform the late result of ${toolName}: ${transformError}`);
                lateOutcome = { kind: 'result', result: TOOL_ABORT_NOTICE };
              }
              let lateProviderMetadata = withToolPayloadTransformProviderMetadata(
                typedInput.providerMetadata as Record<string, any> | undefined,
                lateTransformMetadata,
              );
              // Save what toModelOutput returns, so the next turn sends the model the mapped output, not the raw result.
              // When mapping fails, save only the abort notice.
              if (
                settled.status === 'success' &&
                lateOutcome.kind === 'result' &&
                lateOutcome.result !== TOOL_ABORT_NOTICE
              ) {
                try {
                  lateProviderMetadata = await computeModelOutputProviderMetadata({
                    tool: getRunRegistryEntry(runId, mastra as Mastra | undefined)?.tools?.[toolName] ?? tool,
                    toolName,
                    toolCallId,
                    result: settled.rawResult,
                    validationError: getModelFacingValidationError(settled.rawResult),
                    existingProviderMetadata: lateProviderMetadata,
                    parentSpan: stepSpan,
                  });
                } catch (mappingError) {
                  logger?.warn?.(`[DurableAgent] Failed to map the late result of ${toolName}: ${mappingError}`);
                  lateOutcome = { kind: 'result', result: TOOL_ABORT_NOTICE };
                }
              }
              (registryEntry.settledToolResults ??= []).push({
                toolCallId,
                toolName,
                args: cleanedArgs,
                outcome: lateOutcome,
                ...(approvalGrant ?? {}),
                providerMetadata: lateProviderMetadata,
              });
            } else if (registryEntry?.timeoutTotalMs) {
              recordedAtStepEnd = true;
            }
            return settled;
          })
          .finally(outcomeRecorded);

        ownership?.throwIfLost();
        if (liveScopeContext && liveScopeContext !== toolRequestContext) {
          restoreRunAgentScopes(liveScopeContext, effectiveScopeGrant(), true);
        }
        // Even when the tool caught the rejection and returned.
        if (suspensionFailure !== undefined) throw suspensionFailure;
        if (outcome.status === 'error') {
          // Route through the catch below so error serialization and the
          // tool-error chunk emission stay on the single existing path.
          throw outcome.error;
        }

        let result = outcome.status === 'aborted' ? TOOL_ABORT_NOTICE : outcome.result;

        // Compute model-facing output while invocation-scoped execution metadata is still available.
        // Durable step outputs are serialized before the LLM mapping step, which strips symbols and
        // other non-JSON side channels used by tools such as MCP structured-output tools. Map from
        // the raw pre-serialization result for the same reason.
        let providerMetadata = typedInput.providerMetadata;
        let modelOutputComputed: boolean | undefined;
        const mappingTool = getRunRegistryEntry(runId, mastra as Mastra | undefined)?.tools?.[toolName] ?? tool;
        const toModelOutput = mappingTool.toModelOutput;
        // Read in the process that ran the tool, before the result is serialized.
        const validationError =
          outcome.status === 'success' ? getModelFacingValidationError(outcome.rawResult) : undefined;
        if (toModelOutput && outcome.status === 'success' && validationError) {
          // Mastra's own validation errors skip the mapper, as on the main engine.
          modelOutputComputed = true;
          providerMetadata = (await computeModelOutputProviderMetadata({
            tool: mappingTool,
            toolName,
            toolCallId,
            result: outcome.rawResult,
            validationError,
            existingProviderMetadata: providerMetadata as Record<string, unknown> | undefined,
            parentSpan: stepSpan,
          })) as typeof providerMetadata;
        } else if (toModelOutput && outcome.status === 'success' && !wasSuspended && outcome.rawResult != null) {
          modelOutputComputed = true;
          const mappingSpan = stepSpan?.createChildSpan({
            type: SpanType.MAPPING,
            name: `tool output mapping: '${toolName}'`,
            entityType: EntityType.TOOL,
            entityId: toolName,
            entityName: toolName,
            input: outcome.rawResult,
            attributes: {
              mappingType: 'toModelOutput',
              toolCallId,
            },
          });
          try {
            const modelOutput = normalizeModelOutput(await toModelOutput(outcome.rawResult));
            mappingSpan?.end({ output: modelOutput });

            if (modelOutput != null) {
              const existingMastra = (providerMetadata as any)?.mastra;
              providerMetadata = {
                ...providerMetadata,
                mastra: { ...existingMastra, modelOutput },
              };
            }
          } catch (mappingError) {
            mappingSpan?.error({ error: mappingError as Error, endSpan: true });
            mappingFailure = { error: mappingError };
            throw mappingError;
          }
        }
        // Mark results of an agent's workflow tools here, like the mapping above:
        // llm-mapping may run where the run registry, and so the tool, is gone (#30219).
        if (outcome.status === 'success') {
          providerMetadata = withAgentWorkflowToolMarker(providerMetadata, mappingTool);
        }

        // Run processToolResult hooks before the tool-result chunk is emitted.
        // In this engine subscribers receive tool-result chunks HERE, at
        // tool-call time — running the hook later in llm-mapping would protect
        // only the transcript after the raw value had already reached the
        // stream. Processors mutate via messageList.updateToolInvocation, but
        // llm-mapping re-derives the transcript from the llm-execution snapshot
        // plus the serialized step outputs, so the processed value must travel
        // through the returned `result` field. Requires a live messageList,
        // so a cross-process resume skips this hook; the chunk pipeline below
        // still runs with the rebuilt output processors.
        if (
          !wasSuspended &&
          !leavesOutputToCaller &&
          registryEntry?.outputProcessors?.length &&
          registryEntry.processorStates &&
          messageList
        ) {
          const resultProcessorRunner = new ProcessorRunner({
            inputProcessors: [],
            outputProcessors: registryEntry.outputProcessors,
            logger,
            agentName: initData.agentId,
            agent: registryEntry.agent,
            processorStates: registryEntry.processorStates,
          });
          const resultBeforeProcessors = result;
          const resultSnapshotBeforeProcessors =
            mappingTool?.toModelOutput && hasToolResultProcessor(registryEntry.outputProcessors)
              ? snapshotToolResult(resultBeforeProcessors)
              : undefined;
          let processorsSucceeded = false;
          try {
            await resultProcessorRunner.runProcessToolResult({
              // The accumulated StepResult[] is not reconstructable at
              // tool-call time in this engine (only serialized iteration state
              // exists), so hooks that inspect prior steps see an empty array.
              steps: [],
              stepNumber: 0,
              messages: messageList.get.all.db(),
              messageList,
              toolName,
              toolCallId,
              toolArgs: cleanedArgs,
              result,
              modelOutput: readModelOutput(providerMetadata),
              ...(processorObservabilityContext ?? {}),
              requestContext: toolResultRequestContext(registryEntry, runId, requestContext),
              retryCount: 0,
              writer: pubsub
                ? {
                    custom: async (
                      data: { type: string; data?: unknown; transient?: boolean },
                      writerOptions?: { messageId?: string },
                    ) => {
                      // Plain routes this hook's data through outputWriter, which runs the output
                      // processors and saves the part they accept.
                      await processChunkThroughOutputProcessors(
                        data as ChunkType,
                        outputEntry(),
                        requestContext,
                        pubsub,
                        runId,
                        initData.agentId,
                        logger,
                        messageList,
                        processorObservabilityContext,
                        collectProcessorDataPart,
                        (emitted: any, savable: boolean) => {
                          if (
                            savable &&
                            typeof emitted?.type === 'string' &&
                            emitted.type.startsWith('data-') &&
                            !emitted.transient
                          ) {
                            collectProcessorDataPart({
                              type: emitted.type,
                              data: emitted.data,
                              messageId: writerOptions?.messageId,
                            });
                          }
                        },
                      );
                    },
                  }
                : undefined,
              abortSignal: toolAbortSignal,
            });
            ownership?.throwIfLost();
            // Sync any processor mutation back so the emitted chunk and the
            // serialized step output both carry the post-processor value.
            const postProcessorResult = readToolResultFromMessageList(messageList, toolCallId);
            if (postProcessorResult !== undefined && postProcessorResult !== result) {
              result = postProcessorResult;
            }
            processorsSucceeded = true;
          } catch (processorError) {
            ownership?.throwIfLost();
            if (processorError instanceof TripWire) {
              // Blocked: emit a tripwire chunk instead of the tool-result and
              // leave the call incomplete (no result). llm-mapping skips
              // `resultBlocked` entries the way it skips `aborted` ones, so
              // the invocation stays in 'call' state — mirroring the main
              // loop, where a tripwire skips both commit and emission.
              const tripwire = {
                reason: processorError.message || 'Tool result blocked by processor',
                retry: processorError.options?.retry,
                metadata: processorError.options?.metadata,
                processorId: processorError.processorId,
              };
              if (pubsub) {
                try {
                  // Marked processed: plain enqueues a processor's tripwire past the output processors.
                  await emitChunkEvent(
                    pubsub,
                    runId,
                    { type: 'tripwire', runId, from: ChunkFrom.AGENT, payload: tripwire } as ChunkType,
                    true,
                  );
                } catch (emitError) {
                  logger?.warn?.(`[DurableAgent] Failed to emit tripwire chunk for ${toolName}: ${emitError}`);
                }
              }
              return {
                ...typedInput,
                resultBlocked: true,
                tripwire,
                ...(processorDataParts.length ? { processorDataParts } : {}),
              };
            }
            // A non-tripwire processor failure must not kill the run in this
            // engine (run and stream lifecycles are decoupled) — but it must
            // fail closed: continuing with the raw result would leak the
            // unprocessed value past a throwing redaction processor. The
            // regular loop rethrows here (runToolResultProcessors), so no
            // engine emits or persists the raw value; this engine substitutes
            // an error placeholder for both emission and persistence and
            // keeps the run alive.
            logger?.warn?.(`[DurableAgent] processToolResult failed for tool "${toolName}": ${processorError}`);
            result = { error: 'Tool result processing failed' };
            // The mapped output came from the unprocessed value; the model must not read it either.
            if (providerMetadata?.mastra && 'modelOutput' in providerMetadata.mastra) {
              const { modelOutput: _unprocessed, ...mastra } = providerMetadata.mastra;
              providerMetadata = { ...providerMetadata, mastra };
            }
          }

          // Carry a model output a processor rewrote (or a re-mapping of the result it
          // rewrote) into the emitted chunk and the serialized step output. Outside the
          // try so a failing `toModelOutput` fails the run, as it does before the hook.
          if (processorsSucceeded && outcome.status === 'success') {
            let resolvedProviderMetadata: typeof providerMetadata;
            try {
              resolvedProviderMetadata = (await resolveModelOutputAfterToolResultProcessors({
                messageList,
                tool: mappingTool,
                toolName,
                toolCallId,
                resultBeforeProcessors,
                resultSnapshotBeforeProcessors,
                providerMetadata,
                // Read from `outcome.rawResult` above, before the result was serialized.
                validationError,
                parentSpan: stepSpan,
              })) as typeof providerMetadata;
            } catch (mappingError) {
              mappingFailure = { error: mappingError };
              throw mappingError;
            }
            ownership?.throwIfLost();
            if (resolvedProviderMetadata !== providerMetadata) {
              providerMetadata = resolvedProviderMetadata;
              modelOutputComputed = true;
            }
          }
        }

        // Emit tool-result chunk (non-fatal — result is returned regardless).
        // Skip emission when the tool called suspend() — the workflow engine's
        // suspend() sets a flag but does NOT throw, so execution continues past
        // the suspend call and tool.execute() returns undefined. Emitting a
        // tool-result with undefined would produce a spurious entry that
        // confuses downstream consumers (e.g. MastraModelOutput.toolResults).
        let transformMetadata: DurableToolCallOutput['transformMetadata'];
        let resultEmitted = false;
        let resultHidden = false;
        let emittedResult: { value: unknown } | undefined;
        if (pubsub && !wasSuspended) {
          try {
            const resultChunk = await applyToolPayloadTransformToChunk(
              {
                type: 'tool-result' as const,
                runId,
                from: ChunkFrom.AGENT,
                payload: { toolCallId, toolName, args, result, providerMetadata, providerExecuted },
              },
              {
                transformInput: { args, providerMetadata: typedInput.providerMetadata },
                policy: toolPayloadTransform,
                toolTransform: (tool as { transform?: any })?.transform,
                tools: toolsForTransform,
                logger: logger as any,
              },
            );
            // Capture the transform metadata for the step output (L18b) —
            // this step's messageList is a local copy, so llm-mapping layers
            // it into the persisted providerMetadata from the output record.
            transformMetadata = (resultChunk as { metadata?: Record<string, any> })
              .metadata as DurableToolCallOutput['transformMetadata'];
            // Runs through output processors (tripwire/blocking/redaction) and emits
            await processChunkThroughOutputProcessors(
              resultChunk,
              outputEntry(),
              requestContext,
              pubsub,
              runId,
              initData.agentId,
              logger,
              messageList,
              processorObservabilityContext,
              collectProcessorDataPart,
              chunk => {
                if (chunk.type !== 'tool-result' || chunk.payload.toolCallId !== toolCallId) return;
                resultEmitted = true;
                emittedResult = chunk.payload.result === result ? undefined : { value: chunk.payload.result };
              },
            );
          } catch (emitError) {
            ownership?.throwIfLost();
            if (emitError instanceof DurableOutputProcessorError) {
              throw endingRun(emitError);
            }
            logger?.warn?.(`[DurableAgent] Failed to emit tool-result chunk for ${toolName}: ${emitError}`);
          }
          // A processor can drop the result or stash it and emit it right
          // after, and publishing can fail; only a published result counts.
          resultHidden = !resultEmitted;
        }

        // Its step merges only once every sibling settles; a total deadline before then saves it from here.
        // A result hidden from the stream is still saved, as the step's merge does.
        if (registryEntry?.timeoutTotalMs && !wasSuspended) {
          (registryEntry.settledToolResults ??= []).push({
            toolCallId,
            toolName,
            args: cleanedArgs,
            outcome: { kind: 'result', result },
            ...(approvalGrant ?? {}),
            providerMetadata: withToolPayloadTransformProviderMetadata(
              providerMetadata as Record<string, any> | undefined,
              transformMetadata,
            ),
          });
        }

        return {
          ...typedInput,
          scopeGrant: effectiveScopeGrant(),
          providerMetadata,
          result,
          ...(outcome.status === 'aborted' ? { aborted: true } : {}),
          ...runStopOf(toolAbortSignal, registryEntry?.abortSignal),
          modelOutputComputed,
          ...(resultHidden ? { resultHidden: true } : {}),
          ...(emittedResult ? { emittedResult } : {}),
          ...(approvalGrant ?? {}),
          ...(processorDataParts.length ? { processorDataParts } : {}),
          ...(transformMetadata ? { transformMetadata } : {}),
          ...consumeDelegationBailSignal(),
          ...consumeEndRunSignal(),
        };
      } catch (error) {
        // The deadline took the run while a call that returned in time was still being mapped or
        // processed: save it as cut off, never with its unprocessed result or as a failure. The run's
        // abort reason marks the deadline before `deadlineError` does: that is set only once the
        // replacement claim is in place, and the call can return while it is still being acquired.
        const deadlineReason = registryEntry?.abortSignal?.reason;
        if (
          registryEntry &&
          recordedAtStepEnd &&
          (registryEntry.executionFence?.deadlineError ||
            (isMastraTimeoutError(deadlineReason) && deadlineReason.timeoutType === 'total')) &&
          ownership?.isLost() &&
          !registryEntry.settledToolResults?.some(settled => settled.toolCallId === toolCallId)
        ) {
          (registryEntry.settledToolResults ??= []).push({
            toolCallId,
            toolName,
            args: cleanedArgs,
            outcome: { kind: 'result', result: TOOL_ABORT_NOTICE },
          });
        }
        ownership?.throwIfLost();
        if (mappingFailure?.error === error) {
          return {
            ...typedInput,
            scopeGrant: effectiveScopeGrant(),
            mappingError: serializeError(error),
            ...runStopOf(toolAbortSignal, registryEntry?.abortSignal),
          };
        }
        if (suspensionFailure !== undefined) throw suspensionFailure;
        // Output processor failures and authorization denials must fail the run
        // instead of being serialized as recoverable tool errors.
        if (
          error instanceof DurableOutputProcessorError ||
          (error instanceof Error && error.name === 'FGADeniedError')
        ) {
          throw endingRun(error);
        }
        const toolError = serializeError(error);

        // Emit tool-error chunk (non-fatal — error result is returned regardless)
        let errorTransformMetadata: DurableToolCallOutput['transformMetadata'];
        if (pubsub && !wasSuspended) {
          try {
            const errorChunk = await applyToolPayloadTransformToChunk(
              {
                type: 'tool-error' as const,
                runId,
                from: ChunkFrom.AGENT,
                payload: {
                  toolCallId,
                  toolName,
                  args,
                  error: toolError,
                  providerMetadata: typedInput.providerMetadata,
                },
              },
              {
                policy: toolPayloadTransform,
                toolTransform: (tool as { transform?: any })?.transform,
                tools: toolsForTransform,
                logger: logger as any,
              },
            );
            // Capture the transform metadata for the step output (L18b) — see
            // the tool-result path above.
            errorTransformMetadata = (errorChunk as { metadata?: Record<string, any> })
              .metadata as DurableToolCallOutput['transformMetadata'];
            // Runs through output processors (tripwire/blocking/redaction) and emits
            await processChunkThroughOutputProcessors(
              errorChunk,
              outputEntry(),
              requestContext,
              pubsub,
              runId,
              initData.agentId,
              logger,
              messageList,
              processorObservabilityContext,
              collectProcessorDataPart,
            );
          } catch (emitError) {
            ownership?.throwIfLost();
            if (emitError instanceof DurableOutputProcessorError) {
              throw endingRun(emitError);
            }
            logger?.warn?.(`[DurableAgent] Failed to emit tool-error chunk for ${toolName}: ${emitError}`);
          }
        }

        return {
          ...typedInput,
          scopeGrant: effectiveScopeGrant(),
          error: toolError,
          ...(approvalGrant ?? {}),
          ...(processorDataParts.length ? { processorDataParts } : {}),
          ...(errorTransformMetadata ? { transformMetadata: errorTransformMetadata } : {}),
          ...runStopOf(toolAbortSignal, registryEntry?.abortSignal),
          // A hook may bail on a FAILED delegation too (success: false).
          ...consumeDelegationBailSignal(),
          ...consumeEndRunSignal(),
        };
      } finally {
        stepEnded = true;
        if (recordedAtStepEnd) settleRunTool();
      }
    },
  });
}
