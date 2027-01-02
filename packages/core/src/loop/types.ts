import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import type { LanguageModelV4CallOptions } from '@ai-sdk/provider-v7';
import type {
  CallSettings,
  IdGenerator,
  ModelMessage,
  StopCondition as StopConditionV5,
  ToolChoice,
  ToolSet,
} from '@internal/ai-sdk-v5';
import type { StopCondition as StopConditionV6 } from '@internal/ai-v6';
import { z } from 'zod/v4';
import type { Agent } from '../agent';
import type { IsTaskCompleteConfig, OnIterationCompleteHandler } from '../agent/agent.types';
import type { MessageInput, MessageList } from '../agent/message-list';
import type { SaveQueueManager } from '../agent/save-queue';
import type { PendingSignalListener, AgentSignalType, CreatedAgentSignal } from '../agent/signals';
import type { AgentStreamPublisher } from '../agent/streams/publisher';
import type { GoalConfig, StructuredOutputOptions } from '../agent/types';
import type { ActorSignal } from '../auth/ee';
import type { AgentBackgroundConfig, BackgroundTaskManager, BackgroundTaskManagerConfig } from '../background-tasks';
import type { ModelRouterModelId } from '../llm/model';
import type { MastraModelSettings } from '../llm/model/model-settings';
import type { ModelMethodType } from '../llm/model/model.loop.types';
import type { MastraLanguageModelV2, OpenAICompatibleConfig, SharedProviderOptions } from '../llm/model/shared.types';
import type { IMastraLogger } from '../logger';
import type { Mastra } from '../mastra';
import type { MastraMemory, MemoryConfigInternal } from '../memory';
import type { IModelSpanTracker, ObservabilityContext } from '../observability';
import type {
  ErrorProcessorOrWorkflow,
  InputProcessorOrWorkflow,
  LLMRequestProcessorOrWorkflow,
  OutputProcessorOrWorkflow,
  ProcessInputStepArgs,
  ProcessInputStepResult,
  ProcessorState,
} from '../processors';
import type { RequestContext } from '../request-context';
import type {
  ChunkType,
  LanguageModelUsage,
  MastraOnFinishCallback,
  MastraOnStepFinishCallback,
  MastraStreamTransformOptions,
  ModelManagerModelConfig,
  ProviderMetadata,
  StreamChunkType,
  StreamTransportRef,
} from '../stream/types';
import type { MCPToolExecutionContext, RequireToolApproval, ToolPayloadTransformPolicy } from '../tools';
import type { MastraIdGenerator } from '../types';
import type { OutputWriter, WorkflowRunState } from '../workflows/types';
import type { Workspace } from '../workspace/workspace';

type StopCondition = StopConditionV5<any> | StopConditionV6<any>;

/**
 * Strategy for deciding whether a step's tool-call batch must run sequentially
 * when an approval/suspend-capable tool is involved.
 *
 * - `'available'` (default): any approval/suspend tool available in the step
 *   forces sequential execution, even if the model did not call it this step.
 *   Conservative — preserves the historical default.
 * - `'called'`: concurrency is resolved from the tools the model actually
 *   called this step. A batch of only safe tools parallelizes even while an
 *   approval/suspend tool stays registered; a batch that calls an
 *   approval/suspend tool still runs sequentially. A run-wide
 *   `requireToolApproval` policy still forces sequential.
 */
export type ToolCallConcurrencyStrategy = 'available' | 'called';

/**
 * Tool-call concurrency configuration.
 *
 * - `number`: the concurrency limit, using the default `'available'` strategy.
 * - object: pick the `limit` and/or `strategy` explicitly.
 */
export type ToolCallConcurrency = number | { limit?: number; strategy?: ToolCallConcurrencyStrategy };

/**
 * Goal configuration threaded into the loop, resolved from the agent's `goal`
 * config. Structurally the agent {@link GoalConfig}; the goal step resolves the
 * effective per-thread settings (overriding these with the objective record).
 */
export type GoalLoopConfig = GoalConfig;

/**
 * Reasoning effort level for the model. Controls how much reasoning
 * the model performs before generating a response.
 *
 * Only effective with LanguageModelV4 (AI SDK v7) model providers that support reasoning.
 * When used with older model providers (V2/V3), this option is a no-op.
 */
export type ReasoningLevel = NonNullable<LanguageModelV4CallOptions['reasoning']>;

