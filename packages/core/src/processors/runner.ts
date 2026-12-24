import type { LanguageModelV2Prompt, LanguageModelV2CallWarning } from '@ai-sdk/provider-v5';
import type { StepResult } from '@internal/ai-sdk-v5';
import type { Agent } from '../agent';
import type { MastraDBMessage, MessageInput } from '../agent/message-list';
import { MessageList, messagesAreEqual } from '../agent/message-list';
import { getProcessorCall, recordDataPart } from '../agent/message-list/processor-writes';
import type { DataPartRecord, ProcessorCallRecord } from '../agent/message-list/processor-writes';
import type { AgentStateSignalInput } from '../agent/signals';
import {
  applyStateSignal,
  getStateSignalsMetadata,
  resolveStateSignalHistory,
  StateSignalStepBatch,
} from '../agent/state-signals';
import { TripWire } from '../agent/trip-wire';
import type { TripWireOptions } from '../agent/trip-wire';
import { isSupportedLanguageModel, supportedLanguageModelSpecifications } from '../agent/utils';
import { MastraError } from '../error';
import { resolveModelConfig } from '../llm';
import type { IMastraLogger } from '../logger';
import { latestProcessedModelOutput } from '../loop/shared/steps/tool-result-commit-core';
import type { MastraMemory } from '../memory/memory';
import { parseMemoryRequestContext } from '../memory/types';
import type { StorageThreadType } from '../memory/types';
import {
  EntityType,
  InternalSpans,
  SpanType,
  createObservabilityContext,
  resolveObservabilityContext,
} from '../observability';
import type { AnySpan, ObservabilityContext, ProcessorSpanType, Span } from '../observability';
import type { TracingContext } from '../observability/types';
import { executeWithContext } from '../observability/utils';
import { RequestContext } from '../request-context';
import type { ChunkType } from '../stream';
import type { MastraModelOutput } from '../stream/base/output';
import { slimProgressChunk } from '../stream/strip-model-snapshots';
import type { LanguageModelUsage, ProviderMetadata } from '../stream/types';
import { residentStepResults } from '../workflows/run-journal';
import type { OutputWriter } from '../workflows/types';
import type { AnyWorkspace } from '../workspace/workspace';
import { PROCESSOR_ABORT_SIGNAL } from './abort-signal-scope';
import { readOnlyDurableState } from './durable-state';
import { isProcessorWorkflow } from './is-processor-workflow';
import { createProcessorSendSignal, PROCESSOR_LATE_SIGNAL_SINK } from './send-signal';
import type { ProcessorLateSignalSink } from './send-signal';
import { resolveProcessorSpanAttributes, resolveProcessorSpanName } from './span-declaration';
import {
  summarizeActiveToolsForSpan,
  summarizeProcessorModelForSpan,
  summarizeProcessorResultForSpan,
  summarizeProcessorToolsForSpan,
  summarizeToolChoiceForSpan,
} from './span-payload';
import type { ProcessorStepOutput } from './step-schema';
import { isFailedStreamChunk, REPROCESS_PART_KEY, takeHeldParts } from './stream-reprocess';
import { needsTrailingAssistantGuard, TrailingAssistantGuard } from './trailing-assistant-guard';
import type {
  CachedLLMStepChunk,
  CachedLLMStepResponse,
  ComputeStateSignalResult,
  ErrorProcessorOrWorkflow,
  OutputResult,
  ProcessInputStepResult,
  ProcessLLMRequestArgs,
  Processor,
  ProcessorMessageResult,
  ProcessorStreamWriter,
  ProcessorViolation,
  ProcessorWorkflow,
  RunProcessInputStepArgs,
  RunProcessInputStepResult,
  ToolCallInfo,
} from './index';

/**
 * Safely invoke a processor's onViolation callback when a TripWire is caught.
 * Errors from the callback are silently caught.
 */
async function invokeOnViolation(processor: Processor, error: TripWire): Promise<void> {
  if (!processor.onViolation) return;
  try {
    const violation: ProcessorViolation = {
      processorId: error.processorId ?? processor.id,
      message: error.message,
      detail: error.options?.metadata,
    };
    await processor.onViolation(violation);
  } catch {
    // onViolation errors are silently caught
  }
}

/**
 * The message a processor returned, plus the `data-*` parts `writer.custom()` merged into it during the call
 * (recorded by the writer) that the returned copy does not have. A copy keeps a part's type and id but not its
 * object identity, and an edit changes its data. So per type and id: copy parts with unchanged content account
 * for the matching parts first, and each copy part left over beyond the unmatched parts held before the call
 * accounts for one more written part, earliest first (a copy is a snapshot, so the writes it saw came first).
 * Parts the message held before the call follow the processor's result, so it can still remove them.
 */
function withDataPartsWrittenDuringCall(
  returned: MastraDBMessage,
  call: ProcessorCallRecord | undefined,
  writtenByMessage: Map<string, DataPartRecord[]> | undefined,
): MastraDBMessage {
  const written = writtenByMessage?.get(returned.id);
  if (!call || !written?.length || returned.role !== 'assistant') return returned;
  // Copy parts not yet accounted for, per key and content.
  const unclaimed = new Map<string, string[]>();
  for (const part of returned.content.parts) {
    if (!part.type.startsWith('data-')) continue;
    const { key, content } = recordDataPart(part);
    unclaimed.set(key, [...(unclaimed.get(key) ?? []), content]);
  }
  const claim = ({ key, content }: DataPartRecord) => {
    const pool = unclaimed.get(key);
    const at = pool?.indexOf(content) ?? -1;
    if (at === -1) return false;
    pool!.splice(at, 1);
    return true;
  };
  const beforeUnmatched = new Map<string, number>();
  for (const part of call.before.get(returned.id) ?? []) {
    if (!claim(part)) beforeUnmatched.set(part.key, (beforeUnmatched.get(part.key) ?? 0) + 1);
  }
  const unmatchedWrites = written.filter(part => !claim(part));
  const covered = new Map<string, number>();
  const missing = unmatchedWrites
    .filter(({ key }) => {
      const index = (covered.get(key) ?? 0) + 1;
      covered.set(key, index);
      // Edited copies of written parts: copy parts left over after the edited parts held before the call.
      return index > (unclaimed.get(key)?.length ?? 0) - (beforeUnmatched.get(key) ?? 0);
    })
    .map(({ part }) => part);
  if (!missing.length) return returned;
  const parts = [...returned.content.parts, ...missing];
  return { ...returned, content: { ...returned.content, parts } };
}

function getProcessableResponseMessages(messageList: MessageList): MastraDBMessage[] {
  const liveMessages = messageList.get.response.db();
  const persistedMessages = messageList.getPersisted.response.db();

  if (persistedMessages.length === 0) {
    return [...liveMessages];
  }
  if (liveMessages.length === 0) {
    return [...persistedMessages];
  }

  const messagesById = new Map(persistedMessages.map(message => [message.id, message]));
  for (const message of liveMessages) {
    messagesById.set(message.id, message);
  }

  return messageList.get.all
    .db()
    .filter(message => messagesById.has(message.id))
    .map(message => messagesById.get(message.id)!);
}

/**
 * Implementation of processor state management
 */
/**
 * Tracks state for stream processing across chunks.
 * Used by both legacy processors and workflow processors.
 */
export class ProcessorState<OUTPUT = undefined> {
  private inputAccumulatedText = '';
  /** Stream parts that arrived before the current span opened. */
  private inputChunkOffset = 0;
  private outputAccumulatedText = '';
  private outputChunkCount = 0;
  public customState: Record<string, unknown> = {};
  /** The processor's `durableState`, which a durable run saves after each step and restores in the next. */
  public durableState: Record<string, unknown> = {};
  public streamParts: ChunkType<OUTPUT>[] = [];
  public span?: Span<ProcessorSpanType>;
  /**
   * Milliseconds spent inside `processOutputStream`, summed across every
   * chunk. The span itself lasts for the whole stream, so its duration is
   * dominated by the model's inter-chunk latency; this is the processor's own
   * share of that window.
   */
  public hookDurationMs = 0;
  /** Set when the run's `finish` chunk ended the span, so no later chunk opens another. */
  public finished = false;

  constructor(
    options?: {
      processorName?: string;
      processorIndex?: number;
      createSpan?: boolean;
      /**
       * The processor this state belongs to, so a span created here honours
       * its span declaration. `processOutputStream` is the one processor
       * method whose span is created from this constructor rather than from
       * one of the runner's own call sites, so without this a processor that
       * declares a span type would keep it everywhere except its streaming
       * phase.
       */
      processor?: Pick<Processor, 'id' | 'spanType' | 'spanName' | 'spanAttributes'>;
    } & Partial<ObservabilityContext>,
  ) {
    this.startSpan(options);
  }

  /**
   * Opens the output stream span. A state can be created before there is a
   * span to parent it (a data chunk sent before the first model step), so the
   * runner calls this again once the stream has one. The state lives for the
   * whole run, but each model step's stream ends the span when it closes, so
   * the runner also opens a new one when a later step's chunks arrive.
   */
  startSpan(options?: ConstructorParameters<typeof ProcessorState>[0]): void {
    // Only create span if explicitly requested (legacy processors)
    // Workflow processors handle span creation in workflow.ts
    if ((this.span && !this.span.endTime) || this.finished || !options?.createSpan || !options.processorName) {
      return;
    }

    // A span opened for a later step reports only that step's chunks and hook time.
    if (this.span) {
      this.inputChunkOffset = this.streamParts.length;
      this.inputAccumulatedText = '';
      this.outputChunkCount = 0;
      this.outputAccumulatedText = '';
      this.hookDurationMs = 0;
    }

    const processor = options.processor;
    const currentSpan = options.tracingContext?.currentSpan;
    const parentSpan = currentSpan?.findParent(SpanType.AGENT_RUN) || currentSpan?.parent || currentSpan;
    this.span = parentSpan?.createChildSpan({
      type: processor?.spanType ?? SpanType.PROCESSOR_RUN,
      name: processor
        ? resolveProcessorSpanName(processor, 'output', `output stream processor: ${options.processorName}`)
        : `output stream processor: ${options.processorName}`,
      entityType: EntityType.OUTPUT_PROCESSOR,
      entityId: processor?.id,
      entityName: options.processorName,
      attributes: {
        ...resolveProcessorSpanAttributes(processor, 'outputStream'),
        processorExecutor: 'legacy',
        processorIndex: options.processorIndex ?? 0,
      },
      input: {
        totalChunks: 0,
      },
    });
  }

  /** Track incoming chunk (before processor transformation) */
  addInputPart(part: ChunkType<OUTPUT>): void {
    // Extract text from text-delta chunks for accumulated text
    if (part.type === 'text-delta') {
      this.inputAccumulatedText += part.payload.text;
    }
    // Kept for the whole run, and each agent step's chunk repeats the requests of all steps before it.
    this.streamParts.push(slimProgressChunk(part));

    if (this.span) {
      this.span.input = {
        totalChunks: this.streamParts.length - this.inputChunkOffset,
        accumulatedText: this.inputAccumulatedText,
      };
    }
  }

  /** Track outgoing chunk (after processor transformation) */
  addOutputPart(part: ChunkType<OUTPUT> | null | undefined): void {
    if (!part) return;
    this.outputChunkCount++;
    // Extract text from text-delta chunks for accumulated text
    if (part.type === 'text-delta') {
      this.outputAccumulatedText += part.payload.text;
    }
  }

  /** Get final output for span */
  getFinalOutput(): { totalChunks: number; accumulatedText: string } {
    return {
      totalChunks: this.outputChunkCount,
      accumulatedText: this.outputAccumulatedText,
    };
  }

  /** Attributes attached on every end path of the span. */
  getFinalAttributes(): { hookDurationMs: number } {
    return { hookDurationMs: this.hookDurationMs };
  }
}

/**
 * Key under which the workflow-processor stream path keeps its accumulated
 * hook time on the shared processor state, next to `__outputStreamSpan_<id>`.
 */
export const OUTPUT_STREAM_HOOK_DURATION_KEY_PREFIX = '__outputStreamHookDurationMs_';

/**
 * The MODEL_STEP an output stream processor span belongs under: `span` itself
 * (a step's stream passes its step span) or its nearest step ancestor. Stops at
 * the first agent run, so a nested agent's stream never attaches to its
 * caller's step.
 */
export function findOwnModelStepSpan(span: AnySpan | undefined): AnySpan | undefined {
  for (let current = span; current && current.type !== SpanType.AGENT_RUN; current = current.parent) {
    if (current.type === SpanType.MODEL_STEP) {
      return current;
    }
  }
  return undefined;
}

/** Chunk types that end the model step an output stream processor span sits under. */
const STEP_END_CHUNK_TYPES = new Set(['step-finish', 'error', 'abort']);

/**
 * Fewest state processors in one step for the step to share one thread read and one tracking write.
 * Unbatched, `P` state processors with `N` changed signals cost `P` reads and `N` `saveThread`
 * calls; batched, one read plus, when `N > 0`, one `updateThreadMetadata`. On `@mastra/pg` without
 * a run fence that is `P + N` round trips against `1 + 4` (the update is a locked transaction), so
 * with one changed signal the batch is only as cheap from `P = 4` on. LibSQL needs `P = 3`, a fenced
 * pg write `P = 2`; 4 is the value where no adapter pays more than today.
 */
const MIN_STATE_PROCESSORS_TO_BATCH = 4;

function endStoredOutputStreamSpan(state: Record<string, unknown>, processorId: string, totalChunks: number): void {
  const spanKey = `__outputStreamSpan_${processorId}`;
  const hookDurationKey = `${OUTPUT_STREAM_HOOK_DURATION_KEY_PREFIX}${processorId}`;
  (state[spanKey] as Span<SpanType.PROCESSOR_RUN> | undefined)?.end({
    output: { totalChunks },
    attributes: { hookDurationMs: (state[hookDurationKey] as number | undefined) ?? 0 },
  });
  delete state[spanKey];
  delete state[hookDurationKey];
}

