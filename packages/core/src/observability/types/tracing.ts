/**
 * Tracing interfaces
 *
 * Span types, attributes, span lifecycle, and tracing-specific types.
 * For top-level observability infrastructure (instances, exporters, bridges, config),
 * see observability.ts.
 */
import { EntityType } from '@internal/core/storage';

import type { MessageListInput } from '../../agent/message-list/types';
import type { MastraError } from '../../error';
import type { Mastra } from '../../mastra';
import type { RequestContext } from '../../request-context';
import type {
  LanguageModelUsage,
  ProviderMetadata,
  StepStartPayload,
  StepFinishPayload,
  ChunkType,
  StepTripwireData,
} from '../../stream/types';
import type { WorkflowRunStatus, WorkflowStepStatus } from '../../workflows';
import type {
  CustomSamplerOptions,
  ObservabilityInstance,
  CorrelationContext,
  DefinitionSource,
  ScorerScoreSource,
  ScorerStepType,
  ScorerTargetScope,
} from './core';
import type { FeedbackInput } from './feedback';
import type { CostContext } from './metrics';
import type { SpanOutcomeFields, SpanTermination } from './outcome';
import type { ScoreInput } from './scores';

// ============================================================================
// Span Types
// ============================================================================

/**
 * AI-specific span types with their associated metadata
 */
export enum SpanType {
  /** Agent run - root span for agent processes */
  AGENT_RUN = 'agent_run',
  /** Scorer execution */
  SCORER_RUN = 'scorer_run',
  /** Classifier evaluation */
  CLASSIFIER_EVALUATION = 'classifier_evaluation',
  /** Individual scorer pipeline step */
  SCORER_STEP = 'scorer_step',
  /** Generic span for custom operations */
  GENERIC = 'generic',
  /** Model generation with model calls, token usage, prompts, completions */
  MODEL_GENERATION = 'model_generation',
  /** Single model execution step within a generation (one API call) */
  MODEL_STEP = 'model_step',
  /** Model provider call within a step - wraps only the inference, excluding processors and tool executions */
  MODEL_INFERENCE = 'model_inference',
  /** Individual model streaming chunk/event */
  MODEL_CHUNK = 'model_chunk',
  /** MCP (Model Context Protocol) tool execution */
  MCP_TOOL_CALL = 'mcp_tool_call',
  /** A request served by a Mastra MCPServer (the server side of an MCP edge) */
  MCP_SERVER_REQUEST = 'mcp_server_request',
  /** Input or Output Processor execution */
  PROCESSOR_RUN = 'processor_run',
  /** Function/tool execution with inputs, outputs, errors */
  TOOL_CALL = 'tool_call',
  /**
   * Client-side tool execution marker. The server creates this span
   * when the model emits a client tool call, injects its W3C carrier
   * into the outgoing tool-call chunk, then ends the span once tool
   * args are available. Child spans/logs from inside the client tool's
   * execute function flow back as OTLP/JSON via the ClientObservabilityProxy
   * interface in @mastra/observability and parent themselves under this
   * span via parentSpanId reference.
   */
  CLIENT_TOOL_CALL = 'client_tool_call',
  /**
   * Provider-executed (server-side) tool span. Reconstructed from
   * tool-call and tool-result stream chunks for tools the model
   * provider executes (e.g. Anthropic code execution, server-side
   * web search). Created on the tool-result chunk under the model
   * step that delivered it, with the start time backdated to the
   * tool-call chunk.
   */
  PROVIDER_TOOL_CALL = 'provider_tool_call',
  /** Workflow run - root span for workflow processes */
  WORKFLOW_RUN = 'workflow_run',
  /** Workflow step execution with step status, data flow */
  WORKFLOW_STEP = 'workflow_step',
  /** Workflow conditional execution with condition evaluation */
  WORKFLOW_CONDITIONAL = 'workflow_conditional',
  /** Individual condition evaluation within conditional */
  WORKFLOW_CONDITIONAL_EVAL = 'workflow_conditional_eval',
  /** Workflow parallel execution */
  WORKFLOW_PARALLEL = 'workflow_parallel',
  /** Workflow loop execution */
  WORKFLOW_LOOP = 'workflow_loop',
  /** Workflow sleep operation */
  WORKFLOW_SLEEP = 'workflow_sleep',
  /** Workflow wait for event operation */
  WORKFLOW_WAIT_EVENT = 'workflow_wait_event',
  /** Memory operation (recall, save, delete, update working memory) */
  MEMORY_OPERATION = 'memory_operation',
  /** Workspace action (filesystem, sandbox, search, skill, mount operations) */
  WORKSPACE_ACTION = 'workspace_action',
  /** RAG ingestion - root span for an ingestion pipeline run (load → chunk → extract → embed → upsert) */
  RAG_INGESTION = 'rag_ingestion',
  /** Embedding call (used by both RAG ingestion and query) */
  RAG_EMBEDDING = 'rag_embedding',
  /** Vector store I/O (query / upsert / delete / fetch) */
  RAG_VECTOR_OPERATION = 'rag_vector_operation',
  /** RAG-specific actions: chunk, extract_metadata, rerank */
  RAG_ACTION = 'rag_action',
  /** Graph operations (build / traverse) - not RAG-specific */
  GRAPH_ACTION = 'graph_action',
  /** Inline data mapping between pipeline stages (e.g. a tool's `toModelOutput` transform) */
  MAPPING = 'mapping',
  /** Dynamic agent skills resolver run */
  /**
   * @deprecated Use {@link SpanType.SKILL_ACTION} with `operation: 'resolve'`.
   * No longer emitted; retained so existing exporters and stored traces keep
   * resolving the value.
   */
  SKILL_RESOLUTION = 'skill_resolution',
  /** Any skill lifecycle operation: resolve, inject, activate, search, read */
  SKILL_ACTION = 'skill_action',
  /**
   * An agent state signal emitted onto the model context (point-in-time event,
   * not a duration).
   */
  AGENT_SIGNAL = 'agent_signal',
}

export { EntityType };

// ============================================================================
// Type-Specific Attributes Interfaces
// ============================================================================

/**
 * Base attributes that all spans can have
 */
export interface AIBaseAttributes {
  /**
   * Token usage rolled up from internal descendant spans whose own
   * MODEL_GENERATION spans are filtered from the exported trace (e.g.
   * Mastra-owned processors that run with `tracingPolicy.internal`).
   *
   * Accumulated on the closest exported ancestor at descendant-end time,
   * so cost / token attribution survives even when the descendant model
   * spans themselves are hidden. Token-usage metrics auto-extract from
   * this field on the ancestor when present.
   */
  internalUsage?: UsageStats;
}

/**
 * Agent Run attributes
 */
export interface AgentRunAttributes extends AIBaseAttributes {
  /** Conversation/thread/session identifier for multi-turn interactions */
  conversationId?: string;
  /** Agent Instructions **/
  instructions?: string;
  /** Agent Prompt **/
  prompt?: string;
  /** Available tools for this execution */
  availableTools?: string[];
  /** Maximum steps allowed */
  maxSteps?: number;
  /** The resolved agent version ID used for this execution */
  resolvedVersionId?: string;
  /**
   * Model the run was configured with, resolved at run preparation (call-time
   * override, then agent config). The first enabled candidate of a fallback list.
   * Never updated by later steps; see MODEL_STEP `model` for what each step ran.
   */
  model?: string;
  /** Provider of `model`, taken from the same model object */
  provider?: string;
  /** The agent signal that started this run, when the run input was a signal */
  signal?: {
    id: string;
    type: string;
    tagName?: string;
    attributes?: Record<string, string | number | boolean | null>;
  };
  /** Tripwire abort details when a processor triggered a tripwire */
  tripwireAbort?: {
    /** Abort reason */
    reason?: string;
    /** Processor that triggered the tripwire */
    processorId?: string;
    /** Whether retry was requested */
    retry?: boolean;
    /** Additional metadata */
    metadata?: unknown;
  };
  /**
   * When the run's model streamed its first chunk; copied from the first
   * MODEL_GENERATION of the agent's own loop. Absent when no chunk was streamed.
   */
  completionStartTime?: Date;
  /**
   * Milliseconds from the start of the MODEL_INFERENCE that streamed the run's first
   * chunk to that chunk; copied the same way as `completionStartTime`. Absent when no
   * chunk was streamed.
   */
  timeToFirstTokenMs?: number;
}

/**
 * Scorer Run attributes
 */
export interface ScorerRunAttributes extends AIBaseAttributes {
  scorerId?: string;
  scorerName?: string;
  scoreSource?: ScorerScoreSource;
  targetScope?: ScorerTargetScope;
  targetEntityType?: EntityType;
  scorerDefinition?: DefinitionSource;
}

/**
 * Classifier evaluation attributes
 */
export interface ClassifierEvaluationAttributes extends AIBaseAttributes {
  classifierId?: string;
  modelId?: string;
  provider?: string;
  questionCount?: number;
  questionTypes?: string[];
  maxRetries?: number;
  attemptCount?: number;
  retryCount?: number;
  durationMs?: number;
  usage?: UsageStats;
  errorType?: string;
}

/**
 * Scorer Step attributes
 */
export interface ScorerStepAttributes extends AIBaseAttributes {
  step?: string;
  stepType?: ScorerStepType;
  prompt?: string;
  judgeModel?: string;
}

/**
 * Detailed breakdown of input token usage by type.
 * Based on OpenInference semantic conventions.
 */
export interface InputTokenDetails {
  /** Regular text tokens (non-cached, non-audio, non-image) */
  text?: number;
  /** Tokens served from cache (cache hit/read) */
  cacheRead?: number;
  /** Tokens written to cache (cache creation - Anthropic only) */
  cacheWrite?: number;
  /** Tokens written to Anthropic's 5-minute ephemeral cache */
  cacheWrite5m?: number;
  /** Tokens written to Anthropic's 1-hour ephemeral cache */
  cacheWrite1h?: number;
  /** Audio input tokens */
  audio?: number;
  /** Image input tokens (includes PDF pages) */
  image?: number;
}

/**
 * Detailed breakdown of output token usage by type.
 * Based on OpenInference semantic conventions.
 */
export interface OutputTokenDetails {
  /** Regular text output tokens */
  text?: number;
  /** Reasoning/thinking tokens (o1, Claude thinking, Gemini thoughts) */
  reasoning?: number;
  /** Audio output tokens */
  audio?: number;
  /** Image output tokens (DALL-E, etc.) */
  image?: number;
}

/** Token usage statistics */
export interface UsageStats {
  /** Total input tokens (sum of all input details) */
  inputTokens?: number;
  /** Total output tokens (sum of all output details) */
  outputTokens?: number;
  /** Detailed breakdown of input token usage */
  inputDetails?: InputTokenDetails;
  /** Detailed breakdown of output token usage */
  outputDetails?: OutputTokenDetails;
}

/**
 * Serialized definition of one tool made available to the model, in the
 * provider-agnostic form sent on the wire. Attached to MODEL_GENERATION
 * spans so observability exporters can surface tool schemas (e.g. PostHog
 * `$ai_tools`, OpenInference `llm.tools.*`).
 */
