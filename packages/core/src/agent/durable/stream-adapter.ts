import { ReadableStream } from 'node:stream/web';
import type { LanguageModelRequestMetadata } from '@internal/ai-sdk-v5';
import { expandDurableSteps } from '@internal/core/durable';
import { withAck } from '../../events/acking-callback';
import type { PubSub } from '../../events/pubsub';
import type { Event, EventCallback } from '../../events/types';
import type { IMastraLogger } from '../../logger';
import type { TracingContext } from '../../observability';
import type { OutputProcessorOrWorkflow, ProcessorState } from '../../processors';
import type { RequestContext } from '../../request-context';
import { safeClose, safeEnqueue, safeError } from '../../stream/base';
import { createDestructurableOutput, MastraModelOutput } from '../../stream/base/output';
import {
  markProducedObjectResult,
  markStructuredOutputBuilt,
  markStructuredOutputError,
} from '../../stream/base/output-format-handlers';
import { markChunkOutputProcessed } from '../../stream/base/output-processed';
import { stampChunkProducedAt } from '../../stream/base/produced-at';
import { ChunkFrom } from '../../stream/types';
import type {
  ChunkType,
  MastraOnFinishCallback,
  MastraOnFinishCallbackArgs,
  MastraOnStepFinishCallback,
  MastraStreamTransformOptions,
  LanguageModelUsage,
  ReasoningChunk,
  SourceChunk,
  ToolCallChunk,
  ToolResultChunk,
} from '../../stream/types';
import type { Agent } from '../agent';
import type { AgentExecutionOptionsBase } from '../agent.types';
import { MessageList } from '../message-list';
import { rebuildResponseMessages, replayResponseMessages } from '../streams/response-messages';
import type { ResponseMessagesReplay } from '../streams/response-messages';
import type { AgentStreamStepFinishPayload } from '../streams/wire';
import type { StructuredOutputOptions } from '../types';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes, shouldRejectStream } from './constants';
import { DurableExecutionFenceError, EXECUTION_SUPERSEDED_ERROR_ID } from './execution-fence';
import { abortChunkOf, abortFinishDataOf, errorOfEvent, finishChunkOf } from './stream-parts';
import type {
  AgentStreamEvent,
  AgentChunkEventData,
  AgentStepFinishEventData,
  DurableAgentStepFinishResult,
  AgentFinishEventData,
  AgentErrorEventData,
  AgentSuspendedEventData,
  AgentAbortEventData,
  AgentIterationCompleteEventData,
  DurableToolCallInput,
  DurableToolCallOutput,
} from './types';

const STREAM_ENDING_EVENT_TYPES = new Set<string>([
  AgentStreamEventTypes.FINISH,
  AgentStreamEventTypes.ERROR,
  AgentStreamEventTypes.SUSPENDED,
  AgentStreamEventTypes.ABORT,
]);

/** How long `waitForEventDelivery` waits for already-published frames to reach the reader. */
const LOGGED_EVENT_DELIVERY_TIMEOUT_MS = 10_000;

/**
 * Decides which run-stream events a reader keeps once another execution may
 * have taken the run over. Events tagged with a generation older than the
 * newest one seen come from an execution that lost the run and are dropped;
 * untagged events, from runs fenced by a pubsub lease, are always kept.
 *
 * `minGeneration` and `rereadMinGeneration` work as on
 * {@link DurableStreamAdapterOptions}. The result is a boolean, so event order is
 * kept, except while a failed claim read must be retried before a stream-ending
 * event, which is the only time it is a promise.
 */
export function createRunGenerationFilter({
  minGeneration,
  rereadMinGeneration,
}: Pick<DurableStreamAdapterOptions, 'minGeneration' | 'rereadMinGeneration'>): (
  event: AgentStreamEvent,
) => boolean | Promise<boolean> {
  let newestGeneration = minGeneration;
  let pendingRead = rereadMinGeneration;

  const accept = (generation: number) => {
    if (newestGeneration !== undefined && generation < newestGeneration) return false;
    newestGeneration = generation;
    return true;
  };

  return event => {
    const generation = event.generation;
    if (generation === undefined) return true;
    if (!pendingRead || !STREAM_ENDING_EVENT_TYPES.has(event.type)) return accept(generation);

    return pendingRead()
      .catch(() => undefined)
      .then(claimed => {
        if (claimed !== undefined) {
          pendingRead = undefined;
          newestGeneration = Math.max(newestGeneration ?? claimed, claimed);
        }
        return accept(generation);
      });
  };
}

/** Drop only the uncheckpointed tail superseded by a later recovery. Earlier generations' committed steps remain. */
export function createSupersededEventFilter(history: AgentStreamEvent[]): (event: AgentStreamEvent) => boolean {
  const ranges = history.flatMap(event => {
    if (event.type !== AgentStreamEventTypes.OWNERSHIP_CLAIMED || event.index === undefined) return [];
    const from = (event.data as { supersededFrom?: number })?.supersededFrom;
    return typeof from === 'number' && from < event.index && event.generation !== undefined
      ? [{ from, to: event.index, generation: event.generation }]
      : [];
  });
  return event =>
    event.index === undefined ||
    event.generation === undefined ||
    !ranges.some(
      ({ from, to, generation }) => event.index! >= from && event.index! < to && event.generation! < generation,
    );
}

/** The newest run-log index in `history`, i.e. how far the run had got when it was read. */
export function newestLogIndex(history: AgentStreamEvent[]): number | undefined {
  let newest: number | undefined;
  for (const event of history) {
    if (typeof event.index !== 'number' || event.type === AgentStreamEventTypes.OWNERSHIP_CLAIMED) continue;
    if (newest === undefined || event.index > newest) newest = event.index;
  }
  return newest;
}

function callbackToolCalls(records: unknown[], runId: string, emittedArgs?: Record<string, unknown>): ToolCallChunk[] {
  return records.map(record => {
    if ((record as ToolCallChunk).type === 'tool-call') return record as ToolCallChunk;
    const call = record as DurableToolCallInput;
    return {
      type: 'tool-call',
      runId,
      from: ChunkFrom.AGENT,
      payload: {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        args: (emittedArgs && Object.hasOwn(emittedArgs, call.toolCallId)
          ? emittedArgs[call.toolCallId]
          : call.args) as ToolCallChunk['payload']['args'],
        providerExecuted: call.providerExecuted,
        providerMetadata: call.providerMetadata as ToolCallChunk['payload']['providerMetadata'],
        output: call.output,
      },
    };
  });
}

function callbackToolResults(records: unknown[], runId: string, emitted = false): ToolResultChunk[] {
  return records.flatMap<ToolResultChunk>(record => {
    if ((record as ToolResultChunk).type === 'tool-result') return [record as ToolResultChunk];
    const result = record as DurableToolCallOutput;
    // These records never emitted a successful tool-result chunk. An undefined
    // result is a pending client call or a suspended call: a tool that ran and
    // returned nothing is recorded as null.
    if (
      result.error ||
      result.mappingError ||
      result.aborted ||
      result.resultBlocked ||
      result.resultHidden ||
      result.approval?.approved === false ||
      result.result === undefined
    )
      return [];
    return [
      {
        type: 'tool-result' as const,
        runId,
        from: ChunkFrom.AGENT,
        payload: {
          toolCallId: result.toolCallId,
          toolName: result.toolName,
          args: result.args,
          result: emitted && result.emittedResult ? result.emittedResult.value : result.result,
          providerExecuted: result.providerExecuted,
          providerMetadata: result.providerMetadata as ToolResultChunk['payload']['providerMetadata'],
        },
        ...(result.transformMetadata ? { metadata: result.transformMetadata } : {}),
      },
    ];
  });
}

function mergeCallbackToolChunks<T extends ToolCallChunk | ToolResultChunk>(stored: T[], buffered: T[] = []): T[] {
  // Keep the run's order, but prefer the actual emitted chunk, including its
  // processed payload and metadata. A resumed buffer may contain only a suffix.
  const chunks = new Map(stored.map(chunk => [chunk.payload.toolCallId, chunk]));
  for (const chunk of buffered) chunks.set(chunk.payload.toolCallId, chunk);
  return [...chunks.values()];
}

