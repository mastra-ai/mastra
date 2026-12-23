import type { ToolSet } from '@internal/ai-sdk-v5';
import type { StandardSchemaWithJSON } from '@mastra/schema-compat/schema';
import { MastraFGAPermissions } from '../../auth/ee';
import type { MastraFGAPermissionInput } from '../../auth/ee';
import type { AgentBackgroundConfig } from '../../background-tasks/types';
import { MastraError, ErrorDomain, ErrorCategory } from '../../error';
import { validateModelTimeoutSettings } from '../../llm/model/model-settings';
import { mergeProviderOptions } from '../../llm/model/provider-options';
import type { MastraLanguageModel, MastraModelConfig } from '../../llm/model/shared.types';
import type { IMastraLogger } from '../../logger';
import { executionFailureTermination } from '../../loop/shared/execution-outcome';
import { withDefaultToolCallConcurrencyLimit } from '../../loop/workflows/agentic-execution/tool-call-concurrency';
import type { Mastra } from '../../mastra';
import type { MastraMemory } from '../../memory/memory';
import { isObservationalMemoryEnabled } from '../../memory/types';
import type { MemoryConfig, MemoryConfig as _MemoryConfig, StorageThreadType } from '../../memory/types';
import { SpanType, createObservabilityContext } from '../../observability';
import type { AIModelGenerationSpan, ExportedSpan, Span, TracingContext } from '../../observability';
import type {
  InputProcessorOrWorkflow,
  LLMRequestProcessorOrWorkflow,
  OutputProcessorOrWorkflow,
  ErrorProcessorOrWorkflow,
} from '../../processors';
import type { ProcessorState } from '../../processors/runner';
import { RequestContext, MASTRA_SCOPES_KEY, MASTRA_VERSIONS_KEY, mergeVersionOverrides } from '../../request-context';
import type { VersionOverrides } from '../../request-context';
import { getToolDefinitionsForTracing } from '../../stream/aisdk/v5/compat/prepare-tools';
import { sendsNativeResponseFormat } from '../../stream/aisdk/v5/execute';
import { asJsonSchema } from '../../stream/base/schema';
import { resolveRunToolPayloadTransform } from '../../tools/payload-transform';
import type { CoreTool, ToolHooks, ToolPayloadTransformPolicy } from '../../tools/types';
import type { DynamicArgument } from '../../types';
import { boundedStringify, deepMerge } from '../../utils';
import { warnUnsharedAgentSignals } from '../../workflows/evented/setup-warning';
import type { Workspace } from '../../workspace';
import type { Agent } from '../agent';
import type { AgentExecutionOptions, AgentExecutionOptionsBase, DelegationConfig } from '../agent.types';
import {
  addSystemMessage,
  convertInstructionsToString,
  getInitialSignalEchoes,
  resolveVersionContext,
} from '../helpers';
import { getMcpServerGuidance } from '../mcp-guidance';
import { withMemoryReadOnlyDefault } from '../memory-read-only';
import { assertThreadOwnedByResource } from '../memory-thread-ownership';
import { MessageList } from '../message-list';
import type { MessageListInput } from '../message-list';
import { modelSpanAttributes } from '../model-span-attributes';
import { snapshotRequestContextEntries } from '../request-context-snapshot';
import { validateAgentRequestContext } from '../request-context-validation';
import { openAgentRunSpan } from '../run-span';
import type { AgentRunSpanSource } from '../run-span';
import { SaveQueueManager } from '../save-queue';
import { applyResolvedAgentScopes, getRunAgentScopes, incomingAgentScopes, resolveAgentScopes } from '../scopes';
import type { PendingSignalListener, AgentSignalInput, CreatedAgentSignal } from '../signals';
import { signalSpanAttributes } from '../signals';
import { pendingSignalsStoreOf } from '../stored-signals';
import type { ThreadSignalsStore } from '../stored-signals';
import type { ThreadEntry } from '../thread-hold/thread-hold';
import { TripWire } from '../trip-wire';
import type {
  AgentInstructions,
  AgentMethodType,
  AgentModelManagerConfig,
  GoalConfig,
  ModelFallbackSettings,
  ToolsetsInput,
  ToolsInput,
} from '../types';
import { withoutApprovalMetadata } from '../utils';
import {
  applyClientToolModelOutput,
  fireClientToolOutputHooks,
} from '../workflows/prepare-stream/client-tool-output-hooks';
import { checkDurableCallOptions } from './call-options';
import { authorizeDurableMemory } from './memory-fga';
import { recordRunSavedMessages } from './run-message-refs';
import { setRunScorerInstances } from './run-registry';
import { needsNullToUndefined, toLiveStructuredOutputSchema } from './structured-output-null-transform';
import type {
  DurableAgentStreamOptions,
  DurableAgenticWorkflowInput,
  RunRegistryEntry,
  SerializableStructuredOutput,
} from './types';
import { readCarriedProcessorState } from './utils/carried-processor-state';
import { callOwnedOptions, defaultReportCallbacks, runOptionSources } from './utils/run-defaults';
import {
  createWorkflowInput,
  serializeClientTools,
  serializeModelConfig,
  serializeModelSettings,
  serializeToolsetToolNames,
} from './utils/serialize-state';
import { generateDurableThreadTitle } from './workflows/finalize-run';
import { clearRunEnded } from './workflows/shared/background-results';
import { isJsonSafe } from './workflows/shared/schemas';

/** Marks `prepare()` options whose scopes the caller applies itself (a resume rebuilt from storage). */
export const SCOPES_ALREADY_APPLIED = Symbol('mastra.durable.scopesAlreadyApplied');
/** Carries the persisted spans a resume rebuilt from storage reattaches to into `prepare()`. */
export const RESUMED_SPAN_DATA = Symbol('mastra.durable.resumedSpanData');
/** Carries where a resume rebuilt from storage keeps its run's signals, as the run decided when it started. */
export const RESUMED_SIGNALS_STORED = Symbol('mastra.durable.resumedSignalsStored');

/**
 * Interface for the Agent methods needed during durable preparation.
 * This provides proper typing for the public Agent methods we call.
 */