export interface ModelToolDefinition {
  /** Tool type: 'function' for standard tools, or the provider tool type (e.g. 'provider-defined') */
  type: string;
  name: string;
  description?: string;
  /** JSON schema of the tool's input parameters (function tools) */
  parameters?: Record<string, unknown>;
  /** Provider tool id (e.g. 'anthropic.web_search_20250305') for provider-defined tools */
  id?: string;
}

/**
 * Model Generation attributes
 */
export interface ModelGenerationAttributes extends AIBaseAttributes {
  /** Model name (e.g., 'gpt-4', 'claude-3') */
  model?: string;
  /** Model provider (e.g., 'openai', 'anthropic') */
  provider?: string;
  /**
   * Definitions of the tools made available to the model for this generation,
   * captured once per generation. The definitions sent on each provider call
   * (after per-step changes) live on MODEL_INFERENCE spans as `tools`.
   */
  tools?: ModelToolDefinition[];
  /** Type of result/output this LLM call produced */
  resultType?: 'tool_selection' | 'response_generation' | 'reasoning' | 'planning' | 'title_generation';
  /** Token usage statistics */
  usage?: UsageStats;
  /** Whether one or more model steps omitted a primary token count */
  usageIncomplete?: boolean;
  /**
   * The service tier that every model call in this generation ran in, when it is not the standard one:
   * `fast` for Anthropic or OpenAI fast mode, or another tier OpenAI reports, such as `flex`. Tiers change the price.
   */
  serviceTier?: string;
  /** Estimated cost context, when provided directly by an SDK or provider */
  costContext?: CostContext;
  /** Model parameters */
  parameters?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    topK?: number;
    presencePenalty?: number;
    frequencyPenalty?: number;
    stopSequences?: string[];
    seed?: number;
    maxRetries?: number;
    abortSignal?: any;
    headers?: Record<string, string | undefined>;
  };
  /** Whether this was a streaming response */
  streaming?: boolean;
  /** Reason the generation finished */
  finishReason?: string;
  /**
   * When the first token/chunk of the completion was received.
   * Used to calculate time-to-first-token (TTFT) metrics.
   * Only applicable for streaming responses.
   */
  completionStartTime?: Date;
  /** Time to first token of the MODEL_INFERENCE that streamed the generation's first chunk. Absent when no chunk was streamed. */
  timeToFirstTokenMs?: number;
  /** Actual model used in the response (may differ from request model) */
  responseModel?: string;
  /** Unique identifier for the response */
  responseId?: string;
  /** Server address for the model endpoint */
  serverAddress?: string;
  /** Server port for the model endpoint */
  serverPort?: number;
}

/**
 * Model Step attributes - for a single model execution within a generation
 */
export interface ModelStepAttributes extends AIBaseAttributes {
  /** Index of this step in the generation (0, 1, 2, ...) */
  stepIndex?: number;
  /**
   * Model actually invoked for this step, after per-step overrides (input
   * processors, fallback). Recorded at invocation, so a failed provider call
   * still carries it. Absent when no model was invoked, e.g. a cached response.
   */
  model?: string;
  /** Provider of `model`, taken from the same model object */
  provider?: string;
  /** Token usage statistics */
  usage?: UsageStats;
  /** Reason this step finished (stop, tool-calls, length, etc.) */
  finishReason?: string;
  /** Should execution continue */
  isContinued?: boolean;
  /** Result warnings */
  warnings?: Record<string, any>;
  /** When the step's first inference streamed its first chunk. Absent when no chunk was streamed. */
  completionStartTime?: Date;
  /** Time to first token of the MODEL_INFERENCE that streamed the step's first chunk. Absent when no chunk was streamed. */
  timeToFirstTokenMs?: number;
}

/**
 * Model Inference attributes - for the provider call within a MODEL_STEP.
 *
 * Wraps only the model's inference (HTTP roundtrip / stream lifetime),
 * excluding input/output processors and tool executions. Use this span
 * to measure pure model latency.
 *
 * Fields are intentionally duplicated from ModelStepAttributes /
 * ModelGenerationAttributes so existing integrations that read those
 * attributes continue to work unchanged.
 */
export interface ModelInferenceAttributes extends AIBaseAttributes {
  /** Model name (e.g., 'gpt-4', 'claude-3') */
  model?: string;
  /** Model provider (e.g., 'openai', 'anthropic') */
  provider?: string;
  /** Index of the parent step in the generation (0, 1, 2, ...) */
  stepIndex?: number;
  /** Token usage statistics */
  usage?: UsageStats;
  /** Cost of this call, when the provider reports it */
  costContext?: CostContext;
  /** Reason this inference finished (stop, tool-calls, length, etc.) */
  finishReason?: string;
  /** Whether this was a streaming response */
  streaming?: boolean;
  /**
   * When the first token/chunk of the completion was received.
   * Used to calculate time-to-first-token (TTFT) metrics.
   * Only applicable for streaming responses.
   */
  completionStartTime?: Date;
  /** Milliseconds from this inference's start to its first streamed chunk. Absent when no chunk was streamed. */
  timeToFirstTokenMs?: number;
  /** Result warnings */
  warnings?: Record<string, any>;
  /** Actual model used in the response (may differ from request model) */
  responseModel?: string;
  /** Unique identifier for the response */
  responseId?: string;
  /** Model parameters sent on the request (temperature, maxOutputTokens, topP, etc.) */
  parameters?: Record<string, unknown>;
  /** Provider-specific options forwarded on the request */
  providerOptions?: Record<string, unknown>;
  /** Names of tools made available to the model on this inference call */
  availableTools?: string[];
  /**
   * Definitions of the tools sent to the provider on this inference call
   * (name, description, JSON-schema parameters), after per-step changes from
   * processors, `prepareStep`, `activeTools`, and `toolChoice`.
   */
  tools?: ModelToolDefinition[];
  /**
   * How the model was instructed to choose tools: 'auto', 'none', 'required',
   * or a specific tool selection. Distinguishes "model could have called a
   * tool but didn't" from "model was blocked/forced".
   */
  toolChoice?: 'auto' | 'none' | 'required' | { type: 'tool'; toolName: string };
  /**
   * Requested response format. Distinguishes plain text generation from
   * structured-output (JSON / JSON schema) runs.
   */
  responseFormat?: 'text' | 'json' | 'json_schema' | { type: string; name?: string };
}

/**
 * Model Chunk attributes - for individual streaming chunks/events
 */
export interface ModelChunkAttributes extends AIBaseAttributes {
  /** Type of chunk (text-delta, reasoning-delta, tool-call, etc.) */
  chunkType?: string;
  /** Sequence number of this chunk in the stream */
  sequenceNumber?: number;
}

/**
 * Tool Call attributes
 */
export interface ToolCallAttributes extends AIBaseAttributes {
  toolType?: string;
  toolDescription?: string;
  toolCallId?: string;
  success?: boolean;
  /** True when a dataset experiment tool mock intercepted the call (served, mismatched, exhausted or denied) and the tool never ran */
  mocked?: boolean;
}

/**
 * Client Tool Call attributes.
 *
 * CLIENT_TOOL_CALL is a server-side marker span for a tool call that
 * will execute in the client SDK. It is created early so its W3C
 * carrier can be sent to the client, then ended once tool args are
 * available. Richer telemetry from inside the client tool's execute
 * function (child spans, logs) is forwarded back via the
 * ClientObservabilityProxy interface in @mastra/observability and
 * parented under this span via parentSpanId reference.
 */
export interface ClientToolCallAttributes extends AIBaseAttributes {
  /** Tool category, e.g. 'tool', 'function' */
  toolType?: string;
  /** Tool description from createTool */
  toolDescription?: string;
  /** Optional environment hint reported by the client (browser, node, deno, etc.) */
  clientEnvironment?: string;
}

/**
 * Provider Tool Call attributes.
 *
 * PROVIDER_TOOL_CALL is a synthetic span reconstructed from stream
 * chunks for tools executed by the model provider (e.g. Anthropic
 * code execution, server-side web search). The span is opened on
 * the tool-call chunk and closed on the paired tool-result chunk.
 */
export interface ProviderToolCallAttributes extends AIBaseAttributes {
  /** Tool category: 'provider-tool' */
  toolType?: string;
  /** Tool description from tool definition */
  toolDescription?: string;
  /** Provider tool call ID (e.g. 'srvtoolu_...') */
  toolCallId?: string;
  /** Whether the provider reported success or error */
  success?: boolean;
}

/**
 * MCP Tool Call attributes
 */
export interface MCPToolCallAttributes extends AIBaseAttributes {
  /** Tool category, e.g. 'tool', 'function' */
  toolType?: string;
  /** MCP server identifier */
  mcpServer: string;
  /** MCP server version */
  serverVersion?: string;
  /** Tool description */
  toolDescription?: string;
  toolCallId?: string;
  /** Whether tool execution was successful */
  success?: boolean;
}

/**
 * MCP Server Request attributes
 */
export interface MCPServerRequestAttributes extends AIBaseAttributes {
  /** MCP method served, e.g. 'tools/call', 'resources/list', 'prompts/get' */
  mcpMethod: string;
  /** Name or URI of the tool, prompt, or resource requested. Absent on list-style calls. */
  targetName?: string;
  /** Configured MCPServer name */
  mcpServer: string;
  /** Configured MCPServer version */
  serverVersion?: string;
  /** Negotiated MCP protocol revision for this request */
  mcpProtocolVersion?: string;
  /** Client implementation name, when the client reported one */
  clientName?: string;
  /** Client implementation version, when the client reported one */
  clientVersion?: string;
  /** W3C `traceparent` the caller sent, when it parses */
  callerTraceparent?: string;
  /** W3C `tracestate` the caller sent with a valid `traceparent`, capped at 512 characters */
  callerTracestate?: string;
}

/**
 * Mapping attributes — for inline data transforms between pipeline stages
 * (e.g. a tool's `toModelOutput` reshaping the tool result before the model sees it).
 */
export interface MappingAttributes extends AIBaseAttributes {
  /** Identifier of the mapping (e.g. `toModelOutput`) so UIs can group related mappings */
  mappingType?: string;
  /** Associated tool call id when the mapping operates on a tool result */
  toolCallId?: string;
}

/**
 * Skill resolution attributes.
 *
 * Emitted from two places, distinguished by `phase`:
 *  - `'resolver'` — a dynamic agent skills resolver run (`skills` configured as
 *    a function), spanning the resolver call itself.
 *  - `'injection'` — the skills processor injecting the catalog into the system
 *    message. This fires for static skills too, so a misconfigured skills path
 *    surfaces as `skillCount: 0` instead of producing no skill span at all.
 *
 * Extends `ProcessorPipelineAttributes` because the injection phase is emitted
 * by a processor and must still carry the runner's pipeline facts.
 */
/** @deprecated Use {@link SkillActionAttributes}. */
export interface SkillResolutionAttributes extends AIBaseAttributes, ProcessorPipelineAttributes {
  /** Agent whose skills resolver ran */
  agentId?: string;
  /** Number of skills resolved (resolver) or advertised to the model (injection) */
  skillCount?: number;
  /** Which half of skill resolution this span covers */
  phase?: 'resolver' | 'injection';
  /** Format the catalog was rendered in (injection only) */
  skillFormat?: string;
}