function pickDefined(source: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]));
}

/**
 * Map workflow usage (which may use legacy promptTokens/completionTokens) to
 * the canonical LanguageModelUsage shape (inputTokens/outputTokens).
 */
/**
 * The run's serialized steps are the authoritative step list (a resumed segment's output only buffered
 * its own suffix), but only the buffered steps carry each step's `response` and `content` (#26780).
 * Overlay those onto the run steps, aligned from the last finished step.
 */
async function withBufferedStepResponses(
  runSteps: unknown[] | undefined,
  output: { steps: Promise<unknown[]> },
  toolContext?: Pick<DurableStreamAdapterOptions, 'runId' | 'initialToolCalls' | 'offset'> & {
    /** Report each tool call and result as output processors emitted them, where no buffered chunk holds them. */
    emitted?: boolean;
  },
): Promise<unknown[]> {
  const { runId, initialToolCalls = [], offset: streamOffset, emitted } = toolContext ?? {};
  const buffered = ((await output.steps.catch(() => undefined)) ?? []) as Record<string, unknown>[];
  if (!runSteps?.length) return buffered;
  // Expanding drops the emitted results and arguments that only callbacks read.
  const records = runSteps as { toolResults?: unknown[]; emittedToolArgs?: Record<string, unknown> }[];
  runSteps = expandDurableSteps(runSteps);
  // An aborted run ends with a step that never finished, so it was never buffered.
  const trailingAborted =
    (runSteps.at(-1) as { finishReason?: string } | undefined)?.finishReason === 'abort' &&
    buffered.at(-1)?.finishReason !== 'abort';
  const offset = runSteps.length - (trailingAborted ? 1 : 0) - buffered.length;
  const historicalCallIds = new Set(initialToolCalls.map(call => call.payload.toolCallId));
  const partialStream = streamOffset === 'latest' || (typeof streamOffset === 'number' && streamOffset > 0);
  const steps = runSteps.map((step, i) => {
    const stored = step as Record<string, unknown>;
    const match = i >= offset ? buffered[i - offset] : undefined;
    if (!match && !runId) return step;
    // A replay from the beginning has complete buffers, including processor
    // omissions. A resumed or offset stream needs the run's stored prefix too.
    const historical = <T extends ToolCallChunk | ToolResultChunk>(chunks: T[]) =>
      match && !partialStream ? chunks.filter(chunk => historicalCallIds.has(chunk.payload.toolCallId)) : chunks;
    return {
      ...stored,
      ...(match?.response !== undefined ? { response: match.response } : {}),
      ...(match?.content !== undefined ? { content: match.content } : {}),
      // Reasoning, sources and files as the run's own output reported them.
      ...(match ? pickDefined(match, ['reasoning', 'reasoningText', 'sources', 'files']) : {}),
      ...(runId
        ? {
            toolCalls: mergeCallbackToolChunks(
              historical(
                callbackToolCalls(
                  (stored.toolCalls ?? []) as unknown[],
                  runId,
                  emitted ? records[i]?.emittedToolArgs : undefined,
                ),
              ),
              match?.toolCalls as ToolCallChunk[] | undefined,
            ),
            toolResults: mergeCallbackToolChunks(
              historical(callbackToolResults(records[i]?.toolResults ?? [], runId, emitted)),
              match?.toolResults as ToolResultChunk[] | undefined,
            ),
          }
        : {}),
    };
  });
  return runId ? withLateToolResultsInPlace(steps as Record<string, unknown>[]) : steps;
}

/**
 * An output processor can hold a tool result until a later step's stream ends,
 * so the emitted chunk is buffered with that later step. The result belongs to
 * the step that made the call: keep it there, with the payload that was emitted.
 */
function withLateToolResultsInPlace(steps: Record<string, unknown>[]): Record<string, unknown>[] {
  const owner = new Map<string, number>();
  const result = [...steps];
  result.forEach((step, i) => {
    const toolResults = step.toolResults as ToolResultChunk[] | undefined;
    if (!toolResults?.length) return;
    const own = toolResults.filter(chunk => {
      const earlier = owner.get(chunk.payload.toolCallId);
      if (earlier === undefined) {
        owner.set(chunk.payload.toolCallId, i);
        return true;
      }
      const earlierStep = result[earlier]!;
      earlierStep.toolResults = (earlierStep.toolResults as ToolResultChunk[]).map(r =>
        r.payload.toolCallId === chunk.payload.toolCallId ? chunk : r,
      );
      return false;
    });
    if (own.length !== toolResults.length) result[i] = { ...step, toolResults: own };
  });
  return result;
}

/** Map legacy workflow token usage to the canonical LanguageModelUsage fields. */
function normalizeUsage(raw?: Record<string, unknown>): LanguageModelUsage {
  const inputTokens = (raw?.inputTokens as number | undefined) ?? (raw?.promptTokens as number | undefined);
  const outputTokens = (raw?.outputTokens as number | undefined) ?? (raw?.completionTokens as number | undefined);
  const totalTokens =
    (raw?.totalTokens as number | undefined) ??
    (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    reasoningTokens: raw?.reasoningTokens as number | undefined,
    cachedInputTokens: raw?.cachedInputTokens as number | undefined,
    cacheCreationInputTokens: raw?.cacheCreationInputTokens as number | undefined,
    cacheCreationInputTokens5m: raw?.cacheCreationInputTokens5m as number | undefined,
    cacheCreationInputTokens1h: raw?.cacheCreationInputTokens1h as number | undefined,
  };
}

/** The model a durable run's report callbacks name, as the caller's stream names it. */
export function durableReportModel(modelConfig: { modelId?: string; provider?: string } | undefined) {
  return { modelId: modelConfig?.modelId, provider: modelConfig?.provider, version: 'v3' as const };
}

const NO_BUFFERED_STEPS = { steps: Promise.resolve<unknown[]>([]) };

/**
 * The run's stored steps as report callbacks receive them, built where no stream buffered them. With
 * `runId`, tool calls and results are chunks, as `onFinish` and `onStepFinish` report them.
 */
export async function durableReportSteps(runSteps: unknown[] | undefined, runId?: string) {
  const steps = (await withBufferedStepResponses(
    runSteps,
    NO_BUFFERED_STEPS,
    runId ? { runId, emitted: true } : undefined,
  )) as Record<string, any>[];
  return steps.map((step, i): Record<string, any> => {
    // Only report callbacks get the reasoning and sources a step record keeps; expanding the steps drops them.
    const record = (runSteps?.[i] ?? {}) as { reasoning?: ReasoningChunk[]; sources?: SourceChunk[] };
    const reasoning = record.reasoning ?? [];
    return {
      ...step,
      // A retried attempt is rolled back, so its record can hold the previous step's content.
      content: step.finishReason === 'retry' ? [] : step.content,
      reasoningText: stepReasoningText(reasoning, step.content),
      reasoning,
      sources: record.sources ?? [],
      files: [],
    };
  });
}

/** A step's reasoning text. Steps recorded before reasoning entries were stored only have it in their content. */
function stepReasoningText(reasoning: ReasoningChunk[], content: unknown[] | undefined) {
  if (reasoning.length) return reasoning.map(part => part.payload.text).join('');
  return ((content ?? []) as { type?: string; text?: string }[])
    .filter(part => part?.type === 'reasoning')
    .map(part => part.text ?? '')
    .join('');
}

/**
 * The `onStepFinish` event for the last of `runSteps`, built by the process that ran the step from the
 * stored step, the step-finish chunk and the run's message list. Files only exist as stream chunks, so
 * they are empty.
 */