/**
 * When a step's stream starts, ends the stored output stream processor span if
 * it was opened outside that step (e.g. by a tool result replayed on resume,
 * before any step started), so it does not carry into the step.
 */
export function endOutputStreamSpanOutsideStep(
  state: Record<string, unknown>,
  processorId: string,
  part: ChunkType,
  stepSpan: AnySpan | undefined,
  totalChunks: number,
): void {
  const span = state[`__outputStreamSpan_${processorId}`] as AnySpan | undefined;
  if (span && part.type === 'step-start' && stepSpan?.type === SpanType.MODEL_STEP && span.parent?.id !== stepSpan.id) {
    endStoredOutputStreamSpan(state, processorId, totalChunks);
  }
}

/**
 * Ends the stored output stream processor span when the model step it sits
 * under ends. The span outlives the step's model stream so the step's tool
 * results land in it too.
 */
export function endOutputStreamSpanAtStepEnd(
  state: Record<string, unknown>,
  processorId: string,
  part: ChunkType,
  totalChunks: number,
): void {
  const span = state[`__outputStreamSpan_${processorId}`] as AnySpan | undefined;
  if (span?.parent?.type === SpanType.MODEL_STEP && STEP_END_CHUNK_TYPES.has(part.type)) {
    endStoredOutputStreamSpan(state, processorId, totalChunks);
  }
}

/**
 * Union type for processor or workflow that can be used as a processor
 */
type ProcessorOrWorkflow = Processor | ProcessorWorkflow;

function areProcessorMessageArraysEqual(before: unknown[] | undefined, after: unknown[] | undefined): boolean {
  if (before === after) {
    return true;
  }

  if (!before || !after) {
    return before === after;
  }

  return (
    before.length === after.length &&
    before.every((message, index) => messagesAreEqual(message as MessageInput, after[index] as MessageInput))
  );
}

function buildProcessInputStepSpanInput(args: {
  messages: MastraDBMessage[];
  systemMessages: unknown[];
  stepNumber: number;
  messageId?: string;
  retryCount: number;
  model: unknown;
  tools?: unknown;
  toolChoice?: unknown;
  activeTools?: unknown;
}) {
  const summarizedModel = summarizeProcessorModelForSpan(args.model);
  const summarizedTools = summarizeProcessorToolsForSpan(args.tools);
  const summarizedToolChoice = summarizeToolChoiceForSpan(args.toolChoice, args.tools);
  const summarizedActiveTools = summarizeActiveToolsForSpan(args.activeTools, args.tools);

  return {
    messages: args.messages,
    systemMessages: args.systemMessages,
    stepNumber: args.stepNumber,
    ...(args.messageId ? { messageId: args.messageId } : {}),
    retryCount: args.retryCount,
    ...(summarizedModel ? { model: summarizedModel } : {}),
    ...(summarizedTools ? { tools: summarizedTools } : {}),
    ...(summarizedToolChoice ? { toolChoice: summarizedToolChoice } : {}),
    ...(summarizedActiveTools ? { activeTools: summarizedActiveTools } : {}),
  };
}

function buildProcessInputStepSpanOutput(args: {
  result: RunProcessInputStepResult;
  beforeStepInput: Pick<RunProcessInputStepResult, 'messageId' | 'model' | 'tools' | 'toolChoice' | 'activeTools'>;
  afterStepInput: RunProcessInputStepResult;
  beforeMessages: MastraDBMessage[];
  beforeSystemMessages: unknown[];
  messages: MastraDBMessage[];
  systemMessages: unknown[];
}) {
  const output: Record<string, unknown> = {};

  if (!areProcessorMessageArraysEqual(args.beforeMessages, args.messages)) {
    output.messages = args.messages;
  }

  if (!areProcessorMessageArraysEqual(args.beforeSystemMessages, args.systemMessages)) {
    output.systemMessages = args.systemMessages;
  }

  if (args.afterStepInput.messageId !== args.beforeStepInput.messageId) {
    output.messageId = args.afterStepInput.messageId;
  }

  if (args.result.model !== undefined || args.afterStepInput.model !== args.beforeStepInput.model) {
    const model = summarizeProcessorModelForSpan(args.afterStepInput.model);
    if (model) {
      output.model = model;
    }
  }

  if (args.result.tools !== undefined || args.afterStepInput.tools !== args.beforeStepInput.tools) {
    const tools = summarizeProcessorToolsForSpan(args.afterStepInput.tools);
    if (tools) {
      output.tools = tools;
    }
  }

  if (
    args.result.toolChoice !== undefined ||
    args.afterStepInput.toolChoice !== args.beforeStepInput.toolChoice ||
    args.afterStepInput.tools !== args.beforeStepInput.tools
  ) {
    const toolChoice = summarizeToolChoiceForSpan(args.afterStepInput.toolChoice, args.afterStepInput.tools);
    if (toolChoice) {
      output.toolChoice = toolChoice;
    }
  }

  if (
    args.result.activeTools !== undefined ||
    args.afterStepInput.activeTools !== args.beforeStepInput.activeTools ||
    args.afterStepInput.tools !== args.beforeStepInput.tools
  ) {
    const activeTools = summarizeActiveToolsForSpan(args.afterStepInput.activeTools, args.afterStepInput.tools);
    if (activeTools) {
      output.activeTools = activeTools;
    }
  }

  if (args.result.retryCount !== undefined) {
    output.retryCount = args.result.retryCount;
  }

  return output;
}

export class ProcessorRunner {
  public readonly inputProcessors: ProcessorOrWorkflow[];
  public readonly outputProcessors: ProcessorOrWorkflow[];
  public readonly errorProcessors: ErrorProcessorOrWorkflow[];
  private readonly logger: IMastraLogger;
  private readonly agentName: string;
  private readonly agent?: Agent<any, any, any, any>;
  /**
   * Shared processor state that persists across loop iterations.
   * Used by all processor methods (input and output) to share state.
   * Keyed by processor ID.
   */
  private readonly processorStates: Map<string, ProcessorState>;
  private readonly lateSignalSink?: ProcessorLateSignalSink;
  private readonly readOnlyDurableState: boolean;

  constructor({
    inputProcessors,
    outputProcessors,
    errorProcessors,
    logger,
    agentName,
    agent,
    processorStates,
    lateSignalSink,
    readOnlyDurableState = false,
  }: {
    inputProcessors?: ProcessorOrWorkflow[];
    outputProcessors?: ProcessorOrWorkflow[];
    errorProcessors?: ErrorProcessorOrWorkflow[];
    logger: IMastraLogger;
    agentName: string;
    agent?: Agent<any, any, any, any>;
    processorStates?: Map<string, ProcessorState>;
    /** Receives `sendSignal` calls made after the creating step returned (durable engines). */
    lateSignalSink?: ProcessorLateSignalSink;
    /**
     * Give `processOutputStream` a read-only `durableState`. For runners that process a tool call's chunks:
     * tool calls run side by side, possibly in different processes, and nothing saves what they change.
     */
    readOnlyDurableState?: boolean;
  }) {
    this.inputProcessors = inputProcessors ?? [];
    this.outputProcessors = outputProcessors ?? [];
    this.errorProcessors = errorProcessors ?? [];
    this.logger = logger;
    this.agentName = agentName;
    this.agent = agent;
    this.processorStates = processorStates ?? new Map();
    this.lateSignalSink = lateSignalSink;
    this.readOnlyDurableState = readOnlyDurableState;
  }

  /**
   * Get or create ProcessorState for the given processor ID.
   * This state persists across loop iterations and is shared between
   * all processor methods (input and output).
   */
  private getProcessorState(processorId: string): ProcessorState {
    let state = this.processorStates.get(processorId);
    if (!state) {
      state = new ProcessorState();
      this.processorStates.set(processorId, state);
    }
    return state;
  }

  private async runComputeStateSignal({
    processor,
    messageList,
    stepNumber,
    steps,
    requestContext,
    writer,
    abort,
    processorState,
    memory,
    resourceId,
    threadId,
    abortSignal,
    retryCount,
    rotateResponseMessageId,
    observabilityContext,
    stateSignalBatch,
  }: {
    processor: Processor;
    messageList: MessageList;
    stepNumber: number;
    steps: Array<StepResult<any>>;
    requestContext?: RequestContext;
    writer?: ProcessorStreamWriter;
    abort: (reason?: string, options?: TripWireOptions) => never;
    processorState: ProcessorState;
    observabilityContext?: Partial<ObservabilityContext>;
    memory?: MastraMemory;
    resourceId?: string;
    threadId?: string;
    abortSignal?: AbortSignal;
    retryCount: number;
    rotateResponseMessageId?: () => string;
    stateSignalBatch?: StateSignalStepBatch;
  }): Promise<void> {
    const computeStateSignal = processor.computeStateSignal?.bind(processor);
    if (!computeStateSignal) return;

    const memoryContext = parseMemoryRequestContext(requestContext);
    const resolvedMemory = memory;
    const resolvedThreadId = threadId ?? memoryContext?.thread?.id;
    const resolvedResourceId = resourceId ?? memoryContext?.resourceId;

    if (!resolvedMemory) {
      throw new Error(
        `[Processor:${processor.id}] computeStateSignal requires Mastra memory with an active resourceId and threadId`,
      );
    }

    // Memory is configured but this invocation has no thread/resource identity
    // (e.g. an ephemeral workflow agent step). State signals are thread-scoped,
    // so skip rather than throw.
    if (!resolvedThreadId || !resolvedResourceId) {
      this.logger.debug(
        `[Processor:${processor.id}] computeStateSignal skipped — no threadId/resourceId resolved for this invocation`,
      );
      return;
    }

    const loadedThread = stateSignalBatch
      ? await stateSignalBatch.getThread()
      : ((await resolvedMemory.getThreadById({ threadId: resolvedThreadId })) ?? memoryContext?.thread);
    if (!loadedThread) {
      throw new Error(`[Processor:${processor.id}] computeStateSignal could not load thread ${resolvedThreadId}`);
    }
    let thread: StorageThreadType = {
      ...loadedThread,
      id: resolvedThreadId,
      resourceId: loadedThread.resourceId ?? resolvedResourceId,
      createdAt: loadedThread.createdAt ?? new Date(),
      updatedAt: loadedThread.updatedAt ?? new Date(),
      metadata: loadedThread.metadata,
    };

    const stateId = processor.stateId ?? processor.id;
    const beforeAddStateSignal = rotateResponseMessageId;
    const trackingById = getStateSignalsMetadata(thread.metadata);
    const tracking = trackingById[stateId];
    const { activeStateSignals, contextWindow, lastSnapshot, deltasSinceSnapshot } = await resolveStateSignalHistory({
      messageList,
      memory: resolvedMemory,
      threadId: resolvedThreadId,
      stateId,
      tracking,
    });
    const result = (await computeStateSignal({
      // The args type extends ProcessorContext, so `tracingContext` has always
      // been part of the contract — it was simply never passed, leaving it
      // permanently undefined for every implementer.
      ...createObservabilityContext({ currentSpan: observabilityContext?.tracingContext?.currentSpan }),
      messages: messageList.get.all.db(),
      messageList,
      stepNumber,
      steps,
      state: processorState.customState,
      durableState: processorState.durableState,
      requestContext,
      writer,
      abortSignal,
      abort,
      retryCount,
      resourceId: resolvedResourceId,
      threadId: resolvedThreadId,
      activeStateSignals,
      contextWindow,
      lastSnapshot,
      deltasSinceSnapshot,
      tracking,
      sendStateSignal: async stateSignal => {
        // Also after the step ended: the batch then writes at once, merged after the step's own write.
        if (stateSignalBatch) {
          const batchResult = await stateSignalBatch.publish({
            input: stateSignal,
            messageList,
            defaultId: stateId,
            beforeAddSignal: beforeAddStateSignal,
            writeSignal: signal => writer?.custom(signal.toDataPart()),
          });
          if (!batchResult) {
            throw new Error(`[Processor:${processor.id}] computeStateSignal could not load thread ${resolvedThreadId}`);
          }
          return batchResult.skipped ? batchResult : batchResult.signal;
        }
        const sendResult = await applyStateSignal({
          input: stateSignal,
          memory: resolvedMemory,
          thread,
          resourceId: resolvedResourceId,
          threadId: resolvedThreadId,
          memoryConfig: memoryContext?.memoryConfig,
          messageList,
          defaultId: stateId,
          beforeAddSignal: beforeAddStateSignal,
          writeSignal: signal => writer?.custom(signal.toDataPart()),
        });
        if (!sendResult.skipped) {
          const updated = await resolvedMemory.getThreadById({ threadId: resolvedThreadId });
          if (updated) thread = { ...thread, metadata: updated.metadata };
        }
        return sendResult.skipped ? sendResult : sendResult.signal;
      },
    })) as ComputeStateSignalResult;

    if (!result) return;

    if (stateSignalBatch) {
      await stateSignalBatch.publish({
        input: result,
        messageList,
        defaultId: stateId,
        beforeAddSignal: beforeAddStateSignal,
        writeSignal: signal => writer?.custom(signal.toDataPart()),
      });
    } else {
      await applyStateSignal({
        input: result,
        memory: resolvedMemory,
        thread,
        resourceId: resolvedResourceId,
        threadId: resolvedThreadId,
        memoryConfig: memoryContext?.memoryConfig,
        messageList,
        defaultId: stateId,
        beforeAddSignal: beforeAddStateSignal,
        writeSignal: signal => writer?.custom(signal.toDataPart()),
      });
    }

    // Record the emission as an event: a signal is a point-in-time fact about
    // what entered the model's context, and the work of computing it is already
    // timed by the enclosing processor span. Reached only when a signal was
    // produced, so a step where the lane computed no change stays silent.
    observabilityContext?.tracingContext?.currentSpan?.createEventSpan<SpanType.AGENT_SIGNAL>({
      type: SpanType.AGENT_SIGNAL,
      name: `signal: ${result.id ?? stateId}`,
      attributes: {
        stateId: result.id ?? stateId,
        mode: result.mode,
        tagName: result.tagName,
        processorId: processor.id,
      },
      output: { attributes: result.attributes, hasDelta: Boolean(result.delta) },
    });
  }