/**
 * Skill action attributes — one span type for the whole skill lifecycle,
 * discriminated by `operation`, mirroring how `WORKSPACE_ACTION` covers
 * filesystem/sandbox/search under one type.
 *
 * The agent-internal half:
 *  - `'resolve'` — a dynamic skills resolver run (`skills` configured as a function).
 *  - `'inject'`  — the skills processor advertising the catalog in the system
 *    message. Emitted for static skills too, so a skills path that resolves to
 *    nothing surfaces as `skillCount: 0` rather than producing no span at all.
 *
 * The model-initiated half, emitted by the skill tools:
 *  - `'activate'` | `'search'` | `'read'`
 *
 * Extends `ProcessorPipelineAttributes` because the `inject` operation is
 * emitted by a processor and must still carry the runner's pipeline facts.
 */
export interface SkillActionAttributes extends AIBaseAttributes, ProcessorPipelineAttributes {
  /** Which skill lifecycle operation this span covers */
  operation: 'resolve' | 'inject' | 'activate' | 'search' | 'read';
  /** Agent the skills belong to */
  agentId?: string;
  /** Number of skills resolved (resolve) or advertised to the model (inject) */
  skillCount?: number;
  /** Format the catalog was rendered in (inject only) */
  skillFormat?: string;
  /** Configured catalog-injection option; `false` means no catalog was rendered (inject only) */
  injectCatalog?: boolean;
  /** Skill the operation targeted (activate / read) */
  skillName?: string;
  /** Whether the operation succeeded */
  success?: boolean;
}

/**
 * Pipeline phase a processor span is created for. One value per site where a
 * processor executor creates a span, so a processor that runs in more than one
 * phase can name, describe and narrow each of them separately.
 *
 * Re-exported from `@mastra/core/processors` as `ProcessorSpanPhase`; it lives
 * here because `ProcessorPipelineAttributes` records it and observability types
 * cannot import from `processors`.
 */
export type ProcessorSpanPhase =
  | 'input'
  | 'inputStep'
  | 'llmRequest'
  | 'llmResponse'
  | 'output'
  | 'outputStep'
  | 'toolResult'
  | 'requestError';

/**
 * Phase recorded on a processor span, and the discriminant its payloads narrow
 * on.
 *
 * Finer-grained than `ProcessorSpanPhase`, which collapses the two output hooks
 * into one `'output'` because a processor naming its span does not care which
 * ran. A reader does: `outputStream` records chunk counts and accumulated text,
 * `outputResult` records messages and a summarized result. One value for both
 * would leave the payload ambiguous, which is the whole reason this attribute
 * exists.
 */
export type ProcessorSpanPayloadPhase = Exclude<ProcessorSpanPhase, 'output'> | 'outputStream' | 'outputResult';

/**
 * Attributes recorded for every processor the processor runner executes,
 * independent of the span type that processor declares.
 *
 * A processor may opt out of the default `PROCESSOR_RUN` span type (see
 * `Processor.spanType`) so its span is labelled with the Mastra subsystem it
 * belongs to — e.g. the skills processor emits `SKILL_ACTION` rather than
 * an anonymous processor span. The runner still records the pipeline facts
 * below on that span, so retyping never loses the mutation log or the
 * processor's position in the chain. Any attributes interface reachable from a
 * declared `spanType` must therefore extend this.
 */
export interface ProcessorPipelineAttributes {
  /** Processor executor type (workflow or legacy) */
  processorExecutor?: 'workflow' | 'legacy';
  /** Processor index in the agent */
  processorIndex?: number;
  /**
   * Pipeline phase the span was created for. The discriminant a reader narrows
   * a processor span's payloads on: `entityType` cannot serve, because
   * `llmRequest`/`llmResponse` share `INPUT_PROCESSOR` and
   * `outputStep`/`requestError` share `OUTPUT_STEP_PROCESSOR`.
   *
   * Absent on spans recorded before this attribute existed, which is why the
   * typed payload views fall back to the untyped shape rather than assuming a
   * phase.
   */
  processorPhase?: ProcessorSpanPayloadPhase;
  /**
   * Milliseconds spent inside `processOutputStream`, summed across every
   * chunk of the stream. Only set on output stream processor spans. The
   * span's own duration covers its step, from the first chunk to the step's
   * end with model latency and tool calls included, so this is what separates
   * a slow processor from the rest of the step.
   */
  hookDurationMs?: number;
  /** MessageList mutations performed by this processor */
  messageListMutations?: Array<{
    type: 'add' | 'addSystem' | 'removeByIds' | 'clear';
    source?: string;
    count?: number;
    ids?: string[];
    text?: string;
    tag?: string;
    message?: any;
  }>;
  /** Tripwire abort details when a processor triggered a tripwire */
  tripwireAbort?: {
    /** Abort reason */
    reason?: string;
    /** Whether retry was requested */
    retry?: boolean;
    /** Additional metadata */
    metadata?: unknown;
  };
}

/**
 * Processor attributes — the default span type for a processor that does not
 * declare one of its own.
 */
export interface ProcessorRunAttributes extends AIBaseAttributes, ProcessorPipelineAttributes {}

/**
 * Agent signal attributes — one emission on a processor's state-signal lane.
 *
 * Recorded as an **event** span: a signal is a point-in-time fact about what
 * entered the model's context, not a unit of work with a duration. The work of
 * computing it is already timed by the enclosing processor span.
 *
 * Emitted only when a signal is actually produced. A step where the lane
 * computed no change records nothing, so an unchanged turn stays silent.
 */
export interface AgentSignalAttributes extends AIBaseAttributes {
  /** State lane this signal belongs to (`stateId`), e.g. 'tasks', 'goal', 'browser' */
  stateId?: string;
  /** Whether this emission replaced the state or carried only the change since the last snapshot */
  mode?: 'snapshot' | 'delta';
  /** Tag the signal is wrapped in for the model, e.g. 'current-task-list' */
  tagName?: string;
  /** Processor that produced the signal */
  processorId?: string;
}

/**
 * Workflow Run attributes
 */
export interface WorkflowRunAttributes extends AIBaseAttributes {
  /** Workflow status */
  status?: WorkflowRunStatus;
}

/**
 * Workflow Step attributes
 */
export interface WorkflowStepAttributes extends AIBaseAttributes {
  /** Step status */
  status?: WorkflowStepStatus;
  /** Authored graph entry description */
  entryDescription?: string;
  /** Authored graph entry metadata */
  entryMetadata?: Record<string, any>;
}

/**
 * Workflow Conditional attributes
 */
export interface WorkflowConditionalAttributes extends AIBaseAttributes {
  /** Number of conditions evaluated */
  conditionCount: number;
  /** Which condition indexes evaluated to true */
  truthyIndexes?: number[];
  /** Which steps will be executed */
  selectedSteps?: string[];
  /** Authored graph entry id for this control-flow operation */
  entryId?: string;
  /** Authored graph entry description */
  entryDescription?: string;
  /** Authored graph entry metadata */
  entryMetadata?: Record<string, any>;
}

/**
 * Workflow Conditional Evaluation attributes
 */
export interface WorkflowConditionalEvalAttributes extends AIBaseAttributes {
  /** Index of this condition in the conditional */
  conditionIndex: number;
  /** Result of condition evaluation */
  result?: boolean;
}

/**
 * Workflow Parallel attributes
 */
export interface WorkflowParallelAttributes extends AIBaseAttributes {
  /** Number of parallel branches */
  branchCount: number;
  /** Step IDs being executed in parallel */
  parallelSteps?: string[];
  /** Authored graph entry id for this control-flow operation */
  entryId?: string;
  /** Authored graph entry description */
  entryDescription?: string;
  /** Authored graph entry metadata */
  entryMetadata?: Record<string, any>;
}

/**
 * Workflow Loop attributes
 */
export interface WorkflowLoopAttributes extends AIBaseAttributes {
  /** Type of loop (foreach, dowhile, dountil) */
  loopType?: 'foreach' | 'dowhile' | 'dountil';
  /** Current iteration number (for individual iterations) */
  iteration?: number;
  /** Total iterations (if known) */
  totalIterations?: number;
  /** Number of steps to run concurrently in foreach loop */
  concurrency?: number;
  /** Authored graph entry id for this control-flow operation */
  entryId?: string;
  /** Authored graph entry description */
  entryDescription?: string;
  /** Authored graph entry metadata */
  entryMetadata?: Record<string, any>;
}

/**
 * Workflow Sleep attributes
 */
export interface WorkflowSleepAttributes extends AIBaseAttributes {
  /** Sleep duration in milliseconds */
  durationMs?: number;
  /** Sleep until date */
  untilDate?: Date;
  /** Sleep type */
  sleepType?: 'fixed' | 'dynamic';
  /** Authored graph entry id for this sleep operation */
  entryId?: string;
  /** Authored graph entry description */
  entryDescription?: string;
  /** Authored graph entry metadata */
  entryMetadata?: Record<string, any>;
}

/**
 * Workflow Wait Event attributes
 */
export interface WorkflowWaitEventAttributes extends AIBaseAttributes {
  /** Event name being waited for */
  eventName?: string;
  /** Timeout in milliseconds */
  timeoutMs?: number;
  /** Whether event was received or timed out */
  eventReceived?: boolean;
  /** Wait duration in milliseconds */
  waitDurationMs?: number;
}

/**
 * Memory operation attributes
 */
export interface MemoryOperationAttributes extends AIBaseAttributes, ProcessorPipelineAttributes {
  /**
   * Which memory operation this span covers.
   *
   * `observe` and `reflect` are the observational-memory model passes; the rest
   * are the read/write operations on stored memory.
   */
  operationType?: 'recall' | 'save' | 'delete' | 'update' | 'observe' | 'reflect';
  messageCount?: number;
  embeddingTokens?: number;
  semanticRecallEnabled?: boolean;
  vectorResultCount?: number;
  workingMemoryEnabled?: boolean;
  lastMessages?: number | false;
  /** Tokens fed to the observational-memory pass (observe / reflect) */
  inputTokens?: number;
  /** Model the observational-memory pass selected, or '(dynamic-model)' when resolved per call */
  selectedModel?: string;
  /** Whether an `observe` pass ran across multiple threads */
  multiThread?: boolean;
}

/**
 * Workspace Action attributes — metadata about the span context.
 * Operation-specific inputs/outputs are recorded via span input/output,
 * not as attributes.
 */
export interface WorkspaceActionAttributes extends AIBaseAttributes, ProcessorPipelineAttributes {
  /** Workspace identifier */
  workspaceId?: string;
  /** Human-readable workspace name */
  workspaceName?: string;
  /** Action category */
  category: 'filesystem' | 'sandbox' | 'search' | 'skill' | 'mount' | 'computer';
  /** Sandbox provider name (e.g. 'e2b', 'docker', 'local') */
  sandboxProvider?: string;
  /** Filesystem provider name (e.g. 'local', 'agentfs', 's3') */
  filesystemProvider?: string;
  /** Whether the operation succeeded */
  success?: boolean;
}

/**
 * RAG Ingestion attributes (root span for an ingestion pipeline run).
 *
 * Attributes are stable, low-cardinality dimensions describing the run.
 * Per-run results (final chunk count, etc.) belong on the span's `output`.
 *
 * Note: token usage / cost lives ONLY on `RAG_EMBEDDING` child spans.
 * Aggregating at the root would double-count when an exporter sums child
 * spans. Mirrors how `AGENT_RUN` does not carry aggregated `MODEL_GENERATION`
 * usage.
 */