/**
 * Bootstrap bag for run-scoped runtime state passed into `loop()`.
 *
 * Historically every agentic-execution and agentic-loop step closed over this
 * object directly. The evented engine routes step I/O through `JSON.stringify`
 * (storage snapshots, `UnixSocketPubSub` frames), so non-serializable values
 * here cannot ride on step inputs/outputs.
 *
 * The agentic engine now reads these values from the per-run RunScope
 * (`mastra.__getRunScope(runId)`); `loop()` hydrates the scope from this bag at
 * the single bootstrap point. Direct access to `_internal.*` from new agentic
 * step code is deprecated — read via `RunScope` instead.
 */
export type StreamInternal = {
  /** @deprecated Use `runScope.get(NOW_KEY)` from `loop/run-scope-keys`. */
  now?: () => number;
  /** @deprecated Use `runScope.get(GENERATE_ID_KEY)` from `loop/run-scope-keys`. */
  generateId?: IdGenerator;
  /** @deprecated Use `runScope.get(CURRENT_DATE_KEY)` from `loop/run-scope-keys`. */
  currentDate?: () => Date;
  /** @deprecated Use `runScope.get(SAVE_QUEUE_MANAGER_KEY)` from `loop/run-scope-keys`. */
  saveQueueManager?: SaveQueueManager; // SaveQueueManager from agent/save-queue
  /** @deprecated Use `runScope.get(MEMORY_CONFIG_KEY)` from `loop/run-scope-keys`. */
  memoryConfig?: MemoryConfigInternal; // MemoryConfig from memory/types
  /** @deprecated Use `runScope.get(THREAD_ID_KEY)` from `loop/run-scope-keys`. */
  threadId?: string;
  /** @deprecated Use `runScope.get(RESOURCE_ID_KEY)` from `loop/run-scope-keys`. */
  resourceId?: string;
  /** @deprecated Use `runScope.get(MEMORY_KEY)` from `loop/run-scope-keys`. */
  memory?: MastraMemory; // MastraMemory from memory/memory
  /** @deprecated Use `runScope.get(FIXED_MEMORY_KEY)` from `loop/run-scope-keys`. */
  fixedMemory?: boolean;
  /** @deprecated Use `runScope.get(THREAD_EXISTS_KEY)` from `loop/run-scope-keys`. */
  threadExists?: boolean;
  // Tools modified by prepareStep/processInputStep - stored here to avoid workflow serialization
  /** @deprecated Use `runScope.get(STEP_TOOLS_KEY)` from `loop/run-scope-keys`. */
  stepTools?: ToolSet;
  // Active tools from prepareStep - used by toolCallStep to reject calls to hidden tools
  /** @deprecated Use `runScope.get(STEP_ACTIVE_TOOLS_KEY)` from `loop/run-scope-keys`. */
  stepActiveTools?: string[];
  // Workspace from prepareStep/processInputStep - stored here to avoid workflow serialization
  /** @deprecated Use `runScope.get(STEP_WORKSPACE_KEY)` from `loop/run-scope-keys`. */
  stepWorkspace?: Workspace;
  /** @deprecated Use `runScope.get(TOOL_APPROVAL_VERDICTS_KEY)` from `loop/run-scope-keys`. */
  toolApprovalVerdicts?: Map<string, boolean>;
  /** @deprecated Use `runScope.get(STEP_USAGE_KEY)` from `loop/run-scope-keys`. */
  stepUsage?: LanguageModelUsage;
  /** @deprecated Use `runScope.get(STEP_PROVIDER_METADATA_KEY)` from `loop/run-scope-keys`. */
  stepProviderMetadata?: ProviderMetadata;
  /** @deprecated Use `runScope.get(STEP_MODEL_MESSAGES_KEY)` from `loop/run-scope-keys`. */
  stepModelMessages?: ModelMessage[];
  /** @deprecated Use `runScope.get(STEP_RESPONSE_MESSAGE_ID_KEY)` from `loop/run-scope-keys`. */
  stepResponseMessageId?: string;
  /** @deprecated Use `runScope.get(EAGER_TOOL_EXECUTION_KEY)` from `loop/run-scope-keys`. */
  eagerToolExecutionCoordinator?: import('./workflows/agentic-execution/eager-tool-execution').EagerToolExecutionCoordinator;
  // Set to true when a delegation hook calls ctx.bail() to signal the loop should stop
  /** @deprecated Use `runScope.get(DELEGATION_BAILED_KEY)` from `loop/run-scope-keys`. */
  _delegationBailed?: boolean;
  // Stream transport reference (e.g., WebSocket) for stream lifecycle management
  /** @deprecated Use `runScope.get(TRANSPORT_REF_KEY)` from `loop/run-scope-keys`. */
  transportRef?: StreamTransportRef;
  // Background task manager for dispatching tools to run asynchronously
  /** @deprecated Use `runScope.get(BACKGROUND_TASK_MANAGER_KEY)` from `loop/run-scope-keys`. */
  backgroundTaskManager?: BackgroundTaskManager;
  // Agent-level background task config
  /** @deprecated Use `runScope.get(AGENT_BACKGROUND_CONFIG_KEY)` from `loop/run-scope-keys`. */
  agentBackgroundConfig?: AgentBackgroundConfig;
  // Transform policy for display/transcript tool payloads.
  /** @deprecated Use `runScope.get(TOOL_PAYLOAD_TRANSFORM_KEY)` from `loop/run-scope-keys`. */
  toolPayloadTransform?: ToolPayloadTransformPolicy;
  /** `false` when the agent sends tool schemas without provider schema compat. Read `runScope.get(TOOL_SCHEMA_COMPAT_KEY)`. */
  toolSchemaCompat?: boolean;
  // Manager-level background task config
  /** @deprecated Use `runScope.get(BACKGROUND_TASK_MANAGER_CONFIG_KEY)` from `loop/run-scope-keys`. */
  backgroundTaskManagerConfig?: BackgroundTaskManagerConfig;
  // When true, backgroundTaskCheckStep returns immediately without waiting for
  // running tasks to complete. Used by `agent.streamUntilIdle`, which handles
  // continuation from the outside — the inner loop shouldn't also wait.
  /** @deprecated Use `runScope.get(SKIP_BG_TASK_WAIT_KEY)` from `loop/run-scope-keys`. */
  skipBgTaskWait?: boolean;
  /** @deprecated Use `runScope.get(DRAIN_PENDING_SIGNALS_KEY)` from `loop/run-scope-keys`. */
  drainPendingSignals?: (
    runId: string,
    scope?: 'pending' | 'pre-run',
  ) => CreatedAgentSignal[] | Promise<CreatedAgentSignal[]>;
  /** @deprecated Use `runScope.get(SUBSCRIBE_PENDING_SIGNALS_KEY)` from `loop/run-scope-keys`. */
  subscribePendingSignals?: (runId: string, listener: PendingSignalListener) => () => void;
  // Signal inputs already stored in the initial message list that still need
  // stream data-part echoes before the first model step.
  /** @deprecated Use `runScope.get(INITIAL_SIGNAL_ECHOES_KEY)` from `loop/run-scope-keys`. */
  initialSignalEchoes?: CreatedAgentSignal[];
};