export async function durableStepFinishEvent({
  runId,
  runSteps,
  chunk,
  messageList,
  model,
}: {
  runId: string;
  runSteps: unknown[];
  chunk: { payload?: Record<string, any> };
  messageList: MessageList | undefined;
  model: ReturnType<typeof durableReportModel>;
}): Promise<Parameters<MastraOnStepFinishCallback<any>>[0]> {
  const step = (await durableReportSteps(runSteps, runId)).at(-1) ?? {};
  const payload = chunk.payload ?? {};
  const { providerMetadata, request, ...metadata } = (payload.metadata ?? {}) as Record<string, any>;
  const finishReason = payload.stepResult?.reason ?? step.finishReason;
  const rejected = !!step.tripwire || finishReason === 'retry';
  const toolCalls = (step.toolCalls ?? []) as ToolCallChunk[];
  const toolResults = (step.toolResults ?? []) as ToolResultChunk[];
  const retry = finishReason === 'retry';
  const content = retry ? [] : (payload._durableStepContent ?? step.content ?? []);
  const reasoning = (step.reasoning ?? []) as ReasoningChunk[];
  // A retried step keeps its reasoning, as on the regular loop.
  const reasoningText = stepReasoningText(reasoning, content);
  return {
    ...(model.modelId && model.provider ? { model } : {}),
    runId,
    stepType: runSteps.length > 1 ? 'tool-result' : 'initial',
    sources: step.sources,
    files: [],
    toolCalls,
    toolResults,
    staticToolCalls: toolCalls.filter(part => part.payload?.dynamic === false),
    dynamicToolCalls: toolCalls.filter(part => part.payload?.dynamic === true),
    staticToolResults: toolResults.filter(part => part.payload?.dynamic === false),
    dynamicToolResults: toolResults.filter(part => part.payload?.dynamic === true),
    content,
    text: rejected ? '' : (step.text ?? ''),
    tripwire: step.tripwire,
    reasoningText,
    reasoning,
    finishReason,
    usage: normalizeUsage(payload.output?.usage ?? step.usage),
    warnings: payload.stepResult?.warnings ?? [],
    request: request || {},
    response: {
      id: payload.id || '',
      ...metadata,
      // Step output that went through JSON, as on Inngest, holds the timestamp as an ISO string.
      timestamp: metadata.timestamp ? new Date(metadata.timestamp) : new Date(),
      modelId: metadata.modelId || metadata.model || '',
      messages: messageList?.get.response.aiV5.model() ?? [],
      dbMessages: messageList?.get.response.db() ?? [],
      uiMessages: (messageList?.get.response.aiV5.ui() ?? []) as any,
    },
    providerMetadata: providerMetadata ?? payload.providerMetadata,
  };
}

/** The finish reasons after which `onFinish` reports the model request that ended the run. */
export const TERMINAL_REQUEST_REASONS = ['stop', 'length', 'tool-calls', 'content-filter', 'other', 'unknown', 'error'];

/**
 * The `onFinish` event of a run that ended. The caller's stream builds it from the steps it buffered,
 * the process running the run's last step from the run's stored steps.
 */
export function durableFinishEvent<OUTPUT>({
  runId,
  model,
  data,
  steps,
  messages,
  object,
  usedFallbackValue,
  error,
  request,
  response,
}: {
  runId: string;
  model: { modelId?: string; provider?: string; version?: string };
  data: AgentFinishEventData;
  steps: any[];
  messages: unknown[];
  object: OUTPUT | undefined;
  usedFallbackValue: boolean | undefined;
  error: MastraOnFinishCallbackArgs<OUTPUT>['error'];
  request: { body?: unknown } | undefined;
  response?: MastraOnFinishCallbackArgs<OUTPUT>['response'];
}): MastraOnFinishCallbackArgs<OUTPUT> {
  return {
    runId,
    ...(model.modelId && model.provider && model.version ? { model } : {}),
    messages: messages as MastraOnFinishCallbackArgs<OUTPUT>['messages'],
    object,
    usedFallbackValue,
    error,
    // Aggregate accepted step text, excluding rejected attempts, like the main loop.
    text: steps.length > 0 ? steps.map((s: any) => s?.text ?? '').join('') : (data.output?.text ?? ''),
    steps,
    toolResults: steps.flatMap((s: any) => s?.toolResults ?? []),
    toolCalls: steps.flatMap((s: any) => s?.toolCalls ?? []),
    dynamicToolCalls: [],
    dynamicToolResults: [],
    staticToolCalls: [],
    staticToolResults: [],
    files: [],
    sources: [],
    reasoning: [],
    content: [],
    finishReason: data.stepResult?.reason ?? 'stop',
    usage: normalizeUsage(data.output?.usage),
    totalUsage: normalizeUsage(data.output?.usage),
    warnings: data.stepResult?.warnings ?? [],
    request: request ?? { body: undefined },
    // The process running the run keeps no per-step response, so it passes the run's last response.
    response: steps.at(-1)?.response ?? response ?? {},
    reasoningText: undefined,
    providerMetadata: undefined,
  };
}

/**
 * Options for creating a durable agent stream
 */
