import type { TransformStream } from 'node:stream/web';
import type {
  LanguageModelV2FinishReason,
  LanguageModelV2Usage,
  LanguageModelV2CallWarning,
  LanguageModelV2Prompt,
  LanguageModelV2ResponseMetadata,
  LanguageModelV2StreamPart,
} from '@ai-sdk/provider-v5';

import type {
  FinishReason,
  LanguageModelRequestMetadata,
  LogProbs as LanguageModelV1LogProbs,
} from '@internal/ai-sdk-v4';
import type { CallSettings, ModelMessage, StepResult, ToolSet, TypedToolCall, UIMessage } from '@internal/ai-sdk-v5';
import type { Agent } from '../agent';
import type { AIV5ResponseMessage, MessageList } from '../agent/message-list';
import type { StoredMessageLoader } from '../agent/message-list/memory-message-refs';
import type { AIV5Type, MastraDBMessage } from '../agent/message-list/types';
import type { AgentSignalDataPart, AgentSignalType } from '../agent/signals';
import type { StructuredOutputOptions } from '../agent/types';
import type { ModelConfigModelSettings } from '../llm/model/model-settings';
import type { MastraLanguageModel, SharedProviderOptions } from '../llm/model/shared.types';
import type { IMastraLogger } from '../logger';
import type { ScorerResult } from '../loop';
import type { ContinuationStopCause } from '../loop/shared/continuation-core';
import type { ClientObservabilityCarrier, ObservabilityContext } from '../observability';
import type { OutputProcessorOrWorkflow } from '../processors';
import type { RequestContext } from '../request-context';
import type { WorkflowRunStatus, WorkflowStepStatus } from '../workflows/types';
import type { OutputSchema } from './base/schema';

export enum ChunkFrom {
  AGENT = 'AGENT',
  USER = 'USER',
  SYSTEM = 'SYSTEM',
  WORKFLOW = 'WORKFLOW',
  NETWORK = 'NETWORK',
}

/**
 * Extended finish reason that includes Mastra-specific values.
 * 'tripwire' and 'retry' are used for processor scenarios.
 */
export type MastraFinishReason = LanguageModelV2FinishReason | 'tripwire' | 'retry';

/**
A JSON value can be a string, number, boolean, object, array, or null.
JSON values can be serialized and deserialized by the JSON.stringify and JSON.parse methods.
 */
export type JSONValue = null | string | number | boolean | JSONObject | JSONArray;
export type JSONObject = {
  [key: string]: JSONValue;
};
export type JSONArray = JSONValue[];

/**
 * Additional provider-specific metadata.
 * The outer record is keyed by the provider name, and the inner
 * record is keyed by the provider-specific metadata key.
 */
export type ProviderMetadata = Record<string, Record<string, JSONValue>>;

export type StreamTransport = {
  type: 'openai-websocket';
  close: () => void;
  closeOnFinish: boolean;
};

export const MASTRA_MODEL_STREAM_TRANSPORT = Symbol.for('@mastra/core.modelStreamTransport');

export type StreamTransportCarrier = {
  [key: symbol]: StreamTransport | undefined;
};

export function attachModelStreamTransport(target: object, transport?: StreamTransport): void {
  if (!transport) return;
  Object.defineProperty(target, MASTRA_MODEL_STREAM_TRANSPORT, {
    configurable: true,
    value: transport,
  });
}

export function readModelStreamTransport(target: unknown): StreamTransport | undefined {
  return (target as StreamTransportCarrier | undefined)?.[MASTRA_MODEL_STREAM_TRANSPORT];
}

export type StreamTransportRef = {
  current?: StreamTransport;
};

interface BaseChunkType {
  runId: string;
  /** Trace ID of the run that produced this chunk. Undefined when tracing is disabled. */
  traceId?: string;
  from: ChunkFrom;
  metadata?: Record<string, any>;
  /**
   * Position of the run-log entry this chunk came from, on durable and evented agent streams and
   * on `observe()` for any agent, when the transport numbers its entries. To resume after a dropped connection, observe the run
   * from the last received chunk's `index + 1`. Entries that send no chunk leave gaps. Structured-output `object` and
   * `object-result` chunks carry an index when the run logged them; ones the client built from text carry none, and neither
   * does an `abort` chunk, whose index is on the `finish` sent beside it: resume from the last chunk that has one.
   */
  index?: number;
}

interface ResponseMetadataPayload {
  signature?: string;
  [key: string]: unknown;
}

export interface TextStartPayload {
  id: string;
  providerMetadata?: ProviderMetadata;
}

export interface TextDeltaPayload {
  id: string;
  providerMetadata?: ProviderMetadata;
  text: string;
}

interface TextEndPayload {
  id: string;
  providerMetadata?: ProviderMetadata;
  [key: string]: unknown;
}

export interface ReasoningStartPayload {
  id: string;
  providerMetadata?: ProviderMetadata;
  signature?: string;
}

export interface ReasoningDeltaPayload {
  id: string;
  providerMetadata?: ProviderMetadata;
  text: string;
}

interface ReasoningEndPayload {
  id: string;
  providerMetadata?: ProviderMetadata;
  signature?: string;
}

export interface SourcePayload {
  id: string;
  sourceType: 'url' | 'document';
  title: string;
  mimeType?: string;
  filename?: string;
  url?: string;
  providerMetadata?: ProviderMetadata;
}

export interface FilePayload {
  data: string | Uint8Array;
  base64?: string;
  mimeType: string;
  filename?: string;
  providerMetadata?: ProviderMetadata;
}

export interface ReasoningFilePayload {
  data: string | Uint8Array;
  base64?: string;
  mimeType: string;
  providerMetadata?: ProviderMetadata;
}

export interface CustomPayload {
  /** The kind of custom content, in the format `{provider}.{provider-type}`. */
  kind: string;
  providerMetadata?: ProviderMetadata;
}

export type ReadonlyJSONValue = null | string | number | boolean | ReadonlyJSONObject | ReadonlyJSONArray;

export type ReadonlyJSONObject = {
  readonly [key: string]: ReadonlyJSONValue;
};

export type ReadonlyJSONArray = readonly ReadonlyJSONValue[];

export interface MastraMetadataMessage {
  type: 'text' | 'tool';
  content?: string;
  toolName?: string;
  toolInput?: ReadonlyJSONValue;
  toolOutput?: ReadonlyJSONValue;
  args?: ReadonlyJSONValue;
  toolCallId?: string;
  result?: ReadonlyJSONValue;
}