interface DurablePreparationAgent {
  id: string;
  name?: string;
  maxRetries?: number;
  requestContextSchema?: StandardSchemaWithJSON<unknown>;
  getDefaultOptions(opts: { requestContext: RequestContext }): AgentExecutionOptions | Promise<AgentExecutionOptions>;
  __getLogger?(): IMastraLogger;
  getScopes?(opts: { requestContext: RequestContext; scopes?: string[] }): Promise<string[]>;
  getInstructions(opts: { requestContext: RequestContext }): AgentInstructions | Promise<AgentInstructions>;
  __getModelAndModelList(opts: { requestContext: RequestContext; model?: unknown }): Promise<{
    model: MastraLanguageModel;
    modelList: AgentModelManagerConfig[] | null;
    fallbackTimeouts: Array<ModelFallbackSettings['timeout'] | undefined>;
  }>;
  getMemory(opts: { requestContext: RequestContext }): Promise<MastraMemory | undefined>;
  getWorkspace(opts: { requestContext: RequestContext }): Promise<Workspace | undefined>;
  listTools(opts: { requestContext: RequestContext; resolveWebSearch: false }): Promise<ToolsInput>;
  listScorers(opts: {
    requestContext: RequestContext;
  }): Promise<Record<string, { scorer: unknown; sampling?: unknown }> | undefined>;
  getToolsForExecution(opts: {
    toolsets?: ToolsetsInput;
    clientTools?: ToolsInput;
    threadId?: string;
    resourceId?: string;
    runId?: string;
    requestContext?: RequestContext;
    memoryConfig?: MemoryConfig;
    autoResumeSuspendedTools?: boolean;
    hooks?: ToolHooks;
    delegation?: DelegationConfig;
    methodType?: AgentMethodType;
    backgroundTaskEnabled?: boolean;
    backgroundTaskPolicy?: AgentExecutionOptions<any>['backgroundTaskPolicy'];
    model?: MastraLanguageModel;
    resolvedDefaultOptions?: AgentExecutionOptionsBase<any>;
    resolvedAgentTools?: ToolsInput;
    tracingContext?: TracingContext;
  }): Promise<Record<string, CoreTool>>;
  __listInputProcessors(
    requestContext?: RequestContext,
    overrides?: InputProcessorOrWorkflow[],
  ): Promise<InputProcessorOrWorkflow[]>;
  __listOutputProcessors(
    requestContext?: RequestContext,
    overrides?: OutputProcessorOrWorkflow[],
  ): Promise<OutputProcessorOrWorkflow[]>;
  __resolveRunErrorProcessors(
    requestContext: RequestContext,
    overrides?: ErrorProcessorOrWorkflow[],
  ): Promise<{ errorProcessors: ErrorProcessorOrWorkflow[]; hasConfiguredErrorProcessors: boolean }>;
  getBackgroundTasksConfig(): AgentBackgroundConfig | undefined;
  getToolPayloadTransform?(): ToolPayloadTransformPolicy | undefined;
  __getDrainPendingSignals(): (runId: string, scope?: 'pending' | 'pre-run') => CreatedAgentSignal[];
  __getSubscribePendingSignals(): (runId: string, listener: PendingSignalListener) => () => void;
  __getEnqueuePendingSignal(): (
    target: { runId: string; resourceId?: string; threadId?: string },
    signalInput: AgentSignalInput,
  ) => Promise<CreatedAgentSignal>;
  __getGoalConfig(): GoalConfig | undefined;
  __hasFixedMemory(): boolean;
  __getMaxRetriesConfigured?(): boolean;
  __getMaxProcessorRetries?(): number | undefined;
  __listLLMRequestProcessors(
    requestContext?: RequestContext,
    errorProcessorOverrides?: ErrorProcessorOrWorkflow[],
    inputProcessorOverrides?: InputProcessorOrWorkflow[],
  ): Promise<LLMRequestProcessorOrWorkflow[]>;
  /** Lets dynamic resolutions for `requestContext` be reused until the returned function is called. */
  __openPreparationScope?(requestContext: RequestContext): () => void;
  /** Turns the open scope's memo off until the returned function turns it back on, empty. */
  __pausePreparationScope?(requestContext: RequestContext): () => void;
}

/** The execution options preparation reads, with DurableAgent.stream()'s per-call `model` override. */
type PreparationExecutionOptions<OUTPUT> = AgentExecutionOptions<OUTPUT> & {
  model?: DurableAgentStreamOptions<OUTPUT>['model'];
};

/**
 * Result from the preparation phase
 */
export interface PreparationResult<_OUTPUT = undefined> {
  /** Unique run identifier */
  runId: string;
  /** Message ID for this generation */
  messageId: string;
  /** Serialized workflow input */
  workflowInput: DurableAgenticWorkflowInput;
  /** Non-serializable state for the run registry */
  registryEntry: RunRegistryEntry;
  /** MessageList for callback access */
  messageList: MessageList;
  /** Thread ID if using memory */
  threadId?: string;
  /** Resource ID if using memory */
  resourceId?: string;
}

/**
 * Options for preparation phase
 */
export interface PreparationOptions<OUTPUT = undefined> {
  /** The agent instance (wrapped agent — used for config resolution: tools, model, instructions, memory) */
  agent: Agent<string, any, OUTPUT>;
  /** User messages to process */
  messages: MessageListInput;
  /** Execution options */
  options?: AgentExecutionOptions<OUTPUT>;
  /** Whether execution options already include the agent defaults. */
  optionsAreResolved?: boolean;
  /**
   * The agent defaults `options` were resolved from. Function-based defaults can build new
   * scorers on every call, so recording whether the completion policy came from the defaults
   * must compare against this resolution rather than a fresh one.
   */
  resolvedDefaultOptions?: AgentExecutionOptions<OUTPUT>;
  /**
   * Whether agent scopes were already applied to `options` (DurableAgent does this itself).
   * When false, preparation resolves scopes so wrappers that call it directly honor them.
   */
  scopesResolved?: boolean;
  /**
   * The AGENT_RUN and MODEL_GENERATION spans a suspended run persisted when it started. A cold
   * resume passes them so the run keeps its own trace instead of opening a new one.
   */
  resumedSpanData?: { agentSpanData?: unknown; modelSpanData?: unknown };
  /**
   * Scopes the caller passed. When the property is absent, `options.scopes`; set it (even to
   * undefined) when `options` already include the agent defaults, so the Agent's own
   * `defaultOptions.scopes` are not treated as caller input.
   */
  callScopes?: string[];
  /** Run ID (will be generated if not provided) */
  runId?: string;
  /** Request context */
  requestContext?: RequestContext;
  /** @internal Called when a non-reserved context entry cannot be snapshotted. */
  onRequestContextEntryOmitted?: () => void;
  /** Logger */
  logger?: IMastraLogger;
  /** Mastra instance (for version overrides, background tasks, etc.) */
  mastra?: Mastra;
  /** Method type */
  methodType?: AgentMethodType;
  /**
   * The public-facing agent ID (the DurableAgent wrapper's ID).
   * Used for spans, background tasks, scorers, and all identification visible to Studio.
   * Falls back to `agent.id` if not provided.
   */
  durableAgentId?: string;
  /**
   * The public-facing agent name (the DurableAgent wrapper's name).
   * Used for spans, background tasks, scorers, and all identification visible to Studio.
   * Falls back to `agent.name` if not provided.
   */
  durableAgentName?: string;
  /**
   * Whether the run may keep signals sent to it in its memory storage: its
   * agent runs on the evented engine and the run holds its thread. It does
   * when the run also has memory, a thread and a resource, and that storage
   * keeps pending signals; the run's input carries the outcome.
   * @internal
   */
  signalsStored?: boolean;
  /**
   * For a run rebuilt from storage, the outcome it started with, carried
   * through `RESUMED_SIGNALS_STORED`. The run keeps it and leaves its thread's
   * signal run as it is.
   * @internal
   */
  resumedSignalsStored?: boolean;
  /** @internal See `ThreadHold.entryFor`. */
  findThreadEntry?: (
    thread: { threadId: string; resourceId: string },
    memory: MastraMemory,
  ) => Promise<ThreadEntry | undefined>;
}

/**
 * Prepare for durable agent execution.
 *
 * This function performs the non-durable preparation phase:
 * 1. Generates run ID and message ID
 * 2. Resolves thread/memory context
 * 3. Creates MessageList with instructions and messages
 * 4. Converts tools to CoreTool format
 * 5. Gets the model configuration
 * 6. Creates serialized workflow input
 * 7. Creates run registry entry for non-serializable state
 *
 * The result includes both the serialized workflow input (for the durable
 * workflow) and the run registry entry (for non-serializable state).
 */
export async function prepareForDurableExecution<OUTPUT = undefined>(
  options: PreparationOptions<OUTPUT>,
): Promise<PreparationResult<OUTPUT>> {
  // While this scope is open, resolver calls below reuse an earlier result while the request
  // context is unchanged (see `Agent.__openPreparationScope`).
  let closeScope: (() => void) | undefined;
  try {
    return await prepareInScope(options, requestContext => {
      closeScope = (options.agent as unknown as DurablePreparationAgent).__openPreparationScope?.(requestContext);
    });
  } finally {
    closeScope?.();
  }
}

/**
 * The body of `prepareForDurableExecution`. Calls `openScope` once, as soon as the request
 * context every resolver receives is final.
 */