export type PrepareStepResult<TOOLS extends ToolSet = ToolSet> = {
  model?: LanguageModelV2 | ModelRouterModelId | OpenAICompatibleConfig | MastraLanguageModelV2;
  toolChoice?: ToolChoice<TOOLS>;
  activeTools?: Array<keyof TOOLS>;
  messages?: Array<MessageInput>;
  /**
   * Workspace to use for this step. When provided, this workspace will be passed to tool
   * execution context, allowing tools to access workspace.filesystem and workspace.sandbox.
   * This enables dynamic workspace configuration per-step via prepareStep.
   */
  workspace?: Workspace;
};

/**
 * Function called before each step of multi-step execution.
 */
export type PrepareStepFunction = (
  args: ProcessInputStepArgs,
) => Promise<ProcessInputStepResult | undefined | void> | ProcessInputStepResult | undefined | void;

export type LoopConfig<OUTPUT = undefined> = {
  onChunk?: (chunk: ChunkType<OUTPUT>) => Promise<void> | void;
  onError?: ({ error }: { error: Error | string }) => Promise<void> | void;
  onFinish?: MastraOnFinishCallback<OUTPUT>;
  onStepFinish?: MastraOnStepFinishCallback<OUTPUT>;
  /**
   * Called when the run is cancelled mid-stream. `steps` holds the steps that completed before the
   * abort; `text` holds the assistant text streamed so far for the step that was in flight.
   */
  onAbort?: (event: { steps: any[]; text?: string }) => Promise<void> | void;
  abortSignal?: AbortSignal;
  /**
   * @internal The object this run's steps report themselves as running under: the signal the thread runtime prepared
   * for the run. Later replacements of `abortSignal` — the publisher's signal, then a total timeout — are derived from
   * it and the runtime never asks about those, so they must not stand in for it.
   */
  stepOwner?: object;
  returnScorerData?: boolean;
  prepareStep?: PrepareStepFunction;
  /**
   * @internal Runs before the total-deadline output pass saves the turn. Throwing or resolving `false` skips that pass.
   */
  beforeDeadlineSave?: () => Promise<boolean | void>;
  /** @internal Runs when an output processor trips during the total-deadline pass. */
  onDeadlineTripwire?: (turn: MessageList) => Promise<void>;
  /** @internal Wraps the output processors that run once the model is done. They also save the reply. */
  whileSavingReply?: <T>(save: () => Promise<T>) => Promise<T>;
  /**
   * @internal Lets other servers have the thread. Awaited before the caller sees that the run ended or parked: a
   * serverless platform stops the process right after.
   */
  releaseThread?: (outcome: 'ended' | 'parked') => Promise<void>;
  /** @internal The stored messages the run has read, kept with its state while it is parked. */
  consumedSignalIds?: () => string[];
  /** @internal Kept with the state of a parked run: a workflow or another agent uses its id. */
  sharesRunId?: boolean;
  /** @internal Aborts when another server may have the run's thread. The run then fails, unlike after a stop. */
  claimLost?: AbortSignal;
};