export interface MastraMetadata {
  isStreaming?: boolean;
  from?: 'AGENT' | 'WORKFLOW' | 'USER' | 'SYSTEM';
  networkMetadata?: ReadonlyJSONObject;
  toolOutput?: ReadonlyJSONValue | ReadonlyJSONValue[];
  messages?: MastraMetadataMessage[];
  workflowFullState?: ReadonlyJSONObject;
  selectionReason?: string;
}

/**
 * Data of a tool call chunk: what the model asked to run. Found at `chunk.payload` for
 * `tool-call` chunks, e.g. `result.toolCalls[i].payload` from `agent.generate()`.
 *
 * - `toolName` / `args`: the tool the model picked and the input it passed.
 * - `toolCallId`: matches the `toolCallId` of the corresponding {@link ToolResultPayload}.
 * - The tool's return value is not here; read it from the matching tool result's
 *   `payload.result` (`result.toolResults`).
 */
export interface ToolCallPayload<TArgs = unknown, TOutput = unknown> {
  /** Unique ID for this call; the matching tool result has the same `toolCallId`. */
  toolCallId: string;
  /** Name (key) of the tool the model called. */
  toolName: string;
  /** Input the model passed to the tool. */
  args?: TArgs & {
    __mastraMetadata?: MastraMetadata;
  };
  /** Why `args` is missing, when the model's JSON could not be parsed. Never quotes the arguments. */
  argsParseError?: string;
  /** True when the provider ran the tool itself (e.g. a provider-hosted search tool). */
  providerExecuted?: boolean;
  providerMetadata?: ProviderMetadata;
  output?: TOutput;
  dynamic?: boolean;
  title?: string;
  /** Tool-owned metadata for UI hosts (e.g. `app` holds the MCP App UI pointer). */
  toolMetadata?: JSONObject;
  /**
   * W3C trace context carrier for client-side tool execution.
   *
   * Populated by the server when emitting a tool call that will be
   * executed in the client (`providerExecuted: false` and the tool has
   * no server-side execute function). The client SDK extracts the
   * carrier, parents any child spans/logs underneath it, and echoes it
   * back in the next request body for cross-request trace correlation.
   */
  observability?: ClientObservabilityCarrier;
}

/**
 * Data of a tool result chunk: what a tool returned. Found at `chunk.payload` for
 * `tool-result` chunks, e.g. `result.toolResults[i].payload` from `agent.generate()`.
 * `result` is the tool's return value; `toolCallId` links it to its {@link ToolCallPayload}.
 */
export interface ToolResultPayload<TResult = unknown, TArgs = unknown> {
  toolCallId: string;
  toolName: string;
  /** The value the tool returned. */
  result: TResult;
  isError?: boolean;
  providerExecuted?: boolean;
  providerMetadata?: ProviderMetadata;
  args?: TArgs;
  dynamic?: boolean;
  /** Partial provider-executed result (e.g. an in-progress image). A final, non-preliminary result always follows. */
  preliminary?: boolean;
}

export type DynamicToolCallPayload = ToolCallPayload<any, any>;
export type DynamicToolResultPayload = ToolResultPayload<any, any>;

interface ToolCallInputStreamingStartPayload {
  toolCallId: string;
  toolName: string;
  providerExecuted?: boolean;
  providerMetadata?: ProviderMetadata;
  dynamic?: boolean;
  title?: string;
  toolMetadata?: JSONObject;
  observability?: ClientObservabilityCarrier;
}

interface ToolCallDeltaPayload {
  argsTextDelta: string;
  toolCallId: string;
  providerMetadata?: ProviderMetadata;
  toolName?: string;
}

interface ToolCallInputStreamingEndPayload {
  toolCallId: string;
  providerMetadata?: ProviderMetadata;
}

interface FinishPayload<Tools extends ToolSet = ToolSet, OUTPUT extends OutputSchema = undefined> {
  stepResult: {
    /** Includes 'tripwire' and 'retry' for processor scenarios */
    reason: LanguageModelV2FinishReason | 'tripwire' | 'retry';
    /** Provider's own finish reason (e.g. 'MALFORMED_FUNCTION_CALL'), when the provider reports one */
    rawReason?: string;
    warnings?: LanguageModelV2CallWarning[];
    isContinued?: boolean;
    logprobs?: LanguageModelV1LogProbs;
  };
  output: {
    usage: LanguageModelUsage;
    /** Steps array - uses MastraStepResult which extends AI SDK StepResult with tripwire data */
    steps?: MastraStepResult<Tools>[];
  };
  /**
   * Why the agent loop stopped calling the model, as opposed to `stepResult.reason`,
   * which is why the model's last response ended. A run that ends on a tool call has
   * reason `'tool-calls'` whether it ran out of `maxSteps` (`'max_steps'`), stopped on a
   * client tool (`'model_finished'`), matched `stopWhen` (`'stop_condition'`) or was ended
   * by `onIterationComplete` (`'iteration_hook'`). Absent when the loop ended before
   * deciding whether to continue, such as on abort.
   */
  stopCause?: ContinuationStopCause;
  metadata: {
    providerMetadata?: ProviderMetadata;
    request?: LanguageModelRequestMetadata;
    [key: string]: unknown;
  };
  providerMetadata?: ProviderMetadata;
  messages: {
    all: ModelMessage[];
    user: ModelMessage[];
    nonUser: AIV5ResponseMessage[];
  };
  response?: LLMStepResult<OUTPUT>['response'];
  [key: string]: unknown;
}

interface ErrorPayload {
  error: unknown;
  [key: string]: unknown;
}

interface RawPayload {
  [key: string]: unknown;
}

export interface ThreadHistoryPayload {
  /** Stored thread messages, oldest first. */
  messages: MastraDBMessage[];
  /** Whether older messages exist beyond this page. */
  hasMore: boolean;
  /**
   * Run holding the thread lease at hydration, or null when idle. When the lease backend doesn't answer in time,
   * this is the run this process last saw take the thread, and it can be stale.
   * Durable agents that hold threads through memory storage read it from there instead.
   */
  activeRunId: string | null;
  /**
   * The thread's saved prompt suggestion, when it has one. Offer it while the message it follows
   * is still the thread's last one.
   * @experimental
   */
  promptSuggestion?: { text: string; afterMessageId: string };
}

interface StartPayload {
  [key: string]: unknown;
}

export interface StepStartPayload {
  messageId?: string;
  /** Epoch milliseconds sampled immediately before the model provider call. Absent when no provider call occurred. */
  startedAt?: number;
  modelId?: string;
  provider?: string;
  request: {
    body?: string;
    [key: string]: unknown;
  };
  inputMessages?: LanguageModelV2Prompt;
  warnings?: LanguageModelV2CallWarning[];
  /**
   * @internal Background tasks whose outcome this request carries. Set only on the inner runs of
   * an `untilIdle` stream, which removes it before the caller sees the chunk. Observing such an
   * inner run directly (durable `observe`) still shows it.
   */
  backgroundResultTaskIds?: string[];
  [key: string]: unknown;
}