async function prepareInScope<OUTPUT>(
  options: PreparationOptions<OUTPUT>,
  openScope: (requestContext: RequestContext) => void,
): Promise<PreparationResult<OUTPUT>> {
  const {
    agent,
    messages,
    options: rawExecOptions,
    optionsAreResolved = false,
    resolvedDefaultOptions,
    scopesResolved = false,
    resumedSpanData,
    runId: providedRunId,
    requestContext: providedRequestContext,
    logger,
    mastra,
    methodType = 'stream',
    durableAgentId,
    durableAgentName,
    signalsStored: signalsStoredOption = false,
    resumedSignalsStored,
    findThreadEntry,
  } = options;

  // Public-facing identity: use the durable wrapper's ID/name for all
  // external-facing identification (spans, background tasks, scorers, Studio).
  // Fall back to the wrapped agent's ID/name when called outside the durable wrapper.
  const publicAgentId = durableAgentId ?? agent.id;
  const publicAgentName = durableAgentName ?? agent.name ?? agent.id;

  const typedAgent = agent as unknown as DurablePreparationAgent;

  // 1. Generate IDs
  const runId = providedRunId ?? crypto.randomUUID();
  // A caller may start a new run under the id of one that ended here; that end is not this run's.
  clearRunEnded(runId, mastra);
  const messageId = crypto.randomUUID();

  // 2. Get request context
  let requestContext = providedRequestContext ?? new RequestContext();

  // 2a. Validate the request context against the agent's requestContextSchema,
  // mirroring Agent.stream()/generate(). Without this, schema violations are
  // silently ignored on the durable path.
  await validateAgentRequestContext({
    schema: typedAgent.requestContextSchema,
    requestContext,
    agentId: publicAgentId,
    agentName: publicAgentName,
  });

  // 2a. Merge the wrapped agent's defaultOptions under the per-request options,
  // mirroring the non-durable Agent.stream()/generate() paths. Without this the
  // agent's configured defaults (maxSteps, providerOptions, etc.) are silently
  // dropped and durable runs fall back to DurableAgentDefaults.MAX_STEPS.
  let defaultOptions: AgentExecutionOptions<OUTPUT> | undefined = resolvedDefaultOptions;
  const loadDefaultOptions = async () =>
    (defaultOptions ??= ((await typedAgent.getDefaultOptions({ requestContext })) ??
      {}) as AgentExecutionOptions<OUTPUT>);
  let execOptions: PreparationExecutionOptions<OUTPUT> = optionsAreResolved
    ? ((rawExecOptions ?? {}) as PreparationExecutionOptions<OUTPUT>)
    : (deepMerge(
        withDefaultToolCallConcurrencyLimit(await loadDefaultOptions(), rawExecOptions) as Record<string, unknown>,
        callOwnedOptions(rawExecOptions as Record<string, unknown> | undefined, await loadDefaultOptions()),
      ) as PreparationExecutionOptions<OUTPUT>);

  // A resume checks the options it was passed itself; its preparation only rebuilds the run.
  if (!resumedSpanData) {
    checkDurableCallOptions({
      agent,
      agentId: publicAgentId,
      options: execOptions,
      defaults: await loadDefaultOptions(),
      method: methodType,
      logger: logger ?? typedAgent.__getLogger?.(),
      requestContext,
    });
  }

  // An explicit `callScopes`, even undefined, means `options` already carry the Agent defaults.
  const callScopes = 'callScopes' in options ? options.callScopes : rawExecOptions?.scopes;

  // 2b. Resolve agent scopes for callers that did not (DurableAgent resolves its own).
  // Durable runs read identity from `memory` only, so nothing changes without scopes.
  if (!scopesResolved) {
    const defaultScopes = (await loadDefaultOptions()).scopes ?? [];
    const incoming = incomingAgentScopes({ requestContext, callScopes, defaultScopes, mastra });
    const agentScopes = typedAgent.getScopes
      ? await typedAgent.getScopes({ requestContext, scopes: incoming })
      : incoming;
    if (agentScopes.length || callScopes?.length || requestContext.has(MASTRA_SCOPES_KEY)) {
      const resolved = resolveAgentScopes({
        requestContext,
        agentScopes,
        incomingScopes: incoming,
        callScopes,
        memory: execOptions.memory,
        mastra,
      });
      execOptions = applyResolvedAgentScopes({ ...execOptions, requestContext }, resolved, requestContext);
      requestContext = execOptions.requestContext ?? requestContext;
    }
  }
  openScope(requestContext);

  validateModelTimeoutSettings(execOptions.modelSettings?.timeout);

  if (execOptions.eagerToolExecution) {
    throw new Error('eagerToolExecution is not supported by durable agents');
  }

  // 3. Merge version overrides (Mastra defaults < requestContext < call-site)
  const requestVersions = requestContext.get(MASTRA_VERSIONS_KEY) as VersionOverrides | undefined;
  resolveVersionContext(
    requestContext,
    requestVersions,
    mastra?.getVersionOverrides?.(),
    execOptions,
    // Durable preparation normalizes sole overrides; plain calls preserve their identity.
    mergeVersionOverrides,
  );

  // 4. Resolve thread/memory context
  const thread =
    typeof execOptions?.memory?.thread === 'string'
      ? { id: execOptions.memory.thread }
      : execOptions?.memory?.thread && withoutApprovalMetadata(execOptions.memory.thread);
  const threadId = thread?.id;
  const resourceId = execOptions?.memory?.resource;
  let threadObject: StorageThreadType | undefined;
  let threadExists = false;
  const callMemoryConfig = execOptions?.memory?.options;
  const memoryAuthorizationChecks = new Map<MastraFGAPermissionInput, Promise<void>>();
  const authorizeMemory = (permission: MastraFGAPermissionInput) =>
    authorizeDurableMemory(memoryAuthorizationChecks, {
      mastra,
      user: requestContext.get('user'),
      threadId: threadId!,
      resourceId,
      agentId: publicAgentId,
      requestContext,
      permission,
      actor: execOptions?.actor,
    });

  // The workspace and the memory wait for the model and the instructions because a request-context
  // key they write may select them. Nothing is written until the whole group succeeded.
  const modelResolution = resolveModel(typedAgent, requestContext, execOptions.model);
  const instructionsResolution = resolveAgentInstructions(typedAgent, requestContext, execOptions?.instructions);
  const configured = Promise.all([modelResolution, instructionsResolution]);
  const [{ model, modelList, fallbackTimeouts }, instructions, { workspace, workspaceInstructions }, resolvedMemory] =
    await settleInOrder([
      modelResolution,
      instructionsResolution,
      resolveWorkspaceAndInstructions(configured, typedAgent, requestContext),
      resolveMemoryAndThread({
        after: configured,
        agent: typedAgent,
        requestContext,
        threadId,
        resourceId,
        agentName: publicAgentName,
        authorizeMemory,
      }),
    ]);

  // 5. Create MessageList
  const messageList = new MessageList({
    threadId,
    resourceId,
  });

  addSystemMessage(messageList, instructions);
  // MCP guidance is built from the tools resolved after input processors (step 7)
  // but keeps its place right after the instructions, as on non-durable agents.
  messageList.reserveSystemSlot('mcp-guidance');
  if (workspaceInstructions) {
    messageList.addSystem({ role: 'system', content: workspaceInstructions });
  }

  // Add context messages if provided
  if (execOptions?.context) {
    messageList.add(execOptions.context, 'context');
  }

  // Per-call `options.system` is appended as an additional system message after
  // context. Mirrors the non-durable Agent.stream() prepare-memory-step path.
  addSystemMessage(messageList, execOptions?.system, 'user-provided');

  // Add user messages. A turn that may wait for the thread adds them after the wait (below), so that they are dated
  // after the turn before it.
  const { memory } = resolvedMemory;
  const threadEntry =
    memory && threadId && resourceId ? await findThreadEntry?.({ threadId, resourceId }, memory) : undefined;
  if (!threadEntry) messageList.add(messages, 'input');

  // 6. Establish the memory/thread context BEFORE resolving input processors.
  //
  // Memory.getInputProcessors() decides whether to add the working-memory
  // injector by reading requestContext.get('MastraMemory')?.memoryConfig. When
  // working memory is disabled in the constructor and enabled per-request (the
  // documented setup), that runtime config is the only signal that turns the
  // injector on. If we resolve processors before setting MastraMemory, the
  // per-request config is invisible, the chain falls back to the constructor
  // config, and the injector is silently omitted — so stored working memory is
  // saved by the update-working-memory tool but never read back into the prompt.
  // Setting the context first keeps read (inject) and write (tool) in sync.
  const memoryConfig = withMemoryReadOnlyDefault(callMemoryConfig, memory);
  let { existingThread } = resolvedMemory;
  let signalsStore: ThreadSignalsStore | undefined;
  let holdsThreadInStorage = false;
  if (memory && threadId && resourceId) {
    if (!existingThread) {
      // The thread may have been created while the rest of the group resolved, so read it again
      // right before deciding to create it.
      existingThread = await memory.getThreadById({ threadId });
      if (existingThread) {
        assertThreadOwnedByResource({ thread: existingThread, resourceId, agentName: publicAgentName });
      } else {
        await authorizeMemory(MastraFGAPermissions.MEMORY_WRITE);
      }
    }
    threadObject =
      existingThread ??
      (await memory.createThread({
        threadId,
        metadata: thread?.metadata,
        title: thread?.title,
        memoryConfig,
        resourceId,
        saveThread: true,
      }));
    threadExists = true;

    const isResume = resumedSignalsStored !== undefined;
    const isNewWriter = !isResume && !memoryConfig?.readOnly;

    // Before input processors read the history. A read-only run never takes the thread.
    if (threadEntry && isNewWriter) {
      await threadEntry.enter();
      holdsThreadInStorage = true;
    }

    // A read-only run keeps the in-process queues and leaves the thread's signal run to the run that holds the
    // thread, even when it was started on a thread held for it. A resume keeps what its run decided.
    const newRunStoresSignals = isNewWriter && (signalsStoredOption || holdsThreadInStorage);
    if (resumedSignalsStored ?? newRunStoresSignals) {
      const store = await pendingSignalsStoreOf(memory);
      if (store) {
        signalsStore = { store, threadId, resourceId };
        // Before the workflow starts, so the run's first claim finds itself named. A resume keeps the run named
        // as it is: another run may have used the thread since.
        const isAlreadyNamed = isResume || holdsThreadInStorage;
        if (!isAlreadyNamed) await store.setSignalRun({ threadId, runId });
      }
    }
    requestContext.set('MastraMemory', { thread: threadObject, resourceId, memoryConfig });
  } else {
    // This run has no complete per-request memory context. Clear any
    // MastraMemory inherited from a caller-provided requestContext (e.g. a
    // parent agent's context during sub-agent delegation) so processor
    // resolution can't pick up the working-memory injector from stale/parent
    // memory — that would both leak prior resource memory into this prompt and
    // break the "no per-request memory options means no injection" gate.
    requestContext.delete('MastraMemory');
  }
  const signalsStored = resumedSignalsStored ?? signalsStore !== undefined;
  if (
    signalsStoredOption &&
    resumedSignalsStored === undefined &&
    !memoryConfig?.readOnly &&
    mastra &&
    !signalsStore?.store.pendingSignalsSharedAcrossProcesses
  ) {
    warnUnsharedAgentSignals(
      mastra,
      signalsStore
        ? 'unshared-memory-storage'
        : memory && threadId && resourceId
          ? 'unsupported-memory-storage'
          : 'no-memory-thread',
    );
  }
  if (resumedSignalsStored && !signalsStore) {
    logger?.error?.('This run keeps its signals in memory storage that this process cannot resolve', { runId });
  }
  if (threadEntry) messageList.add(messages, 'input');

  // Resolve the processors now that the memory context is in place.
  const processorStates = new Map<string, ProcessorState>();
  const optionSources = runOptionSources(execOptions, await loadDefaultOptions());
  // The call's own output processors exist only in this process; those from `defaultOptions` run on every worker.
  const callOutputProcessors = optionSources?.outputProcessors === 'call' ? execOptions?.outputProcessors : undefined;
  const [
    inputProcessors,
    outputProcessors,
    { errorProcessors, hasConfiguredErrorProcessors, llmRequestInputProcessors },
  ] = await settleInOrder([
    resolveInputProcessors(typedAgent, requestContext, execOptions?.inputProcessors),
    resolveOutputProcessors(typedAgent, requestContext, execOptions?.outputProcessors, callOutputProcessors),
    resolveErrorAndLLMRequestProcessors(
      typedAgent,
      requestContext,
      execOptions?.errorProcessors,
      execOptions?.inputProcessors,
    ),
  ]);

  // Open AGENT_RUN here so processor_run spans (and their MEMORY_OPERATION
  // children) parent to it. MODEL_GENERATION is opened later under it.
  //
  // The stored version and tracing policy also go on the MODEL_GENERATION span and the workflow input.
  const rawConfig = typeof (agent as any).toRawConfig === 'function' ? (agent as any).toRawConfig() : undefined;
  const resolvedVersionId = rawConfig?.resolvedVersionId as string | undefined;
  const agentTracingPolicy =
    typeof (agent as any).getTracingPolicy === 'function' ? (agent as any).getTracingPolicy() : undefined;
  const startingSignal = signalSpanAttributes(messages);
  // A cold resume reattaches to the spans the run opened when it started (ended as `suspended`)
  // instead of opening a second root in a new trace. The resume then opens its own spans under them.
  // A run that recorded no span stays unrecorded. An unsampled run saved a no-op span (id `no-op`),
  // and rebuilding it would record spans the run never sampled.
  const { agentSpanData, modelSpanData } = resumedSpanData ?? {};
  const agentSpanId = (agentSpanData as { id?: unknown } | undefined)?.id;
  const resumedObservability =
    typeof agentSpanId === 'string' && agentSpanId !== 'no-op'
      ? mastra?.observability?.getSelectedInstance({ requestContext })
      : undefined;
  let resumedSpans: { agentSpan?: Span<SpanType.AGENT_RUN>; modelSpan?: AIModelGenerationSpan } | undefined;
  if (resumedSpanData) {
    resumedSpans = {};
    try {
      resumedSpans.agentSpan = resumedObservability?.rebuildSpan(agentSpanData as ExportedSpan<SpanType.AGENT_RUN>);
      if (modelSpanData) {
        resumedSpans.modelSpan = resumedObservability?.rebuildSpan(
          modelSpanData as ExportedSpan<SpanType.MODEL_GENERATION>,
        ) as AIModelGenerationSpan | undefined;
      }
    } catch (error) {
      // Span bookkeeping must never block a resume, so a run whose spans cannot be rebuilt continues unrecorded.
      resumedSpans = {};
      (logger ?? mastra?.getLogger?.())?.warn?.(`[DurableAgent] Failed to rebuild the spans of run ${runId}: ${error}`);
    }
  }
  const agentSpan = resumedSpans
    ? resumedSpans.agentSpan
    : openAgentRunSpan({
        agent: agent as AgentRunSpanSource,
        entity: { id: publicAgentId, name: publicAgentName },
        runId,
        input: messages,
        attributes: {
          conversationId: threadId,
          instructions: instructions ? convertInstructionsToString(instructions) : '',
          ...modelSpanAttributes(model),
          ...(startingSignal ? { signal: startingSignal } : {}),
        },
        legacyVersionAttribute: true,
        metadata: { resourceId, threadId },
        tracingPolicy: agentTracingPolicy,
        tracingContext: execOptions?.tracingContext,
        tracingOptions: execOptions?.tracingOptions,
        requestContext,
        mastra,
      });
  // Run processInput (once, before execution) if we have any processors.
  // The MastraMemory context (thread + memoryConfig) was already established
  // above, before processor resolution, so processors that need it (working
  // memory, OM, message history) can access it here.
  let tripwireData: RunRegistryEntry['tripwire'];
  if (inputProcessors.length > 0) {
    // Input processors may change an object in the context in place, which the memo cannot see,
    // so it is off while they run and starts empty after them, however they end.
    const resumeScope = typedAgent.__pausePreparationScope?.(requestContext);
    try {
      const { ProcessorRunner } = await import('../../processors/runner');
      const runner = new ProcessorRunner({
        inputProcessors,
        outputProcessors,
        errorProcessors,
        logger: logger as any,
        agentName: publicAgentName,
        agent: agent as unknown as Agent<any, any, any, any>,
        processorStates,
      });
      await runner.runInputProcessors(
        messageList,
        createObservabilityContext({ currentSpan: agentSpan }),
        requestContext,
        0,
      );
    } catch (error) {
      if (error instanceof TripWire) {
        tripwireData = {
          reason: error.message,
          retry: error.options?.retry,
          metadata: error.options?.metadata,
          processorId: error.processorId,
        };
        logger?.warn?.('Input processor tripwire triggered', {
          agent: publicAgentName,
          reason: error.message,
          processorId: error.processorId,
          retry: error.options?.retry,
        });
      } else {
        const inputProcessorError = new MastraError(
          {
            id: 'AGENT_INPUT_PROCESSOR_ERROR',
            domain: ErrorDomain.AGENT,
            category: ErrorCategory.USER,
            text: `[Agent:${publicAgentName}] - Input processor error`,
          },
          error,
        );
        // A rebuilt span ended when the run suspended. Ending it again would rewrite that record.
        if (!resumedSpans)
          agentSpan?.error({
            error: inputProcessorError,
            ...executionFailureTermination(inputProcessorError),
            endTree: true,
          });
        throw inputProcessorError;
      }
    } finally {
      resumeScope?.();
    }
  }

  // Snapshot the request context AFTER input processors have run so their
  // writes reach the durable run (#23904) — cross-process engines rebuild the
  // context from these entries via restoreRequestContext, so anything missing
  // here is silently dropped on the worker. Framework-internal prep state
  // (memory keys, auth token, merged versions) is excluded by key inside
  // snapshotRequestContextEntries; the versions entry is pinned back to the
  // caller's own value (captured at step 3, before the merge) so persisted
  // input still reflects only caller intent.
  let requestContextEntriesSnapshot = snapshotRequestContextEntries(
    requestContext,
    options.onRequestContextEntryOmitted,
  );
  // Keep only Core-verified scopes in the context snapshot, including an explicit empty
  // copy. Restoration trusts only the separate Core grant, never this context entry.
  const verifiedScopes = getRunAgentScopes(requestContext);
  requestContextEntriesSnapshot = {
    ...requestContextEntriesSnapshot,
    [MASTRA_SCOPES_KEY]: verifiedScopes,
  };
  if (requestVersions !== undefined) {
    const requestVersionsJson = boundedStringify(requestVersions);
    if (requestVersionsJson !== undefined) {
      requestContextEntriesSnapshot = {
        ...requestContextEntriesSnapshot,
        [MASTRA_VERSIONS_KEY]: JSON.parse(requestVersionsJson),
      };
    }
  }

  // Resolve background task configuration before converting tools so eligible
  // tools expose the per-call `_background` override in their input schemas.
  const backgroundTasksConfig = typedAgent.getBackgroundTasksConfig?.();
  const backgroundTaskManager =
    execOptions?.disableBackgroundTasks || execOptions?.backgroundTaskPolicy?.allowToolDispatch === false
      ? undefined
      : mastra?.backgroundTaskManager;

  // 7. Convert tools to CoreTool format for execution
  // Resolve the agent's own tools once, after input processors could change the
  // request context. Tool conversion and MCP guidance use the same tools, so the
  // model never gets a tool without its guidance.
  let tools: Record<string, CoreTool> = {};
  try {
    const agentTools = await typedAgent.listTools({ requestContext, resolveWebSearch: false });
    tools = await typedAgent.getToolsForExecution({
      resolvedDefaultOptions: await loadDefaultOptions(),
      resolvedAgentTools: agentTools,
      toolsets: execOptions?.toolsets,
      clientTools: execOptions?.clientTools,
      threadId,
      resourceId,
      runId,
      requestContext,
      memoryConfig,
      autoResumeSuspendedTools: execOptions?.autoResumeSuspendedTools,
      hooks: execOptions?.hooks,
      delegation: execOptions?.delegation,
      methodType,
      backgroundTaskEnabled: Boolean(backgroundTaskManager),
      backgroundTaskPolicy: execOptions?.backgroundTaskPolicy,
      model,
      // Records `agent:prepare-tools` under the run. A resume whose span was not rebuilt records nothing.
      tracingContext: agentSpan ? { currentSpan: agentSpan } : undefined,
    });
    addSystemMessage(
      messageList,
      getMcpServerGuidance({
        agentTools,
        toolsets: execOptions?.toolsets,
        clientTools: execOptions?.clientTools,
      }),
      'mcp-guidance',
    );
  } catch (error) {
    // A resume rebuilt from storage must not continue a parked run with no tools.
    if (resumedSpanData) {
      throw new MastraError(
        {
          id: 'DURABLE_RESUME_TOOLS_REBUILD_FAILED',
          domain: ErrorDomain.AGENT,
          category: ErrorCategory.SYSTEM,
          text: `[DurableAgent:${publicAgentName}] Failed to rebuild tools for resumed run ${runId}; the run stays parked: ${error instanceof Error ? error.message : String(error)}`,
          details: { runId },
        },
        error,
      );
    }
    logger?.warn?.(`[DurableAgent] Error converting tools: ${error}`);
  }
  if (messageList.getSystemMessages('mcp-guidance').length === 0) messageList.clearSystemMessages('mcp-guidance');
  const toolNames = Object.keys(tools);
  if (!resumedSpans && toolNames.length > 0) {
    agentSpan?.update({ attributes: { availableTools: toolNames } });
  }

  // Client-executed results fire only after processors accept the request and
  // the required runtime model has resolved.
  if (!tripwireData) {
    await fireClientToolOutputHooks({
      messages,
      tools,
      abortSignal: execOptions?.abortSignal,
      logger,
    });
    // Apply server-defined toModelOutput to client-executed results by
    // enriching the ingested MessageList parts.
    await applyClientToolModelOutput({
      messageList,
      tools,
      logger,
    });
  }

  // 8b. Get scorers configuration
  const overrideScorers = (execOptions as any)?.scorers;
  let scorers: Record<string, { scorer: any; sampling?: any }> | undefined;

  if (overrideScorers) {
    scorers = overrideScorers;
  } else {
    try {
      const agentScorers = await typedAgent.listScorers({ requestContext });
      if (agentScorers && Object.keys(agentScorers).length > 0) {
        scorers = agentScorers;
      }
    } catch (error) {
      logger?.debug?.(`[DurableAgent] Error getting scorers: ${error}`);
    }
  }
  if (scorers) {
    // Workflow input carries scorers by name only; keep the instances so a
    // scorer Mastra has never registered still runs in this process (#27579).
    setRunScorerInstances(
      runId,
      Object.fromEntries(
        Object.entries(scorers).flatMap(([key, entry]) =>
          entry?.scorer && typeof entry.scorer === 'object' ? [[key, entry.scorer]] : [],
        ),
      ),
      mastra,
    );
  }

  // 9. Create SaveQueueManager (memory + memoryConfig were resolved in step 6)
  const saveQueueManager = memory
    ? new SaveQueueManager({
        logger,
        memory,
        onSaved: recordRunSavedMessages(runId),
      })
    : undefined;

  // 10. Serialize structured output if provided
  let serializedStructuredOutput: SerializableStructuredOutput | undefined;
  // Same strict-mode null → undefined handling as Agent.#execute, enabled when the main model or
  // any fallback model uses strict mode (the flag is persisted once per run); skipped when a separate
  // structuring model runs (its own agent call applies the transform).
  const nullToUndefined =
    Boolean(execOptions?.structuredOutput?.schema) &&
    !(execOptions?.structuredOutput as any)?.model &&
    // The model list already contains the enabled model, so the bare model is only used without a list.
    (modelList ?? [{ model, providerOptions: undefined }]).some(candidate =>
      needsNullToUndefined(
        candidate.model as any,
        mergeProviderOptions(execOptions?.providerOptions, candidate.providerOptions),
      ),
    );
  const structuredOutputSchema = execOptions?.structuredOutput?.schema
    ? toLiveStructuredOutputSchema<{}>(execOptions.structuredOutput.schema, nullToUndefined)
    : undefined;
  if (execOptions?.structuredOutput) {
    const so = execOptions.structuredOutput as any;
    if (structuredOutputSchema) {
      const jsonSchema = asJsonSchema(structuredOutputSchema);
      serializedStructuredOutput = {
        jsonPromptInjection: so.jsonPromptInjection,
        // With `model` set these are structuring-agent instructions for the finish-time
        // structuring pass; otherwise they are injected into the main model's prompt.
        instructions: so.instructions,
        useAgent: so.useAgent,
        hasStructuringModel: so.model ? true : undefined,
        nullToUndefined: nullToUndefined ? true : undefined,
        // Workers without the live config (remote/recovered runs) resolve the structuring
        // model from this. Model instances persist as `provider/modelId`, like the main model.
        structuringModelConfig:
          typeof so.model === 'string'
            ? { provider: so.model.split('/')[0] ?? '', modelId: so.model, originalConfig: so.model }
            : so.model && typeof so.model.provider === 'string' && typeof so.model.modelId === 'string'
              ? serializeModelConfig(so.model)
              : undefined,
        errorStrategy: so.errorStrategy,
        // A non-JSON-safe fallback would fail options validation; in-process runs still
        // have it through the run registry's live config.
        fallbackValue: isJsonSafe(so.fallbackValue) ? so.fallbackValue : undefined,
        // Always convert to plain JSON Schema: this crosses step boundaries as JSON, and a
        // live Zod/standard-schema instance does not survive that round trip.
        schema: jsonSchema,
        schemaText: JSON.stringify(jsonSchema),
      };
    }
  }

  // Resolve tool payload transform policy with the same precedence the
  // non-durable Agent uses. The resolved policy carries a closure, so it lives
  // on the run registry; the JSON-safe `targets` shadow is serialized into
  // workflow input below.
  const toolPayloadTransform = resolveRunToolPayloadTransform({
    options: execOptions,
    agentTransform: typedAgent.getToolPayloadTransform?.(),
    mastra,
  });

  // 12. Resolve memory persistence flags
  const savePerStep = execOptions?.savePerStep;
  // A call-level OM opt-in counts only if it is still on after merging with the Memory instance's
  // config; otherwise the run saves through finalize like any other. Instance-only OM (#28886) still
  // reads as off here; durable relies on the finalize flush for output-processor edits.
  const observationalMemory =
    isObservationalMemoryEnabled(memoryConfig?.observationalMemory) &&
    isObservationalMemoryEnabled(
      (memory ? memory.getMergedThreadConfig(memoryConfig) : memoryConfig)?.observationalMemory,
    );
  if (execOptions.isTaskComplete) await loadDefaultOptions();

  // 12b. Open MODEL_GENERATION under the AGENT_RUN opened in step 6, and export both
  // into the workflow input so each durable step can rebuild them. No-ops when
  // observability is off.
  const modelSpan = resumedSpans
    ? resumedSpans.modelSpan
    : agentSpan?.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        outcome: null,
        name: `llm: '${model.modelId}'`,
        input: {
          messages: [...messageList.getAllSystemMessages(), ...messageList.get.all.aiV5.model()],
        },
        attributes: {
          model: model.modelId,
          provider: model.provider,
          streaming: true,
          parameters: serializeModelSettings(execOptions?.modelSettings),
          tools: agentSpan?.isValid
            ? getToolDefinitionsForTracing({
                tools: tools as unknown as ToolSet,
                toolChoice: execOptions?.toolChoice,
                activeTools: execOptions?.activeTools,
                stripToolsWhenNone: sendsNativeResponseFormat(execOptions?.structuredOutput, model),
              })
            : undefined,
        },
        metadata: {
          runId,
          threadId,
          resourceId,
        },
        tracingPolicy: agentTracingPolicy,
        requestContext,
      });

  const modelSnapshot = modelSpan?.snapshot?.() ?? modelSpan?.exportSpan();
  const modelSnapshotWithoutPromptOrTools = modelSnapshot && {
    ...modelSnapshot,
    input: undefined,
    attributes: { ...modelSnapshot.attributes, tools: undefined },
  };

  // generate() returns JSON, so only stream() runs carry the title chunk (as in #executeOnFinish).
  const streamThreadTitle =
    methodType === 'stream' &&
    !!memory &&
    !!agent.resolveTitleGenerationConfig(memory.getMergedThreadConfig(memoryConfig).generateTitle).emitEvent;

  // 13. Create serialized workflow input
  const workflowInput = createWorkflowInput({
    runId,
    agentId: publicAgentId,
    agentName: publicAgentName,
    signalsStored,
    holdsThreadInStorage,
    // Pin the exact stored version this run resolved to (if any) so a resume
    // after a newer publish still re-resolves to the started version.
    agentVersionId: resolvedVersionId,
    messageList,
    tools,
    model,
    modelList: modelList ?? undefined,
    scorers,
    options: {
      clientTools: serializeClientTools(execOptions?.clientTools, tools),
      toolsetToolNames: serializeToolsetToolNames(execOptions?.toolsets),
      maxSteps: execOptions?.maxSteps,
      toolChoice: execOptions?.toolChoice as any,
      activeTools: execOptions?.activeTools,
      modelSettings: execOptions?.modelSettings as any,
      // Agent-level retry config for the llm-execution step's retry ladder.
      // Single-model agents have no modelList entry to carry maxRetries, so
      // it rides on options; the flag preserves the in-process precedence
      // rule (an explicitly configured agent value — including 0 — beats
      // call-time modelSettings.maxRetries).
      agentMaxRetries: typedAgent.maxRetries,
      agentMaxRetriesConfigured: typedAgent.__getMaxRetriesConfigured?.() ?? false,
      // Function-form approval policies are closures that can't ride on the
      // serialized workflow input — the live closure is parked on the run
      // registry below. This boolean shadow is the cross-process fallback:
      // function policies degrade to "require approval for every tool call"
      // when the registry slot is unavailable (e.g. Inngest after a worker
      // restart), which is the safe default.
      requireToolApproval:
        typeof execOptions?.requireToolApproval === 'function' ? true : execOptions?.requireToolApproval,
      toolCallConcurrency: execOptions?.toolCallConcurrency,
      autoResumeSuspendedTools: execOptions?.autoResumeSuspendedTools,
      maxProcessorRetries: execOptions?.maxProcessorRetries ?? typedAgent.__getMaxProcessorRetries?.(),
      includeRawChunks: execOptions?.includeRawChunks,
      returnScorerData: execOptions?.returnScorerData,
      // "Configured" excludes framework default processors — the durable step
      // uses this to gate the implicit retry-cap warning (the cap itself is
      // driven by the resolved list from the run registry).
      hasErrorProcessors: hasConfiguredErrorProcessors,
      optionSources,
      // Tells a worker that did not prepare the run that the call's output processors still apply
      // to its text, in the reader, so it must not build structured output from it.
      callOutputProcessors: callOutputProcessors ? true : undefined,
      streamThreadTitle: streamThreadTitle || undefined,
      providerOptions: execOptions?.providerOptions,
      structuredOutput: serializedStructuredOutput,
      skipBgTaskWait: (execOptions as any)?._skipBgTaskWait,
      disableBackgroundTasks: execOptions?.disableBackgroundTasks,
      backgroundTaskPolicy: execOptions?.backgroundTaskPolicy,
      tracingOptions: execOptions?.tracingOptions,
      actor: execOptions?.actor,
      transform: toolPayloadTransform?.targets ? { targets: toolPayloadTransform.targets } : undefined,
      isTaskComplete: execOptions?.isTaskComplete
        ? {
            fromAgentDefaults: (() => {
              const configured = defaultOptions?.isTaskComplete;
              const active = execOptions.isTaskComplete;
              return (
                !!configured &&
                !!active.scorers &&
                !!configured.scorers &&
                active.scorers.length === configured.scorers.length &&
                active.scorers.every((scorer, index) => scorer === configured.scorers?.[index]) &&
                active.onComplete === configured.onComplete
              );
            })(),
            scorerIds: execOptions.isTaskComplete.scorers?.map(s => s.id),
            scorerNames: execOptions.isTaskComplete.scorers?.map(s => s.name).filter((n): n is string => !!n),
            strategy: execOptions.isTaskComplete.strategy,
            timeout: execOptions.isTaskComplete.timeout,
            parallel: execOptions.isTaskComplete.parallel,
            suppressFeedback: execOptions.isTaskComplete.suppressFeedback,
          }
        : undefined,
    },
    state: {
      memoryConfig,
      threadId,
      resourceId,
      threadExists,
      savePerStep,
      observationalMemory,
      fixedMemory: typedAgent.__hasFixedMemory(),
      scopeGrant: { version: 1, scopes: verifiedScopes },
    },
    messageId,
    agentSpanData: agentSpan?.snapshot?.() ?? agentSpan?.exportSpan(),
    modelSpanData: modelSnapshotWithoutPromptOrTools,
    requestContextEntries: requestContextEntriesSnapshot,
    inputTripwire: tripwireData,
  });

  // 14. Create registry entry for non-serializable state
  const registryEntry: RunRegistryEntry = {
    mastra,
    tools,
    requestTools: tools,
    methodType,
    saveQueueManager,
    memory,
    memoryAuthorizationChecks,
    model,
    modelList: modelList
      ? modelList.map((entry: AgentModelManagerConfig) => ({
          id: entry.id,
          model: entry.model,
          maxRetries: entry.maxRetries ?? 0,
          enabled: entry.enabled ?? true,
          headers: entry.headers,
        }))
      : undefined,
    workspace,
    requestContext,
    mcp: execOptions?.mcp,
    inputProcessors,
    llmRequestInputProcessors,
    outputProcessors,
    errorProcessors,
    processorStates,
    agent: agent as unknown as Agent<any, any, any, any>,
    backgroundTaskManager,
    backgroundTasksConfig,
    agentSpan,
    modelSpan,
    // Park the stopWhen predicate(s) on the registry so the durable agentic
    // loop can evaluate them on each iteration. The predicate is a closure and
    // cannot ride on the serialized workflow input; in-process engines read it
    // back via globalRunRegistry, cross-process engines degrade to maxSteps.
    stopWhen: execOptions?.stopWhen,
    onIterationComplete: execOptions?.onIterationComplete,
    prepareStep: execOptions?.prepareStep,
    toolPayloadTransform,
    isTaskComplete: execOptions?.isTaskComplete,
    // Park the per-call requireToolApproval policy on the registry so the
    // durable tool-call step can evaluate function-form policies with the
    // real (toolName, args) on each call. The boolean shadow on the
    // serialized workflow input is the cross-process fallback.
    requireToolApproval: execOptions?.requireToolApproval,
    // Park the per-call delegation config so a warm resume that rebuilds tools
    // keeps the original delegation callbacks when the resume supplies none.
    delegation: execOptions?.delegation,
    // Signal drain — the closure reads from AgentThreadStreamRuntime's queues.
    // Non-serializable, so a run whose steps can execute in another process
    // keeps its signals in storage instead, and its steps read them there.
    ...(signalsStored
      ? {}
      : {
          drainPendingSignals: (scope?: 'pending' | 'pre-run') => typedAgent.__getDrainPendingSignals()(runId, scope),
          enqueuePendingSignal: (signalInput: AgentSignalInput) =>
            typedAgent.__getEnqueuePendingSignal()({ runId, resourceId, threadId }, signalInput),
        }),
    ...(signalsStore ? { pendingSignalsStore: signalsStore } : {}),
    ...(threadEntry ? { threadHold: threadEntry.hold } : {}),
    // The in-process interrupt for a run executing where its signals are sent.
    subscribePendingSignals: listener => typedAgent.__getSubscribePendingSignals()(runId, listener),
    // Thread title generation — mirrors the non-durable `#executeOnFinish` branch,
    // which was never ported to the durable finish step (so `generateTitle` never
    // fired for durable/evented agents). Parked here because the agent instance is
    // in scope; the durable finish step invokes it after the run completes. No-op
    // when the merged config has no `generateTitle` or the thread already has a
    // title. Non-serializable — cross-process engines skip title generation.
    generateThreadTitle: memory ? async args => generateDurableThreadTitle({ agent, memory, ...args }) : undefined,
    streamThreadTitle,
    onTitleGenerated: execOptions?.memory?.onTitleGenerated,
    optionSources,
    ...defaultReportCallbacks(execOptions, optionSources),
    // Signal messages already in the messageList at run start (from persisted
    // history). Echoed as data-signal parts on the first LLM step so the client
    // sees them without refetching. Spliced once, never re-emitted.
    initialSignalEchoes: getInitialSignalEchoes(messageList),
    // Agent-level goal config (judge resolver, tools resolver, scorer).
    // Non-serializable — cross-process engines skip goal evaluation.
    goal: agent.__getGoalConfig(),
    // Tripwire from processInput (initial input processing). When an input
    // processor calls abort() during runInputProcessors, we store the tripwire
    // data here so the first llm-execution step can emit a tripwire chunk and
    // bail immediately without calling the model.
    tripwire: tripwireData,
    // Call-time headers from modelSettings.headers. Kept off the serialized
    // workflow input so they never reach durable storage; the durable
    // llm-execution step reads them from this registry slot instead.
    callTimeHeaders: extractCallTimeHeaders(execOptions?.modelSettings),
    // Run-level execution budget (#21724). Parked on the registry so the
    // abort-controller install sites (stream/resume) can arm a session
    // timer without re-deriving it from options or the snapshot.
    timeoutTotalMs: (execOptions?.modelSettings as { timeout?: { totalMs?: number } } | undefined)?.timeout?.totalMs,
    // Call-time structured output config with the live schema. The schema is
    // non-serializable (Zod / standard-schema instance), so it lives on the
    // in-process registry. The durable stream adapter reads it to pipe LLM
    // text through `createObjectStreamTransformer`, producing `object-result`
    // chunks. Cross-process engines lose this slot and structured output
    // degrades to raw text.
    structuredOutput: structuredOutputSchema
      ? {
          ...execOptions!.structuredOutput,
          schema: structuredOutputSchema,
        }
      : undefined,
    callerStructuredOutputSchema: structuredOutputSchema ? execOptions!.structuredOutput!.schema : undefined,
    // Call-time returnScorerData flag. Also serialized into the workflow
    // input; parked here too so warm resume()/observe() can rebuild
    // scoringData without re-reading the snapshot.
    returnScorerData: execOptions?.returnScorerData,
    holdsCallOutputProcessors: callOutputProcessors ? true : undefined,
    cleanup: () => {},
  };
  // The first model step may run in another process, so it starts from what the input processors put in durableState.
  const processorState = readCarriedProcessorState(registryEntry);
  if (processorState) workflowInput.state.processorState = processorState;

  return {
    runId,
    messageId,
    workflowInput,
    registryEntry,
    messageList,
    threadId,
    resourceId,
  };
}