export interface RagIngestionAttributes extends AIBaseAttributes {
  /** User-supplied pipeline name */
  pipelineName?: string;
  /** Number of source documents being ingested */
  sourceCount?: number;
  /** Vector store name */
  vectorStore?: string;
  /** Index/collection name being written to */
  indexName?: string;
  /** Embedding model id */
  embeddingModel?: string;
  /** Embedding model provider */
  embeddingProvider?: string;
}

/**
 * RAG Embedding attributes (single embed call, batch).
 *
 * The texts being embedded belong on the span's `input`. Returned vectors
 * are summarized via `output` (count + dims) rather than dumped wholesale.
 * Token usage uses the same `UsageStats` shape as `MODEL_GENERATION` so
 * cost-extraction pipelines work uniformly across LLM and embedding spans.
 */
export interface RagEmbeddingAttributes extends AIBaseAttributes {
  /** Embedding model id */
  model?: string;
  /** Embedding model provider */
  provider?: string;
  /** Embedding vector dimensions */
  dimensions?: number;
  /** Number of inputs in this batch (cardinality of the input array) */
  inputCount?: number;
  /** Whether this embed call is part of ingestion or query */
  mode?: 'ingest' | 'query';
  /** Token usage for this embed call. Drives cost metrics. */
  usage?: UsageStats;
}

/**
 * RAG Vector Operation attributes (vector store I/O).
 *
 * Query vectors / filters belong on `input`. Result counts belong on
 * `output`.
 */
export interface RagVectorOperationAttributes extends AIBaseAttributes {
  /** Vector store operation kind */
  operation: 'query' | 'upsert' | 'delete' | 'fetch';
  /** Vector store name */
  store?: string;
  /** Index/collection name */
  indexName?: string;
  /** Top-K parameter (query) */
  topK?: number;
  /** Vector dimensions */
  dimensions?: number;
}

/**
 * RAG Action attributes - chunk / extract_metadata / rerank.
 *
 * Per-call result counts (chunk count, etc.) belong on `output`.
 */
export interface RagChunkAction extends AIBaseAttributes {
  /** RAG action kind */
  action: 'chunk';
  /** Chunking strategy / transformer name */
  strategy?: string;
  chunkSize?: number;
  chunkOverlap?: number;
}

export interface RagExtractMetadataAction extends AIBaseAttributes {
  /** RAG action kind */
  action: 'extract_metadata';
  /** Metadata extractor name */
  extractor?: string;
  model?: string;
  provider?: string;
}

export interface RagRerankAction extends AIBaseAttributes {
  /** RAG action kind */
  action: 'rerank';
  /** Number of candidates fed into rerank (input array length) */
  candidateCount?: number;
  /** Configured top-N to keep after reranking */
  topN?: number;
  /** Scorer/provider name */
  scorer?: string;
}

export type RagActionAttributes = RagChunkAction | RagExtractMetadataAction | RagRerankAction;

/**
 * Graph Action attributes - non-RAG, used for any graph operation.
 *
 * Per-call traversal results (visited count, returned count) belong on
 * `output`. `nodeCount` / `edgeCount` describe the graph itself.
 */
export interface GraphActionAttributes extends AIBaseAttributes {
  /** Graph action kind */
  action: 'build' | 'traverse' | 'update' | 'prune';
  /** Number of nodes in the graph */
  nodeCount?: number;
  /** Number of edges in the graph */
  edgeCount?: number;
  /** Threshold parameter (build) */
  threshold?: number;
  /** Number of starting nodes (traverse) */
  startNodes?: number;
  /** Maximum traversal depth */
  maxDepth?: number;
}

/**
 * AI-specific span types mapped to their attributes
 */
export interface SpanTypeMap {
  [SpanType.AGENT_RUN]: AgentRunAttributes;
  [SpanType.SCORER_RUN]: ScorerRunAttributes;
  [SpanType.CLASSIFIER_EVALUATION]: ClassifierEvaluationAttributes;
  [SpanType.SCORER_STEP]: ScorerStepAttributes;
  [SpanType.WORKFLOW_RUN]: WorkflowRunAttributes;
  [SpanType.MODEL_GENERATION]: ModelGenerationAttributes;
  [SpanType.MODEL_STEP]: ModelStepAttributes;
  [SpanType.MODEL_INFERENCE]: ModelInferenceAttributes;
  [SpanType.MODEL_CHUNK]: ModelChunkAttributes;
  [SpanType.TOOL_CALL]: ToolCallAttributes;
  [SpanType.CLIENT_TOOL_CALL]: ClientToolCallAttributes;
  [SpanType.PROVIDER_TOOL_CALL]: ProviderToolCallAttributes;
  [SpanType.MCP_TOOL_CALL]: MCPToolCallAttributes;
  [SpanType.MCP_SERVER_REQUEST]: MCPServerRequestAttributes;
  [SpanType.PROCESSOR_RUN]: ProcessorRunAttributes;
  [SpanType.WORKFLOW_STEP]: WorkflowStepAttributes;
  [SpanType.WORKFLOW_CONDITIONAL]: WorkflowConditionalAttributes;
  [SpanType.WORKFLOW_CONDITIONAL_EVAL]: WorkflowConditionalEvalAttributes;
  [SpanType.WORKFLOW_PARALLEL]: WorkflowParallelAttributes;
  [SpanType.WORKFLOW_LOOP]: WorkflowLoopAttributes;
  [SpanType.WORKFLOW_SLEEP]: WorkflowSleepAttributes;
  [SpanType.WORKFLOW_WAIT_EVENT]: WorkflowWaitEventAttributes;
  [SpanType.WORKSPACE_ACTION]: WorkspaceActionAttributes;
  [SpanType.GENERIC]: AIBaseAttributes;
  [SpanType.MEMORY_OPERATION]: MemoryOperationAttributes;
  [SpanType.RAG_INGESTION]: RagIngestionAttributes;
  [SpanType.RAG_EMBEDDING]: RagEmbeddingAttributes;
  [SpanType.RAG_VECTOR_OPERATION]: RagVectorOperationAttributes;
  [SpanType.RAG_ACTION]: RagActionAttributes;
  [SpanType.GRAPH_ACTION]: GraphActionAttributes;
  [SpanType.MAPPING]: MappingAttributes;
  [SpanType.SKILL_RESOLUTION]: SkillResolutionAttributes;
  [SpanType.SKILL_ACTION]: SkillActionAttributes;
  [SpanType.AGENT_SIGNAL]: AgentSignalAttributes;
}

/**
 * Union type for cases that need to handle any span type
 */
export type AnySpanAttributes = SpanTypeMap[keyof SpanTypeMap];

// ============================================================================
// Span Input & Output Payloads
// ============================================================================

/**
 * Output recorded on `AGENT_RUN`, `MODEL_GENERATION` and `MODEL_STEP` spans
 * when the run stops before the span's own result exists: a durable run
 * suspended, the caller aborted, or the process running a durable run stopped
 * and the run was recovered elsewhere.
 */
export interface InterruptedSpanOutput {
  status: 'suspended' | 'aborted' | 'interrupted';
  /** Why the run stopped */
  reason?: string;
  /** Tool that suspended the run */
  toolName?: string;
  /** Tool call that suspended the run */
  toolCallId?: string;
}

/**
 * Input recorded on a resumed `AGENT_RUN` span: the resume data the caller
 * passed, plus the suspended tool's identity when it is known.
 */
export interface AgentRunResumeInput {
  /** Resume data, kept nested when it names a different tool than the suspended one */
  resumeData?: unknown;
  /** Tool the run resumes into */
  toolName?: string;
  /** Tool call the run resumes into */
  toolCallId?: string;
  [key: string]: unknown;
}

/**
 * Input recorded on `AGENT_RUN` spans: the messages the caller passed for a
 * fresh run, or the resume data for a resumed run.
 */
export type AgentRunInput = MessageListInput | { messages: MessageListInput } | AgentRunResumeInput;

/** Output recorded on an `AGENT_RUN` span when the run finishes. */
export interface AgentRunResult {
  /** Final response text */
  text?: string;
  /** Final structured output */
  object?: unknown;
  /** Generated files */
  files?: unknown[];
  /** Tripwire that aborted the run */
  tripwire?: StepTripwireData;
}

/** Output recorded on `AGENT_RUN` spans. */
export type AgentRunOutput = AgentRunResult | InterruptedSpanOutput;

/**
 * Input recorded on `MODEL_GENERATION` spans.
 *
 * Mastra's own loop records the normalized model messages, system messages
 * first. SDK agents (`@mastra/claude`, `@mastra/openai`, ...) record the raw
 * messages the caller passed, so `messages` keeps the full `MessageListInput`
 * shape rather than a single message format.
 */
export interface ModelGenerationInput {
  /** Messages sent to the model */
  messages: MessageListInput;
  /** Output schema, when structured output was requested */
  schema?: unknown;
}

/**
 * Output recorded on a `MODEL_GENERATION` span when the generation finishes.
 * Every field is optional: a durable run records only `text`.
 */
export interface ModelGenerationResult {
  /** Generated text */
  text?: string;
  /** Generated structured output */
  object?: unknown;
  /** Reasoning details */
  reasoning?: unknown;
  /** Reasoning as plain text */
  reasoningText?: string;
  /** Generated files */
  files?: unknown[];
  /** Sources the model cited */
  sources?: unknown[];
  /** Tool calls the model requested */
  toolCalls?: unknown[];
  /** Provider warnings */
  warnings?: unknown[];
}

/** Output recorded on `MODEL_GENERATION` spans. */
export type ModelGenerationOutput = ModelGenerationResult | InterruptedSpanOutput;

/** One message in the shallow conversation preview a model step records. */
export interface ModelStepMessage {
  /** Message role (e.g., 'system', 'user', 'assistant', 'tool') */
  role: string;
  /** Message text, with non-text parts summarized */
  content: string;
}

/**
 * Input recorded on `MODEL_STEP` and `MODEL_INFERENCE` spans: a shallow
 * preview of what the step sent to the model. A normalized message list when
 * the step carries messages; otherwise a summary of the request body, or the
 * raw request when it cannot be summarized.
 */
export type ModelStepInput = ModelStepMessage[] | Record<string, unknown> | string;

/**
 * Output recorded on `MODEL_STEP` and `MODEL_INFERENCE` spans when the step
 * finishes: the step result without `usage`, which lives on the attributes.
 */
export interface ModelStepResult {
  /** Text generated in this step */
  text?: string;
  /** Tool calls the model requested in this step */
  toolCalls?: unknown[];
  /** Reasoning text the model generated, on `MODEL_INFERENCE` spans */
  reasoningText?: string;
  /** Results of provider-executed tools the model returned, on `MODEL_INFERENCE` spans */
  toolResults?: unknown[];
  /** Accumulated step results, when the loop reports them */
  steps?: unknown[];
  /** Structured output generated in this step */
  object?: unknown;
}

/** Output recorded on `MODEL_STEP` spans. `MODEL_INFERENCE` spans record a `ModelStepResult` only. */
export type ModelStepOutput = ModelStepResult | InterruptedSpanOutput;

/** Model a processor saw or swapped in, summarized to the fields worth tracing. */
export interface ProcessorModelSummary {
  modelId?: string;
  provider?: string;
  specificationVersion?: string;
}

/** A tool as a processor span records it. */
export interface ProcessorToolSummary {
  id: string;
  name: string;
  description?: string;
}

