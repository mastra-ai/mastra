import { Agent } from '../agent';
import type { PromptSuggestion } from '../agent';
import { DurableStepIds } from '../agent/durable/constants';
import { MessageList } from '../agent/message-list';
import type { MastraDBMessage, MastraMessageContentV2 } from '../agent/message-list/state/types';
import type { RunHookEvent, RunHooks } from '../agent/run-hooks';
import { isUserAuthoredMessage } from '../agent/signals';
import type { ActiveThreadRun } from '../agent/thread-stream-runtime';
import type { AgentInstructions, ToolsInput, ToolsetsInput } from '../agent/types';
import type { ActorSignal, MastraFGAPermissionInput } from '../auth/ee';
import { MastraFGAPermissions } from '../auth/ee';
import type { MastraBrowser } from '../browser/browser';
import { AgentControllerChannels } from '../channels/agent-controller-channels';
import type { PubSub } from '../events/pubsub';
import { GatewayManager } from '../llm/model/gateways';
import type { GatewayModel, MastraModelGatewayInterface } from '../llm/model/gateways';
import { defaultGateways } from '../llm/model/gateways/defaults';
import type { MastraModelConfig, WidenedMastraModelConfig } from '../llm/model/shared.types';
import { AGENTIC_EXECUTION_WORKFLOW_ID, AGENTIC_LOOP_WORKFLOW_ID } from '../loop/loop-builder';
import { Mastra } from '../mastra';
import { createRunScopeKey } from '../mastra/run-scope';
import { TITLE_PINNED_THREAD_METADATA_KEY } from '../memory';
import {
  MASTRA_THREAD_BRANCH_METADATA_KEY,
  MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY,
  MASTRA_THREAD_BRANCH_STATE_METADATA_KEY,
  assertNoReservedThreadBranchMetadata,
  createThreadBranchError,
} from '../memory/branching';
import { persistGeneratedMessages } from '../memory/internal';
import type { MastraMemory } from '../memory/memory';
import type { StorageThreadType } from '../memory/types';
import type { TracingContext, TracingOptions } from '../observability';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '../request-context';
import type { MastraCompositeStore } from '../storage/base';
import type { MemoryStorage } from '../storage/domains/memory/base';
import { InMemoryMemory } from '../storage/domains/memory/inmemory';
import type {
  ObservationalMemoryRecord,
  PaginationInfo,
  StorageCloneThreadInput,
  StorageListMessagesInput,
  StorageListMessagesOutput,
} from '../storage/types';
import { validateStorageMetadataFilter } from '../storage/utils';
import type { RequireToolApproval } from '../tools/types';
import type { DynamicArgument } from '../types';
import { resolveDynamicArgument } from '../utils/dynamic-argument';
import { boundedStringify } from '../utils/safe-stringify';
import type { Workspace } from '../workspace/workspace';

import { SessionNotStartedError } from './errors';
import { ModelCatalogCache } from './model-catalog-cache';
import {
  MODEL_PERSISTENCE_VERSION,
  MODEL_PERSISTENCE_VERSION_KEY,
  Session,
  RUN_MODE_ID_CONTEXT_KEY,
  THREAD_OWNER_ID_CONTEXT_KEY,
  isReservedThreadMetadataKey,
  isSessionPreferenceKey,
  migratePersistedModelSelection,
  readPermissionRules,
  runModelPersistenceOperation,
} from './session';
import type { SessionState, SharedRunOptions, ThreadDataStore } from './session';
import { addTokenUsage, toStepTokenUsage } from './stream-content';
import {
  askUserTool,
  createSubagentTool,
  submitPlanTool,
  taskCheckTool,
  taskCompleteTool,
  taskUpdateTool,
  taskWriteTool,
} from './tools';
import type {
  AvailableModel,
  IntervalHandler,
  AgentControllerBranch,
  AgentControllerConfig,
  AgentControllerMode,
  AgentControllerRequestContext,
  AgentControllerRequestStateUpdater,
  AgentControllerSessionCreatedListener,
  AgentControllerSessionCreatedOptions,
  AgentControllerSessionDeletedListener,
  AgentControllerThinkingLevel,
  AgentControllerThread,
  ModelAuthStatus,
  TokenUsage,
  ToolCategory,
} from './types';
import { createEmptyTokenUsage } from './types';
import type { ControllerRunBinding, ControllerRunPins } from './worker-run-binding';
import {
  CONTROLLER_ENTRY_FOR_RUN,
  CONTROLLER_RUN_BINDING_KEY,
  CONTROLLER_RUN_HOOKS,
  CONTROLLER_WAKE_OPTIONS,
  controllerRunBindingSchema,
  restoredWorkerControllerContexts,
} from './worker-run-binding';

type RawThreadBranchMetadata = { state: 'pending' | 'ready'; parentThreadId: string };

function getRawThreadBranchMetadata(thread: StorageThreadType): RawThreadBranchMetadata | null {
  const value = thread.metadata?.[MASTRA_THREAD_BRANCH_METADATA_KEY];
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw createThreadBranchError('BRANCH_LINEAGE_CORRUPT', 'Stored thread branch lineage is malformed.');
  }
  const branch = value as Record<string, unknown>;
  if (
    (branch.state !== 'pending' && branch.state !== 'ready') ||
    typeof branch.parentThreadId !== 'string' ||
    !branch.parentThreadId
  ) {
    throw createThreadBranchError('BRANCH_LINEAGE_CORRUPT', 'Stored thread branch lineage is malformed.');
  }
  return { state: branch.state, parentThreadId: branch.parentThreadId };
}

/**
 * Read a thread row from raw controller storage and refuse rows that take part in
 * shared-history branching. Uses one row read and one indexed ready-child query,
 * never a thread-table scan.
 */