type SettledBranches<T extends readonly Promise<unknown>[]> = { -readonly [K in keyof T]: Awaited<T[K]> };

/**
 * Waits for every branch, then returns their values in order. On failure it throws the error of the
 * first failed branch by position, so the error does not depend on which branch settled first.
 */
async function settleInOrder<const T extends readonly Promise<unknown>[]>(branches: T): Promise<SettledBranches<T>> {
  const settled = await Promise.allSettled(branches);
  const rejected = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (rejected) throw rejected.reason;
  return settled.map(result => (result as PromiseFulfilledResult<unknown>).value) as SettledBranches<T>;
}

/** Resolves and validates the complete model selection, before anything is persisted or user processors, tools or hooks run. */
async function resolveModel(
  agent: DurablePreparationAgent,
  requestContext: RequestContext,
  modelOverride: DynamicArgument<MastraModelConfig> | undefined,
): Promise<Awaited<ReturnType<DurablePreparationAgent['__getModelAndModelList']>>> {
  const resolved = await agent.__getModelAndModelList({
    requestContext,
    model: modelOverride,
  });
  if (!resolved.model) {
    throw new Error('Agent model not available');
  }
  for (const timeout of resolved.fallbackTimeouts) {
    validateModelTimeoutSettings(timeout);
  }
  return resolved;
}