/** A tool named in `activeTools`, resolved against the tool registry where possible. */
export interface ProcessorActiveToolSummary {
  id: string;
  name: string;
}

/** The step's tool choice as a processor span records it. */
export interface ProcessorToolChoiceSummary {
  type: string;
  tool?: ProcessorActiveToolSummary;
}

/**
 * Messages and system messages a processor changed. Both executors omit a key
 * when the processor left it untouched, so an absent key means "unchanged"
 * rather than "empty" — the diff is the point, not the full list again.
 */
export interface ProcessorMessageChanges {
  messages?: unknown[];
  systemMessages?: unknown[];
  /**
   * The system messages the processor received, recorded only alongside a changed
   * `systemMessages` so readers can diff the prompt: the span input carries a summary.
   */
  previousSystemMessages?: unknown[];
}

/**
 * The conversation a processor span saw, summarized instead of repeated.
 *
 * Processor spans run per processor per phase, so one run opens many of them.
 * Recording the full message list on each multiplied a conversation by that
 * count, which is what made default traces tens of megabytes. The conversation
 * is still recorded once on the span the processor sits under (the model step or
 * agent run); a processor span only needs to say what it saw and what the newest
 * turn was. Every field is bounded, so a processor span's payload stays roughly
 * constant as a conversation grows.
 */
export interface ProcessorMessageSummary {
  /** How many messages the processor saw. */
  count: number;
  /** Distinct roles in the list, in first-seen order, capped. */
  roles: string[];
  /** Bounded text preview of the most recent non-system message. */
  latest?: string;
  /** How many system messages the processor saw, when the phase records them. */
  systemCount?: number;
  /** Bounded text preview of the most recent system message. */
  latestSystem?: string;
}

/**
 * Raw conversation fields processor spans recorded before they summarized it.
 * Present only on spans stored by older versions; readers keep them so those
 * traces still render.
 */
type ProcessorLegacyMessages = {
  /** @deprecated Recorded before processor spans summarized the conversation; present only on older stored spans. Read `messageSummary`. */
  messages?: unknown[];
  /** @deprecated Recorded before processor spans summarized the conversation; present only on older stored spans. Read `messageSummary`. */
  systemMessages?: unknown[];
};

/** The model-call configuration an `inputStep` processor saw. */
interface ProcessorStepConfig {
  model?: ProcessorModelSummary;
  tools?: ProcessorToolSummary[];
  toolChoice?: ProcessorToolChoiceSummary;
  activeTools?: ProcessorActiveToolSummary[];
}

/**
 * `input` payload a processor span records, per phase.
 *
 * Every member is what the executors actually write today; a field either
 * executor omits conditionally is optional here. `llmRequest`, `llmResponse`
 * and `requestError` come from the legacy runner only — the processor workflow
 * has no step for them.
 */
export interface ProcessorRunInputByPhase {
  input: { messageSummary?: ProcessorMessageSummary; retryCount?: number } & ProcessorLegacyMessages;
  inputStep: {
    messageSummary?: ProcessorMessageSummary;
    stepNumber?: number;
    messageId?: string;
    retryCount?: number;
  } & ProcessorStepConfig &
    ProcessorLegacyMessages;
  outputStream: { totalChunks: number; accumulatedText?: string };
  outputResult: {
    messageSummary?: ProcessorMessageSummary;
    result?: Record<string, unknown>;
    retryCount?: number;
  } & ProcessorLegacyMessages;
  outputStep: {
    messageSummary?: ProcessorMessageSummary;
    stepNumber?: number;
    finishReason?: string;
    text?: string;
    toolCalls?: unknown[];
    retryCount?: number;
  } & ProcessorLegacyMessages;
  toolResult: {
    stepNumber?: number;
    toolName?: string;
    toolCallId?: string;
    providerExecuted?: boolean;
    retryCount?: number;
  };
  llmRequest: {
    /** The provider-format prompt the processor saw, summarized. */
    promptSummary?: ProcessorMessageSummary;
    /** @deprecated Recorded before processor spans summarized the conversation; present only on older stored spans. Read `promptSummary`. */
    prompt?: unknown;
    stepNumber?: number;
    retryCount?: number;
  };
  llmResponse: { stepNumber?: number; retryCount?: number; fromCache?: boolean; chunkCount?: number };
  requestError: {
    messageSummary?: ProcessorMessageSummary;
    error: string;
    stepNumber?: number;
    messageId?: string;
    retryCount?: number;
  } & ProcessorLegacyMessages;
}

/**
 * `output` payload a processor span records, per phase.
 *
 * Most phases record only what the processor changed, so an absent key means
 * unchanged. The output-stream hook is the exception: it has no message list to
 * diff, so it records the chunk totals it produced.
 */
export interface ProcessorRunOutputByPhase {
  input: ProcessorMessageChanges;
  inputStep: { messageId?: string; retryCount?: number } & ProcessorMessageChanges & ProcessorStepConfig;
  /** The processor workflow records only `totalChunks`; the legacy runner also records the text. */
  outputStream: { totalChunks: number; accumulatedText?: string };
  outputResult: ProcessorMessageChanges;
  outputStep: ProcessorMessageChanges;
  toolResult: ProcessorMessageChanges;
  llmRequest: ProcessorMessageChanges;
  llmResponse: ProcessorMessageChanges;
  requestError: ProcessorMessageChanges;
}

/** `input` of a processor span before its phase is known. */
export type ProcessorRunInput = ProcessorRunInputByPhase[ProcessorSpanPayloadPhase];

/** `output` of a processor span before its phase is known. */
export type ProcessorRunOutput = ProcessorRunOutputByPhase[ProcessorSpanPayloadPhase];

/**
 * Span types whose `input` Mastra writes itself with a fixed shape. Every
 * other span type keeps `any`, as before: tool arguments, workflow data and
 * the like are caller-defined, `MODEL_CHUNK` multiplexes several chunk shapes
 * on one span type, and `GENERIC` is the escape hatch for custom spans.
 *
 * `PROCESSOR_RUN` is absent on purpose. Three executors emit processor spans —
 * the legacy runner, the processor workflow, and the Inngest workflow — and they
 * record different shapes, so a mapped type here would type the write side
 * against a contract two of them do not meet. The read side is where the shape
 * is known: `describeSpanInput` / `describeSpanOutput` narrow a payload by the
 * phase the span recorded, and fall back to JSON when it recorded none.
 */
export interface SpanInputMap {
  [SpanType.AGENT_RUN]: AgentRunInput;
  [SpanType.MODEL_GENERATION]: ModelGenerationInput;
  [SpanType.MODEL_STEP]: ModelStepInput;
  [SpanType.MODEL_INFERENCE]: ModelStepInput;
}

/** Span types whose `output` Mastra writes itself with a fixed shape. Same rules as `SpanInputMap`. */
export interface SpanOutputMap {
  [SpanType.AGENT_RUN]: AgentRunOutput;
  [SpanType.MODEL_GENERATION]: ModelGenerationOutput;
  [SpanType.MODEL_STEP]: ModelStepOutput;
  [SpanType.MODEL_INFERENCE]: ModelStepResult;
}

/** `input` payload of a span: the mapped shape when `SpanInputMap` lists the type, otherwise `any`. */
export type SpanInput<TType extends SpanType> = TType extends keyof SpanInputMap ? SpanInputMap[TType] : any;

/** `output` payload of a span: the mapped shape when `SpanOutputMap` lists the type, otherwise `any`. */
export type SpanOutput<TType extends SpanType> = TType extends keyof SpanOutputMap ? SpanOutputMap[TType] : any;

/**
 * Span types a processor may declare via `Processor.spanType`.
 *
 * Restricted to those whose attributes extend `ProcessorPipelineAttributes`,
 * so the runner can always record `processorIndex`, `messageListMutations` and
 * `tripwireAbort` on the span regardless of which type the processor picked.
 * Adding a domain span type to this set is therefore a matter of mixing
 * `ProcessorPipelineAttributes` into its attributes interface.
 */
export type ProcessorSpanType = Exclude<
  {
    [K in keyof SpanTypeMap]: SpanTypeMap[K] extends ProcessorPipelineAttributes ? K : never;
  }[keyof SpanTypeMap],
  // `ProcessorPipelineAttributes` is all-optional, so the check above is
  // structural rather than nominal: a span type satisfies it by not
  // conflicting with it, not by mixing it in. Two types pass that way and are
  // excluded explicitly.
  //
  // `AGENT_RUN`, because a processor labelling its span as the agent run that
  // contains it would reparent the trace's own root.
  //
  // `SKILL_RESOLUTION`, because it is deprecated and no longer emitted; it
  // stays in `SpanTypeMap` so stored traces keep resolving, but nothing new
  // should declare it. Declare `SKILL_ACTION` with `operation: 'resolve'`.
  SpanType.AGENT_RUN | SpanType.SKILL_RESOLUTION
>;

// ============================================================================
// Span Interfaces
// ============================================================================

/** Error information attached to a span when it fails. */
export interface SpanErrorInfo {
  message: string;
  id?: string;
  /** Error class name (e.g. "TypeError", "ValidationError") */
  name?: string;
  /** Stack trace string */
  stack?: string;
  domain?: string;
  category?: string;
  details?: Record<string, any>;
}

/**
 * A reference to a span in another trace. Unlike a parent, a link does not put
 * the two spans in the same trace: each trace keeps its own root and summary.
 */
export interface SpanLink {
  /** Trace ID of the linked span (1-32 hexadecimal characters) */
  traceId: string;
  /** Span ID of the linked span (1-16 hexadecimal characters) */
  spanId: string;
}

/**
 * Base Span interface
 */
interface BaseSpan<TType extends SpanType> extends SpanOutcomeFields {
  /** Unique span identifier */
  id: string;
  /** OpenTelemetry-compatible trace ID (32 hex chars) - present on all spans */
  traceId: string;
  /** Name of the span */
  name: string;
  /** Type of the span */
  type: TType;
  /** Entity type that created the span */
  entityType?: EntityType;
  /** Entity id that created the span */
  entityId?: string;
  /** Entity name that created the span */
  entityName?: string;
  /** When span started */
  startTime: Date;
  /** When span ended */
  endTime?: Date;
  /** Span-type specific attributes */
  attributes?: SpanTypeMap[TType];
  /** User-defined metadata */
  metadata?: Record<string, any>;
  /** Labels used to categorize and filter traces. Only valid on root spans. */
  tags?: string[];
  /** Input passed at the start of the span */
  input?: SpanInput<TType>;
  /** Optional display previews. Empty strings are intentional; nullish values request generation. */
  inputPreview?: string | null;
  outputPreview?: string | null;
  errorPreview?: string | null;
  /** Output generated at the end of the span */
  output?: SpanOutput<TType>;
  /** Error information if span failed */
  errorInfo?: SpanErrorInfo;
  /** Snapshot of the RequestContext */
  requestContext?: Record<string, any>;
  /** Is an event span? (point-in-time: endTime equals startTime) */
  isEvent: boolean;
  /** Spans in other traces this span is related to, such as the span that sent a request this span serves */
  links?: SpanLink[];
}

/**
 * Span interface, used internally for tracing
 */