export interface DurableStreamAdapterOptions<OUTPUT = undefined> {
  /** Signal chunks to hide from this caller's stream. */
  hideSignals?: AgentExecutionOptionsBase<OUTPUT>['hideSignals'];
  /** Pubsub instance to subscribe to */
  pubsub: PubSub;
  /** Run identifier */
  runId: string;
  /** Message ID for this execution */
  messageId: string;
  /** Tool calls emitted before a resumed stream segment started. */
  initialToolCalls?: ToolCallChunk[];
  /** Text the run streamed before the suspension a resumed stream segment continues. */
  resumedText?: { priorText: string; stepText: string };
  /** Model information for the output */
  model: {
    modelId: string | undefined;
    provider: string | undefined;
    version: 'v2' | 'v3' | 'v4';
  };
  /** Thread ID for memory */
  threadId?: string;
  /** Resource ID for memory */
  resourceId?: string;
  /**
   * Inclusive, zero-based PubSub event index, or `latest` to live-tail. Numeric indexes count all
   * cached run-topic events, including lifecycle events, not chunks. Omit it to replay all available
   * cached events; transports without numeric offsets live-tail numeric values instead. Skipping earlier
   * text deltas produces partial text and may make structured output fail to parse; beyond retained
   * history, a number also skips lower-index live events on numeric-offset transports. See
   * https://mastra.ai/reference/agents/durable-agent#observerunid-options.
   */
  offset?: number | 'latest';
  /**
   * Claim generation of the execution this stream follows. Events tagged with
   * an older generation come from an execution that has since lost the run and
   * are dropped. Newer generations seen on the topic raise the bar further.
   */
  minGeneration?: number;
  /**
   * Reads the run's current claim generation. Pass it when `minGeneration`
   * couldn't be read: until a read succeeds, the stream reads the claim again
   * before an event from a claimed execution can end it, so the terminal event
   * of a superseded execution doesn't close the stream.
   */
  rereadMinGeneration?: () => Promise<number | undefined>;
  /** Reject events in uncheckpointed tails superseded before this reader attached. */
  keepReplayEvent?: (event: AgentStreamEvent) => boolean | Promise<boolean>;
  /**
   * With `closeOnSuspend`, how far the run had got when this reader attached. A
   * replayed SUSPENDED below it was already resumed past: it is delivered as usual
   * (`onSuspended` fires) but does not end the stream.
   */
  attachedAtLogIndex?: () => number | undefined;
  /** Refresh takeover ranges after replay attachment and before delivering cached events. */
  refreshReplayFilter?: () => Promise<unknown>;
  /**
   * If set, terminate the stream when no pubsub event arrives for this many ms
   * AND the run is not alive (see `isAlive`). A durable run whose driving process
   * crashed stops emitting but never publishes a terminal event, so `observe()`
   * would otherwise hang forever on a producerless topic. Absent ⇒ no idle bound
   * (current behavior).
   */
  idleTimeoutMs?: number;
  /**
   * Optional liveness probe consulted when the idle timeout fires. Returns true
   * while some process is still driving the run (e.g. a fresh run-liveness
   * heartbeat), in which case the stream keeps waiting; false ⇒ terminate. When
   * omitted, a bare `idleTimeoutMs` terminates on pure silence. A transient throw
   * is treated as alive (keep waiting), so a momentary dependency blip never ends
   * a live stream.
   */
  isAlive?: () => boolean | Promise<boolean>;
  /** Callback when chunk is received */
  onChunk?: (chunk: ChunkType<OUTPUT>) => void | Promise<void>;
  /** Callback when step finishes */
  onStepFinish?: (result: DurableAgentStepFinishResult) => void | Promise<void>;
  /** Callback when execution finishes — routed through MastraModelOutput for rich step data */
  onFinish?: MastraOnFinishCallback<OUTPUT>;
  /** Only owning stream/resume/recovery readers receive this hook; observers never settle records. */
  onTerminalEvent?: (status: 'suspended' | 'finished', generation: number | undefined) => void | Promise<void>;
  /** Lifecycle hook called after the FINISH event closes the stream (for cleanup scheduling) */
  onStreamFinished?: () => void | Promise<void>;
  /** Callback on error */
  /**
   * Callback on error. `runDead` is only set for idle-timeout terminations:
   * `true` when `isAlive` confirmed the run is dead, `false` when the stream
   * went quiet but the run may still be alive (bare timeout).
   */
  onError?: ({ error, runDead }: { error: Error | string; runDead?: boolean }) => void | Promise<void>;
  /** Callback when workflow suspends */
  onSuspended?: (data: AgentSuspendedEventData) => void | Promise<void>;
  /** Callback when execution is aborted via abortSignal */
  onAbort?: (data: AgentAbortEventData) => void | Promise<void>;
  /** Callback fired after each agentic-loop iteration */
  onIterationComplete?: (data: AgentIterationCompleteEventData) => void | Promise<void>;
  /** Optional logger for structured logging */
  logger?: IMastraLogger;
  /**
   * If true, close the underlying ReadableStream when a SUSPENDED event is
   * received so `getFullOutput()`/`fullStream` resolve on suspend instead of
   * hanging. The durable agent derives this from the public `closeOnSuspend`
   * stream option (default `false`, keeping the stream open for a later
   * same-reader resume).
   */
  closeOnSuspend?: boolean;
  /**
   * Structured output configuration with live schema. When provided,
   * `MastraModelOutput` pipes LLM text through `createObjectStreamTransformer`
   * to produce `object-result` chunks.
   */
  structuredOutput?: StructuredOutputOptions<OUTPUT>;
  /** Output processors to run in MastraModelOutput's stream pipeline */
  outputProcessors?: OutputProcessorOrWorkflow[];
  /** Processor state map shared with the durable workflow's producer-side processing. */
  processorStates?: Map<string, ProcessorState>;
  /** The agent running this run, passed to output processors as `agent`. */
  agent?: Agent<any, any, any, any>;
  /** When true, `getFullOutput()` includes `scoringData` assembled from the MessageList. */
  returnScorerData?: boolean;
  /** Run context passed to output processors for every streamed chunk. */
  requestContext?: RequestContext;
  /** @internal Only fresh in-process callers can read private provider request metadata. */
  readLocalRequest?: () => LanguageModelRequestMetadata | undefined;
  /** Tracing context whose current span is the run's AGENT_RUN span; parents per-chunk processor spans. */
  tracingContext?: TracingContext;
  /** Experimental transforms applied whenever the returned full stream is consumed. */
  experimentalTransform?: MastraStreamTransformOptions<OUTPUT>;
  /**
   * With a numeric `offset`, first rebuild the run's response messages from the
   * events before it, since step-finish events carry only the messages that
   * changed. Costs one read of the run's log.
   */
  replayResponseMessagesBeforeOffset?: boolean;
  /**
   * Optional external MessageList to use instead of creating a fresh empty one.
   * When provided (e.g. the registry's live MessageList), MastraModelOutput can
   * resolve step content from messages added during the workflow execution.
   */
  messageList?: MessageList;
  /**
   * Whether no execution in this process keeps `messageList` in sync with the run, e.g. a
   * cold `observe()` or a caller whose steps run on workers in another process. Then each
   * step-finish replaces the list's response messages with the run's list from the stream.
   * Checked at every step-finish, since local workers may start after the stream is created.
   */
  messageListFollowsStream?: () => boolean;
}

/**
 * Result from creating a durable agent stream
 */
export interface DurableStreamAdapterResult<OUTPUT = undefined> {
  /** The MastraModelOutput that streams from pubsub events */
  output: MastraModelOutput<OUTPUT>;
  /** Cleanup function to unsubscribe from pubsub */
  cleanup: () => void;
  /**
   * Stop consuming: close the stream (pending reads resolve as done) and
   * unsubscribe. Idempotent. Does not affect the run itself.
   */
  detach: () => void;
  /**
   * End only this reader's stream with `error` (rejecting or as an error
   * chunk, like a published ERROR event) and unsubscribe. Nothing is published,
   * so other readers of the run are unaffected.
   */
  fail: (error: Error) => Promise<void>;
  /**
   * Wait until this adapter has received every event the run's log held when
   * called (bounded), then for those deliveries to finish processing.
   */
  waitForEventDelivery: () => Promise<void>;
  /** Accepted deliveries, including hidden ownership markers, for observation reconciliation. */
  readonly activityVersion: number;
  /** Promise that resolves when subscription is established */
  ready: Promise<void>;
}

/**
 * Create a MastraModelOutput that streams from pubsub events.
 *
 * This adapter subscribes to the agent stream pubsub channel and converts
 * pubsub events into a ReadableStream that MastraModelOutput can consume.
 * Callbacks are invoked as events arrive.
 */