/**
 * A suspended `agentic-loop` run that the agent already claimed in storage
 * (`suspended -> running`) before resuming it, so concurrent resumes of the
 * same run cannot both execute the suspended tool.
 * @internal
 */
export type AgentLoopResumeClaim = {
  /** The suspended snapshot the claim was taken on. Absent when the store cannot claim atomically. */
  snapshot?: WorkflowRunState;
  /**
   * Marks the claim started right before the resumed run executes. Throws when the claim was
   * taken over in the meantime, in which case the run must not execute.
   */
  start?: () => Promise<void>;
  /** Called right before the resumed run starts executing steps. */
  onExecutionStarted?: () => void;
  /** Ends the claim. Idempotent; hands the suspension back only if the run never started. */
  release: () => Promise<void>;
};

export type LoopOptions<TOOLS extends ToolSet = ToolSet, OUTPUT = undefined> = {
  /** @internal Live per-run tracing state, never part of step I/O or snapshots. */
  tracingScope?: import('../mastra/run-scope').RunScope;
  /** @internal End owned spans when the stream fails without a subsequent finish callback. */
  onTracingTerminalError?: (error: Error) => void;
  /** @internal Observes a terminal stream tripwire without invoking user lifecycle hooks. */
  onTracingTripwire?: (
    tripwire: import('../stream/types').StepTripwireData,
    usage: import('../stream/types').LanguageModelUsage,
    text: string,
  ) => void;
  mastra?: Mastra;
  /** @internal Holds the loop's suspended-run snapshots when `mastra` is unset. */
  snapshotMastra?: Mastra;
  resumeContext?: {
    resumeData: any;
    snapshot: any;
    claim?: AgentLoopResumeClaim;
  };
  toolCallId?: string;
  models: ModelManagerModelConfig[];
  logger?: IMastraLogger;
  mode?: 'generate' | 'stream';
  runId?: string;
  idGenerator?: MastraIdGenerator;
  toolCallStreaming?: boolean;
  messageList: MessageList;
  includeRawChunks?: boolean;
  experimentalTransform?: MastraStreamTransformOptions<OUTPUT>;
  /** @internal Forwarded only to the caller-facing output. */
  hideSignals?: boolean | AgentSignalType[];
  modelSettings?: MastraModelSettings;
  toolChoice?: ToolChoice<TOOLS>;
  activeTools?: Array<keyof TOOLS>;
  options?: LoopConfig<OUTPUT>;
  providerOptions?: SharedProviderOptions;
  outputProcessors?: OutputProcessorOrWorkflow[];
  inputProcessors?: InputProcessorOrWorkflow[];
  llmRequestInputProcessors?: LLMRequestProcessorOrWorkflow[];
  errorProcessors?: ErrorProcessorOrWorkflow[];
  /**
   * Whether the caller configured error processors themselves (constructor or
   * call-time), excluding framework-supplied defaults. Gates the implicit
   * retry-cap warning so bare agents with only default processors stay quiet.
   */
  hasConfiguredErrorProcessors?: boolean;
  tools?: TOOLS;
  experimental_generateMessageId?: () => string;
  stopWhen?: StopCondition | Array<StopCondition>;
  maxSteps?: number;
  _internal?: StreamInternal;
  structuredOutput?: StructuredOutputOptions<OUTPUT>;
  returnScorerData?: boolean;
  downloadRetries?: number;
  downloadConcurrency?: number;
  modelSpanTracker?: IModelSpanTracker;
  requireToolApproval?: RequireToolApproval;
  autoResumeSuspendedTools?: boolean;
  agentId: string;
  /**
   * Exact stored version id this run resolved to, when the agent was resolved from a
   * stored version. Persisted into suspend payloads so a resume re-resolves to the same
   * version instead of whatever a status selector points at later.
   */
  agentVersionId?: string;
  resolvedScopes?: string[];
  toolCallConcurrency?: ToolCallConcurrency;
  eagerToolExecution?: boolean;
  /**
   * @internal Aborts with the caller's signal and once more when the run ends. Run
   * internals that must not outlive the run listen here instead of on `options.abortSignal`,
   * which is the caller's own signal and may be reused across many runs.
   */
  runAbortSignal?: AbortSignal;
  /** @internal Publishes the run's chunks on its agent stream topic for resumable readers. */
  streamPublisher?: AgentStreamPublisher;
  agentName?: string;
  requestContext?: RequestContext;
  /** Trusted server-side signal for this loop's FGA checks. */
  actor?: ActorSignal;
  /** MCP protocol context forwarded to tools executed by this loop. */
  mcp?: MCPToolExecutionContext;
  methodType: ModelMethodType;
  /**
   * Maximum number of processor-triggered retries allowed for this generation.
   * Input/output processor retries require this to be explicitly set.
   * Error processor retries from processAPIError fall back to a safety cap of
   * `DEFAULT_MAX_PROCESSOR_RETRIES` (3) when errorProcessors are configured and this is not set.
   */
  maxProcessorRetries?: number;

  /**
   * isTaskComplete scoring configuration for supervisor patterns.
   * Scorers evaluate whether the task is complete after each iteration.
   *
   * When scorers fail, feedback is automatically added to the message list
   * so the LLM can see why the task isn't complete and adjust its approach.
   */
  isTaskComplete?: IsTaskCompleteConfig;

  /**
   * Native goal configuration, resolved from the agent's `goal` config. When
   * set, the in-loop goal step judges the thread's active objective each
   * qualifying iteration. See {@link GoalLoopConfig}.
   */
  goal?: GoalLoopConfig;

  /**
   * Callback fired after each iteration completes.
   * Allows monitoring and controlling iteration flow with feedback.
   */
  onIterationComplete?: OnIterationCompleteHandler;
  /**
   * Default workspace for the agent. This workspace will be passed to tool execution
   * context unless overridden by prepareStep or processInputStep.
   */
  workspace?: Workspace;
  /**
   * Shared processor state that persists across loop iterations.
   * Used by all processor methods (input and output) to share state.
   * Keyed by processor ID.
   */
  processorStates?: Map<string, ProcessorState>;
  /** The agent running this loop, passed to every processor hook as `agent`. */
  agent?: Agent<any, any, any, any>;
} & Partial<ObservabilityContext>;

export type LoopRun<Tools extends ToolSet = ToolSet, OUTPUT = undefined> = LoopOptions<Tools, OUTPUT> & {
  messageId: string;
  runId: string;
  startTimestamp: number;
  _internal: StreamInternal;
  rotateResponseMessageId: (sealMessageId?: string) => string;
  streamState: {
    /** Pass a suspension chunk the step just emitted so the state reflects it. */
    serialize: (pendingSuspension?: { usage?: LanguageModelUsage }) => any;
    deserialize: (state: any) => void;
    /** Untagged system messages every step starts from, before `processInputStep` adds its own. */
    initialUntaggedSystemMessages?: ReturnType<MessageList['getSystemMessages']>;
  };
  methodType: ModelMethodType;
};

export type OuterLLMRun<Tools extends ToolSet = ToolSet, OUTPUT = undefined> = {
  messageId: string;
  controller: ReadableStreamDefaultController<StreamChunkType<OUTPUT>>;
  outputWriter: OutputWriter;
} & LoopRun<Tools, OUTPUT>;

export const PRIMITIVE_TYPES = z.enum(['agent', 'workflow', 'none', 'tool']);