export interface Span<TType extends SpanType> extends BaseSpan<TType> {
  /** Is an internal span? (spans internal to the operation of mastra) */
  isInternal: boolean;
  /** Tracing policy for this span (inherited from parent or explicitly set) */
  tracingPolicy?: TracingPolicy;
  /** Parent span reference (undefined for root spans) */
  parent?: AnySpan;
  /** Pointer to the ObservabilityInstance instance */
  observabilityInstance: ObservabilityInstance;
  /** Trace-level state shared across all spans in this trace */
  traceState?: TraceState;

  // Methods for span lifecycle
  /** End the span */
  end(options?: EndSpanOptions<TType>): void;

  /** End the span and any descendant spans that are still open, applying `options` to each */
  endTree(options?: EndSpanOptions<TType>): void;

  /** Record an error for the span, optionally end the span as well */
  error(options: ErrorSpanOptions<TType>): void;
  /** Record a local failure without changing outcome, payload or completion. Older implementations may omit this. */
  recordError?(error: Error, options?: { occurrenceId?: string; origin?: 'new' | 'propagated' }): void;

  /** Update span attributes */
  update(options: UpdateSpanOptions<TType>): void;

  /** Create child span - can be any span type independent of parent */
  createChildSpan(options: ChildSpanOptions<SpanType.MODEL_GENERATION>): AIModelGenerationSpan;
  createChildSpan<TChildType extends SpanType>(options: ChildSpanOptions<TChildType>): Span<TChildType>;

  /** Create event span - can be any span type independent of parent */
  createEventSpan<TChildType extends SpanType>(options: ChildEventOptions<TChildType>): Span<TChildType>;

  /** Returns `TRUE` if the span is the root span of a trace */
  get isRootSpan(): boolean;

  /** Returns `TRUE` if the span is a valid span (not a NO-OP Span) */
  get isValid(): boolean;

  /** Get the closest parent spanId that isn't an internal span */
  getParentSpanId(includeInternalSpans?: boolean): string | undefined;

  /**
   * Optional hook returning the spanId observability signals (logs, metrics,
   * scores) should reference: the span's own id when it reaches exporters,
   * otherwise the nearest exportable ancestor's id, or undefined when none
   * exists. Covers exclusions known when the span is created (internal spans,
   * `excludeSpanTypes`); a `spanFilter` or a span output processor can still
   * drop a span at export time, since those only run once the span has ended.
   */
  getExportedSpanId?(): string | undefined;

  /** Find the closest parent span of a specific type by walking up the parent chain */
  findParent<T extends SpanType>(spanType: T): Span<T> | undefined;

  /**
   * Optional hook for implementations that expose canonical correlation
   * context directly from the span instance.
   */
  getCorrelationContext?(): CorrelationContext;

  /** Returns a lightweight span ready for export */
  exportSpan(includeInternalSpans?: boolean): ExportedSpan<TType> | undefined;

  /** Returns the span saved for a later `rebuildSpan()`, with its trace state */
  snapshot(): SpanSnapshot<TType> | undefined;

  /** Returns the traceId on span, unless NoOpSpan, then undefined */
  get externalTraceId(): string | undefined;

  /**
   * Execute an async function within this span's tracing context.
   *
   * When a bridge is configured, this enables auto-instrumented operations
   * (HTTP requests, database queries, etc.) to be properly nested under this
   * span in the external tracing system.
   *
   * @param fn - The async function to execute within the span context
   * @returns The result of the function execution
   *
   * @example
   * ```typescript
   * const result = await modelSpan.executeInContext(async () => {
   *   return model.generateText(...);
   * });
   * ```
   */
  executeInContext<T>(fn: () => Promise<T>): Promise<T>;

  /**
   * Execute a synchronous function within this span's tracing context.
   *
   * When a bridge is configured, this enables auto-instrumented operations
   * (HTTP requests, database queries, etc.) to be properly nested under this
   * span in the external tracing system.
   *
   * @param fn - The synchronous function to execute within the span context
   * @returns The result of the function execution
   *
   * @example
   * ```typescript
   * const result = modelSpan.executeInContextSync(() => {
   *   return model.streamText(...);
   * });
   * ```
   */
  executeInContextSync<T>(fn: () => T): T;
}

/** Context for bridging Mastra spans with external tracing systems (e.g., OpenTelemetry). */
export interface BridgeSpanContext {
  /**
   * Execute an async function within this span's tracing context.
   *
   * When a bridge is configured, this enables auto-instrumented operations
   * (HTTP requests, database queries, etc.) to be properly nested under this
   * span in the external tracing system.
   *
   * @param fn - The async function to execute within the span context
   * @returns The result of the function execution
   *
   * @example
   * ```typescript
   * const result = await modelSpan.executeInContext(async () => {
   *   return model.generateText(...);
   * });
   * ```
   */
  executeInContext<T>(fn: () => Promise<T>): Promise<T>;

  /**
   * Execute a synchronous function within this span's tracing context.
   *
   * When a bridge is configured, this enables auto-instrumented operations
   * (HTTP requests, database queries, etc.) to be properly nested under this
   * span in the external tracing system.
   *
   * @param fn - The synchronous function to execute within the span context
   * @returns The result of the function execution
   *
   * @example
   * ```typescript
   * const result = modelSpan.executeInContextSync(() => {
   *   return model.streamText(...);
   * });
   * ```
   */
  executeInContextSync<T>(fn: () => T): T;
}

/**
 * Specialized span interface for MODEL_GENERATION spans
 * Provides access to creating a ModelSpanTracker for tracking MODEL_STEP and MODEL_CHUNK spans
 */
export interface AIModelGenerationSpan extends Span<SpanType.MODEL_GENERATION> {
  /** Create a ModelSpanTracker for tracking model execution steps and chunks */
  createTracker(options?: ModelSpanTrackerOptions): IModelSpanTracker | undefined;
}

export interface ModelSpanTrackerOptions {
  /**
   * The AGENT_RUN span that owns this generation. Only the agent's main loop
   * passes it, so the first chunk's `completionStartTime` lands on that span
   * and never on an outer agent's run (nested agents, title generation).
   */
  agentRunSpan?: Span<SpanType.AGENT_RUN>;
}

/**
 * Span data structure shared between exported and recorded spans.
 * Contains all span fields in a serializable format (no object references).
 *
 * This is the common base for:
 * - ExportedSpan: span data sent to exporters
 * - RecordedSpan: span data loaded from storage with annotation methods
 */
export interface SpanData<TType extends SpanType> extends BaseSpan<TType> {
  /** Parent span id reference — a span Mastra created within this trace (undefined for root spans) */
  parentSpanId?: string;
  /** Parent from an external tracing system (ambient OTel / dd-trace) that Mastra did not create; carried for external correlation, not Mastra's own parentage */
  externalParentSpanId?: string;
  /**
   * Native span fields, stored in their own columns alongside `externalParentSpanId`.
   * An unset field is stored as null.
   */
  /** Span id of the initial invocation a resumed execution continues (unset on the initial execution) */
  resumedFromSpanId?: string;
  /**
   * Requested model id, filled at export from this span's own `attributes.model`; the live span does not carry it.
   * Set together with `provider` only when both attributes are non-empty strings, otherwise neither is set.
   */
  model?: string;
  /** Provider paired with `model`, from this span's own `attributes.provider` */
  provider?: string;
  /** Milliseconds from the model call to the first token received, filled at export; the live span does not carry it */
  timeToFirstTokenMs?: number;
  /** Failures originating directly on this span, excluding propagated/descendant failures. Unset when unknown. */
  errorCount?: number;
  /** `TRUE` if the span is the root span of a trace */
  isRootSpan: boolean;
  /**
   * `TRUE` on every span of a run that the caller attached under an existing
   * span with `tracingOptions.nestUnderParent`. The run does not own the
   * trace, so exporters must not write trace-level fields from its spans.
   */
  nestedUnderParent?: boolean;
  /**
   * Tags for this trace (only present on root spans).
   * Tags are string labels used to categorize and filter traces.
   */
  tags?: string[];
}

/**
 * Exported Span interface, used for tracing exporters.
 * This is the format sent to ObservabilityExporter implementations.
 */
export interface ExportedSpan<TType extends SpanType> extends SpanData<TType> {
  /** Set when the span is internal, so `rebuildSpan()` can restore its internal status */
  isInternal?: boolean;
  /**
   * Version of the span's own entity: declared for it, or inherited from a parent of the same entity.
   * Omitted when it only inherited another entity's version through `metadata.entityVersionId`.
   */
  entityVersionId?: string;
  /** Service name from the span's `metadata.serviceName`, else the Observability config's `serviceName` */
  serviceName?: string;
  /**
   * Entity of the nearest ancestor span that is not internal or excluded. Omitted when there is none.
   * Independent of `includeInternalSpans`, so it can skip the span `parentSpanId` points to.
   */
  parentEntityType?: EntityType;
  parentEntityId?: string;
  parentEntityName?: string;
  /** Omitted when the parent entity has no version of its own, even if it inherited one from an ancestor */
  parentEntityVersionId?: string;
  /**
   * Entity of the top span in this process's parent chain (the span's own entity when it is that span).
   * For a trace continued from another service, this is the local root, not the distributed trace's root.
   * Internal spans are not skipped.
   */
  rootEntityType?: EntityType;
  rootEntityId?: string;
  rootEntityName?: string;
  rootEntityVersionId?: string;
}

/**
 * A span saved between durable steps, for `rebuildSpan()`. Extends the exported
 * form with runtime state that exporters do not need, so spans created under
 * the rebuilt span keep honouring the trace's `requestContextKeys`,
 * `hideInput` and `hideOutput`.
 */
export interface SpanSnapshot<TType extends SpanType> extends ExportedSpan<TType> {
  /** @internal Local occurrences already accounted for; retained across durable reconstruction. */
  errorOccurrenceIds?: string[];
  traceState?: TraceState;
  /** Version of the span's own entity, `null` when it has none. Absent in snapshots from older versions. */
  ownEntityVersionId?: string | null;
  /** @internal Whether the span's start reached exporters. Absent in snapshots from older versions. */
  startExported?: boolean;
}

/**
 * Options for ending a model generation span
 */
export interface EndGenerationOptions extends EndSpanOptions<SpanType.MODEL_GENERATION> {
  /** Raw usage data from AI SDK - will be converted to UsageStats with cache token details */
  usage?: LanguageModelUsage;
  /** Provider-specific metadata for extracting cache tokens */
  providerMetadata?: ProviderMetadata;
  /** Provider metadata for every completed model step, when the caller has it available. */
  stepProviderMetadata?: readonly (ProviderMetadata | undefined)[];
}

/**
 * Static request-side context applied to every MODEL_INFERENCE span the
 * tracker creates. These fields describe what was sent to the model and
 * are constant across the steps of a single generation in the common case.
 */
export interface ModelInferenceContext {
  parameters?: ModelInferenceAttributes['parameters'];
  providerOptions?: ModelInferenceAttributes['providerOptions'];
  availableTools?: ModelInferenceAttributes['availableTools'];
  tools?: ModelInferenceAttributes['tools'];
  toolChoice?: ModelInferenceAttributes['toolChoice'];
  responseFormat?: ModelInferenceAttributes['responseFormat'];
}