export interface StepFinishPayload<Tools extends ToolSet = ToolSet, OUTPUT = undefined> {
  id?: string;
  providerMetadata?: ProviderMetadata;
  totalUsage?: LanguageModelUsage;
  response?: LanguageModelV2ResponseMetadata;
  messageId?: string;
  stepResult: {
    logprobs?: LanguageModelV1LogProbs;
    isContinued?: boolean;
    warnings?: LanguageModelV2CallWarning[];
    reason: LanguageModelV2FinishReason;
    /** Provider's own finish reason (e.g. 'MALFORMED_FUNCTION_CALL'), when the provider reports one */
    rawReason?: string;
  };
  output: {
    text?: string;
    toolCalls?: TypedToolCall<Tools>[];
    usage: LanguageModelUsage;
    /** Steps array - uses MastraStepResult which extends AI SDK StepResult with tripwire data */
    steps?: MastraStepResult<Tools>[];
    object?: OUTPUT;
  };
  metadata: {
    request?: LanguageModelRequestMetadata;
    providerMetadata?: ProviderMetadata;
    [key: string]: unknown;
  };
  messages?: {
    all: ModelMessage[];
    user: ModelMessage[];
    nonUser: AIV5ResponseMessage[];
  };
  [key: string]: unknown;
}

export interface ToolErrorPayload {
  id?: string;
  providerMetadata?: ProviderMetadata;
  toolCallId: string;
  toolName: string;
  args?: Record<string, unknown>;
  error: unknown;
  providerExecuted?: boolean;
}

/** Terminal stream payload when a requireApproval tool call is declined. */
export interface ToolOutputDeniedPayload {
  toolCallId: string;
  toolName: string;
  args?: Record<string, unknown>;
  approval: {
    id: string;
    approved: false;
    reason?: string;
  };
}

interface AbortPayload {
  /** Why the run stopped, when a processor named it (e.g. memory refusing to prepare a stopped run). */
  reason?: string;
  [key: string]: unknown;
}

interface ReasoningSignaturePayload {
  id: string;
  signature: string;
  providerMetadata?: ProviderMetadata;
}

interface RedactedReasoningPayload {
  id: string;
  data: unknown;
  providerMetadata?: ProviderMetadata;
}

interface ToolOutputPayload<TOutput = unknown> {
  output: TOutput; // Tool outputs can be any shape, including nested workflow chunks
  toolCallId: string;
  toolName?: string;
  [key: string]: unknown;
}

type DynamicToolOutputPayload = ToolOutputPayload<any>;