/** Resolves the agent instructions, unless the call passed its own. */
async function resolveAgentInstructions(
  agent: DurablePreparationAgent,
  requestContext: RequestContext,
  callInstructions: AgentExecutionOptions['instructions'],
): Promise<AgentExecutionOptions['instructions'] | AgentInstructions> {
  // Per-call `options.instructions` overrides the agent's default instructions
  // to mirror non-durable Agent.stream() behavior.
  return callInstructions ?? (await agent.getInstructions({ requestContext }));
}

/** Once `after` resolved, resolves the workspace, then the instructions it adds to the system prompt. */
async function resolveWorkspaceAndInstructions(
  after: Promise<unknown>,
  agent: DurablePreparationAgent,
  requestContext: RequestContext,
): Promise<{ workspace: Workspace | undefined; workspaceInstructions: string | undefined }> {
  await after;
  const workspace = await agent.getWorkspace({ requestContext });
  let workspaceInstructions: string | undefined;
  // Durable preparation runs processInput processors below, but workspace
  // instructions are a processInputStep concern in the non-durable path.
  // Add them here once so durable runs get the same workspace context.
  if (workspace) {
    const hasFs =
      typeof workspace.hasFilesystemConfig === 'function' ? workspace.hasFilesystemConfig() : !!workspace.filesystem;
    const hasSb = typeof workspace.hasSandboxConfig === 'function' ? workspace.hasSandboxConfig() : !!workspace.sandbox;
    if (hasFs || hasSb) {
      workspaceInstructions =
        typeof workspace.getInstructionsAsync === 'function'
          ? await workspace.getInstructionsAsync({ requestContext })
          : workspace.getInstructions({ requestContext });
    }
  }
  return { workspace, workspaceInstructions };
}