export function createDurableAgentStream<OUTPUT = undefined>(
  options: DurableStreamAdapterOptions<OUTPUT>,
): DurableStreamAdapterResult<OUTPUT> {
  const {
    pubsub,
    runId,
    messageId,
    initialToolCalls,
    resumedText,
    model,
    threadId,
    resourceId,
    offset,
    minGeneration,
    rereadMinGeneration,
    keepReplayEvent,
    attachedAtLogIndex,
    refreshReplayFilter,
    idleTimeoutMs,
    isAlive,
    onChunk,
    onStepFinish,
    onFinish,
    onTerminalEvent,
    onStreamFinished,
    onError,
    onSuspended,
    onAbort,
    onIterationComplete,
    logger,
    closeOnSuspend = false,
    structuredOutput,
    outputProcessors,
    processorStates,
    agent,
    returnScorerData,
    requestContext,
    tracingContext,
    experimentalTransform,
    hideSignals,
    messageList: externalMessageList,
    messageListFollowsStream,
    replayResponseMessagesBeforeOffset,
  } = options;

  // Helper to log errors (uses logger if available, falls back to console)
  const logError = (message: string, error: unknown) => {
    if (logger) {
      logger.error(message, error);
    } else {
      console.error(message, error);
    }
  };

  // Use an external MessageList if provided (e.g. the live registry one that
  // llm-execution.ts keeps in sync), otherwise create a fresh empty one.
  // This lets MastraModelOutput resolve step content from the real assistant
  // messages added during the workflow execution.
  const messageList =
    externalMessageList ??
    new MessageList({
      threadId,
      resourceId,
    });
  // Nothing else writes to a list created here.
  const listFollowsStream = externalMessageList ? messageListFollowsStream : () => true;

  // Match the plain Agent (model.loop.ts), which stamps the run id onto every step payload.
  const onStepFinishWithRunId = onStepFinish
    ? (data: AgentStepFinishEventData) => onStepFinish({ ...data, runId })
    : undefined;

  let readLocalRequest = options.readLocalRequest;
  // Do not keep the originating run scope alive through the options closure.
  options = { ...options, readLocalRequest: undefined };
  let terminalRequest: LanguageModelRequestMetadata | undefined;

  // Track subscription state
  let isSubscribed = false;
  let cancelled = false;
  // Set once the stream reaches ANY terminal state (FINISH/ERROR/ABORT, a
  // closeOnSuspend suspend, idle termination, or cleanup). `cancelled` alone is
  // insufficient: `safeClose()` leaves `controller` set and only `cleanup()`
  // flips `cancelled`, so without this flag the watchdog would re-arm on an
  // already-closed stream — observing a finished run (replayed FINISH) or a
  // late/stale event would start a self-renewing timer. Checked by armIdleTimer.
  let terminated = false;
  let controller: ReadableStreamDefaultController<ChunkType<OUTPUT>> | null = null;

  // Promise that resolves when subscription is established
  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  // Handler for pubsub events.
  //
  // All `controller.enqueue` / `controller.close` / `controller.error` calls
  // are wrapped in safe* helpers because pubsub events can arrive AFTER the
  // stream has already been closed (e.g. a stale background-task lifecycle
  // event published after the agent's FINISH chunk closed the controller).
  // Without the guards, those late events surface as
  // `TypeError: Invalid state: Controller is already closed` from the
  // controller, which the outer try/catch logs but which floods the
  // console and (in test runs) causes timeouts as event handlers retry.
  // Track the last error message seen in an 'error' chunk, so we can
  // surface it in onError when the FINISH event arrives with reason 'error'.
  let lastErrorMessage: string | undefined;
  let lastErrorStack: string | undefined;
  let lastErrorName: string | undefined;
  let lastErrorCause: unknown;

  // Idle/liveness watchdog. A durable run whose driving process crashed stops
  // emitting chunks but never publishes a terminal FINISH/ERROR/ABORT event, so
  // a producerless topic would otherwise leave the stream open forever. When
  // `idleTimeoutMs` is set we arm a timer that terminates the stream after that
  // much silence — unless `isAlive` confirms a producer is still driving the run
  // (e.g. a long tool call or a suspended HITL gate), in which case we re-arm and
  // keep waiting.
  //
  // Declared BEFORE `handleEvent` (which re-arms on every event) so a synchronous
  // replay delivered during `pubsub.subscribe*` in the ReadableStream `start()`
  // can't reference these consts in their temporal dead zone. `onIdleTimeout`
  // references `cleanup` (defined later) but only ever runs from a timer, long
  // after `cleanup` is initialized.
  //
  // `idleGeneration` guards an async `isAlive()` race: a probe that resolves
  // after a fresh event re-armed the timer (or after a terminal event) would
  // otherwise close an active/finished stream. Every clear/re-arm bumps the
  // generation; the probe captures it and bails if it no longer matches.
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleGeneration = 0;
  const clearIdleTimer = () => {
    idleGeneration += 1;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  // Mark the stream terminal and stop the watchdog. Call at every terminal close
  // so armIdleTimer() can never re-arm afterwards.
  const markTerminated = () => {
    terminated = true;
    clearIdleTimer();
  };
  const onIdleTimeout = async (generation: number) => {
    idleTimer = undefined;
    if (cancelled || !controller || generation !== idleGeneration) return;
    let runDead = false;
    if (isAlive) {
      let alive = true;
      try {
        alive = await isAlive();
      } catch {
        alive = true; // transient blip ⇒ assume alive
      }
      // A chunk (re-arm) or terminal event during the await bumps the generation —
      // abandon this stale probe so it can't close a now-active or finished stream.
      if (cancelled || !controller || generation !== idleGeneration) return;
      if (alive) {
        armIdleTimer(); // still driving ⇒ keep waiting
        return;
      }
      runDead = true;
    }
    // No probe (bare timeout) or provably dead ⇒ terminate with an error chunk,
    // mirroring the ordinary ERROR-event path (enqueue error chunk + safeClose).
    // Fire onError with `runDead` — observe() schedules registry + pubsub-topic cleanup only when
    // isAlive confirmed the run is dead; a bare timeout just means this observer
    // stopped hearing from the run — then unsubscribe in finally.
    const error = new Error(`Durable agent stream idle for ${idleTimeoutMs}ms with no live producer`);
    safeEnqueue(controller, {
      type: 'error',
      payload: { error },
    } as ChunkType<OUTPUT>);
    safeClose(controller);
    markTerminated(); // block any re-arm while we await onError below
    try {
      await onError?.({ error, runDead });
    } catch (callbackError) {
      logError(`[DurableAgentStream] onError callback error:`, callbackError);
    } finally {
      cleanup();
    }
  };
  const armIdleTimer = () => {
    // `!isSubscribed`: a synchronously-delivering PubSub can invoke handleEvent
    // (which re-arms) DURING replay, before the subscribe promise resolves and
    // sets isSubscribed — arming (and possibly expiring) the timer before the
    // subscription exists. The post-subscribe `.then()` arms it once ready.
    if (idleTimeoutMs === undefined || idleTimeoutMs <= 0 || cancelled || terminated || !isSubscribed || !controller) {
      return;
    }
    // Events wait for the skipped history to be read; their silence until then isn't the run's.
    if (skippedEventsReplayed) return;
    clearIdleTimer();
    const generation = idleGeneration;
    idleTimer = setTimeout(() => {
      void onIdleTimeout(generation);
    }, idleTimeoutMs);
  };

  const keepGeneration = createRunGenerationFilter({ minGeneration, rereadMinGeneration });

  /** The run's response messages, rebuilt from the step-finish events this reader has seen. */
  let responseMessagesReplay: ResponseMessagesReplay = { messages: [] };
  // Step-finish events carry only the response messages that changed, so a reader starting
  // mid-log first rebuilds the list from the events it skips. Events wait for that read
  // (bounded, so a stalled cache can't hold the stream); the subscription doesn't.
  let skippedEventsReplayed: Promise<void> | undefined;
  if (replayResponseMessagesBeforeOffset && typeof offset === 'number' && offset > 0 && pubsub.supportsOffsets) {
    const topic = AGENT_STREAM_TOPIC(runId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    skippedEventsReplayed = Promise.race([
      pubsub.getHistory(topic, 0).then(history => {
        // Past the timeout, events are already being read without it.
        if (timedOut) return;
        responseMessagesReplay = replayResponseMessages(
          history.filter(event => typeof event.index === 'number' && event.index < offset),
        );
      }),
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, LOGGED_EVENT_DELIVERY_TIMEOUT_MS);
        timer.unref?.();
      }),
    ])
      .catch(error => {
        logError(`[DurableAgentStream] Failed to read ${topic} history before offset ${offset}:`, error);
      })
      .finally(() => {
        clearTimeout(timer);
        timedOut = true;
        skippedEventsReplayed = undefined;
        armIdleTimer();
      });
  }

  let pendingRejection: Error | undefined;
  // Ends this reader's stream with an error, then fires onError once.
  const deliverError = async (error: Error, delivery?: AgentErrorEventData['delivery'], index?: number) => {
    if (!controller || terminated) return;
    if (delivery === 'reject') {
      // Erroring a ReadableStream discards chunks still queued for the reader, so with
      // chunks queued, hold the rejection until `pull` finds the queue drained.
      if ((controller.desiredSize ?? 0) > 0) safeError(controller, error);
      else pendingRejection = error;
    } else {
      // Ordinary durable failures remain deferred error chunks so the stream
      // closes normally even when no finish event follows. A step may already
      // have streamed a total timeout as a chunk before the run reported the
      // same timeout, so the caller sees it once. Other errors are never folded.
      const repeatsStreamedTimeout =
        error.name === 'MastraTimeoutError' && lastErrorName === error.name && lastErrorMessage === error.message;
      if (!repeatsStreamedTimeout) {
        safeEnqueue(controller, {
          type: 'error',
          ...(index === undefined ? {} : { index }),
          payload: { error },
        } as ChunkType<OUTPUT>);
      }
      safeClose(controller);
    }
    markTerminated();
    try {
      await onError?.({ error });
    } catch (callbackError) {
      logError(`[DurableAgentStream] onError callback error:`, callbackError);
    }
  };
  let onChunkDelivery = Promise.resolve();
  let activityVersion = 0;
  let terminalSettlement: Promise<void> | undefined;
  // An expired log restarts numbering at 0 while this reader stays attached;
  // from then on indexes no longer compare against `attachedAtLogIndex`.
  let previousLogIndex: number | undefined;
  let logRestarted = false;
  const isPastSuspension = (event: AgentStreamEvent) => {
    const attachedAt = attachedAtLogIndex?.();
    return !logRestarted && attachedAt !== undefined && typeof event.index === 'number' && event.index < attachedAt;
  };

  const handleEvent = async (event: Event) => {
    // Deliveries resume in arrival order once the skipped events are folded.
    if (skippedEventsReplayed) await skippedEventsReplayed;
    // After a terminal event the stream is closed and its callbacks have fired.
    // A later duplicate (a replayed pre-crash FINISH plus the recovered one)
    // must not fire onFinish/onError again.
    while (terminalSettlement) await terminalSettlement;
    if (!controller || terminated) return;

    // Parse the event data as AgentStreamEvent
    const streamEvent = event as unknown as AgentStreamEvent;
    if (keepReplayEvent) {
      let keepReplay = keepReplayEvent(streamEvent);
      if (typeof keepReplay !== 'boolean') {
        keepReplay = await keepReplay;
        while (terminalSettlement) await terminalSettlement;
        if (!controller || terminated) return;
      }
      if (!keepReplay) return;
    }

    // Another execution took the run over: what the superseded one still
    // publishes is stale, and doesn't prove the run's producer is alive.
    let keep = keepGeneration(streamEvent);
    if (typeof keep !== 'boolean') {
      keep = await keep;
      while (terminalSettlement) await terminalSettlement;
      if (!controller || terminated) return;
    }
    if (!keep) return;
    if (
      (streamEvent.generation !== undefined && streamEvent.generation !== minGeneration) ||
      streamEvent.type === AgentStreamEventTypes.SUSPENDED
    ) {
      readLocalRequest = undefined;
    }
    activityVersion++;

    // Any event proves the producer is alive — restart the idle countdown.
    armIdleTimer();

    if (streamEvent.type === AgentStreamEventTypes.OWNERSHIP_CLAIMED) return;
    if (typeof streamEvent.index === 'number') {
      // An index decrease only happens on legacy 0-based logs. An epoch-seeded
      // log (see MastraServerCache.listPushIndexed) restarts *above* every
      // earlier index, which `isPastSuspension` already answers correctly
      // without this flag: a new segment's index can't sit below `attachedAt`.
      if (previousLogIndex !== undefined && streamEvent.index < previousLogIndex) logRestarted = true;
      previousLogIndex = streamEvent.index;
    }

    // Public chunks carry their run-log index so a client can resume at index + 1.
    const logIndex = typeof streamEvent.index === 'number' ? { index: streamEvent.index } : undefined;

    let releaseSettlement: (() => void) | undefined;
    try {
      if (onTerminalEvent && STREAM_ENDING_EVENT_TYPES.has(streamEvent.type)) {
        terminalSettlement = new Promise<void>(resolve => {
          releaseSettlement = resolve;
        });
        clearIdleTimer();
        try {
          await onChunkDelivery;
          await onTerminalEvent(
            streamEvent.type === AgentStreamEventTypes.SUSPENDED ? 'suspended' : 'finished',
            streamEvent.generation,
          );
        } catch (error) {
          if (error instanceof DurableExecutionFenceError && error.id === EXECUTION_SUPERSEDED_ERROR_ID) return;
          logError(`[DurableAgentStream] terminal settlement error:`, error);
        }
        if (!controller || terminated) return;
      }
      switch (streamEvent.type) {
        case AgentStreamEventTypes.CHUNK: {
          // The envelope index is authoritative: drop any index a forwarded sub-agent chunk carried.
          const { index: _nestedIndex, ...data } = streamEvent.data as AgentChunkEventData;
          const chunk = { ...data, ...logIndex } as AgentChunkEventData;
          if (chunk.type === 'agent-execution-suspended' || chunk.type === 'tripwire') readLocalRequest = undefined;
          if (typeof streamEvent.producedAt === 'number') stampChunkProducedAt(chunk, streamEvent.producedAt);
          if (streamEvent.outputProcessed) markChunkOutputProcessed(chunk);
          if (streamEvent.structuredOutputBuilt) markStructuredOutputBuilt(chunk);
          if (streamEvent.objectResultRaw && chunk.type === 'object-result') {
            markProducedObjectResult(chunk, streamEvent.objectResultRaw);
          }
          // The error identity the reader checks does not survive the pubsub; register the copy again.
          if (streamEvent.structuredOutputError && chunk.type === 'error') {
            markStructuredOutputError(chunk.payload?.error);
          }
          // Track error chunks for onError callback
          if ((chunk as any).type === 'error') {
            const errPayload = (chunk as any).payload;
            lastErrorMessage = errPayload?.error?.message || errPayload?.message || 'LLM execution error';
            lastErrorStack = typeof errPayload?.error?.stack === 'string' ? errPayload.error.stack : undefined;
            lastErrorName = typeof errPayload?.error?.name === 'string' ? errPayload.error.name : undefined;
            lastErrorCause = errPayload?.error ?? errPayload;
          }
          if (chunk.type === 'step-finish' && chunk.payload) {
            // The event is shared with other readers and the replay cache: rewrite a copy.
            const {
              payload,
              messages: responseMessages,
              current,
            } = rebuildResponseMessages(
              responseMessagesReplay,
              chunk.payload as unknown as AgentStreamStepFinishPayload,
            );
            // Without a rebuilt list (a missed diff) the list keeps what it has until a later
            // step-finish brings one; a guess could drop or duplicate messages. A late event of
            // an execution that lost the run reports its own step, never the run's list.
            if (responseMessages && current && listFollowsStream?.()) {
              messageList.clear.response.db();
              messageList.add(responseMessages, 'response');
            }
            const metadata = payload.metadata;
            // A JSON-serializing pubsub delivers the response timestamp as an ISO string.
            if (typeof metadata?.timestamp === 'string') {
              payload.metadata = { ...metadata, timestamp: new Date(metadata.timestamp) };
            }
            (chunk as { payload: unknown }).payload = payload;
          }
          safeEnqueue(controller, chunk as ChunkType<OUTPUT>);
          const delivery = onChunkDelivery.then(() => onChunk?.(chunk as ChunkType<OUTPUT>));
          onChunkDelivery = delivery.catch(() => {});
          await delivery;
          break;
        }

        case AgentStreamEventTypes.STEP_START: {
          // Step start - enqueue if it's a chunk type
          const data = streamEvent.data as ChunkType<OUTPUT>;
          if (data && 'type' in data) {
            const { index: _nestedIndex, ...withoutNestedIndex } = data;
            const chunk = { ...withoutNestedIndex, ...logIndex } as ChunkType<OUTPUT>;
            if (streamEvent.outputProcessed) markChunkOutputProcessed(chunk);
            safeEnqueue(controller, chunk);
          }
          break;
        }

        case AgentStreamEventTypes.STEP_FINISH: {
          const data = streamEvent.data as AgentStepFinishEventData;
          await onStepFinishWithRunId?.(data);
          break;
        }

        case AgentStreamEventTypes.FINISH: {
          clearIdleTimer();
          if (!onTerminalEvent) await onChunkDelivery;
          if (!controller || terminated) return;
          const data = streamEvent.data as AgentFinishEventData;
          const finishReason = data.stepResult?.reason;
          if (TERMINAL_REQUEST_REASONS.includes(finishReason ?? '')) {
            terminalRequest = readLocalRequest?.();
          }
          readLocalRequest = undefined;
          // FINISH carries the run's whole response list, so a reader that missed a diff still ends with it.
          if (data.messages?.nonUser && listFollowsStream?.()) {
            messageList.clear.response.db();
            messageList.add(data.messages.nonUser, 'response');
          }

          if (finishReason === 'abort') safeEnqueue(controller, abortChunkOf<OUTPUT>(runId));
          safeEnqueue(controller, { ...finishChunkOf<OUTPUT>(runId, data), ...logIndex } as ChunkType<OUTPUT>);
          safeClose(controller);
          markTerminated();

          // Terminal callbacks are driven by pubsub delivery because nobody may
          // consume the stream (for example, resume() with a delay-only wait).
          if (finishReason === 'abort') {
            try {
              const steps = onAbort ? await withBufferedStepResponses(data.output?.steps, output) : [];
              await onAbort?.({
                steps,
                text: (data.output?.text ?? '') as string,
              });
            } catch (callbackError) {
              logError(`[DurableAgentStream] onAbort (from FINISH) callback error:`, callbackError);
            }
          } else if (finishReason === 'error') {
            try {
              const error = new Error(lastErrorMessage || 'LLM execution error', { cause: lastErrorCause });
              // Preserve the producer's stack, name, and provider fields so the failure stays attributable and classifiable.
              if (lastErrorStack) error.stack = lastErrorStack;
              if (lastErrorName) error.name = lastErrorName;
              if (lastErrorCause && typeof lastErrorCause === 'object') {
                for (const [key, value] of Object.entries(lastErrorCause)) {
                  if (!['name', 'message', 'stack', 'cause'].includes(key)) {
                    (error as unknown as Record<string, unknown>)[key] = value;
                  }
                }
              }
              await onError?.({ error });
            } catch (callbackError) {
              logError(`[DurableAgentStream] onError (from FINISH) callback error:`, callbackError);
            }
          } else if (onFinish) {
            try {
              const steps = (await withBufferedStepResponses(data.output?.steps, output, {
                runId,
                initialToolCalls,
                offset,
              })) as any[];
              // The structured object is parsed while the output drains the (now closed) chunk
              // stream; awaiting it starts that drain when nobody is consuming the stream.
              const object = structuredOutput?.schema
                ? await output.object.catch(() => output._getImmediateObject())
                : output._getImmediateObject();
              await onFinish(
                durableFinishEvent<OUTPUT>({
                  runId,
                  model,
                  data,
                  steps,
                  messages: messageList.get.response.aiV5.model(),
                  object: object as OUTPUT | undefined,
                  usedFallbackValue: output.usedFallbackValue,
                  error: output.error,
                  request: terminalRequest,
                }),
              );
            } catch (callbackError) {
              logError(`[DurableAgentStream] onFinish callback error:`, callbackError);
            }
          }

          try {
            await onStreamFinished?.();
          } catch (callbackError) {
            logError(`[DurableAgentStream] onStreamFinished callback error:`, callbackError);
          }
          break;
        }

        case AgentStreamEventTypes.ERROR: {
          const data = streamEvent.data as AgentErrorEventData;
          await deliverError(errorOfEvent(data), data.delivery, logIndex?.index);
          break;
        }

        case AgentStreamEventTypes.SUSPENDED: {
          const data = streamEvent.data as AgentSuspendedEventData;
          // Let earlier chunk callbacks finish first, as FINISH does, so onSuspended
          // sees every chunk that preceded the suspension.
          if (!onTerminalEvent) await onChunkDelivery;
          if (!controller || terminated) return;
          // By default we leave the stream open on suspend so a later resume can
          // keep streaming chunks (the watchdog stays armed; a suspended-but-live
          // run reads as attachable via isAlive). `generate()`/`resumeGenerate()`
          // opt into closing so `getFullOutput()` can resolve.
          if (closeOnSuspend && !isPastSuspension(streamEvent)) {
            // Mark terminal BEFORE awaiting onSuspended: handleEvent re-armed the
            // watchdog at the top, and a slow callback (> idleTimeoutMs) would
            // otherwise let it fire and emit a spurious idle error on an
            // already-closing run.
            markTerminated();
            try {
              await onSuspended?.(data);
            } finally {
              // Both in `finally` so a throwing callback can't skip them. Closing
              // ends this reader only, and queued chunks stay readable. But a
              // consumer that never drains the closed stream (`output.text`,
              // `getFullOutput()`) would leave the subscription live forever, so
              // tear it down once the frames already published have been delivered.
              safeClose(controller);
              void waitForEventDelivery()
                .catch(() => {})
                .then(cleanup);
            }
          } else {
            // Settlement must precede resumed events, but a callback may await those events itself.
            if (releaseSettlement) {
              terminalSettlement = undefined;
              releaseSettlement();
              releaseSettlement = undefined;
              armIdleTimer();
            }
            await onSuspended?.(data);
          }
          break;
        }

        case AgentStreamEventTypes.ABORT: {
          const data = streamEvent.data as AgentAbortEventData;
          safeEnqueue(controller, abortChunkOf<OUTPUT>(runId));
          safeEnqueue(controller, {
            ...finishChunkOf<OUTPUT>(runId, abortFinishDataOf(data)),
            ...logIndex,
          } as ChunkType<OUTPUT>);
          // Mark terminal BEFORE awaiting onAbort, for the same reason as the
          // closeOnSuspend path above — a slow callback must not let the re-armed
          // watchdog fire against an already-aborted run.
          markTerminated();
          try {
            await onAbort?.(data);
          } catch (callbackError) {
            logError(`[DurableAgentStream] onAbort callback error:`, callbackError);
          }
          // Abort closes the stream — the run will not continue.
          safeClose(controller);
          break;
        }

        case AgentStreamEventTypes.ITERATION_COMPLETE: {
          const data = streamEvent.data as AgentIterationCompleteEventData;
          try {
            await onIterationComplete?.(data);
          } catch (callbackError) {
            logError(`[DurableAgentStream] onIterationComplete callback error:`, callbackError);
          }
          break;
        }

        default:
          // Unknown event type - ignore
          break;
      }
    } catch (error) {
      // Intentional catch-and-continue: callback errors (onChunk, onStepFinish,
      // onSuspended) must not kill the stream. onFinish/onError have their own
      // inner try/catch and close/error the stream before invoking callbacks,
      // so they are not affected by this outer handler.
      logError(`[DurableAgentStream] Error handling event ${streamEvent.type}:`, error);
    } finally {
      if (releaseSettlement) {
        terminalSettlement = undefined;
        releaseSettlement();
        if (!terminated) armIdleTimer();
      }
    }
  };

  // Every delivery has to be acked, including the events this consumer filters
  // out, or a durable backend (Redis consumer groups) keeps them pending for the
  // life of the subscription. Track deliveries because in-process pubsub invokes
  // callbacks synchronously but does not await their promises.
  const inFlightDeliveries = new Set<Promise<void>>();
  // The next log index this reader expects, when it reads the run's log in
  // index order (replay or numeric offset). Live-tailing readers do not track it.
  let nextLogIndex: number | undefined =
    offset === undefined ? 0 : offset !== 'latest' && pubsub.supportsOffsets ? offset : undefined;
  const logIndexWaiters = new Set<() => void>();
  const releaseLogIndexWaiters = () => {
    for (const release of [...logIndexWaiters]) release();
  };
  const ackingHandleEvent = withAck(handleEvent);
  // Once this reader has handled a terminal event, handleEvent drops every later
  // delivery, so the subscription only holds a transport resource (a dedicated
  // blocking connection on Redis Streams). Release it as soon as the deliveries
  // in flight, and their acks, have settled instead of waiting for the run's
  // cleanupTimeoutMs. This only unsubscribes this reader: the run's history and
  // run record stay until cleanupTimeoutMs, so observe() can still replay it.
  // A suspend without closeOnSuspend is not terminal, so a parked reader stays
  // subscribed for the resume. See #30479.
  let terminalRelease: Promise<void> | undefined;
  const releaseTerminalSubscription = () => {
    if (!terminated || cancelled || terminalRelease) return;
    terminalRelease = (async () => {
      while (inFlightDeliveries.size > 0) {
        await Promise.allSettled([...inFlightDeliveries]);
      }
      if (!cancelled) cleanup();
    })();
  };
  // A takeover may be appended while cached events are still replaying. Hold
  // deliveries (and their acknowledgments) until the attached log is reconciled.
  let bufferingReplay = !!refreshReplayFilter && offset !== 'latest';
  const bufferedEvents: Array<() => Promise<void>> = [];
  const subscribedCallback: EventCallback = (event, ack, nack) => {
    let delivery: Promise<void>;
    if (bufferingReplay) {
      activityVersion++;
      bufferedEvents.push(async () => {
        await ackingHandleEvent(event, ack, nack);
      });
      delivery = Promise.resolve();
    } else {
      delivery = Promise.resolve(ackingHandleEvent(event, ack, nack));
    }
    inFlightDeliveries.add(delivery);
    void delivery
      .finally(() => {
        inFlightDeliveries.delete(delivery);
        // Buffered replay handlers run in the drain below, not in
        // inFlightDeliveries; releasing mid-drain could null the controller
        // under a terminal handler that is still awaiting its callback.
        if (isSubscribed && !bufferingReplay) releaseTerminalSubscription();
      })
      .catch(() => {});
    if (nextLogIndex !== undefined && typeof event.index === 'number' && event.index >= nextLogIndex) {
      nextLogIndex = event.index + 1;
      releaseLogIndexWaiters();
    }
    return delivery;
  };
  // A transport can hand already-published frames to this reader late: Redis
  // Streams redelivers a resumed reader's retained backlog ahead of the frames
  // published since. Wait until every frame the log held when called has
  // reached this reader, bounded in case the transport never delivers it.
  const waitForLoggedEvents = async () => {
    if (nextLogIndex === undefined || !isSubscribed) return;
    const topic = AGENT_STREAM_TOPIC(runId);
    let target = -1;
    try {
      // Frames this process cached but could not publish stay in the log for
      // late subscribers, but the live subscription will never deliver them —
      // waiting on them would burn the full timeout on a broken transport.
      const undelivered = (
        pubsub as PubSub & { getUndeliveredIndices?: (topic: string) => ReadonlySet<number> }
      ).getUndeliveredIndices?.(topic);
      for (const event of await pubsub.getHistory(topic, nextLogIndex)) {
        if (typeof event.index !== 'number' || undelivered?.has(event.index)) continue;
        if (event.index > target) target = event.index;
      }
    } catch (error) {
      logError(`[DurableAgentStream] Failed to read ${topic} history:`, error);
      return;
    }
    const reached = () => cancelled || nextLogIndex === undefined || nextLogIndex > target;
    if (reached()) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        const message = `[DurableAgentStream] ${topic} frames through index ${target} did not arrive within ${LOGGED_EVENT_DELIVERY_TIMEOUT_MS}ms; closing without them`;
        if (logger) logger.warn(message);
        else console.warn(message);
        done();
      }, LOGGED_EVENT_DELIVERY_TIMEOUT_MS);
      const check = () => {
        if (reached()) done();
      };
      const done = () => {
        clearTimeout(timer);
        logIndexWaiters.delete(check);
        resolve();
      };
      logIndexWaiters.add(check);
    });
  };
  const waitForEventDelivery = async () => {
    await waitForLoggedEvents();
    while (inFlightDeliveries.size > 0) {
      await Promise.allSettled([...inFlightDeliveries]);
    }
  };

  // Create the readable stream
  const stream = new ReadableStream<ChunkType<OUTPUT>>({
    start(ctrl) {
      controller = ctrl;

      // Subscribe to pubsub with replay support for resumable streams.
      // Use indexed replay when supported. Transports without numeric offsets
      // must live-tail so resume/recovery does not replay pre-resume events.
      const topic = AGENT_STREAM_TOPIC(runId);
      const subscribePromise =
        offset === undefined
          ? pubsub.subscribeWithReplay(topic, subscribedCallback)
          : offset === 'latest' || !pubsub.supportsOffsets
            ? pubsub.subscribe(topic, subscribedCallback, { startFrom: 'latest' })
            : pubsub.subscribeFromOffset(topic, offset, subscribedCallback);

      subscribePromise
        .then(async () => {
          if (cancelled) {
            // cleanup() was called before subscribe resolved — unsubscribe now
            await pubsub.unsubscribe(topic, subscribedCallback);
            resolveReady();
            return;
          }
          isSubscribed = true;
          if (bufferingReplay) {
            await refreshReplayFilter?.();
            // New frames may be appended during the drain; preserve arrival order.
            for (let i = 0; i < bufferedEvents.length; i++) {
              await bufferedEvents[i]!();
            }
            bufferedEvents.length = 0;
            bufferingReplay = false;
          }
          // Start the idle countdown only once subscribed and replay is reconciled.
          armIdleTimer();
          resolveReady();
          // Replay may already have delivered the run's terminal event.
          releaseTerminalSubscription();
        })
        .catch(async error => {
          void pubsub.unsubscribe(topic, subscribedCallback).catch(unsubscribeError => {
            logError(`[DurableAgentStream] Failed to unsubscribe from ${topic}:`, unsubscribeError);
          });
          logError(`[DurableAgentStream] Failed to subscribe to ${topic}:`, error);
          rejectReady(error);
          // Replay may already have ended the stream; keep its terminal outcome.
          if (terminated) return;
          markTerminated();
          // Replay may have queued chunks before the subscription failed; keep them.
          if ((ctrl.desiredSize ?? 0) > 0) safeError(ctrl, error);
          else pendingRejection = error;
          // A failed subscription is a terminal error, so notify through the same
          // contained callback the other terminal error paths use (see deliverError).
          // Owning the error here keeps a throwing callback from masking the original.
          try {
            await onError?.({ error });
          } catch (callbackError) {
            logError(`[DurableAgentStream] onError callback error:`, callbackError);
          }
        });
    },
    pull(ctrl) {
      if (pendingRejection && (ctrl.desiredSize ?? 0) > 0) safeError(ctrl, pendingRejection);
    },
    cancel() {
      detach();
    },
  });

  // Cleanup function - intentionally fire-and-forget for unsubscribe.
  // Sets cancelled=true so the subscribe .then() handler will unsubscribe
  // if cleanup runs before the subscription promise resolves.
  const cleanup = () => {
    readLocalRequest = undefined;
    markTerminated();
    cancelled = true;
    releaseLogIndexWaiters();
    if (isSubscribed) {
      isSubscribed = false;
      const topic = AGENT_STREAM_TOPIC(runId);
      void pubsub.unsubscribe(topic, subscribedCallback).catch(error => {
        logError(`[DurableAgentStream] Failed to unsubscribe from ${topic}:`, error);
      });
    }
    controller = null;
  };

  // Observer-only teardown: end this consumer's stream and unsubscribe. Closing
  // the controller (rather than just nulling it in cleanup) makes a pending
  // read resolve as done instead of hanging. Never touches run state.
  const detach = () => {
    if (controller) safeClose(controller);
    cleanup();
  };

  // Create the MastraModelOutput.
  // onStepFinish is passed to MastraModelOutput so it fires during stream
  // consumption (the harness and user code iterate fullStream, which drives
  // consumeStream internally). The pubsub STEP_FINISH event is not emitted
  // by the durable workflow, so the pubsub handler alone is not sufficient.
  //
  // onFinish is called from the pubsub FINISH handler (above) with a
  // payload built from the event data. This ensures it fires even when
  // nobody iterates the stream (e.g. resume flows with delay-only waits).
  const output = createDestructurableOutput(
    new MastraModelOutput<OUTPUT>({
      model,
      stream,
      messageList,
      messageId,
      initialToolCalls,
      resumedText,
      finishUsageIsTotal: true,
      getTerminalRequest: () => terminalRequest,
      options: {
        runId,
        onStepFinish: onStepFinishWithRunId as MastraOnStepFinishCallback<OUTPUT> | undefined,
        // For durable agents there is only one MastraModelOutput for the whole run.
        // isLLMExecutionStep must be true so output processors run per-chunk
        // (processOutputStream / processPart path) rather than the batch
        // runOutputProcessors path which only fires at finish.  It also gates
        // createObjectStreamTransformer for structured output.
        // resolveFinalPromises forces text/finishReason promise resolution at
        // step-finish despite isLLMExecutionStep being true — durable agents have
        // no outer MastraModelOutput to resolve them.
        structuredOutput: structuredOutput as any,
        isLLMExecutionStep: true,
        resolveFinalPromises: true,
        outputProcessors,
        processorStates,
        agent,
        returnScorerData,
        requestContext,
        tracingContext,
        experimentalTransform,
        hideSignals,
      },
    }),
  );

  // Fail only this reader, without publishing to the run's topic, which other
  // executions and their followers share. Waits for events already delivered.
  const fail = async (error: Error) => {
    await waitForEventDelivery();
    await deliverError(error, shouldRejectStream(error) ? 'reject' : undefined);
    cleanup();
  };

  return {
    output,
    cleanup,
    detach,
    fail,
    waitForEventDelivery,
    get activityVersion() {
      return activityVersion;
    },
    ready,
  };
}

export {
  createStepStartChunk,
  emitAbortEvent,
  emitChunkEvent,
  emitErrorEvent,
  emitFinishEvent,
  emitIterationCompleteEvent,
  emitIterationStartEvent,
  emitOwnershipClaimedEvent,
  emitStepFinishEvent,
  emitStepStartEvent,
  emitSuspendedEvent,
  publishStepStartChunk,
} from '../streams/events';