/** Tracks model execution steps and streaming chunks within a MODEL_GENERATION span. */
export interface IModelSpanTracker {
  getTracingContext(): TracingContext;
  reportGenerationError(options: ErrorSpanOptions<SpanType.MODEL_GENERATION>): void;
  endGeneration(options?: EndGenerationOptions): void;
  updateGeneration(options: UpdateSpanOptions<SpanType.MODEL_GENERATION>): void;
  /**
   * When the first inference seen by this tracker streamed its first chunk.
   * Durable execution reads it per step and carries it to the final
   * `endGeneration`, since that step uses a fresh tracker.
   */
  getCompletionStartTime?(): Date | undefined;
  /** Track provider chunks and completion in their original stream order. */
  wrapInferenceStream?<T extends { pipeThrough: Function }>(stream: T): T;
  /** Time to first token of the first inference seen by this tracker; carried the same way. */
  getTimeToFirstTokenMs?(): number | undefined;
  wrapStream<T extends { pipeThrough: Function }>(stream: T): T;
  /** @internal Record a chunk after the runtime has applied output processors. */
  recordChunk?<OUTPUT>(chunk: ChunkType<OUTPUT>): void;
  startStep(payload?: StepStartPayload): void;
  updateStep?(payload?: StepStartPayload): void;

  /**
   * Open the MODEL_INFERENCE span for the current step. Call this immediately
   * before invoking the model so the span's startTime excludes input processor
   * work (and `setInferenceContext` reflects the post-processor tool set).
   * Pass the prompt (`inputMessages`) so the span records what this call sent.
   * Falls back to auto-creation on first chunk if the caller forgets.
   */
  startInference?(payload?: StepStartPayload): void;
  /** Close the current attempt without ending the generation or agent. */
  endAttempt?(termination: SpanTermination): void;

  /**
   * End the open MODEL_INFERENCE span as interrupted, keeping the MODEL_STEP open.
   * Called when a queued signal cancels the model request so its replacement
   * opens its own inference span under the same step.
   */
  interruptInference?(termination?: SpanTermination): void;

  /**
   * End the open MODEL_INFERENCE span as failed, keeping the MODEL_STEP open.
   * Called when a model call fails and a retry or fallback model will open its
   * own inference span under the same step.
   */
  failInference?(error: Error): void;

  /**
   * Set the request-side context applied to subsequent MODEL_INFERENCE spans
   * (parameters, providerOptions, availableTools, tools, toolChoice, responseFormat).
   * Call after input processors have finalised the tool set, just before
   * `startInference()`; the next inference span snapshots this context.
   */
  setInferenceContext?(context: ModelInferenceContext): void;

  /**
   * Enable or disable deferred step closing for durable execution.
   * When enabled, step-finish chunks won't automatically close the step span.
   * Use exportCurrentStep() to get the span data, then endDeferredStep() to close later.
   */
  setDeferStepClose(defer: boolean): void;

  /**
   * Export the current step span for later rebuilding (durable execution).
   * Returns undefined if no step span is active.
   */
  exportCurrentStep(): SpanSnapshot<SpanType.MODEL_STEP> | undefined;

  /**
   * Get the pending step finish payload (captured when defer mode is enabled).
   * This contains usage, finishReason, etc. for closing the step later.
   */
  getPendingStepFinishPayload(): unknown;

  /**
   * Set the starting step index for durable execution.
   * Used when resuming across agentic loop iterations to maintain step continuity.
   */
  setStepIndex(index: number): void;

  /**
   * Get the current step index.
   */
  getStepIndex(): number;
}

/**
 * Union type for cases that need to handle any span
 */
export type AnySpan = Span<keyof SpanTypeMap>;

/**
 * Union type for cases that need to handle any exported span
 */
export type AnyExportedSpan = ExportedSpan<keyof SpanTypeMap>;

// ============================================================================
// Recorded Span & Trace Interfaces
// ============================================================================

/**
 * A recorded span is span data that has been captured/persisted and can have
 * scores and feedback attached post-hoc. Unlike live Span objects, RecordedSpan
 * has immutable core data but supports annotation methods.
 *
 * Spans are organized in a tree structure via parent/children references,
 * with all references pointing to the same objects in memory.
 *
 * Use cases:
 * - Spans loaded from storage for evaluation
 * - Spans from completed traces being annotated
 * - Post-hoc quality scoring and user feedback
 *
 * RecordedSpan objects are hydrated runtime wrappers and should not be treated as
 * durable serialized state. Persist `traceId` / `spanId` and rehydrate, or use
 * top-level observability annotation APIs after resume.
 */
export interface RecordedSpan<TType extends SpanType> extends SpanData<TType> {
  /** Parent span reference (undefined for root spans) */
  readonly parent?: AnyRecordedSpan;

  /** Child spans in execution order */
  readonly children: ReadonlyArray<AnyRecordedSpan>;

  /**
   * Add a quality score to this recorded span.
   * Scores are emitted via the ObservabilityBus and can be persisted/exported.
   */
  addScore(score: ScoreInput): Promise<void>;

  /**
   * Add user feedback to this recorded span.
   * Feedback is emitted via the ObservabilityBus and can be persisted/exported.
   */
  addFeedback(feedback: FeedbackInput): Promise<void>;
}

/**
 * Union type for cases that need to handle any recorded span
 */
export type AnyRecordedSpan = RecordedSpan<keyof SpanTypeMap>;

/**
 * A recorded trace is a complete execution trace loaded from storage.
 * Provides both tree access (via rootSpan) and flat access (via spans).
 * All references point to the same span objects - no memory duplication.
 *
 * Obtained via mastra.observability.getRecordedTrace({ traceId }) for post-execution annotation.
 * RecordedTrace objects are hydrated runtime wrappers and should not be stored
 * across durable workflow serialization boundaries. Persist identifiers instead
 * and rehydrate, or use top-level observability annotation APIs after resume.
 */
export interface RecordedTrace {
  /** The trace identifier */
  readonly traceId: string;

  /** Root span of the trace tree (entry point for tree traversal) */
  readonly rootSpan: AnyRecordedSpan;

  /** All spans in flat array for iteration (same objects as in tree) */
  readonly spans: ReadonlyArray<AnyRecordedSpan>;

  /**
   * Get a specific recorded span by ID.
   * @param spanId - The span identifier
   * @returns The recorded span if found, null otherwise
   */
  getSpan(spanId: string): AnyRecordedSpan | null;

  /**
   * Add a score at the trace level.
   * Uses root span's metadata for context inheritance.
   */
  addScore(score: ScoreInput): Promise<void>;

  /**
   * Add feedback at the trace level.
   * Uses root span's metadata for context inheritance.
   */
  addFeedback(feedback: FeedbackInput): Promise<void>;
}

// ============================================================================
// Tracing Interfaces
// ============================================================================

// ============================================================================
// Span Create/Update/Error Option Types
// ============================================================================

interface CreateBaseOptions<TType extends SpanType> extends SpanOutcomeFields {
  /** Span attributes */
  attributes?: SpanTypeMap[TType];
  /** Span metadata */
  metadata?: Record<string, any>;
  /** Span name */
  name: string;
  /** Span type */
  type: TType;
  /** Entity type that created the span */
  entityType?: EntityType;
  /** Entity id that created the span */
  entityId?: string;
  /** Entity name that created the span */
  entityName?: string;
  /** Policy-level tracing configuration */
  tracingPolicy?: TracingPolicy;
  /** Request Context for metadata extraction */
  requestContext?: RequestContext;
  /** Spans in other traces this span is related to. Links with invalid IDs are ignored. */
  links?: SpanLink[];
}

/**
 * Options for creating new spans
 */
export interface CreateSpanOptions<TType extends SpanType> extends CreateBaseOptions<TType> {
  /** Input data */
  input?: SpanInput<TType>;
  /** Output data (for event spans) */
  output?: SpanOutput<TType>;
  /** Labels used to categorize and filter traces. Only valid on root spans. */
  tags?: string[];
  /** Parent span */
  parent?: AnySpan;
  /** Is an event span? */
  isEvent?: boolean;
  /**
   * Trace ID to use for this span (1-32 hexadecimal characters).
   * Only used for root spans without a parent.
   */
  traceId?: string;
  /**
   * Span ID to use for this span (1-16 hexadecimal characters).
   * Only used when rebuilding a span from cached data.
   */
  spanId?: string;
  /**
   * Parent span ID to use for this span (1-16 hexadecimal characters).
   * Must reference a Mastra span within this trace (a rebuilt span's parent,
   * or the suspended span a resumed run links back to).
   * Only used for root spans without a parent.
   */
  parentSpanId?: string;
  /**
   * Parent span ID from an external tracing system (1-16 hexadecimal characters),
   * such as an ambient OpenTelemetry span Mastra did not create. Exported to
   * external tracing exporters for correlation; not part of Mastra's own parentage.
   * Only used for root spans without a parent.
   */
  externalParentSpanId?: string;
  /** Native resume linkage, restored by rebuildSpan. */
  resumedFromSpanId?: string;
  /**
   * Start time for this span.
   * Used when rebuilding a span from cached data, or when a span is created
   * after the work it represents began (e.g. backdated PROVIDER_TOOL_CALL spans).
   */
  startTime?: Date;
  /** Trace-level state shared across all spans in this trace */
  traceState?: TraceState;
}

/**
 * Options for starting new spans
 */
export interface StartSpanOptions<TType extends SpanType> extends CreateSpanOptions<TType> {
  /** @internal Reuse the sampling decision when starting a resumed execution in an existing trace. */
  samplingDecision?: boolean;
  /**
   * Options passed when using a custom sampler strategy
   */
  customSamplerOptions?: CustomSamplerOptions;
  /** Tracing options for this execution */
  tracingOptions?: TracingOptions;
}

/**
 * Options for new child spans
 */
export interface ChildSpanOptions<TType extends SpanType> extends CreateBaseOptions<TType> {
  /** Input data */
  input?: SpanInput<TType>;
  /** Span id of the initial invocation this resumed execution continues */
  resumedFromSpanId?: string;
  /**
   * Start time for this span.
   * Used when a span is created after the work it represents began
   * (e.g. PROVIDER_TOOL_CALL spans created when the tool result arrives).
   */
  startTime?: Date;
}

/**
 * Options for new child events
 * Event spans have no input, and their endTime equals their startTime
 */
export interface ChildEventOptions<TType extends SpanType> extends CreateBaseOptions<TType> {
  /** Output data */
  output?: SpanOutput<TType>;
}

interface UpdateBaseOptions<TType extends SpanType> extends SpanOutcomeFields {
  /** Span attributes */
  attributes?: Partial<SpanTypeMap[TType]>;
  /** Span metadata */
  metadata?: Record<string, any>;
}

/** Options for ending a span, with optional final attributes and output. */
export interface EndSpanOptions<TType extends SpanType> extends UpdateBaseOptions<TType> {
  /** Output data */
  output?: SpanOutput<TType>;
  /**
   * Also close any descendant spans still open, without applying these
   * options to them. Use at terminal points (error, abort, suspension) where
   * nothing below this span may keep running. Unlike `endTree()`, options
   * apply to this span only.
   */
  endTree?: boolean;
}

/** Options for updating a span's attributes, input, or output mid-flight. */
export interface UpdateSpanOptions<TType extends SpanType> extends UpdateBaseOptions<TType> {
  /** Span name override */
  name?: string;
  /** Input data */
  input?: SpanInput<TType>;
  /** Output data */
  output?: SpanOutput<TType>;
}