/**
 * Once `after` resolved, resolves the memory and reads the thread without writing, in a fixed order:
 * authorization, thread read, ownership check.
 */
async function resolveMemoryAndThread({
  after,
  agent,
  requestContext,
  threadId,
  resourceId,
  agentName,
  authorizeMemory,
}: {
  after: Promise<unknown>;
  agent: DurablePreparationAgent;
  requestContext: RequestContext;
  threadId: string | undefined;
  resourceId: string | undefined;
  agentName: string;
  authorizeMemory: (permission: MastraFGAPermissionInput) => Promise<void>;
}): Promise<{ memory: MastraMemory | undefined; existingThread: StorageThreadType | null | undefined }> {
  await after;
  const memory = await agent.getMemory({ requestContext });
  if (!memory || !threadId || !resourceId) return { memory, existingThread: undefined };
  await authorizeMemory(MastraFGAPermissions.MEMORY_READ);
  const existingThread = await memory.getThreadById({ threadId });
  if (existingThread) {
    assertThreadOwnedByResource({ thread: existingThread, resourceId, agentName });
  }
  return { memory, existingThread };
}

/** Resolves the input processors, combined into one workflow. The run's own list replaces the Agent's. */
async function resolveInputProcessors(
  agent: DurablePreparationAgent,
  requestContext: RequestContext,
  runInputProcessors: InputProcessorOrWorkflow[] | undefined,
): Promise<InputProcessorOrWorkflow[]> {
  return agent.__listInputProcessors(requestContext, runInputProcessors);
}