  private async runWorkflowComputeStateSignals({
    workflow,
    messageList,
    stepNumber,
    steps,
    requestContext,
    writer,
    memory,
    resourceId,
    threadId,
    abortSignal,
    retryCount,
    rotateResponseMessageId,
    observabilityContext,
    stateSignalBatch,
  }: {
    workflow: ProcessorWorkflow;
    messageList: MessageList;
    stepNumber: number;
    steps: Array<StepResult<any>>;
    requestContext?: RequestContext;
    writer?: ProcessorStreamWriter;
    observabilityContext?: Partial<ObservabilityContext>;
    memory?: MastraMemory;
    resourceId?: string;
    threadId?: string;
    abortSignal?: AbortSignal;
    retryCount: number;
    rotateResponseMessageId?: () => string;
    stateSignalBatch?: StateSignalStepBatch;
  }): Promise<void> {
    for (const processor of workflow.__stateSignalProcessors ?? []) {
      const abort = <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
        throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
      };

      await this.runComputeStateSignal({
        processor,
        messageList,
        stepNumber,
        steps,
        requestContext,
        writer,
        abort,
        processorState: this.getProcessorState(processor.id),
        observabilityContext,
        memory,
        resourceId,
        threadId,
        abortSignal,
        retryCount,
        rotateResponseMessageId,
        stateSignalBatch,
      });
    }
  }

  /**
   * Execute a workflow as a processor and handle the result.
   * Returns the processed messages and any tripwire information.
   */
  private async executeWorkflowAsProcessor(
    workflow: ProcessorWorkflow,
    input: ProcessorStepOutput & { llmRequestProcessorIds?: ReadonlySet<string> },
    observabilityContext?: ObservabilityContext,
    requestContext?: RequestContext,
    writer?: ProcessorStreamWriter,
    abortSignal?: AbortSignal,
  ): Promise<ProcessorStepOutput> {
    // Explicit workflows run once per streamed chunk, with the full
    // accumulated `streamParts` as input. Persisting a snapshot (and tracing a public
    // span) for every one of those transient runs makes a stream of n chunks cost O(n²)
    // in storage writes and serialized payload (#19605). Internal processor workflows
    // built by the agent already opt out via their workflow options (#17344); a
    // user-supplied processor workflow keeps the persisting defaults, so the opt-out is
    // applied per run here — leaving the same workflow's standalone runs untouched.
    const isPerChunkPhase = input.phase === 'outputStream';

    const inputData = {
      ...input,
      processorStates: this.processorStates,
      ...(this.readOnlyDurableState ? { readOnlyDurableState: true } : {}),
      abortSignal,
      agent: this.agent,
      lateSignalSink: this.lateSignalSink,
    };
    const outputWriter: OutputWriter | undefined = writer
      ? (chunk, options) => writer.custom(chunk, options)
      : undefined;
    if (isPerChunkPhase && workflow.__executeOutputStream) {
      const execute = workflow.__executeOutputStream;
      return executeWithContext({
        span: observabilityContext?.tracingContext?.currentSpan,
        fn: () =>
          execute({
            inputData,
            ...observabilityContext,
            requestContext: requestContext ?? new RequestContext(),
            outputWriter,
          }),
      });
    }

    // Create a run and start the workflow
    const run = await workflow.createRun(
      isPerChunkPhase
        ? {
            shouldPersistSnapshot: () => false,
            tracingPolicy: { internal: InternalSpans.WORKFLOW },
          }
        : undefined,
    );
    // Workflow schemas strip unknown fields and serializing pubsubs drop live objects, so
    // evented steps read these from the run scope, not step data. The default engine still
    // reads `abortSignal` from step data. Evented steps abort on this signal or a cancel of the
    // processor run. The scope only exists in the caller's process; an evented step on another
    // worker falls back to that worker's run-cancel signal.
    const scope = this.lateSignalSink || abortSignal ? workflow.mastra?.__createRunScope(run.runId) : undefined;
    if (this.lateSignalSink) scope?.set(PROCESSOR_LATE_SIGNAL_SINK, this.lateSignalSink);
    if (abortSignal) scope?.set(PROCESSOR_ABORT_SIGNAL, abortSignal);
    const result = await (async () => {
      try {
        return await run.start({ inputData, ...observabilityContext, requestContext, outputWriter });
      } finally {
        if (scope) workflow.mastra?.__releaseRunScope(run.runId);
      }
    })();

    // Check for tripwire status - this means a processor in the workflow called abort()
    if (result.status === 'tripwire') {
      const tripwireData = (
        result as { tripwire?: { reason?: string; retry?: boolean; metadata?: unknown; processorId?: string } }
      ).tripwire;
      // Re-throw as TripWire so the agent handles it properly
      throw new TripWire(
        tripwireData?.reason || `Tripwire triggered in workflow ${workflow.id}`,
        {
          retry: tripwireData?.retry,
          metadata: tripwireData?.metadata,
        },
        tripwireData?.processorId || workflow.id,
      );
    }

    // Check for execution failure
    if (result.status !== 'success') {
      // Collect error details from the workflow result and failed steps
      const details: string[] = [];
      // A storage v2 result's `steps` is a loader; it holds the failed results without reading storage.
      const steps = residentStepResults(result.steps) ?? result.steps;
      if (result.status === 'failed') {
        if (result.error) {
          details.push(result.error.message || JSON.stringify(result.error));
        }
        for (const [stepId, step] of Object.entries(steps)) {
          if (step.status === 'failed' && step.error?.message) {
            details.push(`step ${stepId}: ${step.error.message}`);
          }
        }
      }
      const detailStr = details.length > 0 ? ` — ${details.join('; ')}` : '';
      // Keep the underlying failure reachable: without it callers only see the
      // flattened status text and lose the original error, stack and type.
      let failedStepError: Error | undefined;
      let failedStepId: string | undefined;
      if (result.status === 'failed') {
        for (const [stepId, step] of Object.entries(steps)) {
          if (step.status === 'failed' && step.error) {
            failedStepError = step.error;
            failedStepId = stepId;
            break;
          }
        }
      }
      throw new MastraError(
        {
          category: 'USER',
          domain: 'AGENT',
          id: 'PROCESSOR_WORKFLOW_FAILED',
          details: failedStepId ? { failedStepId } : {},
          text: `Processor workflow ${workflow.id} failed with status: ${result.status}${detailStr}`,
        },
        // The step's error is the live object; `result.error` is the engine's
        // serialized copy and has no stack or original class.
        result.status === 'failed' ? (failedStepError ?? result.error) : undefined,
      );
    }

    // Extract and validate the output from the workflow result
    const output = result.result;

    if (!output || typeof output !== 'object') {
      // No output means no changes - return input unchanged
      return input;
    }

    // Validate it has the expected ProcessorStepOutput shape
    if (!('phase' in output) || !('messages' in output || 'part' in output || 'messageList' in output)) {
      throw new MastraError({
        category: 'USER',
        domain: 'AGENT',
        id: 'PROCESSOR_WORKFLOW_INVALID_OUTPUT',
        text: `Processor workflow ${workflow.id} returned invalid output format. Expected ProcessorStepOutput.`,
      });
    }

    return output as ProcessorStepOutput;
  }

  async runOutputProcessors(
    messageList: MessageList,
    observabilityContext?: ObservabilityContext,
    requestContext?: RequestContext,
    retryCount: number = 0,
    writer?: ProcessorStreamWriter,
    result?: OutputResult,
  ): Promise<MessageList> {
    for (const [index, processorOrWorkflow] of this.outputProcessors.entries()) {
      let processableMessages = getProcessableResponseMessages(messageList);
      const idsBeforeProcessing = processableMessages.map((m: MastraDBMessage) => m.id);
      const check = messageList.makeMessageSourceChecker();

      // Handle workflow as processor
      if (isProcessorWorkflow(processorOrWorkflow)) {
        await this.executeWorkflowAsProcessor(
          processorOrWorkflow,
          {
            phase: 'outputResult',
            messages: processableMessages,
            messageList,
            retryCount,
            result,
          },
          observabilityContext,
          requestContext,
          writer,
        );
        continue;
      }

      // Handle regular processor
      const processor = processorOrWorkflow;
      const abort = <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
        throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
      };

      // Use the processOutputResult method if available
      const processMethod = processor.processOutputResult?.bind(processor);

      if (!processMethod) {
        // Skip processors that don't implement processOutputResult
        continue;
      }

      const outputMessagesBefore = processableMessages;
      const outputSystemMessagesBefore = messageList.getAllSystemMessages();
      const defaultResult: OutputResult = {
        text: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        finishReason: 'unknown',
        steps: [],
      };
      const summarizedResult = result ? summarizeProcessorResultForSpan(result) : undefined;
      const currentSpan = observabilityContext?.tracingContext?.currentSpan;
      const parentSpan = currentSpan?.findParent(SpanType.AGENT_RUN) || currentSpan?.parent || currentSpan;
      const processorSpan = parentSpan?.createChildSpan({
        type: processor.spanType ?? SpanType.PROCESSOR_RUN,
        name: resolveProcessorSpanName(processor, 'output', `output processor: ${processor.id}`),
        entityType: EntityType.OUTPUT_PROCESSOR,
        entityId: processor.id,
        entityName: processor.name,
        attributes: {
          ...resolveProcessorSpanAttributes(processor, 'outputResult'),
          processorExecutor: 'legacy',
          processorIndex: index,
        },
        input: {
          messages: processableMessages,
          ...(summarizedResult ? { result: summarizedResult } : {}),
          retryCount,
        },
      });

      // Start recording MessageList mutations for this processor
      messageList.startRecording();

      try {
        // Get per-processor state that persists across all method calls within this request
        const processorState = this.getProcessorState(processor.id);

        const processResult = await processMethod({
          messages: processableMessages,
          messageList,
          state: processorState.customState,
          durableState: processorState.durableState,
          result: result ?? defaultResult,
          abort,
          agent: this.agent,
          ...createObservabilityContext({ currentSpan: processorSpan }),
          requestContext,
          retryCount,
          writer,
          sendSignal: createProcessorSendSignal({ messageList, writer, lateSink: this.lateSignalSink }),
        });

        // Stop recording and get mutations for this processor
        const mutations = messageList.stopRecording();

        // Handle the new return type - MessageList or MastraDBMessage[]
        if (processResult instanceof MessageList) {
          if (processResult !== messageList) {
            throw new MastraError({
              category: 'USER',
              domain: 'AGENT',
              id: 'PROCESSOR_RETURNED_EXTERNAL_MESSAGE_LIST',
              text: `Processor ${processor.id} returned a MessageList instance other than the one that was passed in as an argument. New external message list instances are not supported. Use the messageList argument instead.`,
            });
          }
          if (mutations.length > 0) {
            processableMessages = getProcessableResponseMessages(processResult);
          }
        } else if (processResult) {
          const returnedIds = new Set(processResult.map((m: MastraDBMessage) => m.id));
          const deletedIds = idsBeforeProcessing.filter((i: string) => !returnedIds.has(i));
          if (deletedIds.length) {
            messageList.removeByIds(deletedIds);
          }
          processableMessages = processResult || [];
          const call = getProcessorCall(check);
          const written = call?.written();
          for (const message of processResult) {
            messageList.removeByIds([message.id]);
            messageList.add(
              withDataPartsWrittenDuringCall(message, call, written),
              check.getSource(message) || 'response',
              { merge: false },
            );
          }
        }

        processorSpan?.end({
          output: {
            ...(!areProcessorMessageArraysEqual(outputMessagesBefore, processableMessages)
              ? { messages: processableMessages }
              : {}),
            ...(!areProcessorMessageArraysEqual(outputSystemMessagesBefore, messageList.getAllSystemMessages())
              ? { systemMessages: messageList.getAllSystemMessages() }
              : {}),
          },
          attributes: mutations.length > 0 ? { messageListMutations: mutations } : undefined,
        });
      } catch (error) {
        // Stop recording on error
        messageList.stopRecording();

        if (error instanceof TripWire) {
          processorSpan?.error({
            error,
            endSpan: true,
            attributes: {
              tripwireAbort: {
                reason: error.message,
                retry: error.options?.retry,
                metadata: error.options?.metadata,
              },
            },
          });
          await invokeOnViolation(processor, error);
          throw error;
        }
        processorSpan?.error({ error: error as Error, endSpan: true });
        throw error;
      }
    }

    return messageList;
  }

  /**
   * Process a stream part through all output processors with state management
   */
  async processPart<OUTPUT>(
    part: ChunkType<OUTPUT>,
    processorStates: Map<string, ProcessorState<OUTPUT>>,
    observabilityContext?: ObservabilityContext,
    requestContext?: RequestContext,
    messageList?: MessageList,
    retryCount: number = 0,
    writer?: ProcessorStreamWriter,
    abortSignal?: AbortSignal,
    /** Skip output processors before this index (the part was released by the one before it). */
    startIndex: number = 0,
  ): Promise<{
    part: ChunkType<OUTPUT> | null | undefined;
    blocked: boolean;
    reason?: string;
    tripwireOptions?: TripWireOptions<unknown>;
    processorId?: string;
  }> {
    if (!this.outputProcessors.length) {
      return { part, blocked: false };
    }

    try {
      let processedPart: ChunkType<OUTPUT> | null | undefined = part;
      const isFinishChunk = part.type === 'finish';

      for (const [index, processorOrWorkflow] of this.outputProcessors.entries()) {
        if (index < startIndex) continue;
        // Handle workflows for stream processing
        if (isProcessorWorkflow(processorOrWorkflow)) {
          if (!processedPart) continue;

          // Get or create state for this workflow
          const workflowId = processorOrWorkflow.id;
          let state = processorStates.get(workflowId);
          if (!state) {
            state = new ProcessorState<OUTPUT>();
            processorStates.set(workflowId, state);
          }

          // Track input chunk (before processor transformation)
          state.addInputPart(processedPart);

          if (processorOrWorkflow.__processOutputStream === false) {
            state.addOutputPart(processedPart);
            continue;
          }

          try {
            const result = await this.executeWorkflowAsProcessor(
              processorOrWorkflow,
              {
                phase: 'outputStream',
                part: processedPart,
                streamParts: state.streamParts as ChunkType[],
                state: state.customState,
                durableState: this.readOnlyDurableState ? readOnlyDurableState(state.durableState) : state.durableState,
                messageList,
                retryCount,
              },
              observabilityContext,
              requestContext,
              writer,
              abortSignal,
            );

            // Extract the processed part from the result if it exists
            if ('part' in result) {
              processedPart = result.part as ChunkType<OUTPUT> | null | undefined;
            }
            // Track output chunk (after processor transformation or passthrough)
            state.addOutputPart(processedPart);
          } catch (error) {
            if (error instanceof TripWire) {
              return {
                part: null,
                blocked: true,
                reason: error.message,
                tripwireOptions: error.options,
                processorId: error.processorId || workflowId,
              };
            }
            throw error;
          }
          continue;
        }

        const processor = processorOrWorkflow;
        try {
          if (processor.processOutputStream && processedPart) {
            // Get or create state for this processor
            let state = processorStates.get(processor.id);
            if (!state) {
              state = new ProcessorState<OUTPUT>();
              processorStates.set(processor.id, state);
            }
            if ((!state.span || state.span.endTime) && observabilityContext?.tracingContext?.currentSpan) {
              state.startSpan({
                processorName: processor.name ?? processor.id,
                ...observabilityContext,
                processorIndex: index,
                createSpan: true,
                processor,
              });
            }

            // Track input chunk (before processor transformation)
            state.addInputPart(processedPart);

            // Timed in a finally so a tripwire or error still reports the time spent so far.
            const hookStart = performance.now();
            let result: ChunkType | null | undefined;
            try {
              result = await processor.processOutputStream({
                part: processedPart as ChunkType,
                streamParts: state.streamParts as ChunkType[],
                state: state.customState,
                durableState: this.readOnlyDurableState ? readOnlyDurableState(state.durableState) : state.durableState,
                agent: this.agent,
                abort: <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
                  throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
                },
                ...createObservabilityContext({ currentSpan: state.span }),
                requestContext,
                messageList,
                retryCount,
                writer,
                abortSignal,
              });
            } finally {
              state.hookDurationMs += performance.now() - hookStart;
            }

            // Track output chunk and update processedPart
            processedPart = result as ChunkType<OUTPUT> | null | undefined;
            state.addOutputPart(processedPart);
          }
        } catch (error) {
          if (error instanceof TripWire) {
            // Error span for trip-wire abort so it shows as ERROR in traces
            const state = processorStates.get(processor.id);
            state?.span?.error({
              error,
              endSpan: true,
              attributes: {
                ...state.getFinalAttributes(),
                tripwireAbort: {
                  reason: error.message,
                  retry: error.options?.retry,
                  metadata: error.options?.metadata,
                },
              },
            });
            await invokeOnViolation(processor, error);
            return {
              part: null,
              blocked: true,
              reason: error.message,
              tripwireOptions: error.options,
              processorId: processor.id,
            };
          }
          throw error;
        }
      }

      // If this was a finish chunk, end all processor spans AFTER processing
      if (isFinishChunk) {
        for (const state of processorStates.values()) {
          state.finished = true;
          if (state.span) {
            // Set output with accumulated text and chunk count from processor's output
            state.span.end({ output: state.getFinalOutput(), attributes: state.getFinalAttributes() });
          }
        }
      }

      return { part: processedPart, blocked: false };
    } catch (error) {
      this.logger.error('Stream part processing failed', { agent: this.agentName, error });
      // End all spans on fatal error
      for (const state of processorStates.values()) {
        state.span?.error({ error: error as Error, endSpan: true, attributes: state.getFinalAttributes() });
      }
      throw error;
    }
  }

  endStreamProcessorSpans<OUTPUT>(
    processorStates: Map<string, ProcessorState<OUTPUT>>,
    options?: {
      /**
       * Leave workflow-path spans parented to a model step open. Set when only
       * the step's model stream closed: the step's tool results still flow
       * through the processors, and the span ends with the step's
       * `step-finish` chunk.
       */
      keepStepScopedSpans?: boolean;
      /** End only the spans `keepStepScopedSpans` leaves open. */
      stepScopedOnly?: boolean;
    },
  ): void {
    for (const state of processorStates.values()) {
      if (!options?.stepScopedOnly) {
        state.span?.end({ output: state.getFinalOutput(), attributes: state.getFinalAttributes() });
      }

      for (const [key, value] of Object.entries(state.customState)) {
        if (key.startsWith('__outputStreamSpan_')) {
          const span = value as Span<SpanType.PROCESSOR_RUN> | undefined;
          const stepScoped = span?.parent?.type === SpanType.MODEL_STEP;
          if (stepScoped ? options?.keepStepScopedSpans : options?.stepScopedOnly) {
            continue;
          }
          const durationKey = OUTPUT_STREAM_HOOK_DURATION_KEY_PREFIX + key.slice('__outputStreamSpan_'.length);
          const hookDurationMs = state.customState[durationKey];
          span?.end(typeof hookDurationMs === 'number' ? { attributes: { hookDurationMs } } : undefined);
          // Processor state outlives a single LLM step, so a kept reference would
          // leave later steps writing to an already-ended span parented to the
          // previous step - dropping their output and any tripwire abort.
          delete state.customState[key];
          delete state.customState[durationKey];
        }
      }
    }
  }

  /**
   * Re-drive any parts that stream processors stashed for reprocessing through
   * the full output processor chain.
   *
   * A stream processor can only return one part from `processOutputStream`, but
   * some processors (e.g. `BatchPartsProcessor`) need to emit a second part for
   * one input — it returns the first part and stashes the second under
   * `REPROCESS_PART_KEY` on its state. After the primary part has been emitted,
   * callers invoke this to push each stashed part back through the whole chain
   * (so it receives downstream processing) and emit the results in order.
   *
   * Returns the processed results in emission order. Reprocessing can itself
   * stash more parts, so this drains until none remain.
   */
  async drainReprocessParts<OUTPUT>(
    processorStates: Map<string, ProcessorState<OUTPUT>>,
    observabilityContext?: ObservabilityContext,
    requestContext?: RequestContext,
    messageList?: MessageList,
    retryCount: number = 0,
    writer?: ProcessorStreamWriter,
    abortSignal?: AbortSignal,
    minIndex?: number,
  ): Promise<
    Array<{
      part: ChunkType<OUTPUT> | null | undefined;
      blocked: boolean;
      reason?: string;
      tripwireOptions?: TripWireOptions<unknown>;
      processorId?: string;
    }>
  > {
    const results: Array<{
      part: ChunkType<OUTPUT> | null | undefined;
      blocked: boolean;
      reason?: string;
      tripwireOptions?: TripWireOptions<unknown>;
      processorId?: string;
    }> = [];

    // With `minIndex` (end-of-stream release), a part stashed by the processor at index j
    // re-enters at j, never upstream: an upstream holder such as BatchPartsProcessor
    // has already released everything and would hold the part with nothing left to free it.
    if (minIndex !== undefined) {
      const takeFrom = (): [ChunkType<OUTPUT>, number] | undefined => {
        for (let j = minIndex; j < this.outputProcessors.length; j++) {
          const processor = this.outputProcessors[j]!;
          if (isProcessorWorkflow(processor)) continue;
          const custom = processorStates.get(processor.id)?.customState as Record<string, unknown> | undefined;
          const stashed = custom?.[REPROCESS_PART_KEY];
          if (stashed) {
            delete custom![REPROCESS_PART_KEY];
            return [stashed as ChunkType<OUTPUT>, j];
          }
        }
        return undefined;
      };
      let guard = 0;
      let next = takeFrom();
      while (next && guard++ < 1000) {
        const result = await this.processPart(
          next[0],
          processorStates,
          observabilityContext,
          requestContext,
          messageList,
          retryCount,
          writer,
          abortSignal,
          next[1],
        );
        results.push(result);
        if (result.blocked) break;
        next = takeFrom();
      }
      return results;
    }

    // Pull the next stashed part (if any) from processor states, in processor order.
    const takeNext = (): ChunkType<OUTPUT> | undefined => {
      for (const state of processorStates.values()) {
        const custom = state.customState as Record<string, unknown>;
        const stashed = custom[REPROCESS_PART_KEY];
        if (stashed) {
          delete custom[REPROCESS_PART_KEY];
          return stashed as ChunkType<OUTPUT>;
        }
      }
      return undefined;
    };

    // Bound the loop defensively to avoid an infinite cycle if a processor were
    // to keep restashing the same part.
    let guard = 0;
    let next = takeNext();
    while (next && guard++ < 1000) {
      const result = await this.processPart(
        next,
        processorStates,
        observabilityContext,
        requestContext,
        messageList,
        retryCount,
        writer,
        abortSignal,
      );
      results.push(result);
      if (result.blocked) {
        break;
      }
      next = takeNext();
    }

    return results;
  }

  /**
   * Call when a stream ends. Processors that hold parts until a later part
   * arrives (`BatchPartsProcessor`, LLM-buffered checks) would otherwise drop
   * what they hold when nothing follows it. Each held part is released and
   * pushed through the processors after its holder, then any stashed parts are
   * drained. Returns the results in emission order, stopping at the first block.
   */
  async flushHeldParts<OUTPUT>(
    processorStates: Map<string, ProcessorState<OUTPUT>>,
    observabilityContext?: ObservabilityContext,
    requestContext?: RequestContext,
    messageList?: MessageList,
    retryCount: number = 0,
    writer?: ProcessorStreamWriter,
    abortSignal?: AbortSignal,
  ): Promise<
    Array<{
      part: ChunkType<OUTPUT> | null | undefined;
      blocked: boolean;
      reason?: string;
      tripwireOptions?: TripWireOptions<unknown>;
      processorId?: string;
    }>
  > {
    const results: Array<{
      part: ChunkType<OUTPUT> | null | undefined;
      blocked: boolean;
      reason?: string;
      tripwireOptions?: TripWireOptions<unknown>;
      processorId?: string;
    }> = [];

    for (const [index, processorOrWorkflow] of this.outputProcessors.entries()) {
      let held: ChunkType[];
      try {
        if (isProcessorWorkflow(processorOrWorkflow)) {
          const flush = processorOrWorkflow.__flushOutputStream;
          if (!flush) continue;
          const outputWriter: OutputWriter | undefined = writer
            ? (chunk, options) => writer.custom(chunk, options)
            : undefined;
          held = await executeWithContext({
            span: observabilityContext?.tracingContext?.currentSpan,
            fn: () =>
              flush({
                inputData: {
                  phase: 'outputStream',
                  streamParts: [],
                  state: {},
                  messageList,
                  retryCount,
                  processorStates: this.processorStates,
                  abortSignal,
                  agent: this.agent,
                } as ProcessorStepOutput,
                ...observabilityContext,
                requestContext: requestContext ?? new RequestContext(),
                outputWriter,
              }),
          });
        } else {
          held = await takeHeldParts(processorStates.get(processorOrWorkflow.id)?.customState);
        }
      } catch (error) {
        if (error instanceof TripWire) {
          results.push({
            part: null,
            blocked: true,
            reason: error.message,
            tripwireOptions: error.options,
            processorId: error.processorId || processorOrWorkflow.id,
          });
          return results;
        }
        throw error;
      }

      for (const part of held) {
        const result = await this.processPart(
          part as ChunkType<OUTPUT>,
          processorStates,
          observabilityContext,
          requestContext,
          messageList,
          retryCount,
          writer,
          abortSignal,
          index + 1,
        );
        results.push(result);
        if (result.blocked) return results;
        const reprocessed = await this.drainReprocessParts(
          processorStates,
          observabilityContext,
          requestContext,
          messageList,
          retryCount,
          writer,
          abortSignal,
          index + 1,
        );
        results.push(...reprocessed);
        if (reprocessed.some(r => r.blocked)) return results;
      }
    }

    return results;
  }

  /**
   * Call instead of {@link flushHeldParts} when a stream errored or was aborted:
   * clears what processors hold without emitting or checking it, so a retry
   * doesn't repeat it and nothing is emitted after cancellation.
   */
  /**
   * Drops what output processors hold after a failed or aborted model stream, without running
   * any checks. Returns the held control parts (start, error, finish, ...), oldest first.
   */
  async discardHeldParts<OUTPUT>(processorStates: Map<string, ProcessorState<OUTPUT>>): Promise<ChunkType<OUTPUT>[]> {
    // A later processor holds parts that passed the earlier ones first, so it goes first.
    const kept: ChunkType<OUTPUT>[] = [];
    for (const processorOrWorkflow of [...this.outputProcessors].reverse()) {
      const parts = isProcessorWorkflow(processorOrWorkflow)
        ? ((await processorOrWorkflow.__discardOutputStream?.(this.processorStates)) ?? [])
        : await takeHeldParts(processorStates.get(processorOrWorkflow.id)?.customState, { discard: true });
      kept.push(...(parts as ChunkType<OUTPUT>[]));
    }
    return kept;
  }

  async runOutputProcessorsForStream<OUTPUT = undefined>(
    streamResult: MastraModelOutput<OUTPUT>,
    observabilityContext?: ObservabilityContext,
    writer?: ProcessorStreamWriter,
  ): Promise<ReadableStream<any>> {
    return new ReadableStream({
      start: async controller => {
        const reader = streamResult.fullStream.getReader();
        const processorStates = new Map<string, ProcessorState<OUTPUT>>();

        // Use provided writer, or create one from the controller
        const streamWriter = writer ?? {
          custom: async (data: { type: string }) => controller.enqueue(data),
        };

        let streamFailed = false;
        try {
          while (true) {
            const { done, value } = await reader.read();

            if (done) {
              if (streamFailed) {
                for (const part of await this.discardHeldParts(processorStates)) controller.enqueue(part);
                controller.close();
                break;
              }
              for (const r of await this.flushHeldParts(
                processorStates,
                observabilityContext,
                undefined,
                undefined,
                0,
                streamWriter,
              )) {
                if (r.blocked) {
                  controller.enqueue({
                    type: 'tripwire',
                    payload: {
                      reason: r.reason || 'Output processor blocked content',
                      retry: r.tripwireOptions?.retry,
                      metadata: r.tripwireOptions?.metadata,
                      processorId: r.processorId,
                    },
                  });
                  break;
                }
                if (r.part != null) {
                  controller.enqueue(r.part);
                }
              }
              controller.close();
              break;
            }

            if (isFailedStreamChunk(value)) streamFailed = true;

            // Process all stream parts through output processors
            const {
              part: processedPart,
              blocked,
              reason,
              tripwireOptions,
              processorId,
            } = await this.processPart(
              value,
              processorStates,
              observabilityContext,
              undefined,
              undefined,
              0,
              streamWriter,
            );

            const enqueueTripwire = (r?: string, opts?: TripWireOptions<unknown>, pid?: string) => {
              this.logger.debug('Stream part blocked by output processor', {
                agent: this.agentName,
                reason: r,
                originalPart: value,
              });
              controller.enqueue({
                type: 'tripwire',
                payload: {
                  reason: r || 'Output processor blocked content',
                  retry: opts?.retry,
                  metadata: opts?.metadata,
                  processorId: pid,
                },
              });
            };

            if (blocked) {
              // Send tripwire part and close stream for abort
              enqueueTripwire(reason, tripwireOptions, processorId);
              controller.close();
              break;
            } else if (processedPart != null) {
              // Send processed part only if it's not null/undefined (which indicates don't emit)
              controller.enqueue(processedPart);
            }
            // If processedPart is null/undefined, don't emit anything for this part

            // Emit any parts a processor stashed for reprocessing (e.g. the
            // non-text part that triggered a BatchPartsProcessor flush), pushing
            // each back through the whole chain so it gets downstream processing.
            const reprocessed = await this.drainReprocessParts(
              processorStates,
              observabilityContext,
              undefined,
              undefined,
              0,
              streamWriter,
            );
            let aborted = false;
            for (const r of reprocessed) {
              if (r.blocked) {
                enqueueTripwire(r.reason, r.tripwireOptions, r.processorId);
                controller.close();
                aborted = true;
                break;
              }
              if (r.part != null) {
                controller.enqueue(r.part);
              }
            }
            if (aborted) {
              break;
            }
          }
        } catch (error) {
          controller.error(error);
          await reader.cancel(error).catch(() => {});
        }
      },
    });
  }

  async runInputProcessors(
    messageList: MessageList,
    observabilityContext?: ObservabilityContext,
    requestContext?: RequestContext,
    retryCount: number = 0,
  ): Promise<MessageList> {
    for (const [index, processorOrWorkflow] of this.inputProcessors.entries()) {
      let processableMessages: MastraDBMessage[] = messageList.get.input.db();
      const inputIds = processableMessages.map((m: MastraDBMessage) => m.id);
      const check = messageList.makeMessageSourceChecker();

      // Handle workflow as processor
      if (isProcessorWorkflow(processorOrWorkflow)) {
        if (processorOrWorkflow.__processInput === false) {
          continue;
        }
        const currentSystemMessages = messageList.getSystemMessages();
        await this.executeWorkflowAsProcessor(
          processorOrWorkflow,
          {
            phase: 'input',
            messages: processableMessages,
            messageList,
            systemMessages: currentSystemMessages,
            retryCount,
          },
          observabilityContext,
          requestContext,
        );
        continue;
      }

      // Handle regular processor
      const processor = processorOrWorkflow;
      const abort = <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
        throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
      };

      // Use the processInput method if available
      const processMethod = processor.processInput?.bind(processor);

      if (!processMethod) {
        // Skip processors that don't implement processInput
        continue;
      }

      const currentSystemMessages = messageList.getSystemMessages();
      const inputMessagesBefore = processableMessages;
      const inputSystemMessagesBefore = currentSystemMessages;
      const currentSpan = observabilityContext?.tracingContext?.currentSpan;
      const parentSpan = currentSpan?.findParent(SpanType.AGENT_RUN) || currentSpan?.parent || currentSpan;
      const processorSpan = parentSpan?.createChildSpan({
        type: processor.spanType ?? SpanType.PROCESSOR_RUN,
        name: resolveProcessorSpanName(processor, 'input', `input processor: ${processor.id}`),
        entityType: EntityType.INPUT_PROCESSOR,
        entityId: processor.id,
        entityName: processor.name,
        attributes: {
          ...resolveProcessorSpanAttributes(processor, 'input'),
          processorExecutor: 'legacy',
          processorIndex: index,
        },
        input: {
          messages: processableMessages,
          systemMessages: currentSystemMessages,
        },
      });

      // Start recording MessageList mutations for this processor
      messageList.startRecording();

      try {
        // Get per-processor state that persists across all method calls within this request
        const processorState = this.getProcessorState(processor.id);

        const result = await processMethod({
          messages: processableMessages,
          systemMessages: currentSystemMessages,
          state: processorState.customState,
          durableState: processorState.durableState,
          abort,
          agent: this.agent,
          ...createObservabilityContext({ currentSpan: processorSpan }),
          messageList,
          requestContext,
          retryCount,
          sendSignal: createProcessorSendSignal({ messageList, lateSink: this.lateSignalSink }),
        });

        // Handle MessageList, MastraDBMessage[], or { messages, systemMessages } return types
        let mutations: Array<{
          type: 'add' | 'addSystem' | 'removeByIds' | 'clear';
          source?: string;
          count?: number;
          ids?: string[];
          text?: string;
          tag?: string;
          message?: any;
        }>;

        if (result instanceof MessageList) {
          if (result !== messageList) {
            throw new MastraError({
              category: 'USER',
              domain: 'AGENT',
              id: 'PROCESSOR_RETURNED_EXTERNAL_MESSAGE_LIST',
              text: `Processor ${processor.id} returned a MessageList instance other than the one that was passed in as an argument. New external message list instances are not supported. Use the messageList argument instead.`,
            });
          }
          // Stop recording and capture mutations
          mutations = messageList.stopRecording();
          if (mutations.length > 0) {
            // Processor returned a MessageList - it has been modified in place
            // Update processableMessages to reflect ALL current messages for next processor
            processableMessages = messageList.get.input.db();
          }
        } else if (this.isProcessInputResultWithSystemMessages(result)) {
          // Processor returned { messages, systemMessages } - handle both
          mutations = messageList.stopRecording();

          messageList.replaceAllSystemMessages(result.systemMessages);

          // Handle regular messages
          const regularMessages = result.messages;
          if (regularMessages) {
            const returnedIds = new Set(regularMessages.map(m => m.id));
            const deletedIds = inputIds.filter(i => !returnedIds.has(i));
            if (deletedIds.length) {
              messageList.removeByIds(deletedIds);
            }

            // Separate any new system messages from other messages (backward compat)
            const newSystemMessages = regularMessages.filter(m => m.role === 'system');
            const nonSystemMessages = regularMessages.filter(m => m.role !== 'system');

            // Add any new system messages from the messages array
            for (const sysMsg of newSystemMessages) {
              const systemText =
                (sysMsg.content.content as string | undefined) ??
                sysMsg.content.parts?.map(p => (p.type === 'text' ? p.text : '')).join('\n') ??
                '';
              messageList.addSystem(systemText);
            }

            // Add non-system messages normally
            if (nonSystemMessages.length > 0) {
              for (const message of nonSystemMessages) {
                messageList.removeByIds([message.id]);
                messageList.add(message, check.getSource(message) || 'input', { merge: false });
              }
            }
          }

          processableMessages = messageList.get.input.db();
        } else {
          // Processor returned an array - stop recording before clear/add (that's just internal plumbing)
          mutations = messageList.stopRecording();

          if (result) {
            // Clear and re-add since processor worked with array. clear all messages, the new result array is all messages in the list (new input but also any messages added by other processors, memory for ex)
            const returnedIds = new Set(result.map(m => m.id));
            const deletedIds = inputIds.filter(i => !returnedIds.has(i));
            if (deletedIds.length) {
              messageList.removeByIds(deletedIds);
            }

            // Separate system messages from other messages since they need different handling
            const systemMessages = result.filter(m => m.role === 'system');
            const nonSystemMessages = result.filter(m => m.role !== 'system');

            // Add system messages using addSystem
            for (const sysMsg of systemMessages) {
              const systemText =
                (sysMsg.content.content as string | undefined) ??
                sysMsg.content.parts?.map(p => (p.type === 'text' ? p.text : '')).join('\n') ??
                '';
              messageList.addSystem(systemText);
            }

            // Add non-system messages normally
            if (nonSystemMessages.length > 0) {
              for (const message of nonSystemMessages) {
                messageList.removeByIds([message.id]);
                messageList.add(message, check.getSource(message) || 'input', { merge: false });
              }
            }

            // Use messageList.get.input.db() for consistency with MessageList return type
            processableMessages = messageList.get.input.db();
          }
        }

        processorSpan?.end({
          output: {
            ...(!areProcessorMessageArraysEqual(inputMessagesBefore, processableMessages)
              ? { messages: processableMessages }
              : {}),
            ...(!areProcessorMessageArraysEqual(inputSystemMessagesBefore, messageList.getSystemMessages())
              ? { systemMessages: messageList.getSystemMessages() }
              : {}),
          },
          attributes: mutations.length > 0 ? { messageListMutations: mutations } : undefined,
        });
      } catch (error) {
        // Stop recording on error
        messageList.stopRecording();

        if (error instanceof TripWire) {
          processorSpan?.error({
            error,
            endSpan: true,
            attributes: {
              tripwireAbort: {
                reason: error.message,
                retry: error.options?.retry,
                metadata: error.options?.metadata,
              },
            },
          });
          await invokeOnViolation(processor, error);
          throw error;
        }
        processorSpan?.error({ error: error as Error, endSpan: true });
        throw error;
      }
    }

    return messageList;
  }

  /**
   * Run processInputStep for all processors that implement it.
   * Called at each step of the agentic loop, before the LLM is invoked.
   *
   * Unlike processInput which runs once at the start, this runs at every step
   * (including tool call continuations). This is useful for:
   * - Transforming message types between steps (e.g., AI SDK 'reasoning' -> Anthropic 'thinking')
   * - Modifying messages based on step context
   * - Implementing per-step message transformations
   *
   * @param args.messages - The current messages to be sent to the LLM (MastraDBMessage format)
   * @param args.messageList - MessageList instance for managing message sources
   * @param args.stepNumber - The current step number (0-indexed)
   * @param args.tracingContext - Optional tracing context for observability
   * @param args.requestContext - Optional runtime context with execution metadata
   *
   * @returns The processed MessageList
   */
  async runProcessInputStep(args: RunProcessInputStepArgs): Promise<RunProcessInputStepResult> {
    const observabilityContext = resolveObservabilityContext(args);

    // Initialize with all provided values - processors will modify this object in order
    const stepInput: RunProcessInputStepResult = {
      messageId: args.messageId,
      tools: args.tools,
      toolChoice: args.toolChoice,
      model: args.model,
      activeTools: args.activeTools,
      providerOptions: args.providerOptions,
      modelSettings: args.modelSettings,
      structuredOutput: args.structuredOutput,
      retryCount: args.retryCount ?? 0,
    };

    const processors =
      stepInput.model && needsTrailingAssistantGuard(stepInput.model, this.inputProcessors)
        ? [...this.inputProcessors, new TrailingAssistantGuard()]
        : this.inputProcessors;

    const stateSignalBatch = this.createStateSignalStepBatch(args, processors);

    // Signals already published need their tracking stored before the model request, on every exit.
    try {
      await this.runInputStepProcessors(args, processors, stepInput, observabilityContext, stateSignalBatch);
    } catch (error) {
      await stateSignalBatch?.flush().catch(flushError => {
        this.logger.error('Failed to save state signal tracking after an input step processor failed', {
          error: flushError,
        });
      });
      throw error;
    }
    await stateSignalBatch?.flush();

    return stepInput;
  }

  /** Runs the input step processors in order, applying what each returns to `stepInput`. */
  private async runInputStepProcessors(
    args: RunProcessInputStepArgs,
    processors: ProcessorOrWorkflow[],
    stepInput: RunProcessInputStepResult,
    observabilityContext: ObservabilityContext,
    stateSignalBatch: StateSignalStepBatch | undefined,
  ): Promise<void> {
    const { messageList, stepNumber, steps, requestContext, writer } = args;

    // Run through all input processors that have processInputStep
    for (const [index, processorOrWorkflow] of processors.entries()) {
      const processableMessages: MastraDBMessage[] = messageList.get.all.db();
      const idsBeforeProcessing = processableMessages.map((m: MastraDBMessage) => m.id);
      const check = messageList.makeMessageSourceChecker();

      // Handle workflow as processor with inputStep phase
      if (isProcessorWorkflow(processorOrWorkflow)) {
        const currentSystemMessages = messageList.getSystemMessages();
        const result = await this.executeWorkflowAsProcessor(
          processorOrWorkflow,
          {
            phase: 'inputStep',
            messages: processableMessages,
            messageList,
            stepNumber,
            runId: args.runId,
            steps,
            systemMessages: currentSystemMessages,
            rotateResponseMessageId: args.rotateResponseMessageId
              ? () => {
                  const nextMessageId = args.rotateResponseMessageId!();
                  stepInput.messageId = nextMessageId;
                  return nextMessageId;
                }
              : undefined,
            llmRequestProcessorIds: args.llmRequestProcessorIds,
            ...stepInput,
          },
          observabilityContext,
          requestContext,
          writer,
          args.abortSignal,
        );
        Object.assign(stepInput, result);
        await this.runWorkflowComputeStateSignals({
          workflow: processorOrWorkflow,
          messageList,
          stepNumber,
          steps,
          requestContext,
          writer,
          observabilityContext,
          memory: args.memory,
          resourceId: args.resourceId,
          threadId: args.threadId,
          abortSignal: args.abortSignal,
          retryCount: args.retryCount ?? 0,
          rotateResponseMessageId: args.rotateResponseMessageId
            ? () => {
                const nextMessageId = args.rotateResponseMessageId!();
                stepInput.messageId = nextMessageId;
                return nextMessageId;
              }
            : undefined,
          stateSignalBatch,
        });
        continue;
      }

      // Handle regular processor
      const processor = processorOrWorkflow as Processor;
      const processMethod = processor.processInputStep?.bind(processor);
      const computeStateSignal = processor.computeStateSignal?.bind(processor);
      if (!processMethod && !computeStateSignal) {
        // Skip processors that don't implement per-step input hooks
        continue;
      }

      // The guard is attached speculatively whenever a processor could have swapped the
      // model. Now that every user processor has run, `stepInput.model` is final: skip the
      // guard before creating a span so a no-op never shows up in exported traces.
      if (processorOrWorkflow instanceof TrailingAssistantGuard && !processorOrWorkflow.appliesTo(stepInput.model)) {
        continue;
      }

      const abort = <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
        throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
      };

      // Pass only the untagged system messages — tagged buckets belong to
      // their owning processors and are merged back in at final model assembly.
      const currentSystemMessages = messageList.getSystemMessages();

      const inputData = {
        messages: processableMessages,
        runId: args.runId,
        stepNumber,
        steps,
        messageId: stepInput.messageId,
        systemMessages: currentSystemMessages,
        tools: stepInput.tools,
        toolChoice: stepInput.toolChoice,
        model: stepInput.model!,
        activeTools: stepInput.activeTools,
        providerOptions: stepInput.providerOptions,
        modelSettings: stepInput.modelSettings,
        structuredOutput: stepInput.structuredOutput,
        requestContext,
        agent: this.agent,
      };

      // Use the current span (the step span) as the parent for processor spans
      const currentSpan = observabilityContext.tracingContext?.currentSpan;
      const processorSpan = currentSpan?.createChildSpan({
        type: processor.spanType ?? SpanType.PROCESSOR_RUN,
        name: resolveProcessorSpanName(processor, 'inputStep', `input step processor: ${processor.id}`),
        entityType: EntityType.INPUT_STEP_PROCESSOR,
        entityId: processor.id,
        entityName: processor.name,
        attributes: {
          ...resolveProcessorSpanAttributes(processor, 'inputStep'),
          processorExecutor: 'legacy',
          processorIndex: index,
        },
        input: buildProcessInputStepSpanInput({
          messages: inputData.messages,
          systemMessages: inputData.systemMessages,
          stepNumber: inputData.stepNumber,
          messageId: inputData.messageId,
          retryCount: args.retryCount ?? 0,
          model: inputData.model,
          tools: inputData.tools,
          toolChoice: inputData.toolChoice,
          activeTools: inputData.activeTools,
        }),
      });

      // Start recording MessageList mutations for this processor
      messageList.startRecording();

      try {
        // Get per-processor state that persists across all method calls within this request
        const processorState = this.getProcessorState(processor.id);
        const beforeStepInput = {
          messageId: inputData.messageId,
          model: inputData.model,
          tools: inputData.tools,
          toolChoice: inputData.toolChoice,
          activeTools: inputData.activeTools,
        };

        const rotateResponseMessageId = args.rotateResponseMessageId
          ? () => {
              const nextMessageId = args.rotateResponseMessageId!();
              stepInput.messageId = nextMessageId;
              return nextMessageId;
            }
          : undefined;

        const processMethodArgs = {
          messageList,
          ...inputData,
          state: processorState.customState,
          durableState: processorState.durableState,
          llmRequestStage: args.llmRequestProcessorIds?.has(processor.id) || undefined,
          abort,
          ...(rotateResponseMessageId ? { rotateResponseMessageId } : {}),
          ...createObservabilityContext({ currentSpan: processorSpan }),
          retryCount: args.retryCount ?? 0,
          writer,
          abortSignal: args.abortSignal,
          agent: this.agent,
          sendSignal: createProcessorSendSignal({
            messageList,
            writer,
            rotateResponseMessageId,
            lateSink: this.lateSignalSink,
          }),
          sendStateSignal: async (
            stateSignal: AgentStateSignalInput | (Omit<AgentStateSignalInput, 'id'> & { id?: string }),
          ) => {
            const memoryContext = parseMemoryRequestContext(requestContext);
            const resolvedMemory = args.memory;
            const resolvedThreadId = args.threadId ?? memoryContext?.thread?.id;
            const resolvedResourceId = args.resourceId ?? memoryContext?.resourceId;
            if (!resolvedMemory || !resolvedThreadId || !resolvedResourceId) {
              throw new Error(
                `[Processor:${processor.id}] sendStateSignal requires Mastra memory with an active resourceId and threadId`,
              );
            }
            if (stateSignalBatch) {
              const batchResult = await stateSignalBatch.publish({
                input: stateSignal,
                messageList,
                defaultId: processor.stateId ?? processor.id,
                beforeAddSignal: rotateResponseMessageId,
                writeSignal: signal => writer?.custom(signal.toDataPart()),
              });
              if (!batchResult) {
                throw new Error(
                  `[Processor:${processor.id}] sendStateSignal could not load thread ${resolvedThreadId}`,
                );
              }
              return batchResult.skipped ? batchResult : batchResult.signal;
            }
            const loadedThread =
              (await resolvedMemory.getThreadById({ threadId: resolvedThreadId })) ?? memoryContext?.thread;
            if (!loadedThread) {
              throw new Error(`[Processor:${processor.id}] sendStateSignal could not load thread ${resolvedThreadId}`);
            }
            const thread = {
              ...loadedThread,
              id: resolvedThreadId,
              resourceId: loadedThread.resourceId ?? resolvedResourceId,
              createdAt: loadedThread.createdAt ?? new Date(),
              updatedAt: loadedThread.updatedAt ?? new Date(),
              metadata: loadedThread.metadata,
            };
            const result = await applyStateSignal({
              input: stateSignal,
              memory: resolvedMemory,
              thread,
              resourceId: resolvedResourceId,
              threadId: resolvedThreadId,
              memoryConfig: memoryContext?.memoryConfig,
              messageList,
              defaultId: processor.stateId ?? processor.id,
              beforeAddSignal: rotateResponseMessageId,
              writeSignal: signal => writer?.custom(signal.toDataPart()),
            });
            return result.skipped ? result : result.signal;
          },
        };

        const result = processMethod
          ? await ProcessorRunner.validateAndFormatProcessInputStepResult(await processMethod(processMethodArgs), {
              messageList,
              processor,
              stepNumber,
            })
          : {};
        const { messages, systemMessages, ...rest } = result;
        if (messages) {
          ProcessorRunner.applyMessagesToMessageList(messages, messageList, idsBeforeProcessing, check);
        }
        if (systemMessages) {
          messageList.replaceAllSystemMessages(systemMessages);
        }
        Object.assign(stepInput, rest);

        await this.runComputeStateSignal({
          processor,
          messageList,
          stepNumber,
          steps,
          requestContext,
          writer,
          abort,
          processorState,
          // Parent the signal event on this processor's own span so the emission
          // sits inside the processor that produced it.
          observabilityContext: createObservabilityContext({ currentSpan: processorSpan }),
          memory: args.memory,
          resourceId: args.resourceId,
          threadId: args.threadId,
          abortSignal: args.abortSignal,
          retryCount: args.retryCount ?? 0,
          rotateResponseMessageId,
          stateSignalBatch,
        });

        // Stop recording and get mutations for this processor
        const mutations = messageList.stopRecording();

        processorSpan?.end({
          output: buildProcessInputStepSpanOutput({
            result,
            beforeStepInput,
            afterStepInput: stepInput,
            beforeMessages: inputData.messages,
            beforeSystemMessages: inputData.systemMessages,
            messages: messageList.get.all.db(),
            systemMessages: messageList.getSystemMessages(),
          }),
          attributes: mutations.length > 0 ? { messageListMutations: mutations } : undefined,
        });
      } catch (error) {
        // Stop recording on error
        messageList.stopRecording();

        if (error instanceof TripWire) {
          processorSpan?.error({
            error,
            endSpan: true,
            attributes: {
              tripwireAbort: {
                reason: error.message,
                retry: error.options?.retry,
                metadata: error.options?.metadata,
              },
            },
          });
          await invokeOnViolation(processor, error);
          throw error;
        }
        processorSpan?.error({ error: error as Error, endSpan: true });
        throw error;
      }
    }
  }

  /**
   * A batch for the step's state-signal tracking, or `undefined` to keep one read and one write per
   * processor: too few state processors (see {@link MIN_STATE_PROCESSORS_TO_BATCH}), or no memory
   * thread, in which case each processor keeps reporting the problem itself.
   */
  private createStateSignalStepBatch(
    args: RunProcessInputStepArgs,
    processors: ProcessorOrWorkflow[],
  ): StateSignalStepBatch | undefined {
    const stateProcessorCount = processors.reduce(
      (count, processor) =>
        count +
        (isProcessorWorkflow(processor)
          ? (processor.__stateSignalProcessors?.length ?? 0)
          : processor.computeStateSignal
            ? 1
            : 0),
      0,
    );
    if (stateProcessorCount < MIN_STATE_PROCESSORS_TO_BATCH) return undefined;

    const memoryContext = parseMemoryRequestContext(args.requestContext);
    const threadId = args.threadId ?? memoryContext?.thread?.id;
    const resourceId = args.resourceId ?? memoryContext?.resourceId;
    if (!args.memory || !threadId || !resourceId) return undefined;

    return new StateSignalStepBatch({
      memory: args.memory,
      threadId,
      resourceId,
      memoryConfig: memoryContext?.memoryConfig,
      fallbackThread: memoryContext?.thread,
    });
  }

  /**
   * IDs of the processors that `runProcessLLMRequest` will call for these input processors.
   * Pass the result to `runProcessInputStep` as `llmRequestProcessorIds`.
   */
  static getLLMRequestProcessorIds(processors: readonly ProcessorOrWorkflow[]): Set<string> {
    const ids = new Set<string>();
    for (const processor of processors) {
      if (!isProcessorWorkflow(processor) && processor.processLLMRequest) ids.add(processor.id);
    }
    return ids;
  }

  /**
   * Run processLLMRequest for all processors that implement it.
   *
   * Called *after* `MessageList` has been converted to `LanguageModelV2Prompt`
   * and immediately *before* the prompt is forwarded to the provider.
   * Mutations are scoped to this single call — they do not affect the
   * persisted message list, memory, UI, or future model swaps.
   */
  async runProcessLLMRequest(args: {
    prompt: LanguageModelV2Prompt;
    model: unknown;
    apiProviderId?: string;
    messageList?: MessageList;
    workspace?: AnyWorkspace;
    tools?: ProcessLLMRequestArgs['tools'];
    activeTools?: ProcessLLMRequestArgs['activeTools'];
    providerOptions?: ProcessLLMRequestArgs['providerOptions'];
    stepNumber: number;
    steps: Array<StepResult<any>>;
    requestContext?: RequestContext;
    retryCount?: number;
    abortSignal?: AbortSignal;
    tracingContext?: TracingContext;
    writer?: ProcessorStreamWriter;
  }): Promise<{ prompt: LanguageModelV2Prompt; response?: CachedLLMStepResponse }> {
    const observabilityContext = resolveObservabilityContext({ tracingContext: args.tracingContext });

    let currentPrompt = args.prompt;
    let cachedResponse: CachedLLMStepResponse | undefined;

    for (const [index, processorOrWorkflow] of this.inputProcessors.entries()) {
      // Workflows do not currently participate in processLLMRequest.
      if (isProcessorWorkflow(processorOrWorkflow)) continue;
      const processor = processorOrWorkflow;
      const processMethod = processor.processLLMRequest?.bind(processor);
      if (!processMethod) continue;

      const abort = <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
        throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
      };

      // Use the current span (the step/model span) as the parent for processor spans
      const currentSpan = observabilityContext.tracingContext?.currentSpan;
      const processorSpan = currentSpan?.createChildSpan({
        type: processor.spanType ?? SpanType.PROCESSOR_RUN,
        name: resolveProcessorSpanName(processor, 'llmRequest', `llm request processor: ${processor.id}`),
        entityType: EntityType.INPUT_PROCESSOR,
        entityId: processor.id,
        entityName: processor.name,
        attributes: {
          ...resolveProcessorSpanAttributes(processor, 'llmRequest'),
          processorExecutor: 'legacy',
          processorIndex: index,
        },
        input: {
          prompt: currentPrompt,
          stepNumber: args.stepNumber,
          retryCount: args.retryCount ?? 0,
        },
      });

      try {
        const processorState = this.getProcessorState(processor.id);
        const promptBefore = currentPrompt;

        const result = await processMethod({
          prompt: currentPrompt,
          // The Processor interface types `model` as `MastraLanguageModel`, but
          // the runner accepts the looser `unknown` to match other call paths
          // (e.g. unresolved string ids or function-typed dynamic models).
          model: args.model as never,
          apiProviderId: args.apiProviderId,
          messageList: args.messageList,
          workspace: args.workspace,
          tools: args.tools,
          activeTools: args.activeTools,
          providerOptions: args.providerOptions,
          stepNumber: args.stepNumber,
          steps: args.steps,
          state: processorState.customState,
          durableState: processorState.durableState,
          retryCount: args.retryCount ?? 0,
          requestContext: args.requestContext,
          agent: this.agent,
          abort,
          abortSignal: args.abortSignal,
          writer: args.writer,
          ...createObservabilityContext({ currentSpan: processorSpan }),
        });

        if (result && typeof result === 'object') {
          // Use property presence (not truthiness) so a processor can
          // intentionally pass an empty prompt without it being silently
          // ignored.
          if (Object.prototype.hasOwnProperty.call(result, 'prompt')) {
            currentPrompt = result.prompt as LanguageModelV2Prompt;
          }
          if (result.response && !cachedResponse) {
            // First processor to short-circuit wins. Subsequent processors
            // still see their `processLLMRequest` invoked so per-request side
            // effects (telemetry, key derivation) run, but they cannot
            // override an already-resolved cached response.
            cachedResponse = result.response;
          }
        }

        processorSpan?.end({
          output: {
            ...(currentPrompt !== promptBefore ? { prompt: currentPrompt } : {}),
            shortCircuited: Boolean(result && typeof result === 'object' && result.response),
          },
        });
      } catch (error) {
        if (error instanceof TripWire) {
          processorSpan?.error({
            error,
            endSpan: true,
            attributes: {
              tripwireAbort: {
                reason: error.message,
                retry: error.options?.retry,
                metadata: error.options?.metadata,
              },
            },
          });
          await invokeOnViolation(processor, error);
          throw error;
        }
        processorSpan?.error({ error: error as Error, endSpan: true });
        throw error;
      }
    }

    return { prompt: currentPrompt, response: cachedResponse };
  }

  /**
   * Run processLLMResponse for all processors that implement it.
   *
   * Called *after* the LLM step completes (or after a cached response is
   * replayed) and *after* output processors have collected the response
   * chunks. The shared `state` object is the same instance passed to
   * `processLLMRequest` for the same step, allowing processors to correlate
   * pre- and post-call work (e.g. cache key stash, then cache write).
   */
  async runProcessLLMResponse(args: {
    chunks: CachedLLMStepChunk[];
    model: unknown;
    stepNumber: number;
    steps: Array<StepResult<any>>;
    warnings?: LanguageModelV2CallWarning[];
    request?: unknown;
    rawResponse?: unknown;
    fromCache: boolean;
    requestContext?: RequestContext;
    retryCount?: number;
    abortSignal?: AbortSignal;
    tracingContext?: TracingContext;
    writer?: ProcessorStreamWriter;
  }): Promise<void> {
    const observabilityContext = resolveObservabilityContext({ tracingContext: args.tracingContext });

    for (const [index, processorOrWorkflow] of this.inputProcessors.entries()) {
      // Workflows do not currently participate in processLLMResponse.
      if (isProcessorWorkflow(processorOrWorkflow)) continue;
      const processor = processorOrWorkflow;
      const processMethod = processor.processLLMResponse?.bind(processor);
      if (!processMethod) continue;

      const abort = <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
        throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
      };

      // Use the current span (the step/model span) as the parent for processor spans
      const currentSpan = observabilityContext.tracingContext?.currentSpan;
      const processorSpan = currentSpan?.createChildSpan({
        type: processor.spanType ?? SpanType.PROCESSOR_RUN,
        name: resolveProcessorSpanName(processor, 'llmResponse', `llm response processor: ${processor.id}`),
        entityType: EntityType.INPUT_PROCESSOR,
        entityId: processor.id,
        entityName: processor.name,
        attributes: {
          ...resolveProcessorSpanAttributes(processor, 'llmResponse'),
          processorExecutor: 'legacy',
          processorIndex: index,
        },
        input: {
          stepNumber: args.stepNumber,
          retryCount: args.retryCount ?? 0,
          fromCache: args.fromCache,
          chunkCount: args.chunks.length,
        },
      });

      try {
        const processorState = this.getProcessorState(processor.id);

        await processMethod({
          chunks: args.chunks,
          model: args.model as never,
          stepNumber: args.stepNumber,
          steps: args.steps,
          state: processorState.customState,
          durableState: processorState.durableState,
          warnings: args.warnings,
          request: args.request,
          rawResponse: args.rawResponse,
          fromCache: args.fromCache,
          retryCount: args.retryCount ?? 0,
          requestContext: args.requestContext,
          agent: this.agent,
          abort,
          abortSignal: args.abortSignal,
          writer: args.writer,
          ...createObservabilityContext({ currentSpan: processorSpan }),
        });

        processorSpan?.end({ output: {} });
      } catch (error) {
        if (error instanceof TripWire) {
          processorSpan?.error({
            error,
            endSpan: true,
            attributes: {
              tripwireAbort: {
                reason: error.message,
                retry: error.options?.retry,
                metadata: error.options?.metadata,
              },
            },
          });
          await invokeOnViolation(processor, error);
          throw error;
        }
        processorSpan?.error({ error: error as Error, endSpan: true });
        throw error;
      }
    }
  }

  /**
   * Type guard to check if result is { messages, systemMessages }
   */
  private isProcessInputResultWithSystemMessages(
    result: unknown,
  ): result is { messages: MastraDBMessage[]; systemMessages: unknown[] } {
    return (
      result !== null &&
      typeof result === 'object' &&
      'messages' in result &&
      'systemMessages' in result &&
      Array.isArray((result as any).messages) &&
      Array.isArray((result as any).systemMessages)
    );
  }

  /**
   * Run processOutputStep for all processors that implement it.
   * Called after each LLM response in the agentic loop, before tool execution.
   *
   * Unlike processOutputResult which runs once at the end, this runs at every step.
   * This is the ideal place to implement guardrails that can trigger retries.
   *
   * @param args.messages - The current messages including the LLM response
   * @param args.messageList - MessageList instance for managing message sources
   * @param args.stepNumber - The current step number (0-indexed)
   * @param args.finishReason - The finish reason from the LLM
   * @param args.toolCalls - Tool calls made in this step (if any)
   * @param args.text - Generated text from this step
   * @param args.tracingContext - Optional tracing context for observability
   * @param args.requestContext - Optional runtime context with execution metadata
   * @param args.retryCount - Number of times processors have triggered retry
   *
   * @returns The processed MessageList
   */
  async runProcessOutputStep(
    args: {
      steps: Array<StepResult<any>>;
      messages: MastraDBMessage[];
      messageList: MessageList;
      stepNumber: number;
      finishReason?: string;
      providerMetadata?: ProviderMetadata;
      toolCalls?: ToolCallInfo[];
      text?: string;
      usage?: LanguageModelUsage;
      requestContext?: RequestContext;
      retryCount?: number;
      writer?: ProcessorStreamWriter;
    } & Partial<ObservabilityContext>,
  ): Promise<MessageList> {
    const {
      steps,
      messageList,
      stepNumber,
      finishReason,
      providerMetadata,
      toolCalls,
      text,
      usage,
      requestContext,
      retryCount = 0,
      writer,
    } = args;
    const observabilityContext = resolveObservabilityContext(args);

    // Run through all output processors that have processOutputStep
    for (const [index, processorOrWorkflow] of this.outputProcessors.entries()) {
      const processableMessages: MastraDBMessage[] = messageList.get.all.db();
      const idsBeforeProcessing = processableMessages.map((m: MastraDBMessage) => m.id);
      const check = messageList.makeMessageSourceChecker();

      // Handle workflow as processor with outputStep phase
      if (isProcessorWorkflow(processorOrWorkflow)) {
        const currentSystemMessages = messageList.getSystemMessages();
        await this.executeWorkflowAsProcessor(
          processorOrWorkflow,
          {
            phase: 'outputStep',
            messages: processableMessages,
            messageList,
            stepNumber,
            finishReason,
            providerMetadata,
            toolCalls,
            text,
            usage,
            systemMessages: currentSystemMessages,
            steps,
            retryCount,
          },
          observabilityContext,
          requestContext,
          writer,
        );
        continue;
      }

      // Handle regular processor
      const processor = processorOrWorkflow;
      const processMethod = processor.processOutputStep?.bind(processor);

      if (!processMethod) {
        // Skip processors that don't implement processOutputStep
        continue;
      }

      const abort = <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
        throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
      };

      const currentSystemMessages = messageList.getSystemMessages();
      const defaultUsage: LanguageModelUsage = {
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
      };
      const currentSpan = observabilityContext.tracingContext?.currentSpan;
      const parentSpan = currentSpan?.findParent(SpanType.AGENT_RUN) || currentSpan?.parent || currentSpan;
      const processorSpan = parentSpan?.createChildSpan({
        type: processor.spanType ?? SpanType.PROCESSOR_RUN,
        name: resolveProcessorSpanName(processor, 'outputStep', `output step processor: ${processor.id}`),
        entityType: EntityType.OUTPUT_STEP_PROCESSOR,
        entityId: processor.id,
        entityName: processor.name,
        attributes: {
          ...resolveProcessorSpanAttributes(processor, 'outputStep'),
          processorExecutor: 'legacy',
          processorIndex: index,
        },
        input: {
          messages: processableMessages,
          systemMessages: currentSystemMessages,
          stepNumber,
          ...(finishReason !== undefined ? { finishReason } : {}),
          ...(toolCalls !== undefined ? { toolCalls } : {}),
          ...(text !== undefined ? { text } : {}),
        },
      });

      // Start recording MessageList mutations for this processor
      messageList.startRecording();

      // Get or create processor state (persists across steps within a request)
      const processorState = this.getProcessorState(processor.id);

      try {
        const result = await processMethod({
          messages: processableMessages,
          messageList,
          stepNumber,
          finishReason,
          providerMetadata,
          toolCalls,
          text,
          usage: usage ?? defaultUsage,
          systemMessages: currentSystemMessages,
          steps,
          state: processorState.customState,
          durableState: processorState.durableState,
          abort,
          ...createObservabilityContext({ currentSpan: processorSpan }),
          requestContext,
          agent: this.agent,
          retryCount,
          writer,
          sendSignal: createProcessorSendSignal({ messageList, writer, lateSink: this.lateSignalSink }),
        });

        // Stop recording and get mutations for this processor
        const mutations = messageList.stopRecording();

        // Handle the return type - MessageList or MastraDBMessage[]
        if (result instanceof MessageList) {
          if (result !== messageList) {
            throw new MastraError({
              category: 'USER',
              domain: 'AGENT',
              id: 'PROCESSOR_RETURNED_EXTERNAL_MESSAGE_LIST',
              text: `Processor ${processor.id} returned a MessageList instance other than the one that was passed in as an argument. New external message list instances are not supported. Use the messageList argument instead.`,
            });
          }
          // Processor returned the same messageList - mutations have been applied
        } else if (result) {
          // Processor returned an array - apply changes to messageList
          const returnedIds = new Set(result.map((m: MastraDBMessage) => m.id));
          const deletedIds = idsBeforeProcessing.filter((i: string) => !returnedIds.has(i));
          if (deletedIds.length) {
            messageList.removeByIds(deletedIds);
          }

          // Re-add messages with correct sources
          const call = getProcessorCall(check);
          const written = call?.written();
          for (let message of result) {
            messageList.removeByIds([message.id]);
            message = withDataPartsWrittenDuringCall(message, call, written);
            if (message.role === 'system') {
              const systemText =
                (message.content.content as string | undefined) ??
                message.content.parts?.map((p: any) => (p.type === 'text' ? p.text : '')).join('\n') ??
                '';
              messageList.addSystem(systemText);
            } else {
              messageList.add(message, check.getSource(message) || 'response', { merge: false });
            }
          }
        }

        processorSpan?.end({
          output: {
            ...(!areProcessorMessageArraysEqual(processableMessages, messageList.get.all.db())
              ? { messages: messageList.get.all.db() }
              : {}),
            ...(!areProcessorMessageArraysEqual(currentSystemMessages, messageList.getSystemMessages())
              ? { systemMessages: messageList.getSystemMessages() }
              : {}),
          },
          attributes: mutations.length > 0 ? { messageListMutations: mutations } : undefined,
        });
      } catch (error) {
        // Stop recording on error
        messageList.stopRecording();

        if (error instanceof TripWire) {
          processorSpan?.error({
            error,
            endSpan: true,
            attributes: {
              tripwireAbort: {
                reason: error.message,
                retry: error.options?.retry,
                metadata: error.options?.metadata,
              },
            },
          });
          await invokeOnViolation(processor, error);
          throw error;
        }
        processorSpan?.error({ error: error as Error, endSpan: true });
        throw error;
      }
    }

    return messageList;
  }

  /**
   * Run processToolResult on all output processors that implement it.
   * Called after tool.execute() returns and before the result is appended to
   * the message list / fed to the next LLM call.
   *
   * Symmetric with runProcessOutputStep — same TripWire/abort/state plumbing.
   * Processors mutate via messageList.updateToolInvocation. The caller is
   * responsible for re-reading the post-mutation result and syncing it into
   * the downstream stream chunk so streaming clients see the processed value.
   */
  async runProcessToolResult(
    args: {
      steps: Array<StepResult<any>>;
      messages: MastraDBMessage[];
      messageList: MessageList;
      stepNumber: number;
      toolName: string;
      toolCallId: string;
      toolArgs: unknown;
      result: unknown;
      modelOutput?: unknown;
      providerExecuted?: boolean;
      requestContext?: RequestContext;
      retryCount?: number;
      writer?: ProcessorStreamWriter;
      abortSignal?: AbortSignal;
    } & Partial<ObservabilityContext>,
  ): Promise<MessageList> {
    const {
      steps,
      messageList,
      stepNumber,
      toolName,
      toolCallId,
      toolArgs,
      result,
      modelOutput,
      providerExecuted,
      requestContext,
      retryCount = 0,
      writer,
      abortSignal,
    } = args;
    const observabilityContext = resolveObservabilityContext(args);

    // Run through all output processors that have processToolResult
    for (const [index, processorOrWorkflow] of this.outputProcessors.entries()) {
      // Each processor sees the mapping an earlier processor committed, not the original.
      const currentModelOutput = latestProcessedModelOutput(messageList, toolCallId, modelOutput);
      const processableMessages: MastraDBMessage[] = messageList.get.all.db();
      const idsBeforeProcessing = processableMessages.map((m: MastraDBMessage) => m.id);
      const check = messageList.makeMessageSourceChecker();

      // Handle workflow as processor with toolResult phase
      if (isProcessorWorkflow(processorOrWorkflow)) {
        const currentSystemMessages = messageList.getAllSystemMessages();
        await this.executeWorkflowAsProcessor(
          processorOrWorkflow,
          {
            phase: 'toolResult',
            messages: processableMessages,
            messageList,
            stepNumber,
            toolName,
            toolCallId,
            args: toolArgs,
            // Carry the tool return value via toolResultValue to avoid colliding
            // with the OutputResult `result` field used by outputResult phase.
            toolResultValue: result,
            modelOutput: currentModelOutput,
            providerExecuted,
            systemMessages: currentSystemMessages,
            steps,
            retryCount,
          },
          observabilityContext,
          requestContext,
          writer,
          abortSignal,
        );
        continue;
      }

      // Handle regular processor
      const processor = processorOrWorkflow;
      const processMethod = processor.processToolResult?.bind(processor);

      if (!processMethod) {
        // Skip processors that don't implement processToolResult
        continue;
      }

      const abort = <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
        throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
      };

      const currentSystemMessages = messageList.getAllSystemMessages();
      const currentSpan = observabilityContext.tracingContext?.currentSpan;
      const parentSpan = currentSpan?.findParent(SpanType.AGENT_RUN) || currentSpan?.parent || currentSpan;
      const processorSpan = parentSpan?.createChildSpan({
        type: processor.spanType ?? SpanType.PROCESSOR_RUN,
        name: resolveProcessorSpanName(processor, 'toolResult', `tool result processor: ${processor.id}`),
        entityType: EntityType.TOOL_RESULT_PROCESSOR,
        entityId: processor.id,
        entityName: processor.name,
        attributes: {
          ...resolveProcessorSpanAttributes(processor, 'toolResult'),
          processorExecutor: 'legacy',
          processorIndex: index,
        },
        input: {
          toolName,
          toolCallId,
          stepNumber,
          ...(providerExecuted !== undefined ? { providerExecuted } : {}),
        },
      });

      // Start recording MessageList mutations for this processor
      messageList.startRecording();

      // Get or create processor state (persists across calls within a request)
      const processorState = this.getProcessorState(processor.id);

      try {
        const processorResult = await processMethod({
          messages: processableMessages,
          messageList,
          stepNumber,
          toolName,
          toolCallId,
          args: toolArgs,
          result,
          modelOutput: currentModelOutput,
          providerExecuted,
          systemMessages: currentSystemMessages,
          steps,
          state: processorState.customState,
          durableState: readOnlyDurableState(processorState.durableState),
          abort,
          ...createObservabilityContext({ currentSpan: processorSpan }),
          requestContext,
          retryCount,
          writer,
          abortSignal,
        });

        // Stop recording and get mutations for this processor
        const mutations = messageList.stopRecording();

        // Handle the return type — MessageList or MastraDBMessage[]
        if (processorResult instanceof MessageList) {
          if (processorResult !== messageList) {
            throw new MastraError({
              category: 'USER',
              domain: 'AGENT',
              id: 'PROCESSOR_RETURNED_EXTERNAL_MESSAGE_LIST',
              text: `Processor ${processor.id} returned a MessageList instance other than the one that was passed in as an argument. New external message list instances are not supported. Use the messageList argument instead.`,
            });
          }
          // Processor returned the same messageList — mutations have been applied
        } else if (processorResult) {
          // Processor returned an array — apply changes to messageList
          ProcessorRunner.applyMessagesToMessageList(
            processorResult as MastraDBMessage[],
            messageList,
            idsBeforeProcessing,
            check,
            'response',
          );
        }

        processorSpan?.end({
          output: {
            ...(!areProcessorMessageArraysEqual(processableMessages, messageList.get.all.db())
              ? { messages: messageList.get.all.db() }
              : {}),
            ...(!areProcessorMessageArraysEqual(currentSystemMessages, messageList.getAllSystemMessages())
              ? { systemMessages: messageList.getAllSystemMessages() }
              : {}),
          },
          attributes: mutations.length > 0 ? { messageListMutations: mutations } : undefined,
        });
      } catch (error) {
        // Stop recording on error
        messageList.stopRecording();

        if (error instanceof TripWire) {
          processorSpan?.error({
            error,
            endSpan: true,
            attributes: {
              tripwireAbort: {
                reason: error.message,
                retry: error.options?.retry,
                metadata: error.options?.metadata,
              },
            },
          });
          throw error;
        }
        processorSpan?.error({ error: error as Error, endSpan: true });
        throw error;
      }
    }

    return messageList;
  }

  /**
   * Run processAPIError on the direct processors that implement it.
   * Called when an LLM API call fails with a non-retryable error.
   * Examines the input, output, and error processor arrays in order, skips
   * processor workflows, and invokes the hook only on direct `Processor`
   * instances. Agents register their input and output processors as workflows,
   * so on an `Agent` or `DurableAgent` this runs only the direct
   * `errorProcessors`. The first processor to request a retry wins.
   *
   * @returns { retry: boolean } indicating whether to retry the LLM call
   */
  async runProcessAPIError(
    args: {
      error: unknown;
      messages: MastraDBMessage[];
      messageList: MessageList;
      stepNumber: number;
      steps: Array<StepResult<any>>;
      messageId?: string;
      requestContext?: RequestContext;
      retryCount?: number;
      writer?: ProcessorStreamWriter;
      abortSignal?: AbortSignal;
      rotateResponseMessageId?: () => string;
    } & Partial<ObservabilityContext>,
  ): Promise<{ retry: boolean }> {
    const { error, messageList, stepNumber, steps, requestContext, retryCount = 0, writer, abortSignal } = args;
    const observabilityContext = resolveObservabilityContext(args);

    const allProcessors: ProcessorOrWorkflow[] = [
      ...this.inputProcessors,
      ...this.outputProcessors,
      ...this.errorProcessors,
    ];

    for (const [index, processorOrWorkflow] of allProcessors.entries()) {
      // Skip workflows — processAPIError is only available on Processor instances
      if (isProcessorWorkflow(processorOrWorkflow)) {
        continue;
      }

      const processor = processorOrWorkflow;
      const processMethod = processor.processAPIError?.bind(processor);

      if (!processMethod) {
        continue;
      }

      const abort = <TMetadata = unknown>(reason?: string, options?: TripWireOptions<TMetadata>): never => {
        throw new TripWire(reason || `Tripwire triggered by ${processor.id}`, options, processor.id);
      };

      const processableMessages: MastraDBMessage[] = messageList.get.all.db();
      const systemMessagesBefore = messageList.getAllSystemMessages();
      const messageIdBefore = args.messageId;
      let messageIdAfter = args.messageId;
      const currentSpan = observabilityContext.tracingContext?.currentSpan;
      // The failed call's MODEL_STEP is still open here, so the span sits under it
      // like the step's other processor spans, not flat under the agent run.
      const parentSpan =
        findOwnModelStepSpan(currentSpan) ??
        (currentSpan?.findParent(SpanType.AGENT_RUN) || currentSpan?.parent || currentSpan);
      const processorSpan = parentSpan?.createChildSpan({
        type: processor.spanType ?? SpanType.PROCESSOR_RUN,
        name: resolveProcessorSpanName(processor, 'requestError', `request error processor: ${processor.id}`),
        entityType: EntityType.OUTPUT_STEP_PROCESSOR,
        entityId: processor.id,
        entityName: processor.name,
        attributes: {
          ...resolveProcessorSpanAttributes(processor, 'requestError'),
          processorExecutor: 'legacy',
          processorIndex: index,
        },
        input: {
          messages: processableMessages,
          error: error instanceof Error ? error.message : String(error),
          stepNumber,
          ...(args.messageId ? { messageId: args.messageId } : {}),
          retryCount,
        },
      });

      // Start recording MessageList mutations for this processor
      messageList.startRecording();

      // Get or create processor state (persists across steps within a request)
      const processorState = this.getProcessorState(processor.id);

      try {
        const rotateResponseMessageId = args.rotateResponseMessageId
          ? () => {
              const nextMessageId = args.rotateResponseMessageId!();
              messageIdAfter = nextMessageId;
              return nextMessageId;
            }
          : undefined;

        const result = await processMethod({
          messages: processableMessages,
          messageList,
          stepNumber,
          steps,
          state: processorState.customState,
          durableState: processorState.durableState,
          error,
          abort,
          ...createObservabilityContext({ currentSpan: processorSpan }),
          requestContext,
          agent: this.agent,
          retryCount,
          writer,
          abortSignal,
          messageId: args.messageId,
          ...(rotateResponseMessageId ? { rotateResponseMessageId } : {}),
          sendSignal: createProcessorSendSignal({
            messageList,
            writer,
            rotateResponseMessageId,
            lateSink: this.lateSignalSink,
          }),
        });

        // Stop recording and get mutations for this processor
        const mutations = messageList.stopRecording();
        const messagesAfter = messageList.get.all.db();
        const systemMessagesAfter = messageList.getAllSystemMessages();
        const output: Record<string, unknown> = {
          retry: result?.retry ?? false,
        };

        if (!areProcessorMessageArraysEqual(processableMessages, messagesAfter)) {
          output.messages = messagesAfter;
        }

        if (!areProcessorMessageArraysEqual(systemMessagesBefore, systemMessagesAfter)) {
          output.systemMessages = systemMessagesAfter;
        }

        if (messageIdAfter !== messageIdBefore) {
          output.messageId = messageIdAfter;
        }

        processorSpan?.end({
          output,
          attributes: mutations.length > 0 ? { messageListMutations: mutations } : undefined,
        });

        if (result?.retry) {
          return { retry: true };
        }
      } catch (processorError) {
        // Stop recording on error
        messageList.stopRecording();

        if (processorError instanceof TripWire) {
          processorSpan?.error({
            error: processorError,
            endSpan: true,
            attributes: {
              tripwireAbort: {
                reason: processorError.message,
                retry: processorError.options?.retry,
                metadata: processorError.options?.metadata,
              },
            },
          });
          await invokeOnViolation(processor, processorError);
          throw processorError;
        }

        processorSpan?.error({ error: processorError as Error, endSpan: true });
        this.logger.error(
          `[Agent:${this.agentName}] - Request error processor ${processor.id} failed:`,
          processorError,
        );
        // Don't re-throw — if the error processor itself fails, fall through to original error handling
      }
    }

    return { retry: false };
  }

  static applyMessagesToMessageList(
    messages: MastraDBMessage[],
    messageList: MessageList,
    idsBeforeProcessing: string[],
    check: ReturnType<MessageList['makeMessageSourceChecker']>,
    defaultSource: 'input' | 'response' = 'input',
  ) {
    const returnedIds = new Set(messages.map(m => m.id));
    const deletedIds = idsBeforeProcessing.filter(i => !returnedIds.has(i));
    if (deletedIds.length) {
      messageList.removeByIds(deletedIds);
    }

    const currentById = new Map(messageList.get.all.db().map(message => [message.id, message]));
    const call = getProcessorCall(check);
    const written = call?.written();

    // Re-add messages with correct sources
    for (const returned of messages) {
      const message = withDataPartsWrittenDuringCall(returned, call, written);
      if (currentById.get(message.id) === message) {
        continue;
      }

      messageList.removeByIds([message.id]);
      if (message.role === 'system') {
        const systemText =
          (message.content.content as string | undefined) ??
          message.content.parts?.map(p => (p.type === 'text' ? p.text : '')).join('\n') ??
          '';
        messageList.addSystem(systemText);
      } else {
        messageList.add(message, check.getSource(message) || defaultSource, { merge: false });
      }
    }
  }

  static async validateAndFormatProcessInputStepResult(
    result: ProcessInputStepResult | Awaited<ProcessorMessageResult> | undefined | void,
    {
      messageList,
      processor,
      stepNumber,
    }: {
      messageList: MessageList;
      processor: Processor;
      stepNumber: number;
    },
  ): Promise<RunProcessInputStepResult> {
    if (result instanceof MessageList) {
      if (result !== messageList) {
        throw new MastraError({
          category: 'USER',
          domain: 'AGENT',
          id: 'PROCESSOR_RETURNED_EXTERNAL_MESSAGE_LIST',
          text: `Processor ${processor.id} returned a MessageList instance other than the one that was passed in as an argument. New external message list instances are not supported. Use the messageList argument instead.`,
        });
      }
      return {
        messageList: result,
      };
    } else if (Array.isArray(result)) {
      return {
        messages: result,
      };
    } else if (result) {
      if (result.messageList && result.messageList !== messageList) {
        throw new MastraError({
          category: 'USER',
          domain: 'AGENT',
          id: 'PROCESSOR_RETURNED_EXTERNAL_MESSAGE_LIST',
          text: `Processor ${processor.id} returned a MessageList instance other than the one that was passed in as an argument. New external message list instances are not supported. Use the messageList argument instead.`,
        });
      }
      if (result.messages && result.messageList) {
        throw new MastraError({
          category: 'USER',
          domain: 'AGENT',
          id: 'PROCESSOR_RETURNED_MESSAGES_AND_MESSAGE_LIST',
          text: `Processor ${processor.id} returned both messages and messageList. Only one of these is allowed.`,
        });
      }
      const { model: _model, ...rest } = result;
      if (result.model) {
        const resolvedModel = await resolveModelConfig(result.model);
        const isSupported = isSupportedLanguageModel(resolvedModel);
        if (!isSupported) {
          throw new MastraError({
            category: 'USER',
            domain: 'AGENT',
            id: 'PROCESSOR_RETURNED_UNSUPPORTED_MODEL',
            text: `Processor ${processor.id} returned an unsupported model version ${resolvedModel.specificationVersion} in step ${stepNumber}. Only ${supportedLanguageModelSpecifications.join(', ')} models are supported in processInputStep.`,
          });
        }

        return {
          model: resolvedModel,
          ...rest,
        };
      }

      return rest;
    }

    return {};
  }
}