async function assertRawControllerThreadAvailable({
  threadId,
  memoryStorage,
}: {
  threadId: string;
  memoryStorage: MemoryStorage;
}): Promise<StorageThreadType | null> {
  const thread = await memoryStorage.getThreadById({ threadId });
  const readyChildren = await memoryStorage.listThreads({
    filter: {
      ...(thread ? { resourceId: thread.resourceId } : {}),
      metadata: {
        [MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY]: threadId,
        [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'ready',
      },
    },
    page: 0,
    perPage: 1,
  });
  const hasReadyDescendants = readyChildren.threads.length > 0;
  if (!thread) {
    if (hasReadyDescendants) {
      throw createThreadBranchError('BRANCH_LINEAGE_CORRUPT', 'Stored thread branch lineage has a missing parent.');
    }
    return null;
  }
  const branch = getRawThreadBranchMetadata(thread);
  if (branch?.state === 'pending') {
    throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
  }
  if (branch?.state === 'ready' || hasReadyDescendants) {
    throw createThreadBranchError(
      'BRANCHING_UNSUPPORTED',
      'Thread branching is not supported by the raw Agent Controller storage fallback.',
    );
  }
  return thread;
}

/**
 * True when controller storage refused a row because it carries shared-history
 * branch lineage. Checked by id rather than `instanceof MastraError` so it holds
 * when core is bundled more than once.
 */
function isBranchingUnsupportedError(error: unknown): boolean {
  return (error as { id?: unknown } | null)?.id === 'BRANCHING_UNSUPPORTED';
}

/**
 * Registry key for the session map. JSON-encodes the (resourceId, scope) pair
 * so the key is collision-proof for arbitrary strings: a scoped session can
 * never collide with an unscoped one or with a different resource/scope split
 * (e.g. `("a\0b", "c")` vs `("a", "b\0c")`).
 */
function sessionRegistryKey(resourceId: string, scope?: string): string {
  return JSON.stringify([resourceId, scope ?? null]);
}
function validateModes(modes: AgentControllerMode[]): void {
  const modeIds = new Set<string>();

  for (const mode of modes) {
    if (modeIds.has(mode.id)) {
      throw new Error(`Duplicate mode id "${mode.id}" found when creating the AgentController`);
    }

    modeIds.add(mode.id);

    const modeRecord = mode as unknown as { id: string; tools?: unknown; additionalTools?: unknown };
    if (modeRecord.tools && modeRecord.additionalTools) {
      throw new Error(
        `Mode "${modeRecord.id}" cannot set both "tools" and "additionalTools" - choose replace OR augment`,
      );
    }
  }

  for (const mode of modes) {
    if (mode.transitionsTo === mode.id) {
      throw new Error(`Mode "${mode.id}" transitionsTo cannot reference itself`);
    }
    if (mode.transitionsTo && !modeIds.has(mode.transitionsTo)) {
      throw new Error(`Mode "${mode.id}" transitionsTo references unknown mode "${mode.transitionsTo}"`);
    }
  }
}

/**
 * Build a user-facing message for a non-success stream finish reason.
 *
 * Anthropic's classifier blocks / model refusals (e.g. `claude-fable-5`) surface
 * through the AI SDK as a `content-filter` finish reason, with details on
 * `providerMetadata.anthropic.stopDetails`. Without explicit handling these
 * runs end on an empty assistant message with no error, so the run appears to
 * silently stop. Returning a message here lets the controller finalize the run
 * into an explicit terminal error state.
 */
/**
 * The Anthropic model that `claude-fable-5` runs are automatically retried on
 * server-side when fable-5's safety classifiers block a turn. See
 * {@link buildFableFallbackProviderOptions}.
 */
const FABLE_FALLBACK_MODEL = 'claude-opus-4-8';

/**
 * Step budget applied to every controller-driven agent run.
 *
 * This MUST be passed to both the initial stream and `resumeStream`: when a run
 * suspends on an interactive tool (e.g. `ask_user`) and then resumes, the
 * resumed call merges over the agent's *default* options, whose `maxSteps` is
 * small (~5). Without re-supplying this budget the resumed run is silently
 * capped and ends with `reason:"complete"` after a few steps — the agent stops
 * mid-task even though it promised to continue. See {@link buildSharedRunOptions}.
 */
const DEFAULT_CONTROLLER_MAX_STEPS = 1000;

/**
 * Returns Anthropic `providerOptions` that enable a server-side fallback to
 * {@link FABLE_FALLBACK_MODEL} when the active model is `claude-fable-5`, and
 * `undefined` otherwise.
 *
 * fable-5 can have a turn blocked server-side by its safety classifiers. With
 * a fallback configured, Anthropic transparently retries the blocked turn on
 * the fallback model and returns that model's answer instead of refusing. If
 * the whole chain refuses, the run still ends on a `content-filter` finish
 * reason, which is handled as a terminal error.
 *
 * The match is suffix-based so it covers `anthropic/claude-fable-5`, a bare
 * `claude-fable-5`, and any pack/provider-prefixed form.
 */
export function buildFableFallbackProviderOptions(
  modelId: string,
): { anthropic: { fallbacks: { model: string }[] } } | undefined {
  if (!/(^|\/)claude-fable-5$/.test(modelId)) {
    return undefined;
  }
  return { anthropic: { fallbacks: [{ model: FABLE_FALLBACK_MODEL }] } };
}

/**
 * Build a user-facing notice when a turn was served by an Anthropic
 * server-side fallback model instead of the primary model.
 *
 * When the primary model's safety classifiers decline a turn and a fallback
 * chain is configured (see {@link buildFableFallbackProviderOptions}), the API
 * transparently retries on the fallback model and reports this via
 * `fallback_message` entries in `providerMetadata.anthropic.iterations`.
 * Without a notice the user has no way to tell that the response did not come
 * from the model they selected.
 */

/** How much of the tail a rename reads: enough to say where the thread went, bounded so a long thread costs no more than a short one. */
const TITLE_WINDOW_MESSAGES = 20;
/** Thread metadata key holding the ids of the latest step events counted in its token total. */
const COUNTED_USAGE_EVENTS_KEY = 'mastra.agentController.countedUsageEvents';
/** Redelivered step events arrive close to the original, so only the latest ids are kept. */
const COUNTED_USAGE_EVENTS_LIMIT = 100;
const THREAD_PAGE_FLOOR = 50;

/**
 * The AgentController orchestrates multiple agent modes, shared state, memory, and storage.
 * It's the core abstraction that a TUI (or other UI) controls.
 *
 * @example
 * ```ts
 * const controller = new AgentController({
 *   id: "my-coding-agent",
 *   storage: new LibSQLStore({ url: "file:./data.db" }),
 *   stateSchema: z.object({
 *     currentModelId: z.string().optional(),
 *   }),
 *   modes: [
 *     { id: "plan", name: "Plan", default: true, agent: planAgent },
 *     { id: "build", name: "Build", agent: buildAgent },
 *   ],
 * })
 *
 * controller.subscribe((event) => {
 *   if (event.type === "message_update") appendText(event.id, event.event.delta)
 * })
 *
 * await controller.init()
 * await controller.sendMessage({ content: "Hello!" })
 * ```
 */
export class AgentController<TState = {}> {
  readonly id: string;

  private config: AgentControllerConfig<TState>;
  private initPromise: Promise<void> | undefined = undefined;
  readonly #metadataWriteQueues = new Map<string, Promise<void>>();
  readonly #pendingTokenUsage = new Map<string, { steps: Map<string, TokenUsage>; revision: number }>();
  private browser: DynamicArgument<MastraBrowser | undefined> = undefined;
  private workspace: DynamicArgument<Workspace | undefined> = undefined;
  private intervalTimers = new Map<string, { timer: NodeJS.Timeout; shutdown?: () => void | Promise<void> }>();
  /**
   * The mode every new session starts in. Resolved once at construction from
   * `config.defaultModeId` (or the configured default/first mode) and reused by
   * every {@link createSession} call. The AgentController itself holds no session.
   */
  readonly #defaultMode: AgentControllerMode;
  /**
   * Live sessions created by {@link createSession}, keyed by session id. A
   * session id maps to exactly one session per AgentController (get-or-create),
   * and any number of sessions may share one resourceId. Stores the in-flight
   * creation promise so concurrent calls share one session. Lets
   * AgentController-external callers (e.g. notification delivery) resolve a
   * session with {@link getSession} so a woken run uses that session's
   * model/mode/state instead of an arbitrary one.
   */
  readonly #sessionsById = new Map<string, Promise<Session<TState>>>();
  readonly #sessionCreatedListeners: Array<{
    listener: AgentControllerSessionCreatedListener<TState>;
    blocking: boolean;
    workerRestore: boolean;
  }> = [];
  readonly #sessionDeletedListeners: AgentControllerSessionDeletedListener<TState>[] = [];
  /**
   * In-progress deletions keyed by session id, so {@link createSession} can
   * wait for a concurrent deletion to finish before returning a (torn-down)
   * session. Set synchronously before any await so the flag is visible to
   * concurrent callers.
   */
  readonly #deletionsInProgress = new Map<string, Promise<void>>();
  /**
   * Sessions currently being torn down, so {@link setResourceId} can skip a
   * dying session and {@link createSession} can avoid returning one.
   * Populated inside the deletion IIFE after `await pending` resolves the
   * session.
   */
  readonly #sessionsBeingDeleted = new WeakSet<Session<TState>>();
  /**
   * Per-session deletion promise (rejection-tolerant), keyed by the Session
   * object so {@link createSession} and {@link setResourceId} can wait on a
   * deletion they discovered via {@link #sessionsBeingDeleted}.
   */
  readonly #sessionDeletionPromises = new WeakMap<Session<TState>, Promise<void>>();
  readonly #executionViewKey = createRunScopeKey<{
    session: Session<TState>;
    view: ReturnType<SessionState<TState>['retain']>;
    retained: boolean;
  }>('agent-controller.executionView');
  /** The run each execution's controller entry reads its model and pins through; it becomes the run's binding. */
  readonly #runPins = new WeakMap<object, ControllerRunPins>();
  readonly #executionViews = new WeakMap<
    object,
    {
      session: Session<TState>;
      view: ReturnType<SessionState<TState>['retain']>;
      retained: boolean;
    }
  >();
  readonly #instructions?: string;
  #internalMastra: Mastra | undefined = undefined;
  /** The application's event bus the backing agents share when the controller has none of its own. */
  #applicationPubSub: PubSub | undefined = undefined;
  /**
   * Set when this AgentController is registered on a parent Mastra (via
   * {@link __registerMastra}). When present it is used in place of the
   * lazily-created internal Mastra, so a server-hosted AgentController shares the
   * server's storage/agents/gateways instead of spinning up its own.
   */
  #externalMastra: Mastra | undefined = undefined;
  #gatewayManager: GatewayManager | undefined = undefined;
  readonly #modelCatalog: ModelCatalogCache;
  /** Last {@link listAvailableModels} result, reused while its inputs are unchanged. */
  #availableModels: { catalog: readonly GatewayModel[]; useCountsKey: string; models: AvailableModel[] } | undefined;
  #legacyAgentMode: Record<string, Agent<any, any, any, any>> = {};
  /** Chat channels running this controller inside messaging threads (from `config.channels`). */
  #channels: AgentControllerChannels | null = null;

  constructor(config: AgentControllerConfig<TState>) {
    validateModes(config.modes);

    this.id = config.id;
    this.config = config;
    this.#instructions = config.instructions;
    if (config.channels) {
      this.#channels = new AgentControllerChannels(config.channels);
      this.#channels.__setController(this);
    }
    // Gateway manager merges configured gateways with the router defaults
    // (custom takes precedence) unless the host opts out of the defaults.
    // Shared by listAvailableModels, getCurrentModelAuthStatus, and the OM
    // model resolver.
    this.#gatewayManager = new GatewayManager([
      ...(config.gateways ?? []),
      ...(config.includeDefaultGateways === false ? [] : defaultGateways),
    ]);
    // The router defaults list the same models whatever the credentials (and
    // models.dev and Netlify download them), so they refresh in the background
    // on a slower schedule.
    const remoteGateways = new Set<MastraModelGatewayInterface>(defaultGateways);
    this.#modelCatalog = new ModelCatalogCache(this.#gatewayManager, gateway => remoteGateways.has(gateway));

    const defaultMode = config.defaultModeId
      ? config.modes.find(mode => mode.id === config.defaultModeId)
      : (config.modes.find(mode => mode.default || mode.metadata?.default === true) ?? config.modes[0]);
    if (!defaultMode) {
      throw new Error(
        config.defaultModeId
          ? `Default mode not found: ${config.defaultModeId}`
          : 'AgentController requires at least one agent mode',
      );
    }

    this.#defaultMode = defaultMode;

    this.workspace = config.workspace;
    this.browser = config.browser;
  }

  /**
   * Subscribe to process-local notifications for newly materialized sessions.
   * Cached `createSession()` calls do not notify listeners again.
   *
   * Async listeners are fire-and-forget by default. Pass `blocking: true` to
   * make `createSession()` await the listener before resolving — for setup that
   * must land before the caller can start a run (e.g. seeding session state
   * from storage). Blocking listeners run sequentially in registration order,
   * before fire-and-forget listeners are notified. Failures are isolated and
   * logged, never thrown — session creation stays best-effort with respect to
   * listener setup. A blocking listener must not call `createSession()` for
   * the same session id it is initializing: that lookup awaits the
   * in-flight creation that is awaiting the listener, which deadlocks.
   *
   * Pass `workerRestore: true` to also run the listener when a durable step
   * rebuilds the session from the run binding. That session starts from
   * `initialState` and is not live: use the option only for listeners that
   * restore state from storage, never for ones that track or observe sessions.
   * The listener's second argument is `{ restored: true }` for a rebuilt
   * session and `{ restored: false }` for one `createSession()` built.
   */
  onSessionCreated(
    listener: AgentControllerSessionCreatedListener<TState>,
    options?: AgentControllerSessionCreatedOptions,
  ): () => void {
    const entry = { listener, blocking: options?.blocking === true, workerRestore: options?.workerRestore === true };
    this.#sessionCreatedListeners.push(entry);
    return () => {
      const index = this.#sessionCreatedListeners.indexOf(entry);
      if (index !== -1) {
        this.#sessionCreatedListeners.splice(index, 1);
      }
    };
  }

  /** Runs every session-created listener for a live session `createSession()` built. */
  async #notifySessionCreated(session: Session<TState>): Promise<void> {
    const entries = [...this.#sessionCreatedListeners];
    const info = { restored: false };
    // Blocking listeners complete sequentially, in registration order, before
    // fire-and-forget listeners can observe the session.
    for (const { listener, blocking } of entries) {
      if (!blocking) continue;
      try {
        await listener(session, info);
      } catch (error) {
        console.error('Error in session-created listener:', error);
      }
    }
    for (const { listener, blocking } of entries) {
      if (blocking) continue;
      try {
        const result = listener(session, info);
        if (result && typeof result === 'object' && 'catch' in result) {
          (result as Promise<void>).catch(error => console.error('Error in session-created listener:', error));
        }
      } catch (error) {
        console.error('Error in session-created listener:', error);
      }
    }
  }

  /**
   * Runs the `workerRestore` listeners for a session a durable step rebuilt.
   * Other listeners stay create-only: they register live sessions or observe
   * them, and a rebuilt session is never torn down through
   * {@link onSessionDeleted}. Every listener is awaited in registration order,
   * regardless of `blocking`, so the step reads the hydrated state, and
   * receives `{ restored: true }` so it can skip work meant for live sessions.
   */
  async #notifyWorkerRestore(session: Session<TState>): Promise<void> {
    const info = { restored: true };
    for (const { listener, workerRestore } of [...this.#sessionCreatedListeners]) {
      if (!workerRestore) continue;
      try {
        await listener(session, info);
      } catch (error) {
        console.error('Error in session-created listener:', error);
      }
    }
  }

  /**
   * Subscribe to process-local notifications after live sessions are torn
   * down. Fires even when teardown cleanup fails — the session is
   * deregistered either way.
   */
  onSessionDeleted(listener: AgentControllerSessionDeletedListener<TState>): () => void {
    this.#sessionDeletedListeners.push(listener);
    return () => {
      const index = this.#sessionDeletedListeners.indexOf(listener);
      if (index !== -1) {
        this.#sessionDeletedListeners.splice(index, 1);
      }
    };
  }

  #notifySessionDeleted(session: Session<TState>): void {
    for (const listener of [...this.#sessionDeletedListeners]) {
      try {
        const result = listener(session);
        if (result && typeof result === 'object' && 'catch' in result) {
          (result as Promise<void>).catch(error => console.error('Error in session-deleted listener:', error));
        }
      } catch (error) {
        console.error('Error in session-deleted listener:', error);
      }
    }
  }

  /**
   * Wire a freshly-constructed {@link Session} to this AgentController: install the
   * thread-settings store, resolvers (mode/model/om/permissions/subagents),
   * thread data store, and seed the initial mode + model. Returns the same
   * session for convenient assignment.
   *
   * The session owns its own event bus, so the AgentController no longer injects an
   * `emit` callback — `#wireSession` only injects genuinely AgentController-owned
   * dependencies (config catalog, resolvers, tracker, thread store). Extracted
   * from the constructor so additional sessions can be wired the same way.
   */
  #wireSession(session: Session<TState>): Session<TState> {
    const defaultMode = this.#defaultMode;
    session.mode.setDefault({ modeId: defaultMode.id });
    session.mode.set({ modeId: defaultMode.id });
    session.setStore({
      getAllOn: async threadId => (await session.thread.getById({ threadId }))?.metadata ?? {},
      get: key => session.thread.getSetting({ key }),
      getThreadId: () => session.thread.getId() ?? undefined,
      set: (key, value) => session.thread.setSetting({ key, value }),
      setOn: (threadId, key, value) => session.thread.setSettingOn({ threadId, key, value }),
      setModelOn: (threadId, settings) => this.writeThreadMetadataValues(threadId, settings),
    });
    session.setCategoryResolver(toolName => this.getToolCategory({ toolName }));
    session.setSubagentNameResolver(agentType => this.getSubagentDisplayName(agentType));
    session.mode.setResolver(modeId => this.config.modes.find(m => m.id === modeId) ?? null);
    session.model.setResolver({
      getCurrentModeId: () => session.mode.get(),
      getModeIds: () => this.config.modes.map(mode => mode.id),
      trackModelUse: this.config.modelUseCountTracker,
    });
    session.om.setResolver({
      getState: () => session.state.get() as Record<string, unknown>,
      getCurrentModelId: () => session.model.get() || undefined,
      setState: (updates, event) =>
        session.state.update(() => ({
          updates: updates as Partial<TState>,
          events: event ? [event] : [],
          result: undefined,
        })),
      omConfig: this.config.omConfig,
      gateways: this.config.gateways ?? [],
    });
    session.permissions.setResolver({
      getState: () => session.state.get() as Record<string, unknown>,
      setState: updates => session.state.set(updates as Partial<TState>),
      onChange: () => session.applyToolPolicyToParkedApprovals(),
    });
    session.subagents.setResolver({
      getState: () => session.state.get() as Record<string, unknown>,
      setState: (updates, event) =>
        session.state.update(() => ({ updates: updates as Partial<TState>, events: [event], result: undefined })),
    });
    session.thread.connect(this.createThreadDataStore(session), session as Session);
    session.setMachinery({
      getAgent: () => this.getCurrentAgent(session),
      getAgents: () => this.backingAgents(),
      getRunScope: runId => this.getMastra()?.__getRunScope(runId),
      releaseSuspendedRun: async runId => {
        // The parked stream never finishes, so its own cleanup never frees the run's
        // state, which holds this session through the run's request context (#30743).
        // Settled before the snapshot deletes below: closing a parked run's stored signals reads its snapshot.
        const releases = await Promise.allSettled(
          [...this.backingAgents()].map(agent => agent.__releaseEndedDurableRun(runId)),
        );
        for (const release of releases) {
          if (release.status === 'rejected') {
            this.getMastra()?.getLogger()?.warn(`[AgentController:${this.id}] Failed to release parked run ${runId}`, {
              error: release.reason,
            });
          }
        }
        const mastra = this.getMastra();
        if (!mastra) return;
        mastra.__unregisterInternalWorkflow(AGENTIC_LOOP_WORKFLOW_ID, runId);
        const workflowsStore = await mastra.getStorage()?.getStore('workflows');
        await Promise.all(
          [
            AGENTIC_LOOP_WORKFLOW_ID,
            AGENTIC_EXECUTION_WORKFLOW_ID,
            DurableStepIds.AGENTIC_LOOP,
            DurableStepIds.AGENTIC_EXECUTION,
          ].map(workflowName => workflowsStore?.deleteWorkflowRunById({ runId, workflowName })),
        );
      },
      // History lets the runtime skip retained run parts that storage already
      // covers, so a fresh session never re-acts on finished runs.
      subscribeToThread: async ({ agent, resourceId, threadId, requestContext }) =>
        (agent ?? this.getCurrentAgent(session)).subscribeToThread({
          resourceId,
          threadId,
          withInitialHistory: true,
          requestContext: await this.buildRequestContext(session, requestContext),
        }),
      buildStreamOptions: input => this.buildAgentMessageStreamOptions({ session, ...input }),
      buildSharedRunOptions: (requestContext, run) => this.buildSharedRunOptions(session, requestContext, run),
      resolveModeActiveTools: (modeId, requestContext) => this.resolveModeActiveTools(session, modeId, requestContext),
      onSessionDeleted: listener =>
        this.onSessionDeleted(deleted => {
          if (deleted === session) listener();
        }),
      buildToolsets: requestContext => this.buildToolsets(session, requestContext),
      buildRequestContext: (requestContext, scope) => this.buildRequestContext(session, requestContext, scope),
      authorizeExecute: requestContext =>
        this.requireAgentControllerFGA({
          permission: MastraFGAPermissions.AGENT_CONTROLLER_EXECUTE,
          requestContext,
          resourceId: session.identity.getResourceId(),
          sessionId: session.identity.getId(),
        }),
      generateId: () => this.generateId(),
      resolveTransitionModeId: modeId => this.resolveTransitionModeId(session, modeId),
      saveSystemReminder: input => this.saveSystemReminder(session, input),
    });

    // Seed the selected model: an explicit initialState.currentModelId wins,
    // otherwise fall back to the default mode's model. The model lives on the
    // session, not in persisted state, so initialState.currentModelId is read
    // here as a construction-time input only.
    const initialModelId = (this.config.initialState as { currentModelId?: string } | undefined)?.currentModelId;
    const defaultModelId = initialModelId || defaultMode.defaultModelId || '';
    session.model.setDefault({ modelId: defaultModelId });
    if (defaultModelId) {
      session.model.set({ modelId: defaultModelId });
    }

    return session;
  }

  /**
   * Create a new, fully-wired {@link Session} and bring it online: it starts in
   * the default mode with the seeded model, is connected to the AgentController's shared
   * machinery (agent, storage/lock, config catalog), and normally has a current
   * thread (the most recent matching thread, or a freshly created one). When
   * `createInitialThread` is false and no thread matches, the returned session
   * has no current thread; the first operation that needs one (sending a
   * message, {@link SessionThread.ensureId}) creates it.
   *
   * The AgentController owns no session of its own — every consumer creates its own
   * session and drives all work through it (`session.sendMessage`,
   * `session.mode.switch`, `session.thread.*`, `session.subscribe`, ...). In a
   * server / multiplayer setting, each request / thread / user gets its own
   * session, isolated from every other: independent event bus, mode, model,
   * state, and current thread.
   *
   * Call {@link init} once before creating sessions so shared storage and
   * workspace are ready.
   *
   * @param id - Stable session identifier (mirrors `SessionRecord.id`). Sessions are looked up by this id
   *   ({@link getSession}); several sessions may share one resourceId. Defaults to the resolved `resourceId`.
   * @param ownerId - Stable session owner (mirrors `SessionRecord.ownerId`). Defaults to the controller `id`.
   * @param resourceId - Memory resource to bind this session to. Defaults to the controller `resourceId` or `id`.
   * @param createInitialThread - Create a thread when no existing thread matches. Defaults to true.
   * @param resumeOnly - Only return a live session or recover one from a stored thread; never start a new conversation.
   * @param resumeLatestThread - Bind the most recent matching thread when no `threadId` is given. Defaults to true.
   */
  async createSession({
    resourceId,
    ownerId,
    id,
    tags,
    threadId,
    createInitialThread = true,
    resumeOnly = false,
    resumeLatestThread = true,
    workspace,
    browser,
    requestContext,
    authorizeThread,
  }: {
    resourceId?: string;
    id?: string;
    ownerId?: string;
    /**
     * Arbitrary string tags that scope this session. Each tag is seeded into the
     * session's state and used to filter initial thread selection: a thread is a
     * resume candidate only when its metadata matches every provided tag. This
     * lets worktrees sharing a resourceId each resume their own thread (via a
     * `projectPath` tag) and leaves room for future scoping dimensions without
     * changing the API. Falls back to `initialState` when omitted.
     */
    tags?: Record<string, string>;
    /** Exact thread id to bind during session creation. Existing threads are resumed; missing threads are created with this id. */
    threadId?: string;
    /** Create a thread when no existing thread matches. Set false to defer creation until first use, so unused sessions leave no empty thread behind. */
    createInitialThread?: boolean;
    /**
     * Return the live session, or rebuild a lost one (e.g. after a restart) bound to the most recent stored
     * thread in its scope. Never creates a thread: throws {@link SessionNotStartedError} when there is no
     * live session and no stored thread to recover, so writes cannot start a conversation on a thread the
     * caller never asked for.
     */
    resumeOnly?: boolean;
    /**
     * Bind the most recent thread in this session's scope when no `threadId` is given. Set false to start
     * a new conversation instead: a new thread, or none until first use when `createInitialThread` is false.
     * Applies only when the session is created; a live session keeps its current thread.
     */
    resumeLatestThread?: boolean;
    workspace?: Workspace;
    browser?: MastraBrowser;
    requestContext?: RequestContext;
    /** Called with the selected thread before an existing thread is bound or a missing thread is created. */
    authorizeThread?: (input: { threadId: string; exists: boolean }) => Promise<void>;
  } = {}): Promise<Session<TState>> {
    const effectiveResourceId = resourceId ?? this.config.resourceId ?? this.config.id;
    const effectiveSessionId = id ?? effectiveResourceId;
    const effectiveOwnerId = ownerId ?? this.config.id;
    const registryKey = effectiveSessionId;

    await this.requireAgentControllerFGA({
      permission: MastraFGAPermissions.AGENT_CONTROLLER_EXECUTE,
      requestContext,
      resourceId: effectiveResourceId,
      sessionId: effectiveSessionId,
    });

    // Get-or-create loop: a session id maps to exactly one durable session per
    // AgentController. Asking for the same session id twice returns the same
    // session, so a user/thread always resumes their own session and
    // notification delivery reuses it rather than spawning a split-brain
    // duplicate. Cache the in-flight promise so concurrent calls for the same
    // session id resolve to one session.
    //
    // The loop also serializes against concurrent deleteSession: if a deletion
    // is in progress (or starts during an await), wait for it to finish, then
    // retry so the caller gets a fresh session instead of a torn-down one.
    for (;;) {
      // Wait for any in-progress deletion before looking up the registry.
      let pendingDeletion = this.#deletionsInProgress.get(registryKey);
      if (pendingDeletion) await pendingDeletion;

      const existing = this.#sessionsById.get(registryKey);
      if (existing) {
        const session = await existing;
        // A deletion may have started during the await (tracked in
        // #deletionsInProgress, and on the session itself in
        // #sessionsBeingDeleted + #sessionDeletionPromises).
        pendingDeletion = this.#deletionsInProgress.get(registryKey);
        if (pendingDeletion) {
          await pendingDeletion;
          continue;
        }
        if (this.#sessionsBeingDeleted.has(session)) {
          const sessionDeletion = this.#sessionDeletionPromises.get(session);
          if (sessionDeletion) await sessionDeletion;
          // Evict the dead session's registry entry so the retry finds a
          // fresh slot instead of the same dead session forever.
          this.#sessionsById.delete(registryKey);
          continue;
        }
        // Authorization above ran against the caller's resource. A session id is
        // not a secret, so never hand a live session on another resource to a
        // caller that named its own.
        if (resourceId !== undefined && session.identity.getResourceId() !== resourceId) {
          throw new Error(`Session ${registryKey} belongs to another resource`);
        }
        // A caller that named no resource gets the session's own, so authorize against that.
        if (resourceId === undefined && session.identity.getResourceId() !== effectiveResourceId) {
          await this.requireAgentControllerFGA({
            permission: MastraFGAPermissions.AGENT_CONTROLLER_EXECUTE,
            requestContext,
            resourceId: session.identity.getResourceId(),
            sessionId: effectiveSessionId,
          });
        }
        // An exact thread binding is part of the createSession contract
        // ("existing threads are resumed; missing threads are created with this
        // id"), so honor it on cached sessions too. Without this, whichever
        // request creates the session first wins: a thread-agnostic caller (SSE
        // subscribe, message listing) racing ahead of an exact-thread create
        // would leave the session bound to a different thread and the requested
        // thread never created.
        if (threadId && session.thread.getId() !== threadId) {
          const existingThread = await session.thread.getById({ threadId });
          if (existingThread?.resourceId !== undefined && existingThread.resourceId !== effectiveResourceId) {
            throw new Error(`Thread not found: ${threadId}`);
          }
          await authorizeThread?.({ threadId, exists: Boolean(existingThread) });
          if (existingThread) {
            if (existingThread.resourceId !== session.identity.getResourceId()) {
              throw new Error(`Thread not found: ${threadId}`);
            }
            await session.thread.switch({ threadId, requestContext });
          } else if (resumeOnly) {
            // The thread was deleted after the resume was checked: resuming never creates one.
            throw new SessionNotStartedError(effectiveResourceId);
          } else {
            await session.thread.create({ id: threadId, requestContext });
          }
        } else if (createInitialThread && !resumeOnly && session.thread.getId() === null) {
          await session.thread.create({ requestContext });
        }
        // Another replica may have switched the thread's model since this session was cached.
        await session.model.syncFromPersisted();
        // A deletion may have started during the awaits above.
        pendingDeletion = this.#deletionsInProgress.get(registryKey);
        if (pendingDeletion) {
          await pendingDeletion;
          continue;
        }
        if (this.#sessionsBeingDeleted.has(session)) {
          const sessionDeletion = this.#sessionDeletionPromises.get(session);
          if (sessionDeletion) await sessionDeletion;
          // Evict the dead session's registry entry so the retry finds a
          // fresh slot instead of the same dead session forever.
          this.#sessionsById.delete(registryKey);
          continue;
        }
        return session;
      }

      const creation = this.#createSessionForResource(effectiveOwnerId, effectiveSessionId, effectiveResourceId, tags, {
        threadId,
        createInitialThread: resumeOnly ? false : createInitialThread,
        resumeOnly,
        resumeLatestThread,
        workspace,
        browser,
        requestContext,
        authorizeThread,
      });
      this.#sessionsById.set(registryKey, creation);
      try {
        const session = await creation;
        // A deletion may have started during creation.
        pendingDeletion = this.#deletionsInProgress.get(registryKey);
        if (pendingDeletion) {
          await pendingDeletion;
          continue;
        }
        return session;
      } catch (error) {
        // Don't cache a failed creation — let the next call retry.
        if (this.#sessionsById.get(registryKey) === creation) {
          this.#sessionsById.delete(registryKey);
        }
        throw error;
      }
    }
  }

  async #createSessionForResource(
    ownerId: string,
    id: string,
    effectiveResourceId: string,
    tags?: Record<string, string>,
    overrides?: {
      threadId?: string;
      createInitialThread?: boolean;
      resumeOnly?: boolean;
      resumeLatestThread?: boolean;
      workspace?: Workspace;
      browser?: MastraBrowser;
      requestContext?: RequestContext;
      authorizeThread?: (input: { threadId: string; exists: boolean }) => Promise<void>;
    },
  ): Promise<Session<TState>> {
    // Seed the session's tags into its state so thread tagging + the workspace
    // factory resolve against this session's scope (e.g. its `projectPath`), not
    // the controller-global default (which, on a multi-session server, may point at
    // a different repo).
    const requestContext = overrides?.requestContext ?? new RequestContext();
    let initialState = structuredClone(this.config.initialState);
    if (tags && Object.keys(tags).length > 0) {
      initialState = { ...initialState, ...tags } as TState;
    }
    // Check before provisioning a workspace, so a refused resume leaves nothing behind.
    if (overrides?.resumeOnly) {
      await this.#requireRecoverableThread(effectiveResourceId, tags, initialState, overrides.threadId);
    }
    const defaultMode = this.#defaultMode;
    // A dynamic workspace can hold this context past session creation (e.g. a
    // remote sandbox pins its root on the first file operation). Once the
    // session exists, route state through it so late writes are not lost on
    // this pre-session copy.
    let liveSession: Session<TState> | undefined;
    const readState = (): Readonly<TState> =>
      liveSession ? liveSession.state.get() : (initialState as Readonly<TState>);
    const writeState = async (updates: Partial<TState>): Promise<void> => {
      if (liveSession) await liveSession.state.set(updates);
      else initialState = { ...initialState, ...updates };
    };
    const updateState = async <TResult>(
      updater: AgentControllerRequestStateUpdater<TState, TResult>,
    ): Promise<TResult> => {
      if (liveSession) return liveSession.state.update(updater);
      const result = await updater(initialState as Readonly<TState>);
      // The session may have been created while the updater ran.
      if (result.updates) await writeState(result.updates);
      return result.result;
    };
    requestContext.set('controller', {
      controllerId: this.id,
      harnessId: this.id,
      state: initialState,
      getState: readState,
      setState: writeState,
      updateState,
      threadId: null,
      resourceId: effectiveResourceId,
      sessionId: id,
      session: {
        id,
        ownerId,
        resourceId: effectiveResourceId,
        modeId: defaultMode.id,
        modelId: defaultMode.defaultModelId ?? '',
        state: { get: readState, set: writeState, update: updateState },
      },
      getSubagentModelId: (params?: { agentType?: string }) => {
        const sub = this.config.subagents?.find(s => s.id === params?.agentType);
        return sub?.defaultModelId ?? null;
      },
    });

    let workspaceToConnect = overrides?.workspace ?? this.workspace;
    if (typeof workspaceToConnect === 'function') {
      workspaceToConnect = await resolveDynamicArgument(workspaceToConnect, {
        requestContext,
        mastra: this.getMastra(),
      });
    }

    let browserToConnect = overrides?.browser ?? this.browser;
    if (typeof browserToConnect === 'function') {
      browserToConnect = await resolveDynamicArgument(browserToConnect, {
        requestContext,
        mastra: this.getMastra(),
      });
    }

    const session = this.#wireSession(
      new Session({
        resourceId: effectiveResourceId,
        id,
        ownerId,
        tags,
        state: {
          initialState,
          stateSchema: this.config.stateSchema,
        },
        workspace: workspaceToConnect,
        browser: browserToConnect,
      }),
    );
    liveSession = session;

    if (overrides?.threadId) {
      const existingThread = await session.thread.getById({ threadId: overrides.threadId });
      if (existingThread?.resourceId !== undefined && existingThread.resourceId !== effectiveResourceId) {
        throw new Error(`Thread not found: ${overrides.threadId}`);
      }
      await overrides.authorizeThread?.({ threadId: overrides.threadId, exists: Boolean(existingThread) });
      if (existingThread) {
        await this.config.threadLock?.acquire(existingThread.id);
        session.thread.set({ threadId: existingThread.id });
        await session.thread.loadMetadata({ preserveTokenUsageOnFailure: false });
        await session.thread.ensureCurrentSubscription(requestContext);
      } else if (overrides.resumeOnly) {
        // The thread was deleted after #requireRecoverableThread checked it: resuming never creates one.
        throw new SessionNotStartedError(effectiveResourceId);
      } else {
        await session.thread.create({ id: overrides.threadId, requestContext });
      }
    } else if (overrides?.resumeLatestThread === false && !overrides.resumeOnly) {
      if (overrides.createInitialThread !== false) await session.thread.create({ requestContext });
    } else {
      // Same scope `thread.create()` stamps, matched strictly: a thread outside
      // this session's scope — including one carrying no scope at all — belongs
      // to nobody here and must not be auto-resumed.
      const scopeEntries = Object.entries(session.getThreadScope());
      let metadata: Record<string, unknown> | undefined;
      try {
        if (scopeEntries.length > 0) metadata = validateStorageMetadataFilter(Object.fromEntries(scopeEntries));
      } catch {
        // Unsupported scope keys can still be matched exactly after loading threads.
      }

      const candidates = await this.queryThreads({
        resourceId: session.identity.getResourceId(),
        metadata,
        limit: scopeEntries.length > 0 && metadata === undefined ? undefined : 1,
        matchesScope: thread => {
          const values = (thread.metadata as Record<string, unknown> | undefined) ?? {};
          return scopeEntries.every(([key, value]) => values[key] === value);
        },
      });

      if (candidates.length === 0 && overrides?.createInitialThread !== false) {
        await session.thread.create({ requestContext });
      } else if (candidates.length > 0) {
        const mostRecent = [...candidates].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0]!;
        await overrides?.authorizeThread?.({ threadId: mostRecent.id, exists: true });
        await this.config.threadLock?.acquire(mostRecent.id);
        session.thread.set({ threadId: mostRecent.id });
        await session.thread.loadMetadata({ preserveTokenUsageOnFailure: false });
        await session.thread.ensureCurrentSubscription(requestContext);
      }
    }

    session.setParkedApprovalsRequestContext(requestContext);
    await this.#notifySessionCreated(session);
    // A run may have parked on approval before this process (or a session-created
    // hook) installed the rule that allows or denies it.
    await session.applyToolPolicyToParkedApprovals();
    return session;
  }

  /**
   * Throw {@link SessionNotStartedError} unless a stored thread exists that a new session for this
   * resource would bind to. Mirrors the scope matching in {@link AgentController.#createSessionForResource}.
   */
  async #requireRecoverableThread(
    resourceId: string,
    tags: Record<string, string> | undefined,
    initialState: Partial<TState> | undefined,
    threadId: string | undefined,
  ): Promise<void> {
    if (threadId) {
      const thread = await this.queryThreadById({ threadId });
      if (thread?.resourceId === resourceId) return;
      throw new SessionNotStartedError(resourceId);
    }
    const tagScope = Object.entries(tags ?? {}).filter(([key]) => !isReservedThreadMetadataKey(key));
    const { projectPath } = (initialState ?? {}) as { projectPath?: string };
    const scopeEntries = tagScope.length > 0 ? tagScope : projectPath ? [['projectPath', projectPath] as const] : [];
    let metadata: Record<string, unknown> | undefined;
    let filterable = true;
    try {
      if (scopeEntries.length > 0) metadata = validateStorageMetadataFilter(Object.fromEntries(scopeEntries));
    } catch {
      filterable = false;
    }
    const threads = await this.queryThreads({
      resourceId,
      metadata: filterable ? metadata : undefined,
      limit: filterable ? 1 : undefined,
      matchesScope: thread => {
        const values = (thread.metadata as Record<string, unknown> | undefined) ?? {};
        return scopeEntries.every(([key, value]) => values[key] === value);
      },
    });
    if (threads.length === 0) throw new SessionNotStartedError(resourceId);
  }

  /**
   * Resolve a live session by its session id (the `id` passed to
   * {@link createSession}, which defaults to the resourceId). Returns
   * `undefined` when no live session has that id. Used by notification
   * delivery to run woken signals as the session that owns the target thread,
   * rather than an arbitrary session.
   */
  async getSession(sessionId: string, requestContext?: RequestContext): Promise<Session<TState> | undefined> {
    const session = await this.#sessionsById.get(sessionId);
    await this.requireAgentControllerFGA({
      permission: MastraFGAPermissions.AGENT_CONTROLLER_READ,
      requestContext,
      resourceId: session?.identity.getResourceId(),
      sessionId,
    });
    // Another replica may have switched the thread's model since this session was cached.
    await session?.model.syncFromPersisted();
    return session;
  }

  /**
   * Tear down the live session with this session id.
   * This only removes runtime state; persisted threads and messages remain.
   * Returns `false` when no live session is registered.
   */
  async deleteSession({ sessionId }: { sessionId: string }): Promise<boolean> {
    const registryKey = sessionId;

    // Don't start a second deletion for the same key.
    if (this.#deletionsInProgress.has(registryKey)) return false;

    const pending = this.#sessionsById.get(registryKey);
    if (!pending) return false;

    // Track the deletion by registry key and set it synchronously, before any
    // await, so a concurrent createSession that resumes from `await existing`
    // sees the flag and waits instead of returning a session being torn down.
    const deletion: { tolerantPromise?: Promise<void> } = {};
    const deletionPromise = (async () => {
      const session = await pending;
      this.#sessionsBeingDeleted.add(session);
      // tolerantPromise is set synchronously below before this microtask runs.
      this.#sessionDeletionPromises.set(session, deletion.tolerantPromise!);
      void session.abort({ localOnly: true });
      try {
        // Unbinding supersedes the abort's deferred teardown, so let it finish first.
        await session.abortSettled();
        await session.thread.clearAndReleaseLock();
      } finally {
        // Notify inside the finally: even when lock release fails the session
        // is deregistered for good, and listeners mirror the registry.
        await this.#dropSessionFromRegistry(registryKey, session);
        this.#notifySessionDeleted(session);
      }
    })();
    // Waiters only need to know when teardown finished, not why it failed.
    // Without this, a clearAndReleaseLock rejection would propagate to every
    // createSession caller that happened to await the in-progress deletion.
    const tolerantPromise = deletionPromise.then(
      () => undefined,
      () => undefined,
    );
    deletion.tolerantPromise = tolerantPromise;
    this.#deletionsInProgress.set(registryKey, tolerantPromise);
    try {
      await deletionPromise;
      return true;
    } finally {
      this.#deletionsInProgress.delete(registryKey);
    }
  }

  // ===========================================================================
  // Accessors
  // ===========================================================================

  /**
   * Access the Mastra instance backing this AgentController.
   *
   * Returns the parent Mastra when this AgentController is registered on one (see
   * {@link __registerMastra}); otherwise the internal Mastra created during
   * `init()` when storage is configured.
   *
   * Useful for scorer registration, observability access, and eval tooling.
   */
  getMastra(): Mastra | undefined {
    return this.#externalMastra ?? this.#internalMastra;
  }

  /** @internal */
  async requireAgentControllerFGA({
    permission,
    requestContext,
    resourceId,
    sessionId,
  }: {
    permission: MastraFGAPermissionInput;
    requestContext?: RequestContext;
    resourceId?: string;
    sessionId?: string;
  }): Promise<void> {
    const fgaProvider = this.getMastra()?.getServer()?.fga;
    if (!fgaProvider) return;

    const user = requestContext?.get('user');
    const actor = requestContext?.get('actor') as ActorSignal | undefined;
    if (!user && !actor) return;

    const { requireFGA } = await import('../auth/ee/fga-check');
    await requireFGA({
      fgaProvider,
      user,
      resource: { type: 'agent-controller', id: this.id },
      permission,
      requestContext,
      actor,
      context: resourceId ? { resourceId } : undefined,
      metadata: {
        controllerId: this.id,
        resourceId,
        sessionId,
      },
    });
  }

  /**
   * Whether a workspace is configured on this AgentController (static instance, dynamic
   * factory, or config object). Sessions without an explicit workspace override
   * fall back to this.
   */
  hasWorkspace(): boolean {
    return this.workspace !== undefined;
  }

  /**
   * Whether the AgentController-level static workspace has been explicitly initialized.
   * Dynamic factory workspaces have no controller-level readiness state.
   */
  isWorkspaceReady(): boolean {
    if (typeof this.workspace === 'function') return true;
    return this.workspace?.status === 'ready';
  }

  /**
   * The AgentController-level workspace, if it is a static instance. Dynamic factory
   * workspaces are not resolved here — use {@link resolveWorkspace} to resolve
   * a factory against a session's request context.
   */
  getWorkspace(): Workspace | undefined {
    return typeof this.workspace === 'function' ? undefined : (this.workspace ?? undefined);
  }

  /**
   * The workspace this session runs against, for code paths outside the request
   * flow (e.g. slash commands). Sessions resolve their workspace once at
   * creation — dynamic factories included — so this returns that instance
   * rather than re-resolving, and only falls back to the factory for a session
   * created without one.
   */
  async resolveWorkspace({
    session,
    requestContext,
  }: {
    session: Session<TState>;
    requestContext?: RequestContext;
  }): Promise<Workspace | undefined> {
    const sessionWorkspace = session.getWorkspace();
    if (sessionWorkspace) return sessionWorkspace;
    if (typeof this.workspace !== 'function') return this.workspace ?? undefined;
    const ctx = await this.buildRequestContext(session, requestContext);
    return (
      (await resolveDynamicArgument(this.workspace, { requestContext: ctx, mastra: this.getMastra() })) ?? undefined
    );
  }

  /**
   * Register this AgentController on a parent Mastra. Called by Mastra during
   * construction when a harness is passed in its config. Once registered, the
   * AgentController uses the parent Mastra (its storage, agents, gateways, and
   * observability) instead of building its own internal one during `init()`.
   *
   * @internal
   */
  __registerMastra(mastra: Mastra): void {
    this.#externalMastra = mastra;

    // If `init()` already built an internal Mastra before we were wired to a
    // parent, drop it: the parent now owns storage/agents/observability, but the
    // orphaned internal instance still holds a global scorer hook that fires
    // (and fails to resolve the scorer) on every scorer run. Release it.
    if (this.#internalMastra) {
      this.#internalMastra.__unregisterHooks();
      this.#internalMastra = undefined;
    }
  }

  /**
   * Resolve the storage this AgentController reads and writes through.
   *
   * When registered on a parent Mastra, the AgentController inherits that Mastra's
   * configured storage so the host and its Harnesses persist to a single store.
   * A standalone AgentController falls back to its own `config.storage`.
   */
  #resolveStorage(): MastraCompositeStore | undefined {
    return this.#externalMastra?.getStorage() ?? this.config.storage;
  }

  /**
   * Sets or updates the harness-level browser and propagates it to mode agents.
   */
  setBrowser(browser: MastraBrowser | undefined): void {
    this.browser = browser;

    for (const agent of this.backingAgents()) {
      agent.setBrowser(browser);
    }
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  /**
   * Initialize the harness by loading storage and propagating runtime services.
   * Workspaces initialize lazily when used. Must be called before using the harness. Idempotent: repeated calls
   * return the same in-flight/completed initialization instead of rebuilding
   * the internal Mastra instance (which would orphan registered agents).
   */
  async init(): Promise<void> {
    this.initPromise ??= this.runInit();
    return this.initPromise;
  }

  /**
   * Initialize only what read-only queries need: the storage layer (either a
   * fresh internal Mastra wrapping the configured storage, or the inherited
   * parent Mastra's storage). Skips workspace/sandbox provisioning entirely.
   *
   * Idempotent and safe to call from every read query; the underlying
   * MastraCompositeStore init dedupes.
   */
  async initStorage(): Promise<void> {
    this.#storageInitPromise ??= this.runStorageInit();
    return this.#storageInitPromise;
  }

  #storageInitPromise?: Promise<void>;

  private async runStorageInit(): Promise<void> {
    // Create an internal Mastra instance so mode agents share the run state
    // needed to persist and resume tool approvals, even without configured storage.
    // We init storage through Mastra's proxied storage so augmentWithInit
    // tracks it and won't double-init.
    //
    // Skip this when registered on a parent Mastra: that Mastra already owns
    // storage/agents/gateways, and getMastra() resolves to it.
    if (!this.#externalMastra) {
      const enabledGateways = this.config.gateways?.filter(gateway => gateway.shouldEnable?.() ?? true);
      const gateways = enabledGateways?.length
        ? Object.fromEntries(enabledGateways.map(gateway => [gateway.id, gateway]))
        : undefined;

      this.#internalMastra = new Mastra({
        logger: false,
        ...(this.config.storage ? { storage: this.config.storage } : {}),
        ...(this.config.backgroundTasks ? { backgroundTasks: this.config.backgroundTasks } : {}),
        ...(this.config.pubsub ? { pubsub: this.config.pubsub } : {}),
        ...(this.config.observability ? { observability: this.config.observability } : {}),
        ...(gateways ? { gateways } : {}),
      });
      this.#internalMastra.__setStandaloneAgentController(this);
      await this.#internalMastra.getStorage()!.init();
    } else if (this.#externalMastra) {
      // Registered on a parent Mastra: don't build an internal Mastra, but make
      // sure the inherited storage is initialized before any session reads or
      // writes through it. Init is idempotent on MastraCompositeStore, so this
      // is safe even when the parent already initialized it.
      await this.#externalMastra.getStorage()?.init();
    }
  }

  private async runInit(): Promise<void> {
    await this.initStorage();

    // Runs on a thread are coordinated through the agent's pubsub. When an
    // application's agent backs a mode of a controller with no pubsub of its
    // own, keep every backing agent on that application's event bus rather than
    // the internal Mastra's, so the controller's runs and the application's
    // other runs on a thread see each other.
    if (this.#internalMastra && !this.config.pubsub) {
      for (const agent of this.backingAgents()) {
        const owner = agent.getMastraInstance();
        if (owner && owner !== this.#internalMastra && !agent.hasOwnPubSub()) {
          this.#applicationPubSub = owner.pubsub;
          break;
        }
      }
    }

    // Propagate harness-level Mastra, memory, workspace, browser, and pubsub
    // to the agent(s) that back each mode. Workspaces initialize lazily when used.
    for (const agent of this.backingAgents()) {
      this.propagateRuntimeServicesToAgent(agent);
    }

    this.startIntervals();
  }

  private async getMemoryStorage(): Promise<MemoryStorage> {
    const storage = this.#resolveStorage();
    if (!storage) {
      throw new Error('Storage is not configured on this AgentController');
    }
    const memoryStorage = await storage.getStore('memory');
    if (!memoryStorage) {
      throw new Error('Storage does not have a memory domain configured');
    }
    return memoryStorage;
  }

  /**
   * The shared-host storage gateway the Session's thread domain reads/writes
   * through. The Session owns the thread-domain logic; this adapter maps raw
   * storage rows to AgentController types and uses the active session only when
   * resolving configured memory for a clone.
   */
  private createThreadDataStore(session: Session<TState>): ThreadDataStore {
    let resolvedMemory: Promise<MastraMemory> | undefined;
    const getConfiguredMemory = async () => {
      if (!this.config.memory) return undefined;
      resolvedMemory ??= this.resolveMemory(session);
      try {
        return await resolvedMemory;
      } catch (error) {
        if (error instanceof Error && error.message === 'Dynamic memory factory returned empty value') {
          resolvedMemory = undefined;
          return undefined;
        }
        throw error;
      }
    };
    const listThreads: ThreadDataStore['listThreads'] = async ({ resourceId, includeForkedSubagents, metadata }) => {
      const memory = await getConfiguredMemory();
      if (!memory || typeof memory.listThreads !== 'function') {
        return this.queryThreads({ resourceId, includeForkedSubagents, metadata });
      }
      const result = await memory.listThreads({
        filter: {
          ...(resourceId === undefined ? {} : { resourceId }),
          ...(metadata === undefined ? {} : { metadata }),
        },
        perPage: false,
      });
      return (
        includeForkedSubagents
          ? result.threads
          : result.threads.filter(thread => thread.metadata?.forkedSubagent !== true)
      ).map(thread => ({ ...thread, title: thread.title ?? undefined }));
    };
    return {
      listThreads,
      controllerId: this.id,
      getStorageById: ({ threadId }) => this.queryThreadById({ threadId }),
      // Without controller storage, thread rows live only in the configured memory.
      listStorageThreads: input => (this.#resolveStorage() ? this.queryThreads(input) : listThreads(input)),
      getById: async ({ threadId }) => {
        // Thread rows are controller state and persistThreadRow always writes
        // them to controller storage when it exists, so read them there, as
        // main does; a miss is a miss. The configured memory resolves the host's
        // memory factory, which can need a caller the run hasn't bound (createSession
        // probes a not-yet-created thread id), so it is asked only when the
        // controller has no storage or storage refuses a shared-history branch row.
        const readFromMemory = async () => {
          const memory = await getConfiguredMemory();
          return memory && typeof memory.getThreadById === 'function'
            ? ((await memory.getThreadById({ threadId })) ?? null)
            : null;
        };
        let thread: AgentControllerThread | StorageThreadType | null;
        if (this.#resolveStorage()) {
          try {
            thread = await this.queryThreadById({ threadId });
          } catch (error) {
            if (!isBranchingUnsupportedError(error)) throw error;
            thread = await readFromMemory();
            // The controller row still owns the thread: a caller memory on another
            // store must not substitute a row that claims a different resource.
            const controllerRow = await (await this.getMemoryStorage()).getThreadById({ threadId });
            if (!thread || controllerRow?.resourceId !== thread.resourceId) throw error;
          }
        } else {
          thread = await readFromMemory();
        }
        return thread ? { ...thread, title: thread.title ?? undefined } : null;
      },
      listMessages: async ({ threadId, limit }) => {
        // Read controller storage first, as main does, for the same reason as getById: the
        // configured memory can need a caller this read has no context for. Only a thread
        // that storage refuses as a shared-history branch row is read through memory.
        if (this.#resolveStorage()) {
          try {
            if (limit !== undefined) {
              const result = await this.queryThreadMessages({
                threadId,
                perPage: limit,
                page: 0,
                orderBy: { field: 'createdAt', direction: 'DESC' },
              });
              return { ...result, messages: result.messages.reverse() };
            }
            return await this.queryThreadMessages({
              threadId,
              perPage: false,
              orderBy: { field: 'createdAt', direction: 'ASC' },
            });
          } catch (error) {
            if (!isBranchingUnsupportedError(error)) throw error;
          }
        }
        const memory = await getConfiguredMemory();
        if (memory) {
          const result = await memory.recall({
            threadId,
            perPage: limit ?? false,
            page: 0,
            orderBy: { field: 'createdAt', direction: limit === undefined ? 'ASC' : 'DESC' },
            // This is a raw UI/storage read, not an LLM prompt: the controller
            // thread history must surface persisted signal messages (goal judge,
            // notification inbox) exactly like the raw storage path did.
            hideSignals: false,
          });
          // `recall()` runs results through MessageList, which canonicalizes to
          // chronological (oldest-first) order regardless of the query direction
          // above — already the contract this store must return. Do not re-reverse.
          const messages = result.messages.map(message => this.convertToControllerMessage(message));
          return { ...result, messages };
        }
        if (limit !== undefined) {
          const result = await this.queryThreadMessages({
            threadId,
            perPage: limit,
            page: 0,
            orderBy: { field: 'createdAt', direction: 'DESC' },
          });
          return { ...result, messages: result.messages.reverse() };
        }

        return this.queryThreadMessages({
          threadId,
          perPage: false,
          orderBy: { field: 'createdAt', direction: 'ASC' },
        });
      },
      firstUserMessages: async ({ threadIds }) => {
        // Storage first, like listMessages: session-created hooks call this before any caller
        // context exists, and resolving the configured memory can require one.
        if (this.#resolveStorage()) {
          try {
            return await this.queryFirstUserMessages({ threadIds });
          } catch (error) {
            if (!isBranchingUnsupportedError(error)) throw error;
          }
        }
        const memory = await getConfiguredMemory();
        if (!memory) return this.queryFirstUserMessages({ threadIds });
        const firstUserMessages = new Map<string, MastraDBMessage>();
        for (const threadId of threadIds) {
          const result = await memory.recall({
            threadId,
            perPage: false,
            orderBy: { field: 'createdAt', direction: 'ASC' },
          });
          const message = result.messages.find(isUserAuthoredMessage);
          if (message) firstUserMessages.set(threadId, this.convertToControllerMessage(message));
        }
        return firstUserMessages;
      },
      getMetadata: ({ threadId, key }) => this.readThreadMetadataValue(session, { threadId, key }),
      setMetadata: ({ threadId, key, value }) => this.writeThreadMetadataValue({ threadId, key, value }),
      deleteMetadata: ({ threadId, key }) => this.removeThreadMetadataValue({ threadId, key }),
      setMetadataValues: ({ threadId, values }) => this.writeThreadMetadataValues(threadId, values),
      getStorageMetadata: async ({ threadId }) => {
        if (!this.#resolveStorage()) return undefined;
        const thread = await (await this.getMemoryStorage()).getThreadById({ threadId });
        return thread ? ((thread.metadata as Record<string, unknown> | undefined) ?? {}) : null;
      },
      hasStorage: () => !!this.#resolveStorage(),
      saveThread: ({ thread }) => this.persistThreadRow(session, thread),
      deleteThread: ({ threadId, requestContext }) => this.deleteThreadRow({ session, threadId, requestContext }),
      cloneThread: ({ sourceThreadId, newThreadId, resourceId, title, metadata, options, requestContext }) =>
        this.cloneThreadRow({
          session,
          sourceThreadId,
          newThreadId,
          resourceId,
          title,
          metadata,
          options,
          requestContext,
          resolveSessionMemory: getConfiguredMemory,
        }),
      branchThread: async ({ sourceThreadId, branchPointMessageId, title, metadata }) =>
        this.branchThreadRow({
          session,
          sourceThreadId,
          branchPointMessageId,
          title,
          metadata,
          resolvedMemory: await getConfiguredMemory(),
        }),
      getThreadParent: async ({ threadId }) => this.getParentThreadRow(session, threadId),
      listThreadBranches: async ({ threadId, page, perPage }) =>
        this.listThreadBranchesRow(session, { threadId, page, perPage }),
      acquireLock: threadId => this.config.threadLock?.acquire(threadId) ?? Promise.resolve(),
      releaseLock: threadId => this.config.threadLock?.release(threadId) ?? Promise.resolve(),
      getModeIds: () => this.config.modes.map(m => m.id),
    };
  }

  /**
   * Persist a thread row into the controller's own storage (gateway primitive for
   * the Session thread domain).
   *
   * Thread rows are controller state — settings, titles and clone bookkeeping all
   * read them back from controller storage — so they go there even when a
   * configured memory resolves per caller to a different store. `callerMemory` is
   * passed only by clone, whose row also has to exist beside the messages the
   * caller's memory now holds.
   */
  private async persistThreadRow(
    _session: Session<TState> | undefined,
    thread: AgentControllerThread,
    _requestContext?: RequestContext,
    callerMemory?: MastraMemory,
  ): Promise<void> {
    // A session thread carries metadata read from storage; only adding or changing a reserved key is refused.
    const stored = this.#resolveStorage()
      ? await (await this.getMemoryStorage()).getThreadById({ threadId: thread.id })
      : await callerMemory?.getThreadById({ threadId: thread.id });
    assertNoReservedThreadBranchMetadata(thread.metadata, stored?.metadata);
    const persistedThread = {
      id: thread.id,
      resourceId: thread.resourceId,
      title: thread.title ?? '',
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      metadata: thread.metadata,
    };
    if (this.#resolveStorage()) await this.saveThreadRowToStorage(persistedThread);
    if (!callerMemory) return;
    const existing = await callerMemory.getThreadById({ threadId: persistedThread.id });
    if (existing) {
      await callerMemory.updateThread({
        id: persistedThread.id,
        title: persistedThread.title,
        metadata: persistedThread.metadata,
      });
      return;
    }
    await callerMemory.saveThread({ thread: persistedThread });
  }

  /** Write a thread row into the controller's own memory storage (no configured-memory path). */
  private async saveThreadRowToStorage(persistedThread: {
    id: string;
    resourceId: string;
    title: string;
    createdAt: Date;
    updatedAt: Date;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.#resolveStorage()) return;
    const memoryStorage = await this.getMemoryStorage();
    await assertRawControllerThreadAvailable({ threadId: persistedThread.id, memoryStorage });
    await memoryStorage.saveThread({ thread: persistedThread });
  }

  /**
   * Delete a thread from controller storage and, when memory is resolved per
   * caller, from the caller's memory as well so a clone's messages are not
   * left behind there (gateway primitive for the Session thread domain).
   */
  private async deleteThreadRow({
    session,
    threadId,
    requestContext,
  }: {
    session: Session<TState>;
    threadId: string;
    requestContext?: RequestContext;
  }): Promise<void> {
    const storage = this.#resolveStorage();
    if (!storage) return;
    // Delete through memory first: Memory.deleteThread reads the row to find
    // the resourceId it needs for observational-memory cleanup, and if the
    // controller row goes first a failure here leaves nothing to retry against.
    // Some adapters throw when the thread is missing, so each store is only
    // asked to delete a row it has: a thread made with create() exists only in
    // controller storage, and when both resolve to the same store the first
    // delete already removed it.
    // Agents write tasks and goals to this store. Memory.deleteThread runs first
    // when configured: it can reject the delete (e.g. a thread with child
    // branches), and state must survive that. Without Memory, nothing can reject,
    // so state is cleared before the controller row goes and a failure here
    // leaves the thread in place to retry.
    if (this.config.memory) {
      const memory = await this.resolveMemory(session, requestContext);
      if (await memory.getThreadById({ threadId })) await memory.deleteThread(threadId);
    }
    await (await storage.getStore('threadState'))?.deleteAllStates({ threadId });
    const memoryStorage = await this.getMemoryStorage();
    if (await memoryStorage.getThreadById({ threadId })) await memoryStorage.deleteThread({ threadId });
  }

  /** Clone a thread (and messages) via the host's memory (gateway primitive for the Session thread domain). */
  private async cloneThreadRow({
    session,
    sourceThreadId,
    newThreadId,
    resourceId,
    title,
    metadata,
    options,
    requestContext,
    resolveSessionMemory,
  }: {
    session: Session<TState>;
    sourceThreadId: string;
    newThreadId?: string;
    resourceId: string;
    title?: string;
    metadata?: Record<string, unknown>;
    options?: StorageCloneThreadInput['options'];
    requestContext?: RequestContext;
    resolveSessionMemory?: () => Promise<MastraMemory | undefined>;
  }): Promise<AgentControllerThread> {
    const storage = this.#resolveStorage();
    const { contextWindowOnly, ...storageOptions } = options ?? {};
    if (
      contextWindowOnly &&
      (storageOptions.messageFilter !== undefined || storageOptions.messageLimit !== undefined)
    ) {
      throw new Error(
        'contextWindowOnly copies only the messages in the context window and cannot be combined with messageFilter or messageLimit',
      );
    }
    const callerMemory = this.config.memory ? await this.resolveMemory(session, requestContext) : undefined;
    const memory = callerMemory ? callerMemory : storage ? await storage.getStore('memory') : undefined;
    if (!memory) {
      throw new Error(
        storage ? 'Storage does not have a memory domain configured' : 'Memory is not configured on this Harness',
      );
    }

    if (!this.config.memory) {
      // Without configured memory, `memory` is the controller storage's memory domain.
      const memoryStorage = await this.getMemoryStorage();
      await assertRawControllerThreadAvailable({ threadId: sourceThreadId, memoryStorage });
      if (newThreadId) {
        const destination = await assertRawControllerThreadAvailable({ threadId: newThreadId, memoryStorage });
        if (destination) {
          throw createThreadBranchError('BRANCH_MUTATION_CONFLICT', 'A thread with the requested ID already exists.');
        }
      }
    }
    // Memory reads contextWindowOnly itself; raw storage has no observations, so it copies every
    // message and never sees the option.
    const cloneOptions = callerMemory ? options : options && storageOptions;
    const result = await memory.cloneThread({
      sourceThreadId,
      newThreadId,
      resourceId,
      title,
      metadata,
      ...(cloneOptions ? { options: cloneOptions } : {}),
    });
    const cloned: AgentControllerThread = {
      id: result.thread.id,
      resourceId: result.thread.resourceId,
      title: result.thread.title ?? 'Cloned Thread',
      createdAt: result.thread.createdAt,
      updatedAt: result.thread.updatedAt,
      metadata: result.thread.metadata,
    };
    // A per-user memory may live in a different store than the controller's
    // thread rows; mirror the row so getById, listing, and ownership checks see it.
    if (callerMemory) {
      try {
        await this.persistThreadRow(session, cloned, undefined, callerMemory);
      } catch (error) {
        // Without the controller row the clone is unreachable; remove it rather than orphan it.
        await callerMemory.deleteThread(cloned.id).catch(() => {});
        throw error;
      }
    }
    return cloned;
  }

  /** Branch a thread at a fork-point message via the host's memory (gateway primitive for the Session thread domain). */
  private async branchThreadRow({
    session,
    sourceThreadId,
    branchPointMessageId,
    title,
    metadata,
    resolvedMemory,
  }: {
    session: Session<TState>;
    sourceThreadId: string;
    branchPointMessageId: string;
    title?: string;
    metadata?: Record<string, unknown>;
    resolvedMemory?: MastraMemory;
  }): Promise<AgentControllerBranch> {
    if (!this.config.memory) {
      throw createThreadBranchError(
        'BRANCHING_UNSUPPORTED',
        'Thread branching requires a configured Memory with branch support.',
      );
    }
    const memory = resolvedMemory ?? (await this.resolveMemory(session));
    if (!memory) {
      throw new Error('Memory is not configured on this Harness');
    }
    if (!memory.supportsThreadBranching || typeof memory.branchThread !== 'function') {
      throw createThreadBranchError(
        'BRANCHING_UNSUPPORTED',
        `Thread branching is not supported by this memory implementation.`,
      );
    }
    const result = await memory.branchThread({ threadId: sourceThreadId, branchPointMessageId, title, metadata });
    // Memory may keep its threads in a different store than the controller's rows.
    // Mirror the branch row there, as clone does, so getById and ownership checks
    // find it; controller storage then refuses the lineage row and reads defer to memory.
    if (this.#resolveStorage()) {
      const memoryStorage = await this.getMemoryStorage();
      if (!(await memoryStorage.getThreadById({ threadId: result.thread.id }))) {
        try {
          await memoryStorage.saveThread({ thread: result.thread });
        } catch (error) {
          // Without the controller row the branch is unreachable; remove it rather than orphan it.
          await memory.deleteThread(result.thread.id).catch(() => {});
          throw error;
        }
      }
    }
    return {
      thread: {
        id: result.thread.id,
        resourceId: result.thread.resourceId,
        title: result.thread.title ?? 'Branched Thread',
        createdAt: result.thread.createdAt,
        updatedAt: result.thread.updatedAt,
        metadata: result.thread.metadata,
      },
      branch: result.branch,
    };
  }

  /** Return a branch's parent thread via the host's memory (gateway primitive for the Session thread domain). */
  private async getParentThreadRow(session: Session<TState>, threadId: string): Promise<AgentControllerThread | null> {
    if (!this.config.memory) return null;
    const memory = await this.resolveMemory(session);
    if (!memory || !memory.supportsThreadBranching) return null;
    const thread = await memory.getParentThread({ threadId });
    return thread
      ? {
          id: thread.id,
          resourceId: thread.resourceId,
          title: thread.title ?? undefined,
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
          metadata: thread.metadata,
        }
      : null;
  }

  /** List a thread's direct branches via the host's memory (gateway primitive for the Session thread domain). */
  private async listThreadBranchesRow(
    session: Session<TState>,
    { threadId, page, perPage }: { threadId: string; page?: number; perPage?: number | false },
  ): Promise<PaginationInfo & { branches: AgentControllerBranch[] }> {
    if (!this.config.memory) {
      return { total: 0, page: 0, perPage: false, hasMore: false, branches: [] };
    }
    const memory = await this.resolveMemory(session);
    if (!memory || !memory.supportsThreadBranching) {
      return { total: 0, page: 0, perPage: false, hasMore: false, branches: [] };
    }
    const result = await memory.listBranches({ threadId, page, perPage });
    return {
      ...result,
      branches: result.branches.map(entry => ({
        thread: {
          id: entry.thread.id,
          resourceId: entry.thread.resourceId,
          title: entry.thread.title ?? undefined,
          createdAt: entry.thread.createdAt,
          updatedAt: entry.thread.updatedAt,
          metadata: entry.thread.metadata,
        },
        branch: entry.branch,
      })),
    };
  }

  private async readThreadMetadataValue(
    session: Session<TState>,
    { threadId, key }: { threadId: string; key: string },
  ): Promise<unknown> {
    if (!this.config.memory && !this.#resolveStorage()) return undefined;
    try {
      // Settings are controller state, so read the controller's own row rather
      // than a per-caller memory that may hold its own copy of the thread.
      const memoryStorage = this.#resolveStorage() ? await this.getMemoryStorage() : undefined;
      const thread = memoryStorage
        ? await assertRawControllerThreadAvailable({ threadId, memoryStorage })
        : await (this.config.memory ? await this.resolveMemory(session) : undefined)?.getThreadById({ threadId });
      const metadata = thread?.metadata as Record<string, unknown> | undefined;
      return metadata?.[key];
    } catch {
      // Settings reads are not critical
      return undefined;
    }
  }

  private async writeThreadMetadataValues(
    threadId: string,
    values: Record<string, unknown> | ((metadata: Record<string, unknown>) => Record<string, unknown>),
  ): Promise<void> {
    if (!this.#resolveStorage()) return;
    const previous = this.#metadataWriteQueues.get(threadId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        const memoryStorage = await this.getMemoryStorage();
        const thread = await memoryStorage.getThreadById({ threadId });
        if (!thread) throw new Error(`Thread ${threadId} not found`);
        const settings = typeof values === 'function' ? values(thread.metadata ?? {}) : values;
        if (Object.keys(settings).length === 0) return;
        const metadata = { ...thread.metadata, ...settings };
        for (const key of Object.keys(settings)) {
          if (settings[key] === undefined) delete metadata[key];
        }
        await memoryStorage.saveThread({
          thread: { ...thread, metadata: Object.keys(metadata).length ? metadata : undefined, updatedAt: new Date() },
        });
      });
    this.#metadataWriteQueues.set(threadId, run);
    try {
      await run;
    } finally {
      if (this.#metadataWriteQueues.get(threadId) === run) this.#metadataWriteQueues.delete(threadId);
    }
  }

  private async writeThreadMetadataValue({
    threadId,
    key,
    value,
  }: {
    threadId: string;
    key: string;
    value: unknown;
  }): Promise<void> {
    try {
      await this.writeThreadMetadataValues(threadId, { [key]: value });
    } catch {
      // Settings persistence is not critical
    }
  }

  private async removeThreadMetadataValue({ threadId, key }: { threadId: string; key: string }): Promise<void> {
    try {
      await this.writeThreadMetadataValues(threadId, { [key]: undefined });
    } catch {
      // Settings removal is not critical
    }
  }

  /**
   * Read a single thread by id directly from storage, without constructing a
   * {@link Session}. Read-only server endpoints use this so a GET request for a
   * thread doesn't spin up a workspace/sandbox as a side effect of session
   * creation. Returns `null` when the thread doesn't exist or no storage is
   * configured.
   */
  async queryThreadById({ threadId }: { threadId: string }): Promise<AgentControllerThread | null> {
    await this.initStorage();
    if (!this.#resolveStorage()) return null;
    const memoryStorage = await this.getMemoryStorage();
    const thread = await assertRawControllerThreadAvailable({ threadId, memoryStorage });
    if (!thread) return null;
    return {
      id: thread.id,
      resourceId: thread.resourceId,
      title: thread.title,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      metadata: thread.metadata,
    };
  }

  /**
   * Switch the model of a resource's stored thread without creating a session.
   * A live session bound to that thread takes the selection immediately; otherwise
   * it is persisted and applies when a session next loads the thread. Either way
   * it applies from the thread's next run: a run in progress finishes on the model
   * it started with. Returns whether the switch reached a live session.
   *
   * `metadata` is saved in the same write as the selection, and an `undefined` value removes its key.
   */
  async setThreadModel({
    resourceId,
    threadId,
    modelId,
    thinkingLevel,
    metadata,
  }: {
    resourceId: string;
    threadId: string;
    modelId: string;
    thinkingLevel?: AgentControllerThinkingLevel;
    metadata?: Record<string, unknown>;
  }): Promise<{ live: boolean }> {
    const thread = await this.queryThreadById({ threadId });
    if (!thread || thread.resourceId !== resourceId) throw new Error('Thread not found for session.');
    for (const pending of this.#sessionsById.values()) {
      const live = await pending.catch(() => undefined);
      if (live?.identity.getResourceId() === resourceId && live.thread.getId() === threadId) {
        await live.model.switch(modelId, { thinkingLevel, metadata });
        return { live: true };
      }
    }
    await runModelPersistenceOperation(threadId, () =>
      this.writeThreadMetadataValues(threadId, {
        ...metadata,
        currentModelId: modelId,
        [MODEL_PERSISTENCE_VERSION_KEY]: MODEL_PERSISTENCE_VERSION,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      }),
    );
    return { live: false };
  }

  /**
   * List threads directly from storage, without constructing a {@link Session}.
   * Read-only server endpoints use this so a GET on `/threads` doesn't spin up
   * a workspace/sandbox as a side effect of session creation.
   */
  async queryThreads({
    resourceId,
    includeForkedSubagents,
    metadata,
    limit,
    matchesScope,
  }: {
    resourceId?: string;
    includeForkedSubagents?: boolean;
    metadata?: Record<string, unknown>;
    /** Return only the newest `limit` threads by `updatedAt`, read page by page instead of all at once. */
    limit?: number;
    matchesScope?: (thread: StorageThreadType) => boolean;
  }): Promise<AgentControllerThread[]> {
    await this.initStorage();
    if (!this.#resolveStorage()) {
      return [];
    }

    const memoryStorage = await this.getMemoryStorage();
    const filter =
      resourceId === undefined && metadata === undefined
        ? undefined
        : {
            ...(resourceId === undefined ? {} : { resourceId }),
            ...(metadata === undefined ? {} : { metadata }),
          };

    const keep = (thread: StorageThreadType) =>
      (includeForkedSubagents || (thread.metadata as Record<string, unknown> | undefined)?.forkedSubagent !== true) &&
      (!matchesScope || matchesScope(thread));

    const boundedLimit = limit === undefined ? undefined : Math.max(0, Math.floor(limit));
    if (boundedLimit === 0) return [];

    let threads: StorageThreadType[];
    if (
      boundedLimit === undefined ||
      memoryStorage instanceof InMemoryMemory ||
      memoryStorage.listThreadsPaginatesInMemory
    ) {
      // These adapters scan and sort all matching threads before slicing each page.
      threads = (
        await memoryStorage.listThreads({ filter, perPage: false, orderBy: { field: 'updatedAt', direction: 'DESC' } })
      ).threads
        .filter(keep)
        .slice(0, boundedLimit);
    } else {
      // Re-read an expanding prefix: offset pagination can skip a thread that
      // moves into a previously read page when its updatedAt changes mid-scan.
      const pageSize = Math.max(boundedLimit, THREAD_PAGE_FLOOR);
      let size = pageSize;
      while (true) {
        const result = await memoryStorage.listThreads({
          filter,
          perPage: size,
          page: 0,
          orderBy: { field: 'updatedAt', direction: 'DESC' },
        });
        const candidates = result.threads.filter(keep);
        if (candidates.length >= boundedLimit || !result.hasMore) {
          threads = candidates.slice(0, boundedLimit);
          break;
        }
        size *= 2;
      }
    }

    return threads.map((thread: StorageThreadType) => ({
      id: thread.id,
      resourceId: thread.resourceId,
      title: thread.title,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      metadata: thread.metadata,
    }));
  }

  /**
   * List messages for a thread directly from storage, without constructing a
   * {@link Session}. The session thread-data adapter and read-only server
   * endpoints use this shared path so message reads never provision a
   * workspace/sandbox.
   */
  async queryThreadMessages({
    threadId,
    resourceId,
    perPage,
    page,
    orderBy = { field: 'createdAt', direction: 'DESC' },
    include,
    filter,
  }: Omit<StorageListMessagesInput, 'threadId'> & { threadId: string }): Promise<StorageListMessagesOutput> {
    await this.initStorage();
    if (!this.#resolveStorage()) {
      return {
        messages: [],
        total: 0,
        page: page ?? 0,
        perPage: perPage ?? 40,
        hasMore: false,
      };
    }

    const memoryStorage = await this.getMemoryStorage();
    await assertRawControllerThreadAvailable({ threadId, memoryStorage });
    const result = await memoryStorage.listMessages({
      threadId,
      ...(resourceId !== undefined ? { resourceId } : {}),
      ...(perPage !== undefined ? { perPage } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(orderBy !== undefined ? { orderBy } : {}),
      ...(include !== undefined ? { include } : {}),
      ...(filter !== undefined ? { filter } : {}),
    });

    return { ...result, messages: result.messages.map(msg => this.convertToControllerMessage(msg)) };
  }

  private async queryFirstUserMessages({ threadIds }: { threadIds: string[] }): Promise<Map<string, MastraDBMessage>> {
    if (!this.#resolveStorage() || threadIds.length === 0) return new Map();

    const memoryStorage = await this.getMemoryStorage();
    const result = await memoryStorage.listMessages({
      threadId: threadIds,
      perPage: false,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });

    const firstUserMessages = new Map<string, MastraDBMessage>();
    for (const message of result.messages) {
      if (!isUserAuthoredMessage(message) || !message.threadId || firstUserMessages.has(message.threadId)) continue;
      firstUserMessages.set(message.threadId, this.convertToControllerMessage(message));

      if (firstUserMessages.size === threadIds.length) {
        break;
      }
    }

    return firstUserMessages;
  }

  /**
   * Name a thread from where its conversation went, with the model and
   * instructions `generateTitle` gives the first-turn namer — so a title asked
   * for by hand reads like one the thread would have been given on its own.
   *
   * Runs without constructing a {@link Session}: naming reads a window of recent
   * messages and writes the thread row, so asking for a title never spins up a
   * workspace or sandbox. A live session named by `sessionId` lends its agent, request
   * context and event stream; otherwise the default mode answers — and with no
   * session state to read, a `generateTitle.model` that resolves from it falls
   * back to its own default, which is why hosts that store the choice elsewhere
   * pass `model`. Resolves to the new title, or `undefined` when the model
   * returns nothing and the current title stands.
   */
  async generateThreadTitle({
    threadId,
    sessionId,
    model,
    requestContext: callerContext,
  }: {
    threadId: string;
    /** Live session to borrow the agent and request context from. */
    sessionId?: string;
    /** Overrides the memory-configured title model — for hosts that resolve it themselves. */
    model?: DynamicArgument<MastraModelConfig>;
    /** The caller's context — carries the identity model resolution bills to. */
    requestContext?: RequestContext;
  }): Promise<string | undefined> {
    const thread = await this.queryThreadById({ threadId });
    if (!thread) throw new Error(`Thread not found: ${threadId}`);

    const recent = await this.queryThreadMessages({
      threadId,
      perPage: TITLE_WINDOW_MESSAGES,
      page: 0,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });
    const messages = new MessageList().add(recent.messages.reverse(), 'memory').get.all.ui();
    if (!messages.some(message => message.role === 'user')) {
      throw new Error('This conversation has no message to name it from yet.');
    }

    const session = sessionId ? await this.getSession(sessionId, callerContext) : undefined;
    const agent = session
      ? this.getCurrentAgent(session)
      : this.propagateRuntimeServicesToAgent(this.getAgentForMode(this.#defaultMode));
    const requestContext = session
      ? await this.buildRequestContext(session, callerContext)
      : (callerContext ?? new RequestContext());
    const configured = (await agent.getMemory({ requestContext }))?.getMergedThreadConfig().generateTitle;
    const titleConfig = typeof configured === 'object' ? configured : undefined;
    const overrideModel: DynamicArgument<WidenedMastraModelConfig> | undefined = model;
    const configuredModel: DynamicArgument<WidenedMastraModelConfig> | undefined = titleConfig?.model;

    const title = (
      await agent.generateTitleFromUserMessage({
        messages,
        requestContext,
        model: overrideModel ?? configuredModel,
        instructions: titleConfig?.instructions,
      })
    )?.trim();
    if (!title) return undefined;

    // An explicit regenerate un-pins the title: auto-naming resumes from here.
    await this.persistThreadRow(
      session,
      {
        ...thread,
        title,
        metadata: { ...thread.metadata, [TITLE_PINNED_THREAD_METADATA_KEY]: false },
        updatedAt: new Date(),
      },
      requestContext,
    );
    session?.emit({ type: 'thread_title_updated', threadId, title });
    return title;
  }

  // ===========================================================================
  // Mode Management
  // ===========================================================================

  listModes(): AgentControllerMode[] {
    return this.config.modes;
  }

  getDefaultMode(): AgentControllerMode {
    return this.#defaultMode;
  }

  private propagateRuntimeServicesToAgent(agent: Agent, _session?: Session<TState>): Agent {
    if (this.config.memory && !agent.hasOwnMemory()) {
      agent.__setMemory(this.config.memory);
    }
    if (this.config.pubsub && !agent.hasOwnPubSub()) {
      agent.__setPubSub(this.config.pubsub);
    }

    // Register the agent on the resolved Mastra (the parent when registered,
    // otherwise the internal one); with `registerAgents: false` only attach it.
    // Re-bind when the agent currently has no Mastra OR is bound to a different
    // instance — e.g. an agent that built its own internal Mastra before this
    // AgentController was registered on a parent.
    // Done before workspace/browser propagation so that addAgent — which may
    // resolve agent.getWorkspace() — does not prematurely invoke a workspace
    // factory before the per-session request context is available.
    const mastra = this.getMastra();
    if (mastra && agent.getMastraInstance() !== mastra) {
      // An agent pinned to the application's bus while on the internal Mastra
      // takes the parent's bus once the controller is registered on a parent.
      if (this.#applicationPubSub && !agent.hasOwnPubSub()) {
        agent.__setPubSub(mastra === this.#internalMastra ? this.#applicationPubSub : mastra.pubsub);
      }
      if (this.config.registerAgents === false) {
        agent.__registerPrimitives({ logger: mastra.getLogger(), storage: mastra.getStorage() });
        agent.__registerMastra(mastra);
      } else if (!mastra.listAgents()[agent.id]) {
        mastra.addAgent(agent);
      }
    }

    if (this.workspace && typeof agent.hasOwnWorkspace === 'function' && !agent.hasOwnWorkspace()) {
      agent.__setWorkspace(this.workspace);
    }
    if (
      this.browser &&
      typeof agent.hasOwnBrowser === 'function' &&
      !agent.hasOwnBrowser() &&
      typeof this.browser !== 'function'
    ) {
      agent.setBrowser(this.browser);
    }

    // Propagate controller channels onto the resolved (possibly lazily-built)
    // mode agent so its run renders back through the controller's adapters.
    // Unconditional: a controller's mode agents never carry their own channels,
    // and `Agent.setChannels` is idempotent for the same instance. There is no
    // `hasOwnChannels()` guard equivalent to `hasOwnBrowser()`.
    if (this.#channels && agent.getChannels() !== this.#channels) {
      agent.setChannels(this.#channels);
    }

    return agent;
  }

  /**
   * Chat channels configured on this controller (from `config.channels`),
   * or null when the controller has no channels.
   */
  getChannels(): AgentControllerChannels | null {
    return this.#channels;
  }

  /**
   * Sets the AgentControllerChannels instance for this controller and
   * propagates it onto every backing agent so their runs render back through
   * the controller's adapters. Used by ChannelProvider implementations (e.g.
   * SlackProvider) to inject channels they create for dynamic installations.
   * Mirrors {@link setBrowser}: the instance is attached to the shared backing
   * agent plus any per-mode agents via `Agent.setChannels`, and lazily-built
   * mode agents pick it up on their first run via
   * `propagateRuntimeServicesToAgent`.
   *
   * Replacing an existing instance is expected on provider reconnect (the
   * provider rebuilds channels as a superset merge rather than mutating the
   * live instance), so it logs at debug level only. Note the replaced
   * instance's in-memory `autoApproveResourceIds` tracking is discarded with
   * it — harmless, since it is refreshed on every inbound message.
   * @internal
   */
  setChannels(channels: AgentControllerChannels): void {
    if (this.#channels && this.#channels !== channels) {
      this.getMastra()?.getLogger()?.debug(`[AgentController:${this.id}] Replacing existing AgentControllerChannels`);
    }
    this.#channels = channels;
    channels.__setController(this);

    for (const agent of this.backingAgents()) {
      agent.setChannels(channels);
    }
  }

  /** The distinct agents backing this controller: the shared one plus any deprecated per-mode agent. */
  private backingAgents(): Set<Agent<any, any, any, any>> {
    const agents = new Set<Agent<any, any, any, any>>();
    if (this.config.agent) {
      agents.add(this.config.agent);
    }
    for (const mode of this.config.modes) {
      if (mode.agent || !this.config.agent) {
        agents.add(this.getAgentForMode(mode));
      }
    }
    return agents;
  }

  private getAgentForMode(mode: AgentControllerMode): Agent<any, any, any, any> {
    // Deprecated per-mode agent — use directly, no forking.
    if (mode.agent) {
      if (!this.#legacyAgentMode[mode.id]) {
        this.#legacyAgentMode[mode.id] = mode.agent;
      }
      return this.#legacyAgentMode[mode.id]!;
    }

    // Shared backing agent — reuse the single instance.
    // The harness never mutates the agent's own instructions or tools.
    // Mode instructions are passed at call time via buildAgentMessageStreamOptions;
    // mode tools are resolved at execution time via buildToolsets.
    if (this.config.agent) {
      return this.config.agent;
    }

    // No backing agent — construct one per mode (cached).
    if (!this.#legacyAgentMode[mode.id]) {
      if (!mode.defaultModelId) {
        throw new Error(`Mode ${mode.id} requires a defaultModelId when no backing agent is configured`);
      }

      const instructions = [this.#instructions ?? '', mode.instructions].filter(Boolean).join('\n');
      const modeTools = {
        ...mode.tools,
        ...mode.additionalTools,
      };

      // Model resolution flows through the gateways registered on the internal
      // Mastra instance: the bare model id string is handed to the Agent, and
      // `propagateRuntimeServicesToAgent` attaches the internal Mastra so the
      // model router resolves it via the configured gateways (auth included).
      const model = mode.defaultModelId;
      this.#legacyAgentMode[mode.id] = new Agent({
        id: `${this.id}-agent`,
        name: `Harness ${this.id} agent`,
        model,
        instructions,
        tools: modeTools,
      });
    }
    return this.#legacyAgentMode[mode.id]!;
  }

  /**
   * Resolve the combined instructions for the current mode: harness-level
   * instructions + mode-specific instructions. Passed at call time via
   * `buildAgentMessageStreamOptions` so the agent's own instructions are
   * never mutated.
   */
  private resolveCurrentModeInstructions(session: Session<TState>, modeId?: string): string | undefined {
    const mode = modeId ? session.mode.resolveId(modeId) : session.mode.resolve();
    const combined = [this.#instructions ?? '', mode?.instructions ?? ''].filter(Boolean).join('\n');
    return combined || undefined;
  }

  /**
   * Convert AgentInstructions (string | string[] | system message objects) to
   * a plain string for combining with mode instructions.
   */
  private instructionsToString(instructions: AgentInstructions): string {
    if (typeof instructions === 'string') return instructions;
    if (Array.isArray(instructions)) {
      return instructions
        .map(msg => (typeof msg === 'string' ? msg : typeof msg.content === 'string' ? msg.content : ''))
        .filter(Boolean)
        .join('\n\n');
    }
    return typeof instructions.content === 'string' ? instructions.content : '';
  }

  /**
   * Get the agent for the current mode.
   */
  /**
   * Resolve the Agent backing the current mode, with runtime services (storage,
   * pubsub, telemetry) propagated. Public so consumers like MastraCode's
   * GoalManager can drive the agent's native objective methods
   * (`setObjective`/`getObjective`/`clearObjective`/`updateObjectiveOptions`),
   * which read/write the durable `threadState` `'goal'` slot.
   */
  getCurrentAgent(session: Session<TState>): Agent {
    const mode = session.mode.resolve();

    return this.propagateRuntimeServicesToAgent(this.getAgentForMode(mode), session);
  }

  listActiveThreadRuns(): ActiveThreadRun[] {
    const byRunId = new Map<string, ActiveThreadRun>();
    for (const agent of this.backingAgents()) {
      for (const run of this.propagateRuntimeServicesToAgent(agent).listActiveThreadRuns()) {
        byRunId.set(run.runId, run);
      }
    }
    return [...byRunId.values()];
  }

  /**
   * Check if the current model's provider has authentication configured.
   * Delegates to the {@link GatewayManager} auth chain (the same resolution
   * the model router uses at run time). Returns `hasAuth: true` only when no
   * model is selected; gateway-chain failures return `hasAuth: false` so the
   * auth-status endpoint stays stable instead of erroring.
   */
  async getCurrentModelAuthStatus(session: Session<TState>): Promise<ModelAuthStatus> {
    const modelId = session.model.get();
    if (!modelId) return { hasAuth: true };
    return this.#resolveModelAuthStatus(modelId);
  }

  /**
   * Check if a model's provider has authentication configured (API key, stored
   * credential or OAuth), through the same {@link GatewayManager} auth chain the
   * model router uses at run time. Does not need the model catalog, so it also
   * answers when catalog discovery fails. Gateway-chain failures return
   * `hasAuth: false`.
   */
  async getModelAuthStatus(modelId: string): Promise<ModelAuthStatus> {
    return this.#resolveModelAuthStatus(modelId);
  }

  async #resolveModelAuthStatus(modelId: string): Promise<ModelAuthStatus> {
    // hasAuth returns false for expected missing-auth/missing-gateway cases.
    // It rethrows unexpected gateway failures (token exchange errors, network
    // bugs) — catch those here so the UI auth-status endpoint stays stable
    // and falls back to "no auth" instead of erroring.
    let hasAuth = true;
    try {
      hasAuth = this.#gatewayManager ? await this.#gatewayManager.hasAuth(modelId) : true;
    } catch {
      hasAuth = false;
    }
    if (hasAuth) return { hasAuth: true };

    // Surface the env-var hint from the catalog when available.
    try {
      const availableModels = await this.listAvailableModels();
      const currentModel = availableModels.find(model => model.id === modelId);
      if (currentModel) {
        return { hasAuth: false, apiKeyEnvVar: currentModel.apiKeyEnvVar };
      }
    } catch {
      // Ignore catalog lookup errors.
    }

    return { hasAuth: false };
  }

  /**
   * Get available models from the configured gateways with use counts applied.
   *
   * Remote catalogs (models.dev, Netlify) are served from their last good
   * download and refreshed in the background once it is a few minutes old;
   * calls wait for one only until it has downloaded once.
   * Configured gateways and auth are checked again after a few seconds, or on
   * the next call after {@link invalidateAvailableModelsCache}.
   */
  async listAvailableModels(): Promise<AvailableModel[]> {
    const catalog = await this.#modelCatalog.list();
    const useCounts = this.config.modelUseCountProvider?.() ?? {};
    // The catalog holds thousands of models: rebuild the list only when the
    // catalog or the use counts changed since the last call.
    const useCountsKey = JSON.stringify(useCounts);
    const previous = this.#availableModels;
    if (previous?.catalog === catalog && previous.useCountsKey === useCountsKey) return previous.models.slice();

    const modelsById = new Map<string, AvailableModel>();
    for (const model of catalog) {
      if (!model.id || !model.provider || !model.modelName) continue;
      modelsById.set(model.id, { ...model, useCount: useCounts[model.id] ?? 0 });
    }
    const models = [...modelsById.values()];
    this.#availableModels = { catalog, useCountsKey, models };
    return models.slice();
  }

  /**
   * Make the next {@link listAvailableModels} call check configured gateways and
   * auth again, and download remote catalogs again in the background. Call it
   * after credentials or custom providers change.
   */
  invalidateAvailableModelsCache(): void {
    this.#modelCatalog.invalidate();
  }

  // ===========================================================================
  // Thread Management
  // ===========================================================================

  /**
   * Point the session at a different memory resourceId. The resourceId itself
   * lives on the session (`session.identity`); the AgentController orchestrates the
   * surrounding teardown — dropping the current thread subscription and clearing
   * the active thread — since those are AgentController-owned.
   *
   * The session stays registered under its session id, so {@link getSession}
   * keeps resolving it. A session that is being deleted is left alone.
   */
  async setResourceId(session: Session<TState>, { resourceId }: { resourceId: string }): Promise<void> {
    if (this.#sessionsBeingDeleted.has(session)) return;

    const deletion = this.#deletionsInProgress.get(session.identity.getId());
    if (deletion) {
      await deletion;
      if (this.#sessionsBeingDeleted.has(session)) return;
    }

    await session.thread.setResourceId({ resourceId });
  }

  /**
   * Remove `registryKey` from the registry only if it still resolves to
   * `session`.
   */
  async #dropSessionFromRegistry(registryKey: string, session: Session<TState>): Promise<void> {
    const pending = this.#sessionsById.get(registryKey);
    if (!pending) return;
    const resolved = await pending.catch(() => undefined);
    if (resolved === session && this.#sessionsById.get(registryKey) === pending) {
      this.#sessionsById.delete(registryKey);
    }
  }

  async getKnownResourceIds(session: Session<TState>): Promise<string[]> {
    const threads = await session.thread.list({ allResources: true });
    const ids = new Set(threads.map(t => t.resourceId));
    return [...ids].sort();
  }

  // ===========================================================================
  // Observational Memory
  // ===========================================================================

  /**
   * Load observational memory progress for the current thread.
   * Reconstructs status from the durable OM record, then emits an `om_status` event for the UI.
   */
  async loadOMProgress(session: Session<TState>, isCurrent: () => boolean = () => true): Promise<void> {
    const threadId = session.thread.getId();
    if (!threadId) return;

    try {
      const memoryStorage = await this.getMemoryStorage();
      const record = await memoryStorage.getObservationalMemory(threadId, session.identity.getResourceId());

      if (!record) return;

      const config = record.config as
        | {
            observation?: { messageTokens?: number | { min: number; max: number } };
            reflection?: { observationTokens?: number | { min: number; max: number } };
            _overrides?: {
              observation?: { messageTokens?: number | { min: number; max: number } };
              reflection?: { observationTokens?: number | { min: number; max: number } };
            };
          }
        | undefined;

      const getThreshold = (val: number | { min: number; max: number } | undefined, fallback: number): number => {
        if (!val) return fallback;
        if (typeof val === 'number') return val;
        return val.max;
      };

      const observationThreshold = getThreshold(
        config?._overrides?.observation?.messageTokens ?? config?.observation?.messageTokens,
        30_000,
      );
      const reflectionThreshold = getThreshold(
        config?._overrides?.reflection?.observationTokens ?? config?.reflection?.observationTokens,
        40_000,
      );
      const messageTokens = record.pendingMessageTokens ?? 0;
      const observationTokens = record.observationTokenCount ?? 0;
      // Some storage backends return the chunk list serialized, so parse defensively
      // (mirrors the OM processor's own `getBufferedChunks` helper).
      const rawChunks = record.bufferedObservationChunks;
      let bufferedChunks: { messageTokens?: number; tokenCount?: number }[] = [];
      if (Array.isArray(rawChunks)) {
        bufferedChunks = rawChunks;
      } else if (typeof rawChunks === 'string') {
        try {
          const parsed = JSON.parse(rawChunks);
          if (Array.isArray(parsed)) bufferedChunks = parsed;
        } catch {
          bufferedChunks = [];
        }
      }
      const bufferedMessageTokens = Math.min(
        bufferedChunks.reduce((sum, chunk) => sum + (chunk.messageTokens ?? 0), 0),
        messageTokens,
      );
      const bufferedObservationTokens = bufferedChunks.reduce((sum, chunk) => sum + (chunk.tokenCount ?? 0), 0);
      const bufferedObs = {
        status: record.isBufferingObservation
          ? ('running' as const)
          : bufferedChunks.length
            ? ('complete' as const)
            : ('idle' as const),
        chunks: bufferedChunks.length,
        messageTokens: bufferedMessageTokens,
        // The real projection depends on the OM processor's activation boundary math,
        // which isn't reproducible from the record alone. Report 0 until the first live
        // status arrives rather than an authoritative-looking approximation.
        projectedMessageRemoval: 0,
        observationTokens: bufferedObservationTokens,
      };
      const bufferedRef = {
        status: record.isBufferingReflection
          ? ('running' as const)
          : record.bufferedReflection
            ? ('complete' as const)
            : ('idle' as const),
        inputObservationTokens: record.bufferedReflectionInputTokens ?? 0,
        observationTokens: record.bufferedReflectionTokens ?? 0,
      };
      const generationCount = record.generationCount ?? 0;
      // Step index is per-run and intentionally not durable — a restored thread starts at 0
      // and picks up the real step number from the next live status update.
      const stepNumber = 0;

      if (!isCurrent()) return;
      session.emit({
        type: 'om_status',
        windows: {
          active: {
            messages: { tokens: messageTokens, threshold: observationThreshold },
            observations: { tokens: observationTokens, threshold: reflectionThreshold },
          },
          buffered: { observations: bufferedObs, reflection: bufferedRef },
        },
        recordId: record.id ?? '',
        threadId,
        stepNumber,
        generationCount,
      });
    } catch {
      // OM not available or not initialized — that's fine
    }
  }

  async getObservationalMemoryRecord(session: Session<TState>): Promise<ObservationalMemoryRecord | null> {
    if (!session.thread.getId()) return null;

    try {
      const memoryStorage = await this.getMemoryStorage();
      return await memoryStorage.getObservationalMemory(session.thread.getId(), session.identity.getResourceId());
    } catch {
      return null;
    }
  }

  // ===========================================================================
  // Permissions
  // ===========================================================================

  getToolCategory({ toolName }: { toolName: string }): ToolCategory | null {
    return this.config.toolCategoryResolver?.(toolName) ?? null;
  }

  // ===========================================================================
  // Message Handling
  // ===========================================================================

  /**
   * Resolve the `activeTools` allowlist for the current mode's run.
   *
   * Returns `undefined` when the mode has no `availableTools` configured
   * (no restriction — all tools visible). When the mode declares
   * `availableTools`, returns that list filtered to remove tools whose
   * permission category is denied.
   *
   * Per-tool `deny` is already handled by `buildToolsets` (denied tools are
   * deleted from the toolsets), so those tools won't exist at execution time
   * regardless of whether they appear in the allowlist.
   *
   * The returned list uses the same exposed tool names the execution pipeline
   * checks against (e.g. `view`, `write_file`, `ask_user`), which matches the
   * names workspace tools are renamed to via `TOOL_NAME_OVERRIDES`.
   *
   * Pass the run's `requestContext` to filter with the rules of the run's own
   * thread rather than the thread the session currently holds.
   */
  private resolveModeActiveTools(
    session: Session<TState>,
    modeId?: string,
    requestContext?: RequestContext,
  ): string[] | undefined {
    // An unknown explicit mode throws rather than falling back to the live mode's tools.
    const currentMode = modeId ? session.mode.resolveId(modeId) : session.mode.resolve();
    const availableTools = currentMode?.availableTools;
    if (!availableTools) {
      return undefined;
    }
    if (availableTools.length === 0) {
      return [];
    }

    const permissionRules = readPermissionRules(session.__getRunState(requestContext).state);
    const deniedTools = new Set(
      Object.entries(permissionRules.tools)
        .filter(([, policy]) => policy === 'deny')
        .map(([tool]) => tool),
    );
    const deniedCategories = new Set(
      Object.entries(permissionRules.categories)
        .filter(([, policy]) => policy === 'deny')
        .map(([cat]) => cat),
    );

    if (deniedTools.size === 0 && deniedCategories.size === 0) {
      return availableTools;
    }

    return availableTools.filter(toolName => {
      // Per-tool deny always wins — even over the mode allowlist.
      if (deniedTools.has(toolName)) {
        return false;
      }
      // Category deny: tools with no category (null — always-allowed tools
      // like ask_user) are not subject to category deny.
      const category = this.getToolCategory({ toolName });
      return !category || !deniedCategories.has(category);
    });
  }

  private async buildAgentMessageStreamOptions({
    session,
    requestContext: requestContextInput,
    tracingContext,
    tracingOptions,
    untilIdle,
    abortSignal,
    threadId,
  }: {
    session: Session<TState>;
    requestContext?: RequestContext;
    tracingContext?: TracingContext;
    tracingOptions?: TracingOptions;
    untilIdle?: boolean | { maxIdleMs?: number };
    abortSignal?: AbortSignal;
    threadId?: string;
  }): Promise<Record<string, unknown>> {
    // A caller may name the thread the run belongs to (a claimed thread woken by
    // a peer); otherwise the run belongs to whichever thread the session holds.
    const runThreadId = threadId ?? session.thread.getId();
    if (!runThreadId) {
      throw new Error('Cannot build stream options without a current thread');
    }
    const resourceId = session.identity.getResourceId();
    const modeId = session.mode.get();
    const threadOwnerId = await session.thread.getOwner({ threadId: runThreadId });

    if (!abortSignal) {
      session.run.clearAbortRequested();
    }
    // Reconcile the in-memory model selection with the persisted thread model
    // before snapshotting it into the request context. In multiplayer
    // deployments another process (or a freshly-created Session for an existing
    // thread) may have persisted a different model; the per-instance cache would
    // otherwise run with a stale selection. No-op when already in sync.
    await session.model.syncFromPersisted();
    // Saved with the run, so another server can rebuild it. It also holds the run's own copy of the
    // model and of what the host pins: the request context reads and writes this object, so the
    // model this server resolves and the one another server resolves for a later step are the same.
    const binding: ControllerRunBinding = {
      controllerId: this.id,
      agentId: this.getCurrentAgent(session).id,
      sessionId: session.identity.getId(),
      ownerId: session.identity.getOwnerId(),
      resourceId,
      threadId: runThreadId,
      modeId,
      pins: {},
    };
    // These options can wait in a queue behind another run. The run takes the model selected when
    // it starts, not the one selected when it was queued, so nothing read while they are built
    // fixes it.
    let handedOut = false;
    const requestContext = await this.buildRequestContext(session, requestContextInput, {
      abortSignal,
      resourceId,
      threadId: runThreadId,
      threadOwnerId,
      modeId,
      execution: true,
      run: binding,
      fixRunModelOnRead: () => handedOut,
    });
    // Resolve mode-aware instructions at call time so the agent's own
    // instructions are never mutated by the harness.
    // When mode/harness instructions exist, combine them with the agent's
    // own instructions so dynamic instructions (e.g. AGENTS.md, project
    // context) aren't lost — the agent treats options.instructions as a
    // full override.
    let callTimeInstructions: string | undefined;
    if (this.config.agent) {
      const modeInstructions = this.resolveCurrentModeInstructions(session);
      if (modeInstructions) {
        const agent = this.getCurrentAgent(session);
        const agentInstructions = await agent.getInstructions({ requestContext });
        const agentStr = this.instructionsToString(agentInstructions);
        callTimeInstructions = [agentStr, modeInstructions].filter(Boolean).join('\n') || undefined;
      }
      // When no mode instructions, don't pass instructions — the agent
      // uses its own getInstructions() naturally.
    }

    const streamOptions: Record<string, unknown> = {
      ...this.buildSharedRunOptions(session, requestContext, { agentId: this.getCurrentAgent(session).id, modeId }),
      memory: { thread: runThreadId, resource: resourceId },
      // The suggestion outlives the run, so it names the thread captured here, not whichever thread
      // the session holds by then. The agent's `suggestNextPrompt` decides whether one is made.
      onPromptSuggestion: ({ text, afterMessageId }: PromptSuggestion) =>
        session.emit({ type: 'prompt_suggestion', threadId: runThreadId, text, afterMessageId }),
      abortSignal: abortSignal ?? session.run.ensureAbortController().signal,
      requestContext,
      outputWriter: async (chunk: { type?: string; data?: unknown }) => {
        if (chunk.type !== 'data-mastracode-tool-progress') return;
        const data = chunk.data as { toolCallId?: string; progress?: unknown } | undefined;
        if (!data?.toolCallId || data.progress === undefined) return;

        session.emit({
          type: 'tool_update',
          threadId: runThreadId,
          toolCallId: data.toolCallId,
          partialResult: data.progress,
        });
        const output = this.formatToolProgressOutput(data.progress);
        if (output) {
          session.emit({
            type: 'shell_output',
            threadId: runThreadId,
            toolCallId: data.toolCallId,
            output,
            stream: 'stdout',
          });
        }
      },
      ...(tracingContext && { tracingContext }),
      ...(tracingOptions && { tracingOptions }),
      // Sessions report background work inside the run that started it, and their
      // completion notices only persist, so runs stay open until that work is done.
      untilIdle: untilIdle ?? true,
      ...(callTimeInstructions && { instructions: callTimeInstructions }),
    };
    streamOptions.toolsets = await this.buildToolsets(session, requestContext);

    // Apply mode-level tool visibility via `activeTools` — the same mechanism
    // the execution pipeline already enforces at tool-call time.  Only set
    // when the helper returns a concrete list so modes without
    // `availableTools` keep unrestricted behaviour.
    const activeTools = this.resolveModeActiveTools(session, undefined, requestContext);
    if (activeTools !== undefined) {
      streamOptions.activeTools = activeTools;
    }

    handedOut = true;
    return streamOptions;
  }

  /**
   * Stream options for a turn that core starts from an earlier run's request context. They follow
   * that run's thread, which the session may have left since, in the mode the thread has now
   * unless that mode has a different agent.
   */
  private async buildWakeStreamOptions(
    session: Session<TState>,
    earlierRunContext: RequestContext,
  ): Promise<Record<string, unknown>> {
    const {
      modelId: _modelId,
      runId: _runId,
      ...identity
    } = controllerRunBindingSchema.parse(earlierRunContext.getRaw(CONTROLLER_RUN_BINDING_KEY));
    const { agentId, threadId, resourceId } = identity;
    // Another process may have saved a different model on the thread, as for a normal turn.
    await session.model.syncFromPersisted();
    const binding: ControllerRunBinding = { ...identity, pins: {} };
    // Without the earlier run's controller entry, a thread the session has left is read again rather than
    // taken from that run's view, which keeps the model the thread had then.
    const wakeContext = new RequestContext(earlierRunContext.entries());
    const earlierController = wakeContext.get('controller') as AgentControllerRequestContext<TState> | undefined;
    wakeContext.delete('controller');
    // As in `buildAgentMessageStreamOptions`: the turn may be queued, so building it fixes no model.
    let handedOut = false;
    const requestContext = await this.buildRequestContext(session, wakeContext, {
      resourceId,
      threadId,
      ...(earlierController?.threadOwnerId && { threadOwnerId: earlierController.threadOwnerId }),
      execution: true,
      run: binding,
      fixRunModelOnRead: () => handedOut,
    });
    const threadModeId = (requestContext.get('controller') as AgentControllerRequestContext<TState>).session.modeId;
    const agentForMode = (id: string) => {
      const mode = this.config.modes.find(candidate => candidate.id === id);
      return mode && this.getAgentForMode(mode);
    };
    // The turn runs on the earlier run's agent, so it can't take a mode that belongs to another one.
    const modeId = agentForMode(threadModeId)?.id === agentId ? threadModeId : identity.modeId;
    binding.modeId = modeId;
    requestContext.setRaw(RUN_MODE_ID_CONTEXT_KEY, modeId);
    const modeInstructions = this.config.agent && this.resolveCurrentModeInstructions(session, modeId);
    const instructions =
      modeInstructions &&
      [
        this.instructionsToString(
          await (agentForMode(modeId) ?? this.config.agent!).getInstructions({ requestContext }),
        ),
        modeInstructions,
      ]
        .filter(Boolean)
        .join('\n');
    const activeTools = this.resolveModeActiveTools(session, modeId, requestContext);
    const streamOptions = {
      ...this.buildSharedRunOptions(session, requestContext, { agentId, modeId }),
      memory: { thread: threadId, resource: resourceId },
      requestContext,
      toolsets: await this.buildToolsets(session, requestContext),
      ...(instructions && { instructions }),
      ...(activeTools !== undefined && { activeTools }),
    };
    handedOut = true;
    return streamOptions;
  }

  private formatToolProgressOutput(progress: unknown): string {
    if (typeof progress === 'string') return progress.endsWith('\n') ? progress : `${progress}\n`;
    if (typeof progress !== 'object' || progress === null) return `${String(progress)}\n`;

    const record = progress as { status?: unknown; detail?: unknown };
    const parts = [record.status, record.detail].filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    );
    return parts.length > 0 ? `${parts.join(': ')}\n` : '';
  }

  /**
   * Whether a tool call waits for a person. Evaluated per call, so a tool the
   * session already allows runs without pausing for an approval the session
   * would answer itself. `deny` still reaches the approval gate, where the run
   * engine declines it.
   */
  private buildApprovalPolicy(session: Session<TState>, requestContext?: RequestContext): RequireToolApproval {
    const context = requestContext?.get('controller') as AgentControllerRequestContext<TState> | undefined;
    const isYolo = (session.state.get() as Record<string, unknown>).yolo === true;
    // Channel sessions on adapters that can't render approval buttons must
    // auto-approve tools — a required approval would park the run forever on
    // a card nobody can answer. Tracked on the channels instance rather than
    // session state so the controller's `stateSchema` never sees it.
    const channelAutoApprove =
      this.#channels?.__isAutoApproveResource(context?.resourceId ?? session.identity.getResourceId()) === true;
    if (isYolo || channelAutoApprove) return false;
    return ({ toolName }) => session.resolveToolApproval(toolName, requestContext) !== 'allow';
  }

  /**
   * Options that every harness-driven agent run must carry — the initial stream
   * AND every `resumeStream`. Centralized so the two paths can't drift: a
   * missing `maxSteps` on resume silently caps the resumed run at the agent's
   * small default and ends it mid-task (see {@link HARNESS_MAX_STEPS}).
   *
   * Given the run's agent, it also binds the run to this controller in the
   * request context, so this controller's run hooks record the run's usage and
   * title in whichever process runs it.
   */
  private buildSharedRunOptions(
    session: Session<TState>,
    requestContext?: RequestContext,
    run?: { agentId: string; modeId?: string },
  ): SharedRunOptions {
    const context = requestContext?.get('controller') as AgentControllerRequestContext<TState> | undefined;
    if (requestContext && context?.threadId && run) {
      // Written onto the object the run reads its model and pins through, so the saved binding keeps them.
      const binding: ControllerRunBinding = Object.assign(this.#runPins.get(context) ?? {}, {
        controllerId: this.id,
        agentId: run.agentId,
        sessionId: session.identity.getId(),
        ownerId: session.identity.getOwnerId(),
        resourceId: context.resourceId,
        threadId: context.threadId,
        modeId: run.modeId ?? context.session.modeId,
      });
      requestContext.setRaw(CONTROLLER_RUN_BINDING_KEY, binding);
    }
    const shared: SharedRunOptions = {
      maxSteps: this.config.maxSteps ?? DEFAULT_CONTROLLER_MAX_STEPS,
      savePerStep: false,
      requireToolApproval: this.buildApprovalPolicy(session, requestContext),
      // Only the tools a step actually calls decide whether it runs sequentially,
      // so calls that need no approval and cannot suspend run in parallel.
      toolCallConcurrency: { strategy: 'called' },
      onStepFinish: this.createRawUsageRecorder(context?.threadId ?? session.thread.getId()),
    };

    // Auto-enable Anthropic server-side fallbacks for fable-5 so a classifier
    // block is transparently retried on the fallback model instead of failing.
    const fableFallback =
      this.config.modelFallbacks === false
        ? undefined
        : buildFableFallbackProviderOptions(context?.session.modelId ?? session.model.get());
    if (fableFallback) {
      shared.providerOptions = { anthropic: { ...fableFallback.anthropic } };
    }

    return shared;
  }

  /**
   * Persist a system-reminder message for a thread (host-owned storage). Throws
   * when no storage is configured — the Session guards the no-thread case before
   * calling. Returns the saved {@link MastraDBMessage}.
   */
  private async saveSystemReminder(
    session: Session<TState>,
    {
      threadId,
      resourceId,
      message,
      reminderType,
      role,
      metadata,
    }: {
      threadId: string;
      resourceId: string;
      message: string;
      reminderType: string;
      role: 'user' | 'assistant' | 'system';
      metadata?: Record<string, unknown>;
    },
  ): Promise<MastraDBMessage | null> {
    if (!this.config.memory && !this.#resolveStorage()) return null;
    const dbMessage = {
      id: globalThis.crypto.randomUUID(),
      role,
      threadId,
      resourceId,
      createdAt: new Date(),
      content: {
        format: 2 as const,
        parts: [],
        content: '',
        metadata: {
          systemReminder: {
            type: reminderType,
            message,
            ...metadata,
          },
        },
      },
    };

    if (this.config.memory) {
      const memory = await this.resolveMemory(session);
      if (!memory) return null;
      const result = await persistGeneratedMessages(memory, { messages: [dbMessage] }, [dbMessage.id]);
      const saved = result.messages[0] ?? dbMessage;
      return this.convertToControllerMessage(saved);
    }

    const memoryStorage = await this.getMemoryStorage();
    const target = await memoryStorage.getThreadById({ threadId });
    const targetBranch = target ? getRawThreadBranchMetadata(target) : null;
    if (targetBranch?.state === 'pending') {
      throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
    }
    const readyChildren = target
      ? await memoryStorage.listThreads({
          filter: {
            resourceId: target.resourceId,
            metadata: {
              [MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY]: threadId,
              [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'ready',
            },
          },
          page: 0,
          perPage: 1,
        })
      : null;
    if (targetBranch?.state === 'ready' || (readyChildren?.threads.length ?? 0) > 0) {
      throw createThreadBranchError(
        'BRANCHING_UNSUPPORTED',
        'AgentController raw-storage reminder persistence does not support branch-tree participants.',
      );
    }

    const result = await memoryStorage.saveMessages({ messages: [dbMessage] });
    const saved = result.messages[0] ?? dbMessage;
    return this.convertToControllerMessage(saved);
  }

  /**
   * Resolve the mode the session transitions to when a plan is approved: the
   * source mode's `transitionsTo`, else the configured default mode. The mode
   * catalog is AgentController config, so this is host-owned. Returns `undefined` when
   * no default mode is configured.
   */
  private resolveTransitionModeId(session: Session<TState>, modeId: string): string | undefined {
    const sourceMode = session.mode.resolveId(modeId);
    const transitionModeId =
      sourceMode.transitionsTo ??
      this.config.defaultModeId ??
      this.config.modes.find(mode => mode.default || mode.metadata?.default === true)?.id ??
      this.config.modes[0]?.id;
    return this.listModes().find(mode => mode.id === transitionModeId)?.id;
  }

  private convertToControllerMessage(msg: {
    id: string;
    role: MastraDBMessage['role'];
    createdAt: Date;
    threadId?: string;
    resourceId?: string;
    type?: string;
    content: MastraMessageContentV2;
  }): MastraDBMessage {
    // DB-native passthrough: the agent-controller now exposes the canonical persisted
    // MastraDBMessage shape directly. No flattening into a UI content union — consumers
    // read content.parts (and role === "signal" + content.metadata.signal) themselves.
    return {
      id: msg.id,
      role: msg.role,
      createdAt: msg.createdAt,
      ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
      ...(msg.resourceId !== undefined ? { resourceId: msg.resourceId } : {}),
      ...(msg.type !== undefined ? { type: msg.type } : {}),
      content: msg.content,
    };
  }

  // ===========================================================================
  // Control
  // ===========================================================================

  private getSubagentDisplayName(agentType: string): string | undefined {
    return this.config.subagents?.find(subagent => subagent.id === agentType)?.name;
  }

  // ===========================================================================
  // Event System
  // ===========================================================================
  //
  // The Session owns the event bus. To observe events, subscribe on a session:
  // `harness.session.subscribe(listener)`. Internal orchestration emits on the
  // session it is driving via `session.emit(...)`.

  // ===========================================================================
  // Runtime Context
  // ===========================================================================

  /**
   * Build the toolsets object that includes built-in harness tools (ask_user, submit_plan,
   * and optionally subagent) plus any user-configured tools.
   * Used by sendMessage, handleToolApprove, and handleToolDecline.
   */
  private async buildToolsets(session: Session<TState>, requestContext: RequestContext): Promise<ToolsetsInput> {
    const context = requestContext.get('controller') as AgentControllerRequestContext<TState> | undefined;
    // A resumed run keeps the mode it was suspended in, even after the session switched modes.
    const runModeId = requestContext.getRaw(RUN_MODE_ID_CONTEXT_KEY);
    const resolveMode = () =>
      session.mode.resolveId(
        (typeof runModeId === 'string' ? runModeId : undefined) ?? context?.session.modeId ?? session.mode.get(),
      );
    const builtInTools: ToolsInput = {
      ask_user: askUserTool,
      submit_plan: submitPlanTool,
      task_write: taskWriteTool,
      task_update: taskUpdateTool,
      task_complete: taskCompleteTool,
      task_check: taskCheckTool,
    };

    // Resolve user-configured controller tools (needed for both the controller toolset and subagent allowedControllerTools)
    let resolvedControllerTools: ToolsInput | undefined = undefined;
    if (this.config.tools) {
      const tools = await resolveDynamicArgument(this.config.tools, { requestContext });
      if (tools) {
        resolvedControllerTools = { ...tools };
      }
    }

    // Auto-create subagent tool if subagent definitions are configured.
    // Model resolution flows through the gateways registered on the internal
    // Mastra instance: `resolveModel` returns the bare model id string and the
    // created subagent Agent receives the internal Mastra via its constructor
    // so the model router resolves through the same gateways as the parent.
    if (this.config.subagents?.length) {
      const currentMode = resolveMode();
      const hasMemory = Boolean(this.config.memory);
      builtInTools.subagent = createSubagentTool({
        subagents: this.config.subagents,
        resolveModel: this.config.resolveSubagentModel ?? ((modelId: string) => modelId),
        mastra: this.getMastra(),
        controllerTools: resolvedControllerTools,
        fallbackModelId: currentMode?.defaultModelId,
        getParentModelId: () => context?.session.modelId ?? session.model.get(),
        // Resolved lazily so forked subagents see the current mode's agent
        // even if the mode switches between tool-call scheduling and execution.
        getParentAgent: () => {
          try {
            return this.getAgentForMode(resolveMode());
          } catch {
            return undefined;
          }
        },
        // Only wired up when memory is configured. Clones at the memory layer
        // (not via AgentController.cloneThread) so the parent thread stays the active
        // thread while the forked subagent runs on the clone.
        //
        // The clone is tagged with `forkedSubagent: true` + `parentThreadId` so
        // that thread pickers / startup flows can hide transient fork threads —
        // see `listThreads` (filtered by default).
        cloneThreadForFork: hasMemory
          ? async ({ sourceThreadId, resourceId, title, requestContext }) => {
              const memory = await this.resolveMemory(session, requestContext);
              // The fork only needs the new thread id, so copy without loading
              // the message payloads into the Node heap.
              const result = await memory.copyThread({
                sourceThreadId,
                resourceId: resourceId ?? session.identity.getResourceId(),
                title,
                metadata: {
                  forkedSubagent: true,
                  parentThreadId: sourceThreadId,
                },
              });
              return { id: result.thread.id, resourceId: result.thread.resourceId };
            }
          : undefined,
        // Forks inherit the parent's toolsets verbatim so harness-injected
        // tools (`ask_user`, `submit_plan`, user-configured harness tools, etc.)
        // remain available inside the fork. The `subagent` entry itself is
        // deliberately kept — its schema/description are part of the parent's
        // prompt-cache prefix, and stripping it would invalidate the cache.
        // Recursive forking is blocked at runtime instead: see the patched
        // `subagent` execute that the forked tool path installs in `tools.ts`.
        getParentToolsets: forkRequestContext => this.buildToolsets(session, forkRequestContext ?? requestContext),
      });
    }

    // Remove any explicitly disabled built-in tools
    if (this.config.disableBuiltinTools?.length) {
      for (const toolId of this.config.disableBuiltinTools) {
        delete builtInTools[toolId];
      }
    }

    const permissionRules = readPermissionRules(session.__getRunState(requestContext).state);
    for (const [toolId, policy] of Object.entries(permissionRules.tools)) {
      if (policy === 'deny') {
        delete builtInTools[toolId];
        delete resolvedControllerTools?.[toolId];
      }
    }

    const result: ToolsetsInput = { controllerBuiltIn: builtInTools };
    if (resolvedControllerTools) {
      result.controller = resolvedControllerTools;
    }

    // When using a shared backing agent, mode-specific tool overrides are
    // delivered through toolsets (not baked into the agent) so the agent's
    // own tools (including signal-provider tools) are never lost.
    //
    // Note: both `mode.tools` and `mode.additionalTools` are added as a
    // toolset (augment).  True "replace" semantics (masking the agent's own
    // tools) would require per-run tool filtering in the Agent, which isn't
    // supported yet.  validateModes() already prevents setting both on the
    // same mode.
    if (this.config.agent) {
      const currentMode = resolveMode();
      const modeTools = currentMode.tools ?? currentMode.additionalTools;
      if (modeTools) {
        result.modeTools = modeTools;
      }
    }

    return result;
  }

  /** @internal Restore the run's execution view without opening an interactive session. */
  async __restoreWorkerRequestContext(
    requestContext: RequestContext,
    binding: ControllerRunBinding,
    abortSignal: AbortSignal,
    runId: string | undefined,
  ): Promise<RequestContext> {
    const { sessionId, resourceId, threadId, ownerId, modeId } = binding;
    const mode = this.config.modes.find(candidate => candidate.id === modeId);
    if (!mode || this.getAgentForMode(mode).id !== binding.agentId) {
      throw new Error('Cannot restore controller context for this durable run');
    }
    const previous = runId ? this.getMastra()?.__getRunScope(runId)?.get(this.#executionViewKey) : undefined;
    const reused =
      previous?.session.identity.getId() === sessionId &&
      previous.view.resourceId === resourceId &&
      previous.view.threadId === threadId;
    // The thread is read only when this process first builds the view. A reused view was built for
    // the same thread and resource after this check, or by the live path after its own, so reading
    // on every restore repeated a check that had passed. Deleting the session's current thread stops
    // the run with an abort, which does not depend on this read. A thread row removed without that
    // stop, for example by calling memory directly, no longer ends the run at its next step.
    let threadMetadata: Record<string, unknown> | undefined;
    if (!reused) {
      const thread = await this.queryThreadById({ threadId });
      if (!thread || thread.resourceId !== resourceId) {
        throw new Error('Cannot restore controller context for this durable run');
      }
      threadMetadata = thread.metadata as Record<string, unknown> | undefined;
    }
    const session = reused
      ? previous.session
      : this.#wireSession(
          new Session({
            id: sessionId,
            resourceId,
            ownerId,
            state: { initialState: this.config.initialState, stateSchema: this.config.stateSchema },
          }),
        );
    // The run's scope keeps the session for later steps in this process while it is held. A reused
    // session was already hydrated when this process first rebuilt it, or is the live session
    // itself. Hydration runs before buildRequestContext because the controller entry snapshots
    // state when it is built.
    if (!reused) {
      // The session isn't bound to a thread here, so restore its saved Auto-approve and smart
      // editing directly; otherwise the view would report the defaults.
      await session.thread.restoreSessionPreferences();
      // The thread's "Always allow" grants decide approval here as they do on the starting host.
      session.__restoreCategoryGrants(threadId, threadMetadata, session.__grantReadMark());
      await this.#notifyWorkerRestore(session);
    }
    const restored = await this.buildRequestContext(session, requestContext, {
      resourceId,
      threadId,
      modeId,
      runId,
      abortSignal,
      run: binding,
    });
    const context = restored.get('controller') as AgentControllerRequestContext<TState>;
    restoredWorkerControllerContexts.add(context);
    return restored;
  }

  /** @internal Rebuild worker tools from the controller's local configuration. */
  async __restoreWorkerToolsets(requestContext: RequestContext): Promise<ToolsetsInput | undefined> {
    const context = requestContext.get('controller') as AgentControllerRequestContext<TState> | undefined;
    const execution = context && this.#executionViews.get(context);
    if (execution) return this.buildToolsets(execution.session, requestContext);
  }

  /** @internal Rebuild the approval policy for a worker step from the rebuilt session's saved settings. */
  __restoreWorkerApprovalPolicy(requestContext: RequestContext): RequireToolApproval | undefined {
    const context = requestContext.get('controller') as AgentControllerRequestContext<TState> | undefined;
    const execution = context && this.#executionViews.get(context);
    if (execution) return this.buildApprovalPolicy(execution.session, requestContext);
  }

  /**
   * Build request context for agent execution.
   * Tools can access controller state via requestContext.get('controller').
   */
  private async buildRequestContext(
    session: Session<TState>,
    requestContext?: RequestContext,
    scope?: {
      abortSignal?: AbortSignal;
      resourceId?: string;
      threadId?: string;
      threadOwnerId?: string;
      modeId?: string;
      runId?: string;
      execution?: boolean;
      /** The run's own model and host pins, read and written in place. */
      run?: ControllerRunPins;
      /** Whether a read of the model fixes it for a run that has none yet. */
      fixRunModelOnRead?: () => boolean;
    },
  ): Promise<RequestContext> {
    // A run starts or resumes with what was saved since this host last read it, such as Auto-approve
    // or an "Always allow" changed on another host while this one kept the session loaded.
    if (scope?.execution) await session.thread.refreshSessionPreferences({ threadId: scope.threadId });
    const inheritedControllerContext = requestContext?.get('controller') as
      | AgentControllerRequestContext<TState>
      | undefined;
    const persistedThreadOwnerId = requestContext?.getRaw(THREAD_OWNER_ID_CONTEXT_KEY);
    requestContext = new RequestContext(requestContext?.entries());
    const inheritedContext = requestContext.get('controller') as AgentControllerRequestContext<TState> | undefined;
    const inherited = inheritedContext && this.#executionViews.get(inheritedContext);
    const threadId = scope?.threadId ?? inherited?.view.threadId ?? session.thread.getId();
    const resourceId = scope?.resourceId ?? inherited?.view.resourceId ?? session.identity.getResourceId();
    const runScope = scope?.runId ? this.getMastra()?.__getRunScope(scope.runId) : undefined;
    const cached = runScope?.get(this.#executionViewKey) ?? inherited;
    const retained = Boolean(scope?.execution || scope?.runId || cached?.retained);
    const matches =
      cached?.session === session &&
      cached.view.threadId === threadId &&
      cached.view.resourceId === resourceId &&
      (!retained || cached.retained);
    const readMetadata = async () => {
      if (!threadId || !this.#resolveStorage()) return {};
      const thread = await session.thread.getById({ threadId });
      if (!thread || thread.resourceId !== resourceId)
        throw new Error('Source thread is missing or belongs to another resource');
      return thread.metadata ?? {};
    };
    const persistSetting = async ({
      key,
      value,
      changedKeys,
    }: {
      key: string;
      value: unknown;
      changedKeys?: readonly string[];
    }) => {
      if (!threadId) return;
      await readMetadata();
      // Session-wide preferences are saved as this session's snapshot, never as bare keys.
      if (isSessionPreferenceKey(key)) {
        return session.thread.saveSessionPreferences({ threadId, changedKeys: changedKeys ?? [key] });
      }
      await this.writeThreadMetadataValues(threadId, { [key]: value });
    };
    let view = matches ? cached.view : undefined;
    if (!view) {
      const state = session.state as SessionState<TState>;
      if (session.thread.getId() === threadId && session.identity.getResourceId() === resourceId) {
        view = state.retain(undefined, retained);
      } else {
        if (!threadId) throw new Error('Cannot build an execution view without a source thread');
        const metadata = await readMetadata();
        const modeId =
          typeof metadata.currentModeId === 'string' &&
          this.config.modes.some(mode => mode.id === metadata.currentModeId)
            ? metadata.currentModeId
            : session.mode.getDefault();
        const modelId =
          (await migratePersistedModelSelection({
            metadata,
            modeId,
            threadId,
            validModeIds: this.config.modes.map(mode => mode.id),
            set: (key, value) => persistSetting({ key, value }),
          })) ?? session.model.getDefault();
        view = state.retain(
          { resourceId, threadId, preferences: metadata, selection: { modeId, modelId }, persistSetting },
          retained,
        );
      }
    }
    if (scope?.runId && scope.modeId) view.setSelection({ ...view.selection(), modeId: scope.modeId });
    const executionView = { session, view, retained };
    runScope?.set(this.#executionViewKey, executionView);
    const threadOwnerId =
      scope && Object.prototype.hasOwnProperty.call(scope, 'threadOwnerId')
        ? scope.threadOwnerId
        : (inheritedControllerContext?.threadOwnerId ??
          (typeof persistedThreadOwnerId === 'string' ? persistedThreadOwnerId : undefined));
    // A context built for a run reads the model the run started with, not the session's or the
    // thread's current selection: a switch made during the run applies from the next run. The same
    // value reaches the server that started the run, one that rebuilds it and one that resumes it.
    /** The parts of the controller entry that read and write one run's model and pins. */
    const runParts = (
      run: ControllerRunPins | undefined,
      fixRunModelOnRead?: () => boolean,
    ): Pick<AgentControllerRequestContext<TState>, 'session' | 'runPins'> => {
      const runPins = run?.pins;
      const runSession: AgentControllerRequestContext<TState>['session'] = {
        id: session.identity.getId(),
        ownerId: session.identity.getOwnerId(),
        get modeId() {
          return view.selection().modeId;
        },
        get modelId() {
          const selected = view.selection().modelId;
          if (!run) return selected;
          // The run starts when its model is first read, by the agent's model function. That read
          // fixes the model, before the binding is saved with the run.
          if (!run.modelId && selected && fixRunModelOnRead?.()) run.modelId = selected;
          return run.modelId || selected;
        },
        state: {
          get: view.get,
          set: view.set,
          update: view.update,
        },
      };
      if (run && fixRunModelOnRead) {
        // The binding is saved with the run when the run is prepared. Reading the model then
        // fixes it for a run whose agent has not read it by that point, such as one with a static
        // model, so another server still finds the model the run started with.
        Object.defineProperty(run, 'toJSON', {
          configurable: true,
          value: () => (void runSession.modelId, { ...run }),
        });
      }
      return {
        session: runSession,
        ...(runPins && {
          runPins: {
            get: key => (Object.hasOwn(runPins, key) ? runPins[key] : undefined),
            set: (key, value) => {
              // Stored as its JSON copy, which is what another server reads. A value with no JSON
              // form would also drop the whole binding from the saved run, so it is refused here.
              const json = boundedStringify(value);
              if (json === undefined) throw new Error(`Run pin "${key}" must be JSON-serializable`);
              runPins[key] = JSON.parse(json);
            },
          },
        }),
      };
    };
    const controllerContext: AgentControllerRequestContext<TState> = {
      controllerId: this.id,
      harnessId: this.id,
      state: view.get(),
      getState: view.get,
      setState: view.set,
      updateState: view.update,
      getThreadSetting: async key => (await readMetadata())[key],
      setThreadSetting: persistSetting,
      isThreadActive: () => session.thread.getId() === threadId && session.identity.getResourceId() === resourceId,
      threadId,
      threadOwnerId,
      resourceId,
      sessionId: session.identity.getId(),
      abortSignal: scope?.abortSignal ?? (view.isActive() ? session.run.getAbortSignal() : undefined),
      emitEvent: view.emit,
      getSubagentModelId: params => {
        const state = view.get() as Record<string, unknown>;
        const perType = params?.agentType ? state[`subagentModelId_${params.agentType}`] : undefined;
        if (typeof perType === 'string') return perType;
        return typeof state.subagentModelId === 'string' ? state.subagentModelId : null;
      },
      ...runParts(scope?.run, scope?.fixRunModelOnRead),
    };
    // A run that starts from this run's request context reads through an entry of its own; see
    // `claimControllerRunContext`. Enumerable, so the copies core makes of an entry keep it.
    Object.assign(controllerContext, {
      [CONTROLLER_ENTRY_FOR_RUN]: (entry: AgentControllerRequestContext<TState>, run: ControllerRunBinding) => {
        const own = { ...entry, ...runParts(run, () => true) };
        this.#executionViews.set(own, executionView);
        return own;
      },
      [CONTROLLER_RUN_HOOKS]: () => this.__getRunHooks(),
      [CONTROLLER_WAKE_OPTIONS]: (wakeContext: RequestContext) => this.buildWakeStreamOptions(session, wakeContext),
    });

    this.#executionViews.set(controllerContext, executionView);
    if (scope?.run) this.#runPins.set(controllerContext, scope.run);
    requestContext.set('controller', controllerContext);
    if (threadOwnerId !== undefined) requestContext.setRaw(THREAD_OWNER_ID_CONTEXT_KEY, threadOwnerId);
    if (scope?.modeId) requestContext.setRaw(RUN_MODE_ID_CONTEXT_KEY, scope.modeId);
    if (resourceId) requestContext.set(MASTRA_RESOURCE_ID_KEY, resourceId);
    if (threadId) requestContext.set(MASTRA_THREAD_ID_KEY, threadId);

    return requestContext;
  }

  /**
   * Resolve the configured memory for a session, including dynamic factories.
   * @param requestContext The caller's context, so a dynamic factory sees the caller's user. It is copied, not mutated.
   */
  async resolveSessionMemory(
    session: Session<TState>,
    requestContext?: RequestContext,
  ): Promise<MastraMemory | undefined> {
    if (!this.config.memory) {
      return undefined;
    }
    return this.resolveMemory(session, requestContext);
  }

  /** Resolve configured memory for read-only transports without constructing a session. */
  async resolveMemoryForRequestContext(requestContext: RequestContext): Promise<MastraMemory | undefined> {
    const memory = this.config.memory;
    if (!memory) {
      return undefined;
    }
    if (typeof memory !== 'function') {
      return memory;
    }
    const resolved = await Promise.resolve(memory({ requestContext }));
    if (!resolved) {
      throw new Error('Dynamic memory factory returned empty value');
    }
    return resolved;
  }

  /**
   * Resolve memory from config — handles both static instances and dynamic factory functions.
   * Pass the caller's context so a dynamic factory sees the caller's user.
   */
  private async resolveMemory(session: Session<TState>, callerContext?: RequestContext): Promise<MastraMemory> {
    const mem = this.config.memory;
    if (!mem) {
      throw new Error('Memory is not configured on this AgentController');
    }
    if (typeof mem !== 'function') {
      return mem;
    }
    const requestContext = await this.buildRequestContext(session, callerContext);
    const resolved = await resolveDynamicArgument(mem, { requestContext, mastra: this.getMastra() });
    if (!resolved) {
      throw new Error('Dynamic memory factory returned empty value');
    }
    return resolved;
  }

  // ===========================================================================
  // Token Usage
  // ===========================================================================

  /**
   * Run hooks that keep the books of the runs this controller starts: each
   * step's usage is added to the thread's total, and a generated title is
   * announced to the session. Run hooks fire in whichever process runs a step,
   * so a durable run that moves to another process is still counted.
   * @internal
   */
  __getRunHooks(): RunHooks {
    return this.#runHooks;
  }

  readonly #runHooks: RunHooks = {
    onStepFinish: async event => {
      const binding = this.#boundRun(event);
      if (binding) await this.recordStepUsage(binding.threadId, event.eventId, event.usage);
    },
    // A model step that failed is reported only here, with the tokens it used.
    onError: async event => {
      const binding = this.#boundRun(event);
      if (binding && event.usage) await this.recordStepUsage(binding.threadId, event.eventId, event.usage);
    },
    onTitleGenerated: async event => {
      const binding = this.#boundRun(event);
      if (!binding) return;
      const session = await this.#sessionsById.get(binding.sessionId)?.catch(() => undefined);
      // A session id isn't unique across resources: tell only the session that started the run.
      if (session?.identity.getResourceId() !== binding.resourceId) return;
      if (session.identity.getOwnerId() !== binding.ownerId) return;
      session.emit({ type: 'thread_title_updated', threadId: event.threadId, title: event.title });
    },
  };

  /**
   * The binding of a run this controller started. Other runs that inherit its
   * request context, such as sub-agent runs, are not bound to it.
   */
  #boundRun(event: RunHookEvent): ControllerRunBinding | undefined {
    const parsed = controllerRunBindingSchema.safeParse(event.requestContext.getRaw(CONTROLLER_RUN_BINDING_KEY));
    if (!parsed.success) return undefined;
    const binding = parsed.data;
    return binding.controllerId === this.id && binding.agentId === event.agentId && binding.threadId === event.threadId
      ? binding
      : undefined;
  }

  /**
   * Keeps the last step's raw provider usage on the thread's total, in the process that started
   * the run. Run hook usage has no raw provider usage, so the run hooks count the tokens and this
   * adds the raw usage to the total they saved.
   */
  private createRawUsageRecorder(threadId: string | null): (step: { usage?: unknown }) => Promise<void> {
    return async step => {
      const raw = toStepTokenUsage(step.usage)?.raw;
      if (!threadId || raw === undefined || !this.#resolveStorage()) return;
      try {
        await this.writeThreadMetadataValues(threadId, metadata =>
          metadata.tokenUsage ? { tokenUsage: { ...(metadata.tokenUsage as TokenUsage), raw } } : {},
        );
      } catch {
        // The next step saves its own raw usage.
      }
    };
  }

  /**
   * Execution-side usage recording. Stream subscribers only project usage for
   * display; the run that spends the tokens folds each step into its thread's
   * persisted total exactly once. A step's event can arrive again, on this or
   * another process, so the ids of the events counted are saved with the total.
   */
  private async recordStepUsage(threadId: string, eventId: string, stepUsage: unknown): Promise<void> {
    const usage = toStepTokenUsage(stepUsage);
    if (!usage || !this.#resolveStorage()) return;
    let pending = this.#pendingTokenUsage.get(threadId);
    if (!pending) {
      pending = { steps: new Map(), revision: 0 };
      this.#pendingTokenUsage.set(threadId, pending);
    }
    // An event still pending wasn't saved yet: delivering it again retries the save without counting it twice.
    if (!pending.steps.has(eventId)) {
      pending.steps.set(eventId, usage);
      pending.revision++;
    }
    const measurement = pending;
    let savedRevision = 0;
    try {
      await this.writeThreadMetadataValues(threadId, metadata => {
        // Built from the saved total on every attempt, so a retry keeps usage other processes saved meanwhile.
        // The saved event ids skip a step a write that failed after committing already counted.
        const saved = metadata[COUNTED_USAGE_EVENTS_KEY];
        const counted = Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : [];
        let total: TokenUsage = { ...createEmptyTokenUsage(), ...(metadata.tokenUsage as TokenUsage) };
        for (const [id, step] of measurement.steps) {
          if (counted.includes(id)) continue;
          total = addTokenUsage(total, step);
          counted.push(id);
        }
        savedRevision = measurement.revision;
        // Every id of this batch stays saved, so a step evicted from the last 100 can't be counted again while pending.
        const keep = Math.max(COUNTED_USAGE_EVENTS_LIMIT, measurement.steps.size);
        return { tokenUsage: total, [COUNTED_USAGE_EVENTS_KEY]: counted.slice(-keep) };
      });
      if (measurement.revision === savedRevision && this.#pendingTokenUsage.get(threadId) === measurement) {
        this.#pendingTokenUsage.delete(threadId);
      }
    } catch {
      // The next execution step retries this thread's outstanding measurements.
    }
  }

  // ===========================================================================
  // Interval Handlers
  // ===========================================================================

  private startIntervals(): void {
    const handlers = [...(this.config.intervalHandlers ?? [])];
    if (!handlers.length) return;

    for (const iv of handlers) {
      if (this.intervalTimers.has(iv.id)) continue;

      const run = async () => {
        try {
          await iv.handler();
        } catch (error) {
          console.error(`[Interval:${iv.id}] failed:`, error);
        }
      };

      if (iv.immediate !== false) {
        void run();
      }

      const timer = setInterval(run, iv.intervalMs);
      timer.unref();
      this.intervalTimers.set(iv.id, { timer, shutdown: iv.shutdown });
    }
  }

  registerInterval(handler: IntervalHandler): void {
    void this.removeInterval({ id: handler.id });

    const run = async () => {
      try {
        await handler.handler();
      } catch (error) {
        console.error(`[Interval:${handler.id}] failed:`, error);
      }
    };

    if (handler.immediate !== false) {
      void run();
    }

    const timer = setInterval(run, handler.intervalMs);
    timer.unref();
    this.intervalTimers.set(handler.id, { timer, shutdown: handler.shutdown });
  }

  async removeInterval({ id }: { id: string }): Promise<void> {
    const entry = this.intervalTimers.get(id);
    if (entry) {
      clearInterval(entry.timer);
      this.intervalTimers.delete(id);
      try {
        await entry.shutdown?.();
      } catch (error) {
        console.error(`[Interval:${id}] shutdown failed:`, error);
      }
    }
  }

  async stopIntervals(): Promise<void> {
    const entries = [...this.intervalTimers.entries()];
    this.intervalTimers.clear();

    for (const [id, entry] of entries) {
      clearInterval(entry.timer);
      try {
        await entry.shutdown?.();
      } catch (error) {
        console.error(`[Interval:${id}] shutdown failed:`, error);
      }
    }
  }

  // ===========================================================================
  // Lifecycle
  // ===========================================================================

  async destroy(): Promise<void> {
    // The AgentController owns no session; per-session teardown (thread-subscription
    // cleanup) is the caller's responsibility via `session.thread.*`. Here we
    // only tear down AgentController-shared resources.
    this.#internalMastra?.__unregisterHooks();
    await this.stopIntervals();
  }

  // ===========================================================================
  // Utilities
  // ===========================================================================

  private generateId(): string {
    if (this.config.idGenerator) {
      return this.config.idGenerator();
    }
    return globalThis.crypto.randomUUID();
  }
}