// Define a specific type for nested workflow outputs
type NestedWorkflowOutput = {
  from: ChunkFrom;
  type: string;
  payload?: {
    output?: ChunkType | NestedWorkflowOutput; // Allow one level of nesting
    usage?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

interface StepOutputPayload {
  output: ChunkType | NestedWorkflowOutput;
  [key: string]: unknown;
}

interface WatchPayload {
  [key: string]: unknown;
}

export interface TripwirePayload<TMetadata = unknown> {
  /** The reason for the tripwire */
  reason: string;
  /** If true, the agent should retry with the tripwire reason as feedback */
  retry?: boolean;
  /** Strongly typed metadata from the processor */
  metadata?: TMetadata;
  /** The ID of the processor that triggered the tripwire */
  processorId?: string;
}

/**
 * Payload for is-task-complete events emitted during stream/generate scoring.
 */
export interface IsTaskCompletePayload {
  /** Current iteration number */
  iteration: number;
  /** Whether all/any scorers passed based on strategy */
  passed: boolean;
  /** Individual scorer results */
  results: ScorerResult[];
  /** Total duration of all scoring checks */
  duration: number;
  /** Whether scoring timed out */
  timedOut: boolean;
  /** Reason from the relevant scorer */
  reason?: string;
  /** Whether the maximum iteration was reached */
  maxIterationReached: boolean;
  /** Whether to suppress the completion feedback message */
  suppressFeedback: boolean;
}

/**
 * Payload for `goal` events emitted by the in-loop goal scorer. Consumers (TUIs,
 * `@mastra/client-js`) use this to render judge progress and the result.
 */
export interface GoalEvaluationActivity {
  type: 'tool-call' | 'tool-result' | 'reason';
  name?: string;
  message: string;
}

export interface GoalEvaluationPayload {
  /** The objective being judged. */
  objective: string;
  /** Goal evaluations consumed so far (runsUsed after this evaluation). */
  iteration: number;
  /** Max evaluations before the goal stops. */
  maxRuns: number;
  /** Whether the goal is judged complete. */
  passed: boolean;
  /** The objective status after this evaluation. */
  status: 'active' | 'paused' | 'done';
  /** Individual scorer results. */
  results: ScorerResult[];
  /** Judge feedback / stop reason. Falls back to the pause reason when parked. */
  reason?: string;
  /**
   * Why the objective is parked (`status === 'paused'`). Set for judge failure
   * or budget exhaustion. Cleared when `status` is `'active'` or `'done'`.
   */
  pausedReason?: string;
  /**
   * True when the judge decided the goal is not finished but explicitly wants
   * the user to provide input before continuing. The record stays `active` (so
   * the next agent turn is still judged), but `isContinued` is `false` (the
   * auto-loop stops). Display layers use this to show a "waiting" indicator.
   */
  waitingForUser?: boolean;
  /** True when the scorer/judge itself errored (as opposed to scoring 0). */
  judgeFailed?: boolean;
  /** Total duration of the goal scoring check. */
  duration: number;
  /** Whether scoring timed out. */
  timedOut: boolean;
  /** Whether the run budget (`maxRuns`) was reached. */
  maxRunsReached: boolean;
  /** Whether the goal feedback message is suppressed from memory. */
  suppressFeedback: boolean;
  /**
   * The goal gate's continuation decision: `true` when the run loops into
   * another judged iteration, `false` on a terminal evaluation (completion,
   * waiting for user, judge failure, or budget exhaustion). Only set on final
   * (non-pending) evaluation chunks. A `true` value marks an iteration
   * boundary — the turn's messages are persisted and the stream may safely
   * truncate its run-lifetime buffers.
   */
  shouldContinue?: boolean;
  /**
   * True on the "pre-evaluation" chunk emitted before scoring starts. Display
   * layers use this to show a loading/evaluating indicator while the scorer
   * runs. A second chunk with `pending: false` (or absent) follows once the
   * evaluation is complete.
   */
  pending?: boolean;
  /** Judge activity emitted while the evaluation is still running. */
  activity?: GoalEvaluationActivity[];
}

export interface BackgroundTaskStartedPayload {
  taskId: string;
  toolName: string;
  toolCallId: string;
}

export interface BackgroundTaskResultPayload {
  taskId: string;
  toolName: string;
  toolCallId: string;
  agentId: string;
  result: unknown;
  runId: string;
  completedAt: Date;
  isError?: boolean;
}

export interface BackgroundTaskFailedPayload {
  taskId: string;
  toolName: string;
  toolCallId: string;
  runId: string;
  agentId: string;
  error: { message: string };
  completedAt: Date;
}

export interface BackgroundTaskProgressPayload {
  taskIds: string[];
  runningCount: number;
  elapsedMs: number;
}

export interface BackgroundTaskRunningPayload {
  taskId: string;
  toolName: string;
  toolCallId: string;
  runId: string;
  agentId: string;
  startedAt: Date;
  args: Record<string, unknown>;
}

export interface BackgroundTaskCancelledPayload {
  taskId: string;
  toolName: string;
  toolCallId: string;
  runId: string;
  agentId: string;
  completedAt: Date;
}

export interface BackgroundTaskOutputPayload {
  taskId: string;
  toolName: string;
  toolCallId: string;
  runId: string;
  agentId: string;
  payload: Extract<AgentChunkType, { type: 'tool-output' }>;
}

export interface BackgroundTaskSuspendedPayload {
  taskId: string;
  toolName: string;
  toolCallId: string;
  runId: string;
  agentId: string;
  args: Record<string, unknown>;
  /** Whatever the tool passed to `suspend(data)`. */
  suspendPayload?: unknown;
  /** When the task suspended. */
  suspendedAt?: Date;
}

export interface BackgroundTaskResumedPayload {
  taskId: string;
  toolName: string;
  toolCallId: string;
  runId: string;
  agentId: string;
  startedAt: Date;
  args: Record<string, unknown>;
}

// Network-specific payload interfaces
interface RoutingAgentStartPayload {
  agentId: string;
  networkId: string;
  runId: string;
  inputData: {
    task: string;
    primitiveId: string;
    primitiveType: string;
    result?: string;
    iteration: number;
    threadId?: string;
    threadResourceId?: string;
    isOneOff: boolean;
    verboseIntrospection: boolean;
  };
}

interface RoutingAgentEndPayload {
  task: string;
  primitiveId: string;
  primitiveType: string;
  prompt: string;
  result: string;
  isComplete?: boolean;
  selectionReason: string;
  iteration: number;
  runId: string;
  usage: LanguageModelUsage;
}

interface RoutingAgentTextDeltaPayload {
  text: string;
}

interface RoutingAgentTextStartPayload {
  runId: string;
}

interface AgentExecutionStartPayload {
  agentId: string;
  args: {
    task: string;
    primitiveId: string;
    primitiveType: string;
    prompt: string;
    result: string;
    isComplete?: boolean;
    selectionReason: string;
    iteration: number;
  };
  runId: string;
}

interface AgentExecutionApprovalPayload extends ToolCallApprovalPayload {
  agentId: string;
  usage: LanguageModelUsage;
  runId: string;
  selectionReason: string;
}

interface AgentExecutionSuspendedPayload extends ToolCallSuspendedPayload {
  agentId: string;
  suspendPayload: any;
  usage: LanguageModelUsage;
  runId: string;
  selectionReason: string;
}

interface AgentExecutionEndPayload {
  task: string;
  agentId: string;
  result: string;
  isComplete: boolean;
  iteration: number;
  usage: LanguageModelUsage;
  runId: string;
}

interface WorkflowExecutionStartPayload {
  name: string;
  workflowId: string;
  args: {
    task: string;
    primitiveId: string;
    primitiveType: string;
    prompt: string;
    result: string;
    isComplete?: boolean;
    selectionReason: string;
    iteration: number;
  };
  runId: string;
}

interface WorkflowExecutionEndPayload {
  name: string;
  workflowId: string;
  task: string;
  primitiveId: string;
  primitiveType: string;
  result: string;
  isComplete: boolean;
  iteration: number;
  usage: LanguageModelUsage;
  runId: string;
}

interface WorkflowExecutionSuspendPayload extends ToolCallSuspendedPayload {
  name: string;
  workflowId: string;
  suspendPayload: any;
  usage: LanguageModelUsage;
  runId: string;
  selectionReason: string;
}

interface ToolExecutionStartPayload {
  args: Record<string, unknown> & {
    toolName?: string;
    toolCallId?: string;
    args?: Record<string, unknown>; // The actual tool arguments are nested here
    selectionReason?: string;
    __mastraMetadata?: MastraMetadata;
    // Other inputData fields spread here
    [key: string]: unknown;
  };
  runId: string;
}

interface ToolExecutionApprovalPayload extends ToolCallApprovalPayload {
  selectionReason: string;
  runId: string;
}

interface ToolExecutionSuspendedPayload extends ToolCallSuspendedPayload {
  selectionReason: string;
  runId: string;
}

interface ToolExecutionEndPayload {
  task: string;
  primitiveId: string;
  primitiveType: string;
  result: unknown;
  isComplete: boolean;
  iteration: number;
  toolCallId: string;
  toolName: string;
}

interface NetworkStepFinishPayload {
  task: string;
  result: string;
  isComplete: boolean;
  iteration: number;
  runId: string;
}

interface NetworkFinishPayload<OUTPUT = undefined> {
  task: string;
  primitiveId: string;
  primitiveType: string;
  prompt: string;
  result: string;
  /** Structured output object when structuredOutput option is provided */
  object?: OUTPUT;
  isComplete?: boolean;
  completionReason: string;
  iteration: number;
  threadId?: string;
  threadResourceId?: string;
  isOneOff: boolean;
  usage: LanguageModelUsage;
}

interface NetworkValidationStartPayload {
  runId: string;
  iteration: number;
  checksCount: number;
}

interface NetworkValidationEndPayload {
  runId: string;
  iteration: number;
  passed: boolean;
  results: ScorerResult[];
  duration: number;
  timedOut: boolean;
  reason?: string;
  maxIterationReached: boolean;
  suppressFeedback: boolean;
}

interface RoutingAgentAbortPayload {
  primitiveType: 'routing';
  primitiveId: string;
}

interface AgentExecutionAbortPayload {
  primitiveType: 'agent';
  primitiveId: string;
}

interface WorkflowExecutionAbortPayload {
  primitiveType: 'workflow';
  primitiveId: string;
}

interface ToolExecutionAbortPayload {
  primitiveType: 'tool';
  primitiveId: string;
}

/**
 * Set when a supervisor re-raises a pause from a delegated sub-agent. `toolCallId` stays the
 * supervisor's delegation call, which is what resumes the run.
 */
export interface DelegatedPauseIdentity {
  /** The sub-agent's own tool call that paused. */
  delegatedToolCallId?: string;
  /** The name of the sub-agent's tool that paused. */
  delegatedToolName?: string;
}

interface ToolCallApprovalPayload extends DelegatedPauseIdentity {
  toolCallId: string;
  toolName: string;
  args: Record<string, any>;
  /** What the tool passed to `suspend()` with its approval request. Absent when it passed nothing, or when the agent asked before running the tool. */
  suspendPayload?: any;
  resumeSchema: string;
  /** Epoch ms when approval was requested; matches the tool part's `updatedAt`. */
  updatedAt?: number;
  /** Token usage of the model step that produced this tool call. */
  usage?: LanguageModelUsage;
  /** Provider metadata of the model step that produced this tool call. */
  providerMetadata?: ProviderMetadata;
}

interface ToolCallSuspendedPayload extends DelegatedPauseIdentity {
  toolCallId: string;
  toolName: string;
  suspendPayload: any;
  args: Record<string, any>;
  resumeSchema: string;
  /** Token usage of the model step that produced this tool call. */
  usage?: LanguageModelUsage;
  /** Provider metadata of the model step that produced this tool call. */
  providerMetadata?: ProviderMetadata;
}

interface ToolCallResumedPayload extends DelegatedPauseIdentity {
  toolCallId: string;
  toolName: string;
  /** Whether the resumed pause was a `suspend()` call or a tool approval request. */
  kind: 'suspension' | 'approval';
  args?: Record<string, any>;
  suspendPayload?: any;
  resumeSchema?: string;
}

/** Subscription-only presentation of admitted input, not the step-boundary delivery echo. */
export type UserMessagePendingChunk = BaseChunkType & {
  type: 'data-user-message-pending';
  transient: true;
  data: AgentSignalDataPart['data'] & { metadata: Record<string, unknown> & { status: 'pending' | 'queued' } };
};

/** Emitted only for input actually removed before delivery, never for a cancellation request. */
export type UserMessageCancelledChunk = BaseChunkType & {
  type: 'data-user-message-cancelled';
  transient: true;
  data: { id: string };
};

/**
 * The user's predicted next message, pushed to thread subscribers after a run that asked for one.
 * Also saved as `thread.metadata.mastra.promptSuggestion`.
 * @experimental
 */
export type PromptSuggestionChunk = BaseChunkType & {
  type: 'data-prompt-suggestion';
  transient: true;
  data: { threadId: string; text: string; afterMessageId: string };
};

export type DataChunkType = {
  type: `data-${string}`;
  data: any;
  id?: string;
  /** When true, the chunk is streamed to the client but not persisted to storage. */
  transient?: boolean;
  /** Run-log index on durable and evented agent streams; see `BaseChunkType.index`. */
  index?: number;
};

/**
 * Whether a stream chunk or message part is a custom `data-*` chunk (e.g. written via `writer.custom()`).
 * The `data-` type prefix is the discriminant for these chunks, shared with the AI SDK.
 */
export function isDataChunk<T>(value: T): value is T & { type: `data-${string}` } {
  const type = (value as { type?: unknown } | null | undefined)?.type;
  return typeof type === 'string' && type.startsWith('data-');
}

export type NetworkChunkType<OUTPUT = undefined> =
  | (BaseChunkType & { type: 'routing-agent-start'; payload: RoutingAgentStartPayload })
  | (BaseChunkType & { type: 'routing-agent-text-delta'; payload: RoutingAgentTextDeltaPayload })
  | (BaseChunkType & { type: 'routing-agent-text-start'; payload: RoutingAgentTextStartPayload })
  | (BaseChunkType & { type: 'routing-agent-end'; payload: RoutingAgentEndPayload })
  | (BaseChunkType & { type: 'routing-agent-abort'; payload: RoutingAgentAbortPayload })
  | (BaseChunkType & { type: 'agent-execution-start'; payload: AgentExecutionStartPayload })
  | (BaseChunkType & { type: 'agent-execution-approval'; payload: AgentExecutionApprovalPayload })
  | (BaseChunkType & { type: 'agent-execution-suspended'; payload: AgentExecutionSuspendedPayload })
  | (BaseChunkType & { type: 'agent-execution-end'; payload: AgentExecutionEndPayload })
  | (BaseChunkType & { type: 'agent-execution-abort'; payload: AgentExecutionAbortPayload })
  | (BaseChunkType & { type: 'workflow-execution-start'; payload: WorkflowExecutionStartPayload })
  | (BaseChunkType & { type: 'workflow-execution-end'; payload: WorkflowExecutionEndPayload })
  | (BaseChunkType & { type: 'workflow-execution-suspended'; payload: WorkflowExecutionSuspendPayload })
  | (BaseChunkType & { type: 'workflow-execution-abort'; payload: WorkflowExecutionAbortPayload })
  | (BaseChunkType & { type: 'tool-execution-start'; payload: ToolExecutionStartPayload })
  | (BaseChunkType & { type: 'tool-execution-end'; payload: ToolExecutionEndPayload })
  | (BaseChunkType & { type: 'tool-execution-approval'; payload: ToolExecutionApprovalPayload })
  | (BaseChunkType & { type: 'tool-execution-suspended'; payload: ToolExecutionSuspendedPayload })
  | (BaseChunkType & { type: 'tool-execution-abort'; payload: ToolExecutionAbortPayload })
  | (BaseChunkType & { type: 'network-execution-event-step-finish'; payload: NetworkStepFinishPayload })
  | (BaseChunkType & { type: 'network-execution-event-finish'; payload: NetworkFinishPayload<OUTPUT> })
  | (BaseChunkType & { type: 'network-validation-start'; payload: NetworkValidationStartPayload })
  | (BaseChunkType & { type: 'network-validation-end'; payload: NetworkValidationEndPayload })
  | (BaseChunkType & { type: `agent-execution-event-${string}`; payload: AgentChunkType })
  | (BaseChunkType & { type: `workflow-execution-event-${string}`; payload: WorkflowStreamEvent })
  | (BaseChunkType & { type: 'network-object'; payload: { object: Partial<OUTPUT> } })
  | (BaseChunkType & { type: 'network-object-result'; payload: { object: OUTPUT } });

// Strongly typed chunk type (currently only OUTPUT is strongly typed, tools use dynamic types)
/** Emitted only by `subscribeToThread({ withInitialHistory })`, before any other chunk. */
export type ThreadHistoryChunk = BaseChunkType & { type: 'thread-history'; payload: ThreadHistoryPayload };

/**
 * A thread run's outcome, independent of stored-message replay. Suspension is resumable. `interrupted` means the
 * process running it shut down mid-run: recovery can continue it under the same runId, so it isn't final either.
 */
export type ThreadRunStatusChunk = BaseChunkType & {
  type: 'thread-run-status';
  payload: { status: 'success' | 'failed' | 'aborted' | 'suspended' | 'interrupted' };
};

export type AgentChunkType<OUTPUT = undefined> =
  | (BaseChunkType & { type: 'response-metadata'; payload: ResponseMetadataPayload })
  | (BaseChunkType & { type: 'text-start'; payload: TextStartPayload })
  | (BaseChunkType & { type: 'text-delta'; payload: TextDeltaPayload })
  | (BaseChunkType & { type: 'text-end'; payload: TextEndPayload })
  | (BaseChunkType & { type: 'reasoning-start'; payload: ReasoningStartPayload })
  | (BaseChunkType & { type: 'reasoning-delta'; payload: ReasoningDeltaPayload })
  | (BaseChunkType & { type: 'reasoning-end'; payload: ReasoningEndPayload })
  | (BaseChunkType & { type: 'reasoning-signature'; payload: ReasoningSignaturePayload })
  | (BaseChunkType & { type: 'redacted-reasoning'; payload: RedactedReasoningPayload })
  | (BaseChunkType & { type: 'source'; payload: SourcePayload })
  | (BaseChunkType & { type: 'file'; payload: FilePayload })
  | (BaseChunkType & { type: 'reasoning-file'; payload: ReasoningFilePayload })
  | (BaseChunkType & { type: 'custom'; payload: CustomPayload })
  | (BaseChunkType & { type: 'tool-call'; payload: ToolCallPayload })
  | (BaseChunkType & { type: 'tool-call-approval'; payload: ToolCallApprovalPayload })
  | (BaseChunkType & { type: 'tool-call-suspended'; payload: ToolCallSuspendedPayload })
  | (BaseChunkType & { type: 'tool-call-resumed'; payload: ToolCallResumedPayload })
  | (BaseChunkType & { type: 'tool-result'; payload: ToolResultPayload })
  | (BaseChunkType & { type: 'tool-call-input-streaming-start'; payload: ToolCallInputStreamingStartPayload })
  | (BaseChunkType & { type: 'tool-call-delta'; payload: ToolCallDeltaPayload })
  | (BaseChunkType & { type: 'tool-call-input-streaming-end'; payload: ToolCallInputStreamingEndPayload })
  | (BaseChunkType & { type: 'finish'; payload: FinishPayload })
  | (BaseChunkType & { type: 'error'; payload: ErrorPayload })
  | (BaseChunkType & { type: 'raw'; payload: RawPayload })
  | (BaseChunkType & { type: 'start'; payload: StartPayload })
  | (BaseChunkType & { type: 'step-start'; payload: StepStartPayload })
  | (BaseChunkType & { type: 'step-finish'; payload: StepFinishPayload<ToolSet, OUTPUT> })
  | (BaseChunkType & { type: 'tool-error'; payload: ToolErrorPayload })
  | (BaseChunkType & { type: 'tool-output-denied'; payload: ToolOutputDeniedPayload })
  | (BaseChunkType & { type: 'abort'; payload: AbortPayload })
  | (BaseChunkType & {
      type: 'object';
      object: Partial<OUTPUT>;
    })
  | (BaseChunkType & {
      /**
       * The object promise is resolved with the object from the object-result chunk
       */
      type: 'object-result';
      object: OUTPUT;
    })
  | (BaseChunkType & { type: 'tool-output'; payload: DynamicToolOutputPayload })
  | (BaseChunkType & { type: 'step-output'; payload: StepOutputPayload })
  | (BaseChunkType & { type: 'watch'; payload: WatchPayload })
  | (BaseChunkType & { type: 'tripwire'; payload: TripwirePayload })
  | (BaseChunkType & { type: 'is-task-complete'; payload: IsTaskCompletePayload })
  | (BaseChunkType & { type: 'goal'; payload: GoalEvaluationPayload })
  | (BaseChunkType & {
      type: 'background-task-started';
      payload: BackgroundTaskStartedPayload;
    })
  | (BaseChunkType & {
      type: 'background-task-completed';
      payload: BackgroundTaskResultPayload;
    })
  | (BaseChunkType & {
      type: 'background-task-failed';
      payload: BackgroundTaskFailedPayload;
    })
  | (BaseChunkType & {
      type: 'background-task-progress';
      payload: BackgroundTaskProgressPayload;
    })
  | (BaseChunkType & {
      type: 'background-task-running';
      payload: BackgroundTaskRunningPayload;
    })
  | (BaseChunkType & {
      type: 'background-task-cancelled';
      payload: BackgroundTaskCancelledPayload;
    })
  | (BaseChunkType & {
      type: 'background-task-output';
      payload: BackgroundTaskOutputPayload;
    })
  | (BaseChunkType & {
      type: 'background-task-suspended';
      payload: BackgroundTaskSuspendedPayload;
    })
  | (BaseChunkType & {
      type: 'background-task-resumed';
      payload: BackgroundTaskResumedPayload;
    });

export type WorkflowStreamEvent =
  | (BaseChunkType & {
      type: 'workflow-start';
      payload: {
        workflowId: string;
      };
    })
  | (BaseChunkType & {
      type: 'workflow-finish';
      payload: {
        workflowStatus: WorkflowRunStatus;
        finalWorkflowResult?: unknown;
        output: {
          usage: LanguageModelUsage;
        };
        metadata: Record<string, any>;
      };
    })
  | (BaseChunkType & {
      type: 'workflow-canceled';
      payload: {};
    })
  | (BaseChunkType & {
      type: 'workflow-paused';
      payload: {};
    })
  | (BaseChunkType & {
      type: 'workflow-step-start';
      id: string;
      payload: {
        id: string;
        stepCallId: string;
        status: WorkflowStepStatus;
        output?: Record<string, any>;
        payload?: Record<string, any>;
        resumePayload?: Record<string, any>;
        suspendPayload?: Record<string, any>;
      };
    })
  | (BaseChunkType & {
      type: 'workflow-step-finish';
      payload: {
        id: string;
        metadata: Record<string, any>;
      };
    })
  | (BaseChunkType & {
      type: 'workflow-step-suspended';
      payload: {
        id: string;
        status: WorkflowStepStatus;
        output?: Record<string, any>;
        payload?: Record<string, any>;
        resumePayload?: Record<string, any>;
        suspendPayload?: Record<string, any>;
      };
    })
  | (BaseChunkType & {
      type: 'workflow-step-waiting';
      payload: {
        id: string;
        payload: Record<string, any>;
        startedAt: number;
        status: WorkflowStepStatus;
      };
    })
  | (BaseChunkType & { type: 'workflow-step-output'; payload: StepOutputPayload })
  | (BaseChunkType & {
      type: 'workflow-step-progress';
      payload: {
        id: string;
        /** Number of iterations completed so far */
        completedCount: number;
        /** Total number of iterations */
        totalCount: number;
        /** Index of the iteration that just completed */
        currentIndex: number;
        /** Status of the iteration that just completed */
        iterationStatus: 'success' | 'failed' | 'suspended';
        /** Output of the iteration that just completed (if successful) */
        iterationOutput?: Record<string, any>;
      };
    })
  | (BaseChunkType & {
      type: 'workflow-step-result';
      payload: {
        id: string;
        stepCallId: string;
        status: WorkflowStepStatus;
        output?: Record<string, any>;
        payload?: Record<string, any>;
        resumePayload?: Record<string, any>;
        suspendPayload?: Record<string, any>;
        /** Tripwire data when step failed due to processor rejection */
        tripwire?: StepTripwireData;
      };
    });

/** Chunks emitted on a workflow run's `fullStream`, including `data-*` chunks from `writer.custom()`. */
export type WorkflowRunOutputChunk = WorkflowStreamEvent | (Omit<DataChunkType, 'data'> & { data: unknown });

// Strongly typed chunk type (currently only OUTPUT is strongly typed, tools use dynamic types)
export type TypedChunkType<OUTPUT = undefined> =
  | AgentChunkType<OUTPUT>
  | WorkflowStreamEvent
  | NetworkChunkType<OUTPUT>
  | UserMessagePendingChunk
  | UserMessageCancelledChunk
  | (DataChunkType & {
      from: never;
      runId: never;
      traceId?: never;
      metadata?: BaseChunkType['metadata'];
      payload: never;
    });

// Default ChunkType for backward compatibility using dynamic (any) tool types
export type ChunkType<OUTPUT = undefined> = TypedChunkType<OUTPUT>;
export type StreamChunkType<OUTPUT = undefined> = ChunkType<OUTPUT> | DataChunkType;

export interface LanguageModelV2StreamResult {
  stream: ReadableStream<LanguageModelV2StreamPart>;
  request: LLMStepResult['request'];
  response?: LLMStepResult['response'];
  rawResponse: LLMStepResult['response'] | Record<string, never>;
  warnings?: LLMStepResult['warnings'];
}

export type OnResult = (result: Omit<LanguageModelV2StreamResult, 'stream'>) => void | ChunkType | ChunkType[];
export type CreateStream = () => Promise<LanguageModelV2StreamResult>;

export type SourceChunk = BaseChunkType & { type: 'source'; payload: SourcePayload };
export type FileChunk = BaseChunkType & { type: 'file'; payload: FilePayload };
export type ReasoningFileChunk = BaseChunkType & { type: 'reasoning-file'; payload: ReasoningFilePayload };
export type CustomChunk = BaseChunkType & { type: 'custom'; payload: CustomPayload };
export type ToolCallChunk = BaseChunkType & { type: 'tool-call'; payload: ToolCallPayload };
export type ToolResultChunk = BaseChunkType & { type: 'tool-result'; payload: ToolResultPayload };
export type ToolOutputDeniedChunk = BaseChunkType & { type: 'tool-output-denied'; payload: ToolOutputDeniedPayload };
export type ReasoningChunk = BaseChunkType & { type: 'reasoning'; payload: ReasoningDeltaPayload };

export type PendingToolCall = {
  toolCallId: string;
  toolName: string;
  argsText: string;
  state: 'input-streaming' | 'input-available';
  providerExecuted?: boolean;
  providerMetadata?: ProviderMetadata;
  dynamic?: boolean;
};

export type ExecuteStreamModelManager<T> = (
  callback: (modelConfig: ModelManagerModelConfig, isLastModel: boolean) => Promise<T>,
) => Promise<T>;

export type ModelManagerModelConfig = {
  model: MastraLanguageModel;
  maxRetries: number;
  maxRetriesConfigured?: boolean;
  id: string;
  headers?: Record<string, string>;
  modelSettings?: ModelConfigModelSettings;
  providerOptions?: SharedProviderOptions;
};

/**
 * Extended usage type that includes raw provider data.
 * Extends LanguageModelV2Usage with additional fields for V3 compatibility.
 */
export type LanguageModelUsage = LanguageModelV2Usage & {
  reasoningTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreationInputTokens5m?: number;
  cacheCreationInputTokens1h?: number;
  /**
   * Raw usage data from the provider, preserved for advanced use cases.
   * For V3 models, contains the full nested structure:
   * { inputTokens: { total, noCache, cacheRead, cacheWrite }, outputTokens: { total, text, reasoning } }
   */
  raw?: unknown;
};

export type partialModel = {
  modelId?: string;
  provider?: string;
  version?: string;
};

export type MastraOnStepFinishCallback<OUTPUT = undefined> = (
  event: LLMStepResult<OUTPUT> & { model?: partialModel; runId?: string },
) => Promise<void> | void;

export type MastraOnFinishCallbackArgs<OUTPUT = undefined> = LLMStepResult<OUTPUT> & {
  /** Present when execution ends at a tool suspension boundary. */
  suspendReason?: 'tool-call-approval' | 'tool-call-suspended';
  toolCallId?: string;
  toolName?: string;
  error?: Error | string | { message: string; stack: string };
  object?: OUTPUT;
  /**
   * True when `object` is the configured `fallbackValue`, substituted because the model
   * output failed schema validation (or the separate structuring model failed) under
   * `errorStrategy: 'fallback'`.
   */
  usedFallbackValue?: boolean;
  steps: LLMStepResult<OUTPUT>[];
  totalUsage: LanguageModelUsage;
  model?: partialModel;
  runId?: string;
  /** Model messages the run added to the conversation (the response messages). */
  messages?: ModelMessage[];
  /**
   * @internal Cumulative usage already recorded by earlier suspended legs of this run, so the
   * MODEL_GENERATION span of a resumed leg records only its own share.
   */
  generationReportedUsage?: LanguageModelUsage;
  /**
   * @internal Provider metadata of each model step this leg of the run ran, so the
   * MODEL_GENERATION span of a suspended or resumed leg records only its own provider cost.
   * Absent when no earlier leg reported any step, so every step in `steps` belongs to this leg.
   */
  generationStepProviderMetadata?: (ProviderMetadata | undefined)[];
};

/**
 * Writer for emitting custom chunks from `onFinish` callbacks while the `finish`
 * chunk is being assembled. Chunks written through this writer are delivered to
 * stream consumers before the `finish` chunk.
 */
export type CustomChunkWriter = {
  custom: (
    data: { type: `data-${string}`; data: unknown; transient?: boolean },
    writerOptions?: { messageId?: string },
  ) => Promise<void> | void;
};

/** Context passed as the second argument to `MastraOnFinishCallback`. */
export type MastraOnFinishCallbackContext = {
  writer?: CustomChunkWriter;
  /**
   * Set when an output processor aborted the run from `processOutputResult`. The run-level
   * message save never happens in that case, so the agent removes any response messages the
   * run already saved (before a tool-approval suspension, or with `savePerStep`).
   */
  outputResultTripwire?: StepTripwireData;
};

export type MastraOnFinishCallback<OUTPUT = undefined> = (
  event: MastraOnFinishCallbackArgs<OUTPUT>,
  context?: MastraOnFinishCallbackContext,
) => Promise<void> | void;

/**
 * Creates a fresh transform for a Mastra model output stream.
 *
 * @experimental This API may change in a future release.
 */
export type MastraStreamTransform<OUTPUT = undefined> = () => TransformStream<ChunkType<OUTPUT>, ChunkType<OUTPUT>>;

/** @experimental This API may change in a future release. */
export type MastraStreamTransformOptions<OUTPUT = undefined> =
  | MastraStreamTransform<OUTPUT>
  | readonly MastraStreamTransform<OUTPUT>[];

export type MastraModelOutputOptions<OUTPUT = undefined> = {
  runId: string;
  logger?: IMastraLogger;
  toolCallStreaming?: boolean;
  onFinish?: MastraOnFinishCallback<OUTPUT>;
  onStepFinish?: MastraOnStepFinishCallback<OUTPUT>;
  includeRawChunks?: boolean;
  structuredOutput?: StructuredOutputOptions<OUTPUT>;
  outputProcessors?: OutputProcessorOrWorkflow[];
  isLLMExecutionStep?: boolean;
  /**
   * When true, force text/finishReason promise resolution at step-finish even
   * when `isLLMExecutionStep` is set.  Durable agents have a single
   * MastraModelOutput for the entire run that needs both per-chunk output
   * processor processing (isLLMExecutionStep) AND final promise resolution.
   */
  resolveFinalPromises?: boolean;
  /**
   * When true, `error` chunks and `finish` chunks with stepResult.reason
   * 'error' bypass the per-chunk output processor pass. These chunks describe a
   * single model call that the caller may still recover from via an error
   * processor retry or a fallback model, so the caller becomes responsible for
   * running output processors on the error once recovery has been ruled out.
   */
  deferErrorChunks?: boolean;
  /** Processor retries that led to this model call, passed to output stream processors as `retryCount`. */
  processorRetryCount?: number;
  returnScorerData?: boolean;
  /** Loads response messages the run pruned from its message list (kept there by id only) for scorer data. */
  loadStoredMessages?: StoredMessageLoader;
  processorStates?: Map<string, any>;
  /** The agent producing this output, passed to output processors as `agent`. */
  agent?: Agent<any, any, any, any>;
  requestContext?: RequestContext;
  /** @internal Runs before the total-deadline output pass saves the turn. Throwing or resolving `false` skips that pass. */
  beforeDeadlineSave?: () => Promise<boolean | void>;
  /** @internal Runs when an output processor trips during the total-deadline pass. */
  onDeadlineTripwire?: (turn: MessageList) => Promise<void>;
  /** @internal Wraps the output processors that run once the model is done. They also save the reply. */
  whileSavingReply?: <T>(save: () => Promise<T>) => Promise<T>;
  /** The run's abort signal, forwarded to output processors. */
  abortSignal?: AbortSignal;
  transportRef?: StreamTransportRef;
  /** Experimental transforms applied whenever `fullStream` is consumed. */
  experimentalTransform?: MastraStreamTransformOptions<OUTPUT>;
  /** @internal Signal exclusions for caller-facing streams, not internal fanout. */
  hideSignals?: boolean | AgentSignalType[];
} & Partial<ObservabilityContext>;

/**
 * Tripwire data attached to a step when a processor triggers a tripwire.
 * When a step has tripwire data, its text is excluded from the final output.
 */
export interface StepTripwireData {
  /** The tripwire reason */
  reason: string;
  /** Whether retry was requested */
  retry?: boolean;
  /** Additional metadata from the tripwire */
  metadata?: unknown;
  /** ID of the processor that triggered the tripwire */
  processorId?: string;
}

/**
 * Extended StepResult that includes tripwire data.
 * This extends the AI SDK's StepResult with our custom tripwire field.
 */
export type MastraStepResult<Tools extends ToolSet = ToolSet> = StepResult<Tools> & {
  /** Tripwire data if this step was rejected by a processor */
  tripwire?: StepTripwireData;
};

export type LLMStepResult<OUTPUT = undefined> = {
  stepType?: 'initial' | 'tool-result';
  toolCalls: ToolCallChunk[];
  pendingToolCalls?: PendingToolCall[];
  toolResults: ToolResultChunk[];
  dynamicToolCalls: ToolCallChunk[];
  dynamicToolResults: ToolResultChunk[];
  staticToolCalls: ToolCallChunk[];
  staticToolResults: ToolResultChunk[];
  files: FileChunk[];
  sources: SourceChunk[];
  text: string;
  reasoning: ReasoningChunk[];
  content: AIV5Type.StepResult<ToolSet>['content'];
  finishReason?: FinishReason | string;
  usage: LanguageModelUsage;
  warnings: LanguageModelV2CallWarning[];
  request: { body?: unknown };
  response: {
    headers?: Record<string, string>;
    messages?: StepResult<ToolSet>['response']['messages'];
    dbMessages?: MastraDBMessage[];
    uiMessages?: UIMessage<
      [OUTPUT] extends [undefined]
        ? undefined
        : {
            structuredOutput?: OUTPUT;
          } & Record<string, unknown>
    >[];
    id?: string;
    timestamp?: Date;
    modelId?: string;
    [key: string]: unknown;
  };
  reasoningText: string | undefined;
  providerMetadata: ProviderMetadata | undefined;
  /** Tripwire data if this step was rejected by a processor */
  tripwire?: StepTripwireData;
};