/**
 * Resolves the output processors. The call's own list runs as passed, in the reader; a list from
 * `defaultOptions` replaces the Agent's and resolves like it, so workers run it.
 */
async function resolveOutputProcessors(
  agent: DurablePreparationAgent,
  requestContext: RequestContext,
  runOutputProcessors: OutputProcessorOrWorkflow[] | undefined,
  callOutputProcessors: OutputProcessorOrWorkflow[] | undefined,
): Promise<OutputProcessorOrWorkflow[]> {
  return callOutputProcessors ?? (await agent.__listOutputProcessors(requestContext, runOutputProcessors));
}

/** Resolves the error processors, then the LLM-request processors, which take them as input. */
async function resolveErrorAndLLMRequestProcessors(
  agent: DurablePreparationAgent,
  requestContext: RequestContext,
  callErrorProcessors: ErrorProcessorOrWorkflow[] | undefined,
  runInputProcessors: InputProcessorOrWorkflow[] | undefined,
): Promise<{
  errorProcessors: ErrorProcessorOrWorkflow[];
  hasConfiguredErrorProcessors: boolean;
  llmRequestInputProcessors: LLMRequestProcessorOrWorkflow[];
}> {
  // Error processors resolve once: call-time errorProcessors replace the resolved list, including
  // the defaults, and the request lane reuses the result, so it waits for them.
  // `hasConfiguredErrorProcessors` excludes framework defaults and gates the implicit retry-cap
  // warning, since the defaults self-limit.
  const resolved = await agent.__resolveRunErrorProcessors(requestContext, callErrorProcessors);
  // Uncombined processors for processLLMRequest — combined (workflow-wrapped)
  // processors are skipped by ProcessorRunner.runProcessLLMRequest.
  const llmRequestInputProcessors = await agent.__listLLMRequestProcessors(
    requestContext,
    resolved.errorProcessors,
    runInputProcessors,
  );
  return { ...resolved, llmRequestInputProcessors };
}

/**
 * Extract string-valued headers from `modelSettings.headers` for storage on the
 * in-process `RunRegistryEntry`. Returns `undefined` when no valid headers are
 * present so the registry slot stays empty rather than carrying an empty object.
 */
function extractCallTimeHeaders(
  modelSettings: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  const raw = (modelSettings as Record<string, unknown> | undefined)?.headers;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') headers[key] = value;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}