/** Options for recording an error on a span. */
export interface ErrorSpanOptions<TType extends SpanType> extends UpdateBaseOptions<TType> {
  /** Explicitly identify a new failure or a propagated report when Error/cause identity is insufficient. */
  origin?: 'new' | 'propagated';
  /** The error associated with the issue */
  error: MastraError | Error;
  /** End the span when true */
  endSpan?: boolean;
  /**
   * Also close any descendant spans still open, without recording the error
   * on them. Implies ending this span. Use at terminal points where nothing
   * below this span may keep running.
   */
  endTree?: boolean;
}

/** What a suspending run saves so that its resume continues the same invocation. Persisted in workflow snapshots. */
export interface ResumeTracingContext {
  traceId?: string;
  /** Span the resumed root span attaches under (its parentSpanId) */
  spanId?: string;
  parentSpanId?: string;
  /**
   * Initial invocation of this run, exported by each resume as `resumedFromSpanId`.
   * Snapshots from older versions lack it, so readers fall back to `spanId`.
   */
  resumedFromSpanId?: string;
  /** External parent of the suspended invocation, kept by a resume that gives none of its own */
  externalParentSpanId?: string;
  /**
   * Whether the suspended invocation was sampled. Workflow runs save it (see
   * `getWorkflowResumeTracingContext`) and their resumes repeat the decision instead of sampling
   * again. Agent runs and snapshots from older versions lack it, so those resumes decide as before.
   */
  sampled?: boolean;
  /**
   * Trace-level state of the suspended invocation. A resume keeps its hidden input/output and keys
   * where the resume call sets none of its own.
   */
  traceState?: TraceState;
  /**
   * Start of the span in `spanId`, in epoch milliseconds. A process that rebuilds that span to nest
   * its own spans under it gives exporters the start time the span has in the process that holds it.
   */
  startTime?: number;
}

/** Options for retrieving an existing span or creating a new one from a tracing context. */
export interface GetOrCreateSpanOptions<TType extends SpanType> extends SpanOutcomeFields {
  /** @internal Original trace state and sampling decision for a resumed execution. */
  traceState?: TraceState;
  samplingDecision?: boolean;
  type: TType;
  name: string;
  entityType?: EntityType;
  entityId?: string;
  entityName?: string;
  input?: SpanInput<TType>;
  attributes?: SpanTypeMap[TType];
  metadata?: Record<string, any>;
  tracingPolicy?: TracingPolicy;
  tracingOptions?: TracingOptions;
  tracingContext?: TracingContext;
  requestContext?: RequestContext;
  mastra?: Mastra;
  /** Spans in other traces this span is related to. Links with invalid IDs are ignored. */
  links?: SpanLink[];
  /**
   * Saved context of the run this call resumes. Together with `tracingOptions`
   * it decides the trace, the parent, `resumedFromSpanId` and `externalParentSpanId`.
   */
  resumeFrom?: ResumeTracingContext;
  /**
   * Span id of the suspended span a resumed run links back to. It is a Mastra
   * span within the trace, so it becomes the new root span's parent.
   * @deprecated Use `resumeFrom`, which also sets the resumed span's `resumedFromSpanId` and external parent.
   */
  resumedFromSpanId?: string;
}

/**
 * Bitwise options to set different types of spans as internal in
 * a workflow or agent execution.
 */
export enum InternalSpans {
  /** No spans are marked internal */
  NONE = 0,
  /** Workflow spans are marked internal */
  WORKFLOW = 1 << 0, // 0001
  /** Agent spans are marked internal */
  AGENT = 1 << 1, // 0010
  /** Tool spans are marked internal */
  TOOL = 1 << 2, // 0100
  /** Model spans are marked internal */
  MODEL = 1 << 3, // 1000

  /** All spans are marked internal */
  ALL = (1 << 4) - 1, // 1111 (all bits set up to 3)
}

/**
 * Policy-level tracing configuration applied when creating
 * a workflow or agent. Unlike TracingOptions, which are
 * provided at execution time, policies define persistent rules
 * for how spans are treated across all executions of the
 * workflow/agent.
 */
export interface TracingPolicy {
  /**
   * Bitwise options to set different types of spans as Internal in
   * a workflow or agent execution. Internal spans are hidden by
   * default in exported traces.
   */
  internal?: InternalSpans;
}

/**
 * Trace-level state computed once at the start of a trace
 * and shared by all spans within that trace.
 */
export interface TraceState {
  /**
   * RequestContext keys to extract as metadata for all spans in this trace.
   * Computed by merging the tracing config's requestContextKeys
   * with the per-request requestContextKeys.
   */
  requestContextKeys: string[];
  /**
   * When true, input data will be hidden from all spans in this trace.
   */
  hideInput?: boolean;
  /**
   * When true, output data will be hidden from all spans in this trace.
   */
  hideOutput?: boolean;
  /**
   * When true, this run was attached under an existing span with
   * `tracingOptions.nestUnderParent` and does not own the trace.
   */
  nestedUnderParent?: boolean;
}

/**
 * Options passed when starting a new agent or workflow execution
 */
export interface TracingOptions {
  /**
   * Display name for the root span of this trace, replacing the default
   * `agent run: '<id>'` / `workflow run: '<id>'` name. Use it to tell runs of the
   * same agent or workflow apart in trace lists. Only applied to the root span.
   */
  rootSpanName?: string;
  /** Metadata to add to the root trace span */
  metadata?: Record<string, any>;
  /**
   * Additional RequestContext keys to extract as metadata for this trace.
   * These keys are added to the requestContextKeys config.
   * Supports dot notation for nested values (e.g., 'user.id', 'session.data.experimentId').
   */
  requestContextKeys?: string[];
  /**
   * Trace ID to use for this execution (1-32 hexadecimal characters).
   * If provided, this trace will be part of the specified trace rather than starting a new one.
   */
  traceId?: string;
  /**
   * Parent span ID to use for this execution (1-16 hexadecimal characters).
   * Intended for correlating with an external tracing system (e.g. an
   * OpenTelemetry span in the calling service): the id is exported for
   * external tracing but is not treated as a parent within Mastra storage.
   */
  parentSpanId?: string;
  /**
   * Set to true together with `parentSpanId` to attach this run as a child of
   * that span inside the existing trace, for example an LLM judge under the
   * run it scores. Exporters then keep the trace's own name, input, output,
   * and tags instead of replacing them with this run's. Leave unset when
   * `parentSpanId` points at a span from your own tracing system: there the
   * Mastra run is the top of the trace. Ignored without a valid `traceId` and `parentSpanId`.
   */
  nestUnderParent?: boolean;
  /**
   * Tags to apply to this trace.
   * Tags are string labels that can be used to categorize and filter traces
   * Note: Tags are only applied to the root span of a trace.
   */
  tags?: string[];
  /**
   * When true, input data will be hidden from all spans in this trace.
   * Useful for protecting sensitive data from being logged.
   */
  hideInput?: boolean;
  /**
   * When true, output data will be hidden from all spans in this trace.
   * Useful for protecting sensitive data from being logged.
   */
  hideOutput?: boolean;
}

/** Trace and span identifiers for correlating spans across systems. */
export interface SpanIds {
  traceId: string;
  spanId: string;
  /** Parent that is a Mastra span (one this bridge created within the trace). */
  parentSpanId?: string;
  /**
   * Parent that belongs to the external tracing system (e.g. an ambient
   * OpenTelemetry or dd-trace span) that Mastra did not create.
   * Bridges set exactly one of `parentSpanId` / `externalParentSpanId`.
   */
  externalParentSpanId?: string;
}

/**
 * Context for tracing that flows through workflow and agent execution
 */
export interface TracingContext {
  /** Current Span for creating child spans and adding metadata */
  currentSpan?: AnySpan;
}

/**
 * Properties returned to the user for working with traces externally.
 */
export type TracingProperties = {
  /** Trace ID used on the execution (if the execution was traced). */
  traceId?: string;
  /** Root span ID used on the execution (if the execution was traced). */
  spanId?: string;
};

// ============================================================================
// Exporter and Processor Interfaces
// ============================================================================

/**
 * Tracing event types
 */
export enum TracingEventType {
  SPAN_STARTED = 'span_started',
  SPAN_UPDATED = 'span_updated',
  SPAN_ENDED = 'span_ended',
}

/**
 * Tracing events that can be exported
 */
export type TracingEvent =
  | { type: TracingEventType.SPAN_STARTED; exportedSpan: AnyExportedSpan }
  | { type: TracingEventType.SPAN_UPDATED; exportedSpan: AnyExportedSpan }
  | { type: TracingEventType.SPAN_ENDED; exportedSpan: AnyExportedSpan };

/**
 * Sent to exporters when a span ends and its end is not exported, after its
 * start was exported. It has no span data. An exporter that opens a span on its
 * start event uses it to close that span.
 */
export interface SpanFilteredEvent {
  type: 'span_filtered';
  traceId: string;
  spanId: string;
  /** When the span ended */
  endTime: Date;
}

/**
 * Interface for span processors
 */
export interface SpanOutputProcessor {
  /** Processor name */
  name: string;
  /**
   * Process span before export.
   *
   * Mutate the span you receive and return the same instance, or return
   * `undefined` to drop it. Do not return a copy: `exportSpan` and `isValid`
   * are instance members of the live span, so a copy cannot be exported and
   * is dropped with a logged processor error.
   */
  process(span?: AnySpan): AnySpan | undefined;
  /** Shutdown processor */
  shutdown(): Promise<void>;
}

/**
 * Function type for formatting exported spans at the exporter level.
 *
 * This allows customization of how spans appear in vendor-specific observability platforms
 * (e.g., Langfuse, Braintrust). Unlike SpanOutputProcessor which operates on the internal
 * Span object before export, this formatter operates on the ExportedSpan data structure
 * after the span has been prepared for export.
 *
 * Formatters can be synchronous or asynchronous, enabling use cases like:
 * - Extract plain text from structured AI SDK messages for better readability
 * - Transform input/output format for specific vendor requirements
 * - Add or remove fields based on the target platform
 * - Redact or transform sensitive data in a vendor-specific way
 * - Enrich spans with data from external APIs (async)
 * - Perform database lookups to add context (async)
 *
 * @param span - The exported span to format
 * @returns The formatted span (sync) or a Promise resolving to the formatted span (async)
 *
 * @example
 * ```typescript
 * // Synchronous formatter that extracts plain text from AI messages
 * const plainTextFormatter: CustomSpanFormatter = (span) => {
 *   if (span.type === SpanType.AGENT_RUN && Array.isArray(span.input)) {
 *     const userMessage = span.input.find(m => m.role === 'user');
 *     return {
 *       ...span,
 *       input: userMessage?.content ?? span.input,
 *     };
 *   }
 *   return span;
 * };
 *
 * // Async formatter that enriches spans with external data
 * const enrichmentFormatter: CustomSpanFormatter = async (span) => {
 *   const userData = await fetchUserData(span.metadata?.userId);
 *   return {
 *     ...span,
 *     metadata: { ...span.metadata, userName: userData.name },
 *   };
 * };
 *
 * // Use with an exporter
 * new BraintrustExporter({
 *   customSpanFormatter: plainTextFormatter,
 * });
 * ```
 */
export type CustomSpanFormatter = (span: AnyExportedSpan) => AnyExportedSpan | Promise<AnyExportedSpan>;
